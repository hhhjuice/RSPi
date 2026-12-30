#!/usr/bin/env bash
# Install dependencies in a service-specific virtual environment. Does not download model weights.
set -euo pipefail
cd -- "$(dirname -- "$0")"
unset PYTHONPATH PYTHONHOME
export PYTHONNOUSERSITE=1 CUDA_VISIBLE_DEVICES="" SAM2_BUILD_CUDA=0
command -v uv >/dev/null
command -v git >/dev/null
if [[ ! -e .venv ]]; then
  uv venv --python "${INSPECTION_PYTHON:-3.11}" .venv
fi
py="$PWD/.venv/bin/python"
"$py" -I -c 'import sys; assert sys.version_info[:2] == (3,11) and sys.prefix != sys.base_prefix, "Use a dedicated Python 3.11 virtual environment"'
uv pip install --python "$py" --no-deps --index-url https://download.pytorch.org/whl/cpu torch==2.6.0+cpu torchvision==0.21.0+cpu
uv pip install --python "$py" --no-deps -r requirements.txt
uv pip install --python "$py" --no-build-isolation --no-deps 'git+https://github.com/facebookresearch/sam2.git@2b90b9f5ceec907a1c18123530e92e794ad901a4'
uv pip check --python "$py"
"$py" -B -s -c 'import cv2, torch, torchvision, ultralytics, open_clip, rasterio, sam2, transformers, mcp; from inspection_backend.mcp_runtime.service import InspectionService'
"$py" -B -s -m unittest discover -s tests -v
