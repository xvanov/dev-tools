"""Coding accuracy of the local model: small problems, each checked by tests the model never sees.

    python -I evaluate.py --url http://127.0.0.1:8088 [--key-file PATH] [--effort off|low|high] [--only lru,topo]

Answers run in a throwaway folder, in a separate isolated Python with a time limit and a bare
environment (no keys, no profile). It is a smoke test for "did a quantization or a flag break
the model", not a leaderboard: ten problems say nothing finer than that.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time

# -I leaves this folder off sys.path; put it back, and only it.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench import Client  # noqa: E402

PROBLEMS = {
    "intervals": ("merge_intervals(items: list[tuple[int, int]]) -> list[tuple[int, int]]: merge overlapping or touching closed integer intervals ((1,2) and (3,4) touch), sorted.",
                  "assert merge_intervals([])==[]\nassert merge_intervals([(5,6),(1,2),(3,4)])==[(1,6)]\nassert merge_intervals([(1,10),(2,3),(12,15)])==[(1,10),(12,15)]"),
    "lru": ("class LRU with __init__(self, capacity), get(key) -> value or None, put(key, value); least recently used entry is evicted; get counts as use; capacity 0 stores nothing.",
            "c=LRU(2);c.put(1,1);c.put(2,2);assert c.get(1)==1;c.put(3,3);assert c.get(2) is None and c.get(3)==3\nc.put(1,9);c.put(4,4);assert c.get(3) is None and c.get(1)==9\nz=LRU(0);z.put(1,1);assert z.get(1) is None"),
    "topo": ("topo_sort(graph: dict[str, list[str]]) -> list[str]: graph maps a node to the nodes it depends on; dependencies come first; among ready nodes pick the alphabetically smallest; raise ValueError on a cycle; nodes seen only as dependencies count too.",
             "assert topo_sort({'b':['a'],'c':['b'],'a':[]})==['a','b','c']\nassert topo_sort({'x':['m','d']})==['d','m','x']\ntry:\n  topo_sort({'a':['b'],'b':['a']});assert False\nexcept ValueError: pass"),
    "csv": ("parse_csv_line(line: str) -> list[str]: RFC 4180 rules for one line, without the csv module: quoted fields, doubled quotes, commas inside quotes, empty fields.",
            "assert parse_csv_line('a,b,c')==['a','b','c']\nassert parse_csv_line('\"a,1\",\"say \"\"hi\"\"\",')==['a,1','say \"hi\"','']\nassert parse_csv_line('')==['']"),
    "calc": ("evaluate(expr: str) -> float: + - * / with precedence, parentheses, unary minus, decimals and spaces; no eval or ast; raise ValueError on bad input.",
             "assert evaluate('2+3*4')==14\nassert evaluate('-(2+3)*2')==-10\nassert abs(evaluate('1.5 * (4 - 2) / 3')-1)<1e-9\nassert evaluate('2--3')==5\nfor b in ('2+','(1','1 2',''):\n  try:\n    evaluate(b)\n  except ValueError: continue\n  assert False,b"),
    "diff": ("edit_distance(a: str, b: str) -> int: Damerau-Levenshtein distance, optimal string alignment (adjacent swap costs 1).",
             "assert edit_distance('ab','ba')==1\nassert edit_distance('kitten','sitting')==3\nassert edit_distance('','abc')==3\nassert edit_distance('ca','abc')==3"),
    "duration": ("parse_duration(text: str) -> int: seconds in strings like '1h30m', '45s', '2d 4h', '90m'; each unit at most once, in the order d h m s; ValueError otherwise, also for the empty string.",
                 "assert parse_duration('1h30m')==5400\nassert parse_duration('2d 4h')==187200\nassert parse_duration('45s')==45\nfor b in ('','5','1m1h','1h1h','h','-1h'):\n  try:\n    parse_duration(b)\n  except ValueError: continue\n  assert False,b"),
    "window": ("max_windows(xs: list[int], k: int) -> list[int]: the maximum of every window of length k, in O(n); ValueError when k < 1; [] when k > len(xs).",
               "assert max_windows([1,3,-1,-3,5,3,6,7],3)==[3,3,5,5,6,7]\nassert max_windows([1],2)==[]\nassert max_windows([4,4],1)==[4,4]\ntry:\n  max_windows([1],0);assert False\nexcept ValueError: pass"),
    "paths": ("normalize(path: str) -> str: simplify a POSIX path: '.', '..', repeated slashes; '..' above root is dropped for absolute paths and kept for relative ones; empty result is '.'.",
              "assert normalize('/a/./b/../../c//')=='/c'\nassert normalize('/../x')=='/x'\nassert normalize('../a/../../b')=='../../b'\nassert normalize('a/..')=='.'\nassert normalize('/')=='/'"),
    "retry": ("retry(times: int, exceptions: tuple = (Exception,)) decorator factory: call again on the listed exceptions, up to `times` calls in all, then re-raise the last one; keep the wrapped function's name; ValueError when times < 1.",
              "n=[0]\n@retry(3,(KeyError,))\ndef f():\n  n[0]+=1\n  if n[0]<3: raise KeyError('x')\n  return 'ok'\nassert f()=='ok' and n[0]==3 and f.__name__=='f'\nm=[0]\n@retry(2,(KeyError,))\ndef g():\n  m[0]+=1\n  raise TypeError\ntry:\n  g();assert False\nexcept TypeError: assert m[0]==1\ntry:\n  retry(0);assert False\nexcept ValueError: pass"),
}


def code_of(text: str) -> str:
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", text, re.S)
    return max(blocks, key=len) if blocks else text


def check(code: str, tests: str) -> str | None:
    """None when the tests pass, else the last line of the failure."""
    with tempfile.TemporaryDirectory(prefix="local-agent-eval-") as d:
        path = os.path.join(d, "answer.py")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(code + "\n\n" + tests + "\nprint('PASSED-ALL')\n")
        env = {k: os.environ[k] for k in ("SYSTEMROOT", "PATH") if k in os.environ}
        try:
            r = subprocess.run([sys.executable, "-I", path], cwd=d, env=env, capture_output=True, text=True, timeout=10)
        except subprocess.TimeoutExpired:
            return "timed out"
        if r.returncode == 0 and "PASSED-ALL" in r.stdout:
            return None
        return (r.stderr.strip().splitlines() or ["no output"])[-1][:160]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:8088")
    ap.add_argument("--key-file")
    ap.add_argument("--model", default="qwen4-35b-a3b")
    ap.add_argument("--effort", default="off", choices=["off", "low", "high"])
    ap.add_argument("--only")
    ap.add_argument("--max-tokens", type=int, default=6000)
    a = ap.parse_args()
    c = Client(a.url, open(a.key_file, encoding="utf-8").read().strip() if a.key_file else None, a.model)
    names = a.only.split(",") if a.only else list(PROBLEMS)
    passed, tokens, t0 = 0, 0, time.time()
    for name in names:
        spec, tests = PROBLEMS[name]
        kw = {"enable_thinking": False} if a.effort == "off" else {"reasoning_effort": a.effort}
        t = time.time()
        r = c.post({"model": a.model, "temperature": 0, "max_tokens": a.max_tokens, "chat_template_kwargs": kw,
                    "messages": [{"role": "user", "content": f"Write this in Python 3.12, standard library only. Reply with one code block and nothing else.\n\n{spec}"}]})
        n = (r.get("usage") or {}).get("completion_tokens", 0)
        why = check(code_of(r["choices"][0]["message"].get("content") or ""), tests)
        passed, tokens = passed + (why is None), tokens + n
        print(f"{'pass' if why is None else 'FAIL'}  {name:<10} {n:>5} tokens {time.time() - t:5.1f} s  {why or ''}", flush=True)
    print(json.dumps({"effort": a.effort, "passed": passed, "of": len(names), "tokens": tokens, "seconds": round(time.time() - t0)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
