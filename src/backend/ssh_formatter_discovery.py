"""Read-only formatter discovery in a long-lived file worker.

Every path is anchored to the requested project, not the worker's neutral cwd.
"""
import errno
import os
import shutil
import stat
from typing import Dict, List, TypedDict


class EvidenceRequest(TypedDict):
    files: List[str]
    markers: List[str]
    listNames: bool


def check_project(project: str) -> None:
    if not stat.S_ISDIR(os.stat(project).st_mode):
        raise NotADirectoryError(errno.ENOTDIR, "Not a directory", project)


def config_paths(project: str) -> Dict[str, str]:
    agent = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    return {
        "home": os.path.expanduser("~"),
        "agent": os.path.abspath(os.path.join(project, agent)) if agent else "",
    }


def executable_availability(project: str, candidates: List[Dict[str, str]], prefixes: List[str]) -> List[bool]:
    def available(candidate: Dict[str, str]) -> bool:
        command = candidate["command"]
        if not command:
            return False
        environment = dict(os.environ)
        if "path" in candidate:
            environment["PATH"] = candidate["path"]
        if "pathExt" in candidate:
            environment["PATHEXT"] = candidate["pathExt"]
        environment["PATH"] = os.pathsep.join(prefixes + [environment.get("PATH", os.defpath)])
        if os.name == "nt":
            from ssh_windows_commands import find_executable  # pyright: ignore[reportImplicitRelativeImport]
            return find_executable(command, project, environment) is not None
        # shutil.which resolves a relative PATH or command against the process cwd. Anchor
        # those entries explicitly instead of changing the shared worker's directory.
        if os.path.dirname(command) and not os.path.isabs(command):
            command = os.path.join(project, command)
        search_path = os.pathsep.join(
            entry if os.path.isabs(entry) else os.path.join(project, entry or ".")
            for entry in environment["PATH"].split(os.pathsep)
        )
        return shutil.which(command, path=search_path) is not None

    return [available(candidate) for candidate in candidates]


def recipe_evidence(project: str, request: EvidenceRequest, max_bytes: int) -> Dict[str, object]:
    content: Dict[str, object] = {}
    for name in request["files"]:
        try:
            with open(os.path.join(project, name), "rb") as source:
                data = source.read(max_bytes + 1)
            if len(data) > max_bytes:
                return {"error": "CONTENT_LIMIT"}
            content[name] = data.decode("utf8", errors="replace")
        except FileNotFoundError:
            content[name] = None
    markers = {}
    for name in request["markers"]:
        try:
            os.stat(os.path.join(project, name))
            markers[name] = True
        except FileNotFoundError:
            markers[name] = False
    names = os.listdir(project) if request["listNames"] else []
    return {"content": content, "markers": markers, "names": names}
