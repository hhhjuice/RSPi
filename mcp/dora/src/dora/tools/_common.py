"""Output paths for a single DORA HTTP gateway."""
import hashlib
import os
from ..paths import WORK_DIR


def temp_dir_arg():
    return str(WORK_DIR)


def session_temp_dir():
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    return WORK_DIR


def short_name(*parts: str, suffix: str = ".geojson", max_len: int = 50) -> str:
    """Readable, collision-free output filename built from ``parts`` (truncated + md5 suffix)."""
    base = "_".join([p for p in parts if p])
    base = base.replace(os.sep, "_").replace("\\", "_").replace("/", "_")
    h = hashlib.md5(base.encode("utf-8")).hexdigest()[:6]
    head = base[: max_len - (1 + len(h) + len(suffix))].rstrip("_")
    return f"{head}_{h}{suffix}"
