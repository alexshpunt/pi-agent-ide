"""Request and reply framing shared by the POSIX and Windows file-operation workers."""
import base64
import errno
import hashlib
import json
import struct
import sys

MAX_BYTES = 32 * 1024 * 1024
STREAM_CHUNK = 1024 * 1024


class OperationError(Exception):
    def __init__(self, code):
        self.code = code


def encoded(data):
    return base64.b64encode(data).decode("ascii")


def stream(platform, request, output, started):
    """Send a byte window of a regular file, then return the SHA-256 of the sent bytes.

    An optional `revision` must match the opened file. `offset` counts from the end when
    negative and clamps to the file; `limit` caps the window, which otherwise runs to the end.
    After a header line with the file size, revision and the window's offset and length, bytes
    follow as chunks that each start with a 4-byte big-endian length. A zero length ends them,
    also after a failure, and the usual reply line follows. `started` runs once the header is
    sent. The file must keep its revision until the last byte is sent.
    """
    with platform.stream_source(request["path"]) as (size, revision, read, seek, current):
        expected = request.get("revision")
        if expected is not None and revision != expected:
            raise OperationError("CONFLICT")
        offset = request.get("offset", 0)
        limit = request.get("limit")
        start = min(size, max(0, size + offset if offset < 0 else offset))
        length = size - start if limit is None else min(limit, size - start)
        seek(start)
        header = {"size": size, "revision": revision, "offset": start, "length": length}
        output.write(json.dumps(header).encode("ascii") + b"\n")
        started()
        digest = hashlib.sha256()
        remaining = length
        while remaining:
            chunk = read(min(STREAM_CHUNK, remaining))
            if not chunk:
                raise OperationError("CONFLICT")
            output.write(struct.pack(">I", len(chunk)) + chunk)
            digest.update(chunk)
            remaining -= len(chunk)
        if current() != revision:
            raise OperationError("CONFLICT")
    return {"sha256": digest.hexdigest()}


def read_range(platform, request):
    """Return a small byte window on the pooled channel with stream revision semantics."""
    offset = request.get("offset")
    limit = request.get("limit")
    if type(offset) is not int or type(limit) is not int or limit < 0:
        raise OperationError("INVALID_REQUEST")
    with platform.stream_source(request["path"]) as (size, revision, read, seek, current):
        start = min(size, max(0, size + offset if offset < 0 else offset))
        length = min(limit, size - start)
        if length > 65536:
            if current() != revision:
                raise OperationError("CONFLICT")
            return {"tooLarge": True, "offset": start, "totalBytes": size, "revision": revision}
        seek(start)
        chunks = []
        remaining = length
        while remaining:
            chunk = read(remaining)
            if not chunk:
                raise OperationError("CONFLICT")
            chunks.append(chunk)
            remaining -= len(chunk)
        if current() != revision:
            raise OperationError("CONFLICT")
        return {"bytes": encoded(b"".join(chunks)), "offset": start,
                "totalBytes": size, "revision": revision}


def head_of(stream_source, path, limit):
    """The first bytes of a regular file, so the controller can tell its type without reading it.

    A file that cannot be opened has no head: the read that follows reports why.
    """
    try:
        with stream_source(path) as (_size, _revision, read, _seek, _current):
            return {"head": encoded(read(min(limit, 65536)))}
    except (OSError, OperationError):
        return {}


def run_session(platform):
    """Serve sequential bounded requests until stdin closes; streaming uses a separate worker."""
    while True:
        platform.effect = "not-applied"
        getattr(platform, "prepare_request", lambda: None)()
        try:
            request = sys.stdin.buffer.readline(MAX_BYTES * 2)
        except OperationError:
            return
        if not request or not request.endswith(b"\n"):
            return
        run(platform, request, operations=SESSION_OPERATIONS)


# Streaming has a binary response and cannot share this newline-framed session.
SESSION_OPERATIONS = frozenset((
    "stat", "lstat", "temporary-environment", "object-snapshot", "mkdir-object",
    "symlink-object", "chmod-object", "move-object", "journal", "journal-release",
    "read", "read-range", "list", "write", "copy", "restore", "move", "realpath", "git-query",
    "delete-object", "unlink", "remove", "formatter-config-paths", "formatter-executables",
    "formatter-evidence",
))


def run(platform, request_bytes=None, operations=None):
    """Perform one request read from stdin; `platform.effect` reports partial effects."""
    output = sys.stdout.buffer
    streaming = False

    def started():
        nonlocal streaming
        streaming = True

    try:
        try:
            request = json.loads(sys.stdin.buffer.read(MAX_BYTES * 2) if request_bytes is None else request_bytes)
            operation = request.get("operation")
            if operations is not None and operation not in operations:
                raise OperationError("INVALID_REQUEST")
            if operation == "stream":
                data = stream(platform, request, output, started)
            elif operation == "read-range":
                data = read_range(platform, request)
            elif operation in ("formatter-config-paths", "formatter-executables", "formatter-evidence"):
                from ssh_formatter_discovery import (  # pyright: ignore[reportImplicitRelativeImport]
                    check_project, config_paths, executable_availability, recipe_evidence,
                )
                project = request["path"]
                if hasattr(platform, "native"):
                    project = platform.native(project)
                check_project(project)
                if operation == "formatter-config-paths":
                    data = config_paths(project)
                elif operation == "formatter-executables":
                    data = executable_availability(project, request["candidates"], request["prefixes"])
                else:
                    data = recipe_evidence(project, request["evidence"], MAX_BYTES)
            else:
                data = platform.perform(request)
            reply = {"ok": True, "data": data}
        except OperationError as error:
            reply = {"ok": False, "code": error.code, "effect": platform.effect}
        except OSError as error:
            # A platform can name failures that errno cannot, such as a file open elsewhere.
            classify = getattr(platform, "error_code", None)
            code = (classify and classify(error)) or errno.errorcode.get(error.errno, "REMOTE_OPERATION_FAILED")
            reply = {"ok": False, "code": code, "effect": platform.effect}
        except Exception:
            reply = {"ok": False, "code": "REMOTE_OPERATION_FAILED", "effect": platform.effect}
    finally:
        # A stop can land in a finally block and skip its cleanup; the platform then removes what
        # that block left. The stop's interruption can land here too, as cleanup begins.
        try:
            getattr(platform, "ignore_stops", lambda: None)()
        except OperationError:
            pass
        finally:
            getattr(platform, "release_owned", lambda: None)()
    if streaming:
        output.write(struct.pack(">I", 0))
    output.write(json.dumps(reply, ensure_ascii=True).encode("ascii") + b"\n")
    output.flush()
