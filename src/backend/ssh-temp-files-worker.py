"""Write named texts from a JSON object on stdin to a new private directory and print its path."""
import json
import os
import sys
import tempfile

files = json.loads(sys.stdin.buffer.read().decode("utf-8"))
directory = tempfile.mkdtemp(prefix="pi-stdin-")
for name, text in files.items():
    with open(os.path.join(directory, name), "wb") as file:
        file.write(text.encode("utf-8", "replace"))
sys.stdout.buffer.write(directory.encode("utf-8"))
