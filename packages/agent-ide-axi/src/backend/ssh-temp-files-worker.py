"""Write named texts from a JSON object on stdin to a new private directory and print its path."""
import json
import os
import sys
import tempfile
import uuid

files = json.loads(sys.stdin.buffer.read().decode("utf-8"))
if sys.platform == "win32":
    # The temporary directory of a user is private. mkdtemp would remove the rights that it gives,
    # and a command without administrator rights could not read what an administrator wrote.
    directory = os.path.join(tempfile.gettempdir(), f"pi-stdin-{uuid.uuid4().hex}")
    os.mkdir(directory)
else:
    directory = tempfile.mkdtemp(prefix="pi-stdin-")
for name, text in files.items():
    with open(os.path.join(directory, name), "wb") as file:
        file.write(text.encode("utf-8", "replace"))
sys.stdout.buffer.write(directory.encode("utf-8"))
