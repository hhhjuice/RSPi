"""Verify the published digest before a checkpoint is loaded."""

from functools import lru_cache
import hashlib
from .paths import PACKAGE

SUMS = {}
for line in (
    (PACKAGE / "weights/SHA256SUMS.txt").read_text(encoding="utf-8").splitlines()
):
    digest, name = line.split()
    SUMS[name] = digest


@lru_cache(maxsize=32)
def _digest(path, size, mtime_ns, ctime_ns):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def checked(path, name):
    help_text = f"{name} at {path}. See mcp/dora/weights/README.md"
    if not path.is_file():
        raise FileNotFoundError("Missing checkpoint " + help_text)
    stat = path.stat()
    if _digest(path, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns) != SUMS[name]:
        raise ValueError("SHA-256 mismatch for " + help_text)
    return path
