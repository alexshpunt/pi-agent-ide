"""One framed operation over SSH stdin/stdout. No persistent helper installation.

The host bundles this entry with `ssh_worker_common` and the target's platform module,
published as `ssh_worker_platform`.
"""
import sys

import ssh_worker_common
import ssh_worker_platform

if sys.argv[1:] == ["file-session"]:
    ssh_worker_common.run_session(ssh_worker_platform)
elif sys.argv[1:] == ["windows-delete"]:
    ssh_worker_platform.run_delete_session()
else:
    ssh_worker_common.run(ssh_worker_platform)
