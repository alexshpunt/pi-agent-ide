"""Windows file operations. Paths arrive as `/C:/...` and leave in the same form.

Identity is the NTFS file index and volume serial. Writers are serialized with named mutexes,
files are replaced with ReplaceFileW, and links and junctions are handled as links, never
followed.
"""
import base64
from contextlib import ExitStack, contextmanager
import os
import stat
import tempfile

import ssh_windows_files as win
from ssh_windows_files import (Failure, attributes, error_code, fingerprint, kind_of, native,
                               posix_mode, wire)
from ssh_worker_common import MAX_BYTES, OperationError, encoded, head_of

effect = "not-applied"
CHUNK = 1024 * 1024


def regular(path, follow=True):
    info = os.stat(path) if follow else os.lstat(path)
    if kind_of(info) != "file":
        raise OperationError("INVALID_FILE_TYPE")
    return info


def read_open(source, count):
    """Read from an open file. Access was granted at open, so a refusal here is a locked range."""
    try:
        return source.read(count)
    except PermissionError:
        raise OperationError("FILE_IN_USE")


@contextmanager
def stream_source(path):
    """Open a regular file to stream: size, revision, reader, seek and a current-revision check."""
    try:
        path = native(path)
    except Failure as failure:
        raise OperationError(failure.code)
    fd = os.open(path, os.O_RDONLY | os.O_BINARY)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OperationError("INVALID_FILE_TYPE")
        with os.fdopen(fd, "rb", closefd=False) as source:
            yield (info.st_size, fingerprint(path, b"", info), lambda count: read_open(source, count),
                   source.seek, lambda: fingerprint(path, b"", os.fstat(fd)))
    finally:
        os.close(fd)


def read_snapshot(path):
    fd = os.open(path, os.O_RDONLY | os.O_BINARY)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OperationError("INVALID_FILE_TYPE")
        with os.fdopen(fd, "rb", closefd=False) as source:
            data = read_open(source, MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise OperationError("CONTENT_LIMIT")
        initial = fingerprint(path, data, info)
        if initial != fingerprint(path, data, os.fstat(fd)):
            raise OperationError("CONFLICT")
        return data, initial
    finally:
        os.close(fd)


def version(path):
    try:
        return read_snapshot(path)[1]
    except FileNotFoundError:
        return None


def check_version(path, request):
    if "expected" in request and version(path) != request["expected"]:
        raise OperationError("CONFLICT")


def publishing(temporary, destination):
    global effect
    effect = "unknown"
    try:
        win.publish(temporary, destination)
    except Failure as failure:
        effect = failure.effect or "unknown"
        raise OperationError(failure.code)
    effect = "applied"


def check_copy_destination(destination, source_info, expected):
    """Check the entry itself; never follow a destination link or overwrite an alias."""
    try:
        target_info = os.lstat(destination)
    except FileNotFoundError:
        if expected is not None:
            raise OperationError("CONFLICT")
        return
    if kind_of(target_info) != "file":
        raise OperationError("INVALID_FILE_TYPE")
    if (source_info.st_dev, source_info.st_ino) == (target_info.st_dev, target_info.st_ino):
        raise OperationError("SAME_FILE")
    if expected is None or fingerprint(destination, b"", target_info) != expected:
        raise OperationError("CONFLICT")


def copy_stream(source, target):
    while True:
        chunk = source.read(CHUNK)
        if not chunk:
            break
        target.write(chunk)


def copy_file(request, path, destination):
    """Copy one regular file through a staged file beside the destination."""
    global effect
    source_info = regular(path, follow=False)
    if fingerprint(path, b"", source_info) != request["sourceRevision"]:
        raise OperationError("CONFLICT")
    check_copy_destination(destination, source_info, request["targetRevision"])
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    keys = {win.lock_key(os.path.dirname(name)) for name in (path, destination)}
    with win.locked(*keys):
        source_info = regular(path, follow=False)
        if fingerprint(path, b"", source_info) != request["sourceRevision"]:
            raise OperationError("CONFLICT")
        check_copy_destination(destination, source_info, request["targetRevision"])
        source_fd = os.open(path, os.O_RDONLY | os.O_BINARY)
        temporary = None
        try:
            opened = os.fstat(source_fd)
            if fingerprint(path, b"", opened) != request["sourceRevision"]:
                raise OperationError("CONFLICT")
            target_fd, temporary = tempfile.mkstemp(prefix=".pi-ide-", dir=os.path.dirname(destination))
            with os.fdopen(target_fd, "wb") as target, os.fdopen(source_fd, "rb", closefd=False) as source:
                copy_stream(source, target)
                target.flush()
                os.fsync(target.fileno())
            os.utime(temporary, ns=(opened.st_atime_ns, opened.st_mtime_ns))
            win.set_attributes(temporary, attributes(opened) & (win.COPIED_ATTRIBUTES | win.FILE_ATTRIBUTE_READONLY))
            if (fingerprint(path, b"", os.fstat(source_fd)) != request["sourceRevision"] or
                    fingerprint(path, b"", regular(path, follow=False)) != request["sourceRevision"]):
                raise OperationError("CONFLICT")
            check_copy_destination(destination, opened, request["targetRevision"])
            publishing(temporary, destination)
            temporary = None
            return None
        finally:
            os.close(source_fd)
            if temporary is not None:
                win.discard(temporary)


def write_file(path, request):
    global effect
    destination = os.path.realpath(path)
    parent = os.path.dirname(destination)
    os.makedirs(parent, exist_ok=True)
    data = base64.b64decode(request["bytes"], validate=True)
    if len(data) > MAX_BYTES:
        raise OperationError("CONTENT_LIMIT")
    with ExitStack() as locks:
        locks.enter_context(win.locked(win.lock_key(parent)))
        existing = None
        try:
            existing = os.stat(destination)
        except FileNotFoundError:
            pass
        if existing is not None:
            if kind_of(existing) != "file":
                raise OperationError("INVALID_FILE_TYPE")
            locks.enter_context(win.locked(win.identity_key(existing)))
            existing = regular(destination)
            if attributes(existing) & win.FILE_ATTRIBUTE_READONLY:
                raise OperationError("FILE_READ_ONLY")
            if existing.st_nlink > 1:
                # Replacing this file would disconnect its other names. The write is in place,
                # not atomic; interruption can leave an unknown partial effect.
                with open(destination, "r+b") as target:
                    check_version(path, request)
                    effect = "unknown"
                    target.write(data)
                    target.truncate(len(data))
                    target.flush()
                    os.fsync(target.fileno())
                effect = "applied"
                return fingerprint(path, data, os.stat(destination))
        fd, temporary = tempfile.mkstemp(prefix=".pi-ide-", dir=parent)
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(data)
                target.flush()
                os.fsync(target.fileno())
            check_version(path, request)
            publishing(temporary, destination)
            temporary = None
            return fingerprint(path, data, os.stat(destination))
        finally:
            if temporary is not None:
                win.discard(temporary)


def perform(request):
    global effect
    try:
        return operate(request)
    except Failure as failure:
        effect = failure.effect or effect
        raise OperationError(failure.code)


def operate(request):
    global effect
    operation = request["operation"]
    path = native(request["path"]) if isinstance(request.get("path"), str) else None
    if path is None:
        raise OperationError("INVALID_REQUEST")
    if operation == "realpath":
        return wire(os.path.realpath(path, strict=True))
    if operation == "lstat":
        info = os.lstat(path)
        return {"kind": kind_of(info), "size": info.st_size, "mode": posix_mode(info),
                "links": info.st_nlink,
                "identity": {"device": str(info.st_dev), "inode": str(info.st_ino)},
                "revision": fingerprint(path, b"", info)}
    if operation == "stat":
        info = os.stat(path)
        kind = "directory" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "other"
        reply = {"kind": kind, "size": info.st_size, "mode": posix_mode(info)}
        if kind == "file" and "headBytes" in request:
            reply.update(head_of(stream_source, request["path"], request["headBytes"]))
        return reply
    if operation == "read":
        data, snapshot = read_snapshot(path)
        return {"bytes": encoded(data), "version": snapshot}
    if operation == "list":
        with os.scandir(path) as entries:
            return [{"name": item.name, "kind": kind_of(item.stat(follow_symlinks=False))}
                    for item in sorted(entries, key=lambda item: item.name)]
    if operation == "write":
        return write_file(path, request)
    if operation == "copy":
        return copy_file(request, path, native(request["destination"]))
    raise OperationError("CAPABILITY_UNAVAILABLE")


