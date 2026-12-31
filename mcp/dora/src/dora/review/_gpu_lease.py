"""Cross-process lease for SAMPolyBuild backends sharing a physical CUDA device."""

import hashlib
import os
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def gpu_lease(timeout):
    device = os.environ.get("CUDA_VISIBLE_DEVICES", "0").split(",")[0].strip()
    if not device:
        raise ValueError("CUDA device is disabled.")
    directory = Path(
        os.environ.get(
            "DORA_SAMPOLY_LOCK_DIR", Path(tempfile.gettempdir()) / "dora-sampoly-gpu"
        )
    )
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / (hashlib.sha256(device.encode()).hexdigest()[:20] + ".lock")
    with path.open("a+b") as stream:
        if path.stat().st_size == 0:
            stream.write(b"0")
            stream.flush()
        started = time.monotonic()
        while True:
            try:
                if os.name == "nt":
                    import msvcrt

                    stream.seek(0)
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except (BlockingIOError, OSError):
                if time.monotonic() - started >= timeout:
                    raise TimeoutError(
                        f"SAMPolyBuild GPU lease timed out after {timeout:g}s"
                    ) from None
                time.sleep(0.05)
        try:
            yield {
                "gpu_lock_wait_seconds": time.monotonic() - started,
                "gpu_lock_device": device,
            }
        finally:
            if os.name == "nt":
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream, fcntl.LOCK_UN)
