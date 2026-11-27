#!/usr/bin/env python3
"""Report which of the given pids are alive and confined by ANY Seatbelt sandbox.

sandbox_check(pid, NULL, SANDBOX_FILTER_NONE) returns 1 for sandboxed processes
(verified on macOS 26.6.2). Dead pids also return 1, so liveness is checked
first. A per-profile path filter would identify a specific worker, but that
variadic call cannot be made correctly through ctypes on arm64, so callers combine this with process-tree tracking and repo/worker-dir
file usage.

Usage: sbcheck.py pid [pid ...]   ->  JSON {"sandboxed": [pids], "alive": [pids]}
"""
import ctypes
import json
import os
import sys

lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
fn = lib.sandbox_check
fn.restype = ctypes.c_int


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def main() -> None:
    live = [p for p in (int(a) for a in sys.argv[1:]) if alive(p)]
    sandboxed = [p for p in live if fn(ctypes.c_int(p), None, ctypes.c_int(0)) == 1]
    print(json.dumps({"alive": live, "sandboxed": sandboxed}))


if __name__ == "__main__":
    main()
