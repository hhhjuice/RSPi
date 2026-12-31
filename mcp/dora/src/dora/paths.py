"""Resolve all paths once at single-process gateway startup."""

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
PACKAGE = REPO_ROOT.parent
WORK_DIR = Path(os.getenv("DORA_WORK_DIR", PACKAGE / "out")).expanduser().resolve()
INPUT_DIR = (
    Path(os.getenv("DORA_INPUT_DIR", WORK_DIR / "inputs")).expanduser().resolve()
)
IMAGES_DIR = INPUT_DIR
CHECKPOINTS_DIR = (
    Path(os.getenv("RSPI_MCP_WEIGHTS_DIR", PACKAGE / "weights")).expanduser().resolve()
)
