"""Where capture and processing find the spool when nobody passes --spool, and
the PA settings capture reads (`setting`).

The same default as the worker's (src/platform: `defaults.dataDir`): under
%LOCALAPPDATA% on Windows, under $XDG_DATA_HOME (~/.local/share) elsewhere.
The Linux units pass PA_AUDIO_DIR; the Windows tasks pass nothing, so there
`setting` finds it in .env the way the worker does.
"""
from __future__ import annotations

import os
import sys


TOOL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV_FILES = [os.path.join(TOOL_DIR, ".env"), os.path.join(os.path.dirname(TOOL_DIR), ".env")]


def env_files(files: list[str] | None = None) -> dict[str, str]:
    """KEY=value lines of personal-assistant/.env, then the repo's .env (the first file
    wins), parsed the way src/config.ts parses them."""
    out: dict[str, str] = {}
    for path in reversed(ENV_FILES if files is None else files):
        try:
            with open(path, encoding="utf8") as f:
                lines = f.read().splitlines()
        except OSError:
            continue
        for raw in lines:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = (part.strip() for part in line.split("=", 1))
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            if key:
                out[key] = value
    return out


_files: dict[str, str] | None = None


def setting(name: str, default: str | None = None, environ=None, files: list[str] | None = None) -> str | None:
    """A PA setting as the worker resolves it (src/config.ts): the environment, then
    personal-assistant/.env, then the repo's .env; empty counts as unset."""
    global _files
    environ = os.environ if environ is None else environ
    if environ.get(name):
        return environ[name]
    if files is not None:
        found = env_files(files)
    else:
        if _files is None:
            _files = env_files()
        found = _files
    return found.get(name) or default


def data_dir() -> str:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    elif sys.platform == "darwin":
        base = os.path.join(os.path.expanduser("~"), "Library", "Application Support")
    else:
        base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "personal-assistant")


def default_spool() -> str:
    return os.path.join(data_dir(), "audio")
