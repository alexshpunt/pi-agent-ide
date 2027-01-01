"""POSIX file operations: inode snapshots, flock serialization and atomic replacement."""
import base64
from contextlib import contextmanager, ExitStack
import fcntl
import hashlib
import json
import os
import signal
import stat
import tempfile
import time

from ssh_worker_common import MAX_BYTES, OperationError, encoded, head_of

effect = "not-applied"
LOCK_TIMEOUT_SECONDS = 5


def regular(path, follow=True):
    info = os.stat(path) if follow else os.lstat(path)
    if not stat.S_ISREG(info.st_mode):
        raise OperationError("INVALID_FILE_TYPE")
    return info


def fingerprint(path, data, info):
    identity = (os.path.realpath(path), info.st_dev, info.st_ino, info.st_mode,
                info.st_uid, info.st_gid, info.st_size, info.st_mtime_ns,
                info.st_ctime_ns)
    return hashlib.sha256(json.dumps(identity).encode("utf8") + b"\0" + data).hexdigest()


@contextmanager
def stream_source(path):
    """Open a regular file to stream: size, revision, reader, seek and a current-revision check."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OperationError("INVALID_FILE_TYPE")
        with os.fdopen(fd, "rb", closefd=False) as source:
            yield (info.st_size, fingerprint(path, b"", info), source.read, source.seek,
                   lambda: fingerprint(path, b"", os.fstat(fd)))
    finally:
        os.close(fd)


def read_snapshot(path):
    # O_NONBLOCK prevents a raced FIFO from turning a file read into a hang.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OperationError("INVALID_FILE_TYPE")
        with os.fdopen(fd, "rb", closefd=False) as source:
            data = source.read(MAX_BYTES + 1)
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


STOP_SIGNALS = (signal.SIGHUP, signal.SIGTERM, signal.SIGINT)
# Temporary files and directories this request created and has not yet removed or handed over.
owned = {}


def interrupted(signum, _frame):
    # Only the first stop interrupts, so a later one cannot cut the cleanup it starts short.
    ignore_stops()
    raise OperationError("CANCELLED")


def prepare_request():
    # The preceding request ignored stops while releasing owned temporary files.
    for handled_signal in STOP_SIGNALS:
        signal.signal(handled_signal, interrupted)


for handled_signal in STOP_SIGNALS:
    signal.signal(handled_signal, interrupted)


@contextmanager
def held_stops():
    """Defer stop signals, so creating or removing a temporary and recording it happen together."""
    try:
        signal.pthread_sigmask(signal.SIG_BLOCK, STOP_SIGNALS)
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_UNBLOCK, STOP_SIGNALS)


def own(path, kind):
    owned[path] = kind
    return path


def release(path):
    """Remove an owned temporary file or flat directory and stop owning it."""
    with held_stops():
        if owned.get(path) == "directory":
            for name in os.listdir(path):
                os.unlink(os.path.join(path, name))
            os.rmdir(path)
        else:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
        owned.pop(path, None)


def ignore_stops():
    for ignored in STOP_SIGNALS:
        signal.signal(ignored, signal.SIG_IGN)


def release_owned():
    """Remove what a stop kept a finally block from removing; the request is over by now."""
    for path in list(owned):
        try:
            release(path)
        except OSError:
            pass


def acquire_lock(fd):
    """Bound contention on cooperating workers without interrupting an active write."""
    deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise OperationError("LOCK_TIMEOUT")
            time.sleep(min(0.025, remaining))


@contextmanager
def locked_directory(parent):
    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        acquire_lock(fd)
        yield
    finally:
        os.close(fd)

def check_copy_destination(destination, source_info, expected):
    """Check the entry itself; never follow a destination symlink or overwrite an alias."""
    try:
        target_info = regular(destination, follow=False)
    except FileNotFoundError:
        if expected is not None:
            raise OperationError("CONFLICT")
        return
    if (source_info.st_dev, source_info.st_ino) == (target_info.st_dev, target_info.st_ino):
        raise OperationError("SAME_FILE")
    if expected is None or fingerprint(destination, b"", target_info) != expected:
        raise OperationError("CONFLICT")
def perform(request):
    global effect
    operation = request["operation"]
    path = request.get("path")
    if operation == "realpath":
        return os.path.realpath(path, strict=True)
    if operation == "lstat":
        info = os.lstat(path)
        kind = ("symlink" if stat.S_ISLNK(info.st_mode) else
                "directory" if stat.S_ISDIR(info.st_mode) else
                "file" if stat.S_ISREG(info.st_mode) else "other")
        return {"kind": kind, "size": info.st_size, "mode": stat.S_IMODE(info.st_mode),
                "links": info.st_nlink,
                "identity": {"device": str(info.st_dev), "inode": str(info.st_ino)},
                "revision": fingerprint(path, b"", info)}
    if operation == "stat":
        info = os.stat(path)
        kind = "directory" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "other"
        reply = {"kind": kind, "size": info.st_size, "mode": stat.S_IMODE(info.st_mode)}
        if kind == "file" and "headBytes" in request:
            reply.update(head_of(stream_source, path, request["headBytes"]))
        return reply
    if operation == "read":
        data, snapshot = read_snapshot(path)
        return {"bytes": encoded(data), "version": snapshot}
    if operation == "list":
        with os.scandir(path) as entries:
            return [{"name": item.name, "kind": "symlink" if item.is_symlink() else "directory" if item.is_dir() else "file" if item.is_file() else "other"} for item in sorted(entries, key=lambda item: item.name)]
    if operation == "write":
        destination = os.path.realpath(path)
        parent = os.path.dirname(destination)
        os.makedirs(parent, exist_ok=True)
        data = base64.b64decode(request["bytes"], validate=True)
        if len(data) > MAX_BYTES:
            raise OperationError("CONTENT_LIMIT")
        with locked_directory(parent):
            existing_fd = None
            temporary = None
            try:
                try:
                    # Retain a locked inode too: linked names may live in different directories.
                    existing_fd = os.open(destination, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    info = os.fstat(existing_fd)
                    if not stat.S_ISREG(info.st_mode):
                        raise OperationError("INVALID_FILE_TYPE")
                    acquire_lock(existing_fd)
                    info = os.fstat(existing_fd)
                    if info.st_nlink > 1:
                        # Replacing this inode would disconnect other linked names. This write
                        # is in-place, not atomic; interruption can leave an unknown partial effect.
                        check_version(path, request)
                        effect = "unknown"
                        with os.fdopen(existing_fd, "wb", closefd=False) as target:
                            target.write(data)
                            target.flush()
                            os.ftruncate(existing_fd, len(data))
                            os.fsync(existing_fd)
                        effect = "applied"
                        return fingerprint(path, data, os.fstat(existing_fd))
                    mode = stat.S_IMODE(info.st_mode)
                    owner = (info.st_uid, info.st_gid)
                    attributes = {name: os.getxattr(existing_fd, name) for name in os.listxattr(existing_fd)}
                except FileNotFoundError:
                    mode = 0o666 & ~current_umask()
                    owner = None
                    attributes = {}
                with held_stops():
                    fd, temporary = tempfile.mkstemp(prefix=".pi-ide-", dir=parent)
                    own(temporary, "file")
                with os.fdopen(fd, "wb") as target:
                    target.write(data)
                    target.flush()
                    if owner is not None:
                        os.fchown(target.fileno(), *owner)
                    os.fchmod(target.fileno(), mode)
                    # Preserve ACLs and other extended metadata before replacing the source.
                    # If an attribute cannot be preserved, fail without replacing the original.
                    for name, value in attributes.items():
                        os.setxattr(target.fileno(), name, value)
                    os.fsync(target.fileno())
                check_version(path, request)
                effect = "unknown"
                with held_stops():
                    os.replace(temporary, destination)
                    owned.pop(temporary)
                temporary = None
                effect = "applied"
                return fingerprint(path, data, os.stat(destination))
            finally:
                if existing_fd is not None:
                    os.close(existing_fd)
                if temporary is not None:
                    release(temporary)
    if operation == "copy":
        # Refuse known conflicts before creating any missing parent directory.
        source_info = regular(path, follow=False)
        if fingerprint(path, b"", source_info) != request["sourceRevision"]:
            raise OperationError("CONFLICT")
        check_copy_destination(request["destination"], source_info, request["targetRevision"])
        os.makedirs(os.path.dirname(request["destination"]), exist_ok=True)
        destination = request["destination"]
        parents = sorted({os.path.realpath(os.path.dirname(name)) for name in (path, destination)})
        with ExitStack() as locks:
            for parent in parents:
                locks.enter_context(locked_directory(parent))
            source_info = regular(path, follow=False)
            if fingerprint(path, b"", source_info) != request["sourceRevision"]:
                raise OperationError("CONFLICT")
            check_copy_destination(destination, source_info, request["targetRevision"])
            source_fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            temporary = None
            try:
                opened_info = os.fstat(source_fd)
                if fingerprint(path, b"", opened_info) != request["sourceRevision"]:
                    raise OperationError("CONFLICT")
                attributes = {name: os.getxattr(source_fd, name) for name in os.listxattr(source_fd)}
                with held_stops():
                    target_fd, temporary = tempfile.mkstemp(prefix=".pi-ide-", dir=os.path.dirname(destination))
                    own(temporary, "file")
                with os.fdopen(target_fd, "wb") as target:
                    while True:
                        chunk = os.read(source_fd, 1024 * 1024)
                        if not chunk:
                            break
                        target.write(chunk)
                    target.flush()
                    os.fchmod(target.fileno(), stat.S_IMODE(opened_info.st_mode))
                    for name, value in attributes.items():
                        os.setxattr(target.fileno(), name, value)
                    os.utime(target.fileno(), ns=(opened_info.st_atime_ns, opened_info.st_mtime_ns))
                    os.fsync(target.fileno())
                if (fingerprint(path, b"", os.fstat(source_fd)) != request["sourceRevision"] or
                        fingerprint(path, b"", regular(path, follow=False)) != request["sourceRevision"]):
                    raise OperationError("CONFLICT")
                check_copy_destination(destination, opened_info, request["targetRevision"])
                effect = "unknown"
                with held_stops():
                    os.replace(temporary, destination)
                    owned.pop(temporary)
                temporary = None
                effect = "applied"
                return None
            finally:
                os.close(source_fd)
                if temporary is not None:
                    release(temporary)
    raise OperationError("UNSUPPORTED_OPERATION")


def current_umask():
    mask = os.umask(0)
    os.umask(mask)
    return mask
