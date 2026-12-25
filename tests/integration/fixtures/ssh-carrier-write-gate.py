#!/usr/bin/python3
"""Gate only this fixture's chosen write before execution or after its real commit."""
import base64
import json
import os
import pathlib
import subprocess
import sys
import threading
import time

def read_exact(count):
    data = bytearray()
    while len(data) < count:
        chunk = os.read(0, count - len(data))
        if not chunk:
            break
        data.extend(chunk)
    return bytes(data)


def forward(prefix):
    """Run the real interpreter: replay the consumed program bytes, then stream live stdin."""
    child = subprocess.Popen(["/usr/bin/python3", *sys.argv[1:]], stdin=subprocess.PIPE)
    assert child.stdin is not None
    stdin = child.stdin

    def pump():
        try:
            stdin.write(prefix)
            stdin.flush()
            while chunk := os.read(0, 65536):
                stdin.write(chunk)
                stdin.flush()
            stdin.close()
        except (BrokenPipeError, ValueError):
            pass

    # The worker's own exit ends this wrapper, even while its caller keeps stdin open.
    threading.Thread(target=pump, daemon=True).start()
    os._exit(child.wait())


# The channel starts IDE workers as `python3 -u -c LOADER` and sends the length-prefixed program
# first. Only the persistent file-session worker is selected; other workers retain live stdin.
if sys.argv[1:3] != ["-u", "-c"] or sys.argv[4:] != ["file-session"]:
    os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv[1:]])
header = read_exact(10)
program = read_exact(int(header))
if b"ssh_worker_common.run_session(ssh_worker_platform)" not in program:
    forward(header + program)

child = subprocess.Popen(["/usr/bin/python3", *sys.argv[1:]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
assert child.stdin is not None and child.stdout is not None
try:
    child.stdin.write(header + program)
    child.stdin.flush()
    for request_bytes in sys.stdin.buffer:
        request = json.loads(request_bytes)
        owned = (request.get("operation") == "write"
                 and request.get("path", "").endswith("/carrier-owned.txt")
                 and request.get("bytes") == base64.b64encode(b"after caf\xc3\xa9\n").decode("ascii"))
        phase = os.environ["CARRIER_WRITE_PHASE"] if owned else None
        reply = b""
        if phase != "before":
            child.stdin.write(request_bytes)
            child.stdin.flush()
            reply = child.stdout.readline()
            if not reply:
                sys.exit(child.wait())
            if owned and not json.loads(reply).get("ok"):
                sys.stdout.buffer.write(reply)
                sys.stdout.buffer.flush()
                sys.exit(1)
        if owned:
            folder = pathlib.Path(request["path"]).parent
            (folder / "carrier-write-ready").write_text(json.dumps({"pid": os.getpid(), "worker_pid": child.pid, "phase": phase}), encoding="utf-8")
            deadline = time.monotonic() + 30
            while not (folder / "carrier-write-release").exists() and time.monotonic() < deadline:
                time.sleep(.02)
            if phase == "before":
                # Never deliver the intercepted mutation after its carrier is cut.
                sys.exit(1)
        sys.stdout.buffer.write(reply)
        sys.stdout.buffer.flush()
finally:
    child.stdin.close()
    child.wait()
