"""Install the Windows CPU service into a dedicated environment without activating it."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
SAM = "https://github.com/facebookresearch/sam2/archive/2b90b9f5ceec907a1c18123530e92e794ad901a4.zip"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--venv", type=Path, default=ROOT / ".venv", help="Dedicated environment directory")
    args = parser.parse_args()
    uv = shutil.which("uv")
    if sys.platform != "win32" or not uv:
        parser.error("Windows x64 and uv are required. On Linux use bash install.sh.")
    env = os.environ.copy()
    for name in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"):
        env.pop(name, None)
    env.update(
        PYTHONNOUSERSITE="1", CUDA_VISIBLE_DEVICES="", SAM2_BUILD_CUDA="0",
        YOLO_OFFLINE="true", YOLO_AUTOINSTALL="false",
    )

    def run(*command):
        subprocess.run(command, cwd=ROOT, env=env, check=True)

    target = args.venv.resolve()
    if not target.exists():
        run(uv, "venv", "--python", "3.11", target)
    python = target / "Scripts" / "python.exe"
    if not (target / "pyvenv.cfg").is_file() or not python.is_file():
        parser.error("Choose a new directory or a dedicated Windows virtual environment.")
    run(python, "-I", "-c", "import sys; assert sys.version_info[:2] == (3, 11) and "
        "sys.maxsize > 2**32 and sys.prefix != sys.base_prefix, 'Use a dedicated Python 3.11 x64 venv'")
    install = (uv, "pip", "install", "--python", python, "--no-deps")
    run(*install, "--default-index", "https://download.pytorch.org/whl/cpu",
        "torch==2.6.0+cpu", "torchvision==0.21.0+cpu")
    run(*install, "-r", "requirements.txt")
    run(*install, "--no-build-isolation", SAM)
    run(uv, "pip", "check", "--python", python)
    run(python, "-B", "-s", "-c",
        "import numpy, cv2, torch, torchvision, ultralytics, open_clip, rasterio, sam2, transformers, mcp; "
        "from inspection_backend.mcp_runtime.service import InspectionService")
    run(python, "-B", "-s", "-m", "unittest", "discover", "-s", "tests", "-v")
    print("MCP command:", python)
    print("MCP entry:", ROOT / "server.py")


if __name__ == "__main__":
    main()
