"""Benchmark a local OpenAI-compatible model server: speed, and what it costs the machine.

    python -I bench.py --url http://127.0.0.1:8088 [--key-file PATH] [--pid PID] [--json OUT]
    python -I bench.py sweep --engine llama-server.exe --model FILE --only base,cache4g   (compare launch flags)

Standard library only. Every prompt is synthetic: nothing from this machine is read or sent.

Speeds come from llama.cpp's own `timings` when the reply has them (prompt and decode
timed apart), else from the clock on a streamed reply. Memory is sampled once a second
through the whole run, so a peak between two requests is seen. `pages_in_s` is hard page
faults: a model that does not fit in RAM shows up there before it shows up in the speed.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request

CODE_PROMPTS = [
    "Write a Python function that merges overlapping integer intervals, with a docstring and type hints. Code only.",
    "Write a TypeScript function that debounces an async function and returns the latest result. Code only.",
    "Write a SQL query for the three best-selling products per month from orders(id, product_id, qty, ordered_at), then explain it.",
]


def synthetic_source(functions: int, salt: str) -> str:
    """Unique-looking Python source, so a prompt cache cannot answer for prompt speed."""
    out = []
    for i in range(functions):
        out.append(
            f"def {salt}_step_{i}(rows, limit={i * 7 % 91}):\n"
            f'    """Stage {i} of the {salt} pipeline: drop rows under the limit, then total them."""\n'
            f"    kept = [r for r in rows if r['field_{i % 13}'] > limit]\n"
            f"    return sum(r['amount_{i % 5}'] for r in kept) + {i * 31 % 997}\n"
        )
    return "\n".join(out)


class Mem(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
        (n, ctypes.c_ulonglong) for n in ("total", "avail", "ctotal", "cavail", "vtotal", "vavail", "ext")]


def ram_gb() -> tuple[float, float]:
    """(available RAM, available commit) in GiB; zeros off Windows."""
    if os.name != "nt":
        return 0.0, 0.0
    m = Mem()
    m.len = ctypes.sizeof(Mem)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
    return m.avail / 2**30, m.cavail / 2**30


def gpu() -> dict | None:
    q = "memory.used,memory.free,utilization.gpu,power.draw,temperature.gpu,clocks.sm"
    try:
        line = subprocess.run(["nvidia-smi", f"--query-gpu={q}", "--format=csv,noheader,nounits"],
                              capture_output=True, text=True, timeout=5).stdout.splitlines()[0]
        v = [float(x) if x.strip().replace(".", "", 1).isdigit() else 0.0 for x in line.split(",")]
        return dict(zip(("used", "free", "util", "watts", "temp", "mhz"), v))
    except (OSError, IndexError, subprocess.SubprocessError):
        return None


class Sampler(threading.Thread):
    """GPU and RAM once a second, page-ins from typeperf, until stop()."""

    def __init__(self):
        super().__init__(daemon=True)
        self.gpu, self.ram, self.commit, self.pages = [], [], [], []
        self.done = threading.Event()
        self.perf = None

    def _pages(self):
        for line in self.perf.stdout:
            try:
                self.pages.append(float(line.split(",")[1].strip().strip('"')))
            except (IndexError, ValueError):
                pass

    def run(self):
        if os.name == "nt":
            try:
                self.perf = subprocess.Popen(["typeperf", r"\Memory\Pages Input/sec", "-si", "1"],
                                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
                threading.Thread(target=self._pages, daemon=True).start()
            except OSError:
                self.perf = None
        while not self.done.is_set():
            g = gpu()
            if g:
                self.gpu.append(g)
            a, c = ram_gb()
            self.ram.append(a)
            self.commit.append(c)
            self.done.wait(1.0)

    def stop(self) -> dict:
        self.done.set()
        self.join(8)
        if self.perf:
            self.perf.kill()
        busy = [g for g in self.gpu if g["util"] > 20] or self.gpu
        mean = lambda xs: round(sum(xs) / len(xs), 1) if xs else None  # noqa: E731
        return {
            "vram_peak_mib": max((g["used"] for g in self.gpu), default=None),
            "vram_free_min_mib": min((g["free"] for g in self.gpu), default=None),
            "gpu_util_mean": mean([g["util"] for g in busy]), "gpu_watts_mean": mean([g["watts"] for g in busy]),
            "gpu_mhz_mean": mean([g["mhz"] for g in busy]), "gpu_temp_max": max((g["temp"] for g in self.gpu), default=None),
            "ram_available_min_gb": round(min(self.ram), 1) if self.ram else None,
            "commit_available_min_gb": round(min(self.commit), 1) if self.commit else None,
            "pages_in_s_mean": mean(self.pages), "pages_in_s_max": round(max(self.pages)) if self.pages else None,
        }


class Client:
    def __init__(self, url: str, key: str | None, model: str):
        self.url, self.key, self.model = url.rstrip("/"), key, model

    def post(self, body: dict, timeout: float = 600) -> dict:
        req = urllib.request.Request(self.url + "/v1/chat/completions", json.dumps(body).encode(),
                                     {"Content-Type": "application/json", **({"Authorization": f"Bearer {self.key}"} if self.key else {})})
        # No proxy: the server is this machine, whatever HTTP_PROXY says.
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=timeout) as r:
            return json.load(r)

    def chat(self, prompt: str, max_tokens: int, thinking: bool = False) -> dict:
        body = {"model": self.model, "messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens,
                "temperature": 0, "chat_template_kwargs": {"enable_thinking": thinking}}
        t0 = time.perf_counter()
        r = self.post(body)
        wall = time.perf_counter() - t0
        t, u = r.get("timings") or {}, r.get("usage") or {}
        n = t.get("predicted_n") or u.get("completion_tokens") or 0
        return {
            "prompt_n": t.get("prompt_n") or u.get("prompt_tokens"), "predicted_n": n,
            "prompt_tps": t.get("prompt_per_second"), "decode_tps": t.get("predicted_per_second") or (n / wall if wall else None),
            "draft_n": t.get("draft_n"), "draft_accepted": t.get("draft_n_accepted"), "wall_s": round(wall, 2),
            "text": (r["choices"][0]["message"].get("content") or ""),
        }


def run_bench(c: Client, prompt_functions: int = 75, tokens: int = 220) -> dict:
    """About a minute: a warm-up, three coding answers, one long prompt (~6K tokens) and a follow-up decode."""
    c.chat("Say ready.", 8)
    s = Sampler()
    s.start()
    salt = f"run{int(time.time()) % 100000}"
    decode = [c.chat(p, tokens) for p in CODE_PROMPTS]
    long = c.chat(synthetic_source(prompt_functions, salt) + "\n\nIn two sentences, what does this module do?", 80)
    mem = s.stop()
    n, secs = sum(d["predicted_n"] for d in decode), sum(d["predicted_n"] / d["decode_tps"] for d in decode if d["decode_tps"])
    drafted = sum(d["draft_n"] or 0 for d in decode)
    return {
        "decode_tps": round(n / secs, 1) if secs else None, "decode_each": [round(d["decode_tps"] or 0, 1) for d in decode],
        "prompt_tps": round(long["prompt_tps"], 1) if long["prompt_tps"] else None, "prompt_n": long["prompt_n"],
        "decode_after_long_tps": round(long["decode_tps"] or 0, 1),
        "draft_accept": round(sum(d["draft_accepted"] or 0 for d in decode) / drafted, 2) if drafted else None, **mem,
    }


def wait_ready(url: str, proc: subprocess.Popen, seconds: float) -> bool:
    end = time.time() + seconds
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.time() < end and proc.poll() is None:
        try:
            with opener.open(url + "/health", timeout=3) as r:
                if r.status == 200:
                    return True
        except OSError:
            pass
        time.sleep(0.5)
    return False


# Launch flags to compare. All share COMMON; a name is what --only takes.
COMMON = ["--host", "127.0.0.1", "-np", "1", "-ngl", "all", "--fit", "off", "-c", "32768", "-fa", "on", "--offline", "--no-ui", "--cache-ram", "0"]
CONFIGS = {
    "base": ["-ncmoe", "40", "-ctk", "q8_0", "-ctv", "q8_0", "-t", "6"],
    "cache3g": ["-ncmoe", "40", "--moe-cache-mib", "3072", "-ctk", "q8_0", "-ctv", "q8_0", "-t", "6"],
    "cache4g": ["-ncmoe", "40", "--moe-cache-mib", "4096", "-ctk", "q8_0", "-ctv", "q8_0", "-t", "6"],
    "none4g": ["-ncmoe", "40", "--moe-cache-mib", "4096", "-ctk", "q8_0", "-ctv", "q8_0", "-t", "6", "--load-mode", "none", "--lazy-mode", "on"],
    "mtp3g": ["-ncmoe", "40", "--moe-cache-mib", "3072", "-ctk", "q8_0", "-ctv", "q8_0", "-t", "6", "--spec-type", "draft-mtp", "--spec-draft-n-max", "2"],
    "fit": ["--moe-cache-fit", "-ctk", "q8_0", "-ctv", "q8_0"],
}


def sweep(a: argparse.Namespace) -> int:
    url = f"http://127.0.0.1:{a.port}"
    for name in a.only.split(","):
        extra = CONFIGS[name] if name in CONFIGS else None
        if extra is None:
            print(f"unknown config {name}; have {', '.join(CONFIGS)}", file=sys.stderr)
            return 2
        args = [a.engine, "-m", a.model, "--port", str(a.port), *COMMON, *extra, *a.extra]
        log = open(os.path.join(a.logs, f"{name}{a.tag}.log"), "w", encoding="utf-8", errors="replace")
        t0 = time.time()
        p = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            row = {"config": name + a.tag}
            if wait_ready(url, p, a.load_timeout):
                row["load_s"] = round(time.time() - t0, 1)
                row.update(run_bench(Client(url, None, "local")))
            else:
                row["error"] = f"not ready (exit {p.poll()}); see {log.name}"
        except Exception as e:  # noqa: BLE001 - one bad config must not end the sweep
            row["error"] = f"{type(e).__name__}: {e}"
        finally:
            p.terminate()
            p.wait(20)
            log.close()
        print(json.dumps(row), flush=True)
        time.sleep(2)
    return 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "sweep":
        ap = argparse.ArgumentParser(prog="bench.py sweep")
        ap.add_argument("--engine", required=True)
        ap.add_argument("--model", required=True)
        ap.add_argument("--only", default=",".join(CONFIGS))
        ap.add_argument("--port", type=int, default=8089)
        ap.add_argument("--logs", default=".")
        ap.add_argument("--tag", default="")
        ap.add_argument("--load-timeout", type=float, default=150)
        ap.add_argument("extra", nargs="*", help="after --: flags added to every config")
        return sweep(ap.parse_args(sys.argv[2:]))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:8088")
    ap.add_argument("--key-file")
    ap.add_argument("--model", default="qwen4-35b-a3b")
    ap.add_argument("--json")
    a = ap.parse_args()
    key = open(a.key_file, encoding="utf-8").read().strip() if a.key_file else None
    r = run_bench(Client(a.url, key, a.model))
    print(json.dumps(r, indent=2))
    if a.json:
        with open(a.json, "w", encoding="utf-8") as fh:
            json.dump(r, fh, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
