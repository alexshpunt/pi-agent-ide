#!/usr/bin/python3
"""Record only an owned write's real flock attempt; leave the native operation unchanged."""
import fcntl
import io
import json
import os
import pathlib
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
    common = sys.modules["ssh_worker_common"]
    import tempfile

    while True:
        platform.effect = "not-applied"
        getattr(platform, "prepare_request", lambda: None)()
        payload = sys.stdin.buffer.readline(common.MAX_BYTES * 2)
        if not payload or not payload.endswith(b"\n"):
            return
        request = json.loads(payload)
        owned = (request.get("path", "").endswith("/filesystem-owned.txt") and
                 (request.get("operation") == "journal" or
                  request.get("operation") == "write" and isinstance(request.get("expected"), str)))
        native_flock = fcntl.flock
        native_mkdtemp = tempfile.mkdtemp
        native_lock_timeout = platform.LOCK_TIMEOUT_SECONDS
        if owned:
            # Keep the worker blocked until the caller cancels or its own deadline expires.
            platform.LOCK_TIMEOUT_SECONDS = 30
            parent = pathlib.Path(request["path"]).parent
            ready = parent / "filesystem-owned-ready"

            def observe_flock(descriptor, operation):
                if (operation & fcntl.LOCK_EX and not ready.exists() and
                        pathlib.Path("/proc/self/fd", str(descriptor)).resolve() == parent):
                    pending = ready.with_suffix(".tmp")
                    pending.write_text(str(os.getpid()), encoding="utf-8")
                    pending.replace(ready)
                return native_flock(descriptor, operation)

            def observe_mkdtemp(*args, **kwargs):
                directory = native_mkdtemp(*args, **kwargs)
                if kwargs.get("prefix") == ".pi-ide-journal-":
                    (parent / "filesystem-owned-journal").write_text(directory, encoding="utf-8")
                return directory

            fcntl.flock = observe_flock
            if request.get("operation") == "journal":
                tempfile.mkdtemp = observe_mkdtemp
        try:
            common.run(platform, payload, operations=common.SESSION_OPERATIONS)
        finally:
            fcntl.flock = native_flock
            tempfile.mkdtemp = native_mkdtemp
            platform.LOCK_TIMEOUT_SECONDS = native_lock_timeout


# A pooled worker must stay in this process so its observed PID is the channel's native PID.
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
payload = sys.stdin.buffer.read()
request = json.loads(payload)
if (request.get("path", "").endswith("/filesystem-owned.txt") and
        (request.get("operation") == "journal" or
         request.get("operation") == "write" and isinstance(request.get("expected"), str))):
    owned_parent = pathlib.Path(request["path"]).parent
    ready_marker = owned_parent / "filesystem-owned-ready"
    native_flock = fcntl.flock

    def observe_flock(descriptor, operation):
        if (operation & fcntl.LOCK_EX and not ready_marker.exists() and
                pathlib.Path("/proc/self/fd", str(descriptor)).resolve() == owned_parent):
            # Publish the PID once, without exposing a partial marker during retries.
            pending_marker = ready_marker.with_suffix(".tmp")
            pending_marker.write_text(str(os.getpid()), encoding="utf-8")
            pending_marker.replace(ready_marker)
        return native_flock(descriptor, operation)

    fcntl.flock = observe_flock
    if request.get("operation") == "journal":
        import tempfile
        native_mkdtemp = tempfile.mkdtemp

        def observe_mkdtemp(*args, **kwargs):
            directory = native_mkdtemp(*args, **kwargs)
            if kwargs.get("prefix") == ".pi-ide-journal-":
                (owned_parent / "filesystem-owned-journal").write_text(directory, encoding="utf-8")
            return directory

        tempfile.mkdtemp = observe_mkdtemp

sys.stdin = io.TextIOWrapper(io.BytesIO(payload), encoding="utf-8")
exec(compile(program, "<pi-agent-ide>", "exec"))
