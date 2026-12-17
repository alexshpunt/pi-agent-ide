#!/usr/bin/python3
"""Run the real short-operation worker, then discard one owned write acknowledgement."""
import base64
import json
import os
import subprocess
import sys
import threading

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


def fixture_session(platform):
    import io
    common = sys.modules["ssh_worker_common"]

    while True:
        platform.effect = "not-applied"
        getattr(platform, "prepare_request", lambda: None)()
        payload = sys.stdin.buffer.readline(common.MAX_BYTES * 2)
        if not payload or not payload.endswith(b"\n"):
            return
        request = json.loads(payload)
        owned = (request.get("operation") == "write" and
                 request.get("path", "").endswith("/drop-owned.txt") and
                 request.get("bytes") == base64.b64encode(b"after\n").decode("ascii"))
        if not owned:
            common.run(platform, payload, operations=common.SESSION_OPERATIONS)
            continue
        original = sys.stdout
        captured = io.BytesIO()
        sys.stdout = io.TextIOWrapper(captured, encoding="utf-8", write_through=True)
        try:
            common.run(platform, payload, operations=common.SESSION_OPERATIONS)
            reply = captured.getvalue()
        finally:
            sys.stdout.detach()
            sys.stdout = original
        if json.loads(reply).get("ok"):
            os._exit(127)
        original.buffer.write(reply)
        original.buffer.flush()


if sys.argv[1:3] == ["-u", "-c"] and sys.argv[4:] == ["file-session"]:
    header = read_exact(10)
    program = read_exact(int(header))
    call = b"ssh_worker_common.run_session(ssh_worker_platform)"
    if call not in program:
        forward(header + program)
    sys.argv = ["-c", "file-session"]
    exec(compile(program.replace(call, b"fixture_session(ssh_worker_platform)"), "<pi-agent-ide>", "exec"))
    sys.exit(0)


# The channel starts IDE workers as `python3 -u -c LOADER` and sends the length-prefixed program
# on stdin first. Only the short-operation JSON worker is selected; services keep live stdin.
if sys.argv[1:3] != ["-u", "-c"] or len(sys.argv) != 4:
    os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv[1:]])
header = read_exact(10)
program = read_exact(int(header))
if b"ssh_worker_common.run(ssh_worker_platform)" not in program:
    forward(header + program)
request_bytes = sys.stdin.buffer.read()
payload = header + program + request_bytes
request = json.loads(request_bytes)
result = subprocess.run(["/usr/bin/python3", *sys.argv[1:]], input=payload, capture_output=True)
if (request.get("operation") == "write" and request.get("path", "").endswith("/drop-owned.txt")
        and request.get("bytes") == base64.b64encode(b"after\n").decode("ascii")
        and result.returncode == 0):
    sys.exit(127)
sys.stdout.buffer.write(result.stdout)
sys.stderr.buffer.write(result.stderr)
sys.exit(result.returncode)
