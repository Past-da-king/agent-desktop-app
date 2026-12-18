#!/usr/bin/env python3
"""Run from a systemd user timer. Runtime state belongs to this boot."""
import json
import socket
import subprocess
import sys
import time
from pathlib import Path


def check(state, now, active, healthy, restart, notify):
    if not active:
        if not state.get("restarted"):
            state.clear()
        return
    if healthy:
        if state.get("restarted"):
            notify()
        state.clear()
        return
    since = state.setdefault("since", now)
    if now - since >= 120:
        restart()
        state.update(since=now, restarted=True)


def main():
    directory = Path(sys.argv[1])
    path = directory / "incident.json"
    state = json.loads(path.read_text()) if path.exists() else {}
    systemctl = ["systemctl", "--user"]
    active = subprocess.run(
        [*systemctl, "is-active", "--quiet", "agent-node.service"], timeout=5
    ).returncode == 0
    healthy = active and subprocess.run(
        ["curl", "--insecure", "--fail", "--silent", "--max-time", "5",
         "--output", "/dev/null", "https://127.0.0.1:7787/v1/health"], timeout=7
    ).returncode == 0

    def restart():
        print("agent-node health failed for 120 seconds; restarting", flush=True)
        subprocess.run(
            [*systemctl, "restart", "--no-block", "agent-node.service"], check=True, timeout=5
        )

    def notify():
        # Consume the incident before dispatch so a lost response cannot repeat a phone alert.
        path.unlink(missing_ok=True)
        request = json.dumps({"channel": "agent:node.watchdogNotice", "args": [sys.argv[2]]})
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(75)
            conn.connect(str(Path.home() / ".local/share/agent-node/control.sock"))
            conn.sendall((request + "\n").encode())
            reply = json.loads(conn.makefile().readline())
        if not reply["ok"]:
            raise RuntimeError(reply["error"])

    check(state, time.monotonic(), active, healthy, restart, notify)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(state))
    temporary.replace(path)


if __name__ == "__main__":
    main()
