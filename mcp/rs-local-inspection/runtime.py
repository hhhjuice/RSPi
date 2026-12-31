"""Deployment checks for the local inspection backend. No model downloads."""

import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
GUIDE = "mcp/rs-local-inspection/weights/README.md"
WEIGHTS = {
    "rs_airplane_detector": "yolo_airplane/exp32_yolov8l_960_hrplanes.pt",
    "rs_ship_obb_detector": "ship-obb/yolov8s-obb-v8.1.0.pt",
    "rs_rd_dota_obb_detector": "ship-obb/yolov8s-obb-v8.1.0.pt",
    "rs_remoteclip_roi_ranker": "RemoteCLIP/RemoteCLIP-ViT-B-32.pt",
    "rs_grounding_dino_detector": "grounding-dino-tiny",
    "rs_sam2_segmenter": "sam2.1/sam2.1_hiera_tiny.pt",
}


def read_json(name):
    return json.loads((HERE / name).read_bytes())


def weights_root(env):
    return (
        Path(env.get("RSPI_INSPECTION_WEIGHTS_DIR") or env.get("RSPI_MCP_WEIGHTS_DIR") or HERE / "weights")
        .expanduser()
        .resolve()
    )


def verify(root, name=None):
    group = WEIGHTS.get(name)
    if name and not group:
        return
    root = Path(root).resolve()
    seen = 0
    for line in (HERE / "weights/SHA256SUMS.txt").read_text("utf8").splitlines():
        digest, relative = line.split("  ", 1)
        if group and relative != group and not relative.startswith(group + "/"):
            continue
        path = (root / relative).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError(f"缺失或越界的权重文件 {relative}，请参阅 {GUIDE}")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError(f"权重校验失败 {relative}，请参阅 {GUIDE}")
        seen += 1
    if not seen:
        raise ValueError(f"未找到对应校验条目，请参阅 {GUIDE}")


def checked_image(root, value):
    root = Path(root).resolve()
    if not root.is_dir() or root == root.parent:
        raise ValueError("请指定独立的影像目录 RSPI_INSPECTION_INPUT_DIR")
    path = (root / value).resolve()
    if (
        not path.is_relative_to(root)
        or not path.is_file()
        or path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".tif", ".tiff"}
    ):
        raise ValueError("请提供授权输入目录内的原始 PNG、JPEG 或 GeoTIFF 文件")
    return str(path)


def check_session(root, sid, action=None):
    if (
        not isinstance(sid, str)
        or not re.fullmatch("[a-f0-9]{32}", sid)
        or (action is not None and (not isinstance(action, str) or not re.fullmatch(r"a[0-9]+", action)))
    ):
        raise ValueError("会话或动作编号无效")
    root = Path(root).resolve()
    path = root / sid
    if path.resolve() != path or not (path / "session.json").is_file():
        raise ValueError("请使用本项目已有的精查会话")
    if any(f.is_symlink() for f in path.iterdir()):
        raise ValueError("会话目录不能包含软链接")
    return path


def loopback(url):
    parsed = urlsplit(url)
    if (
        parsed.scheme != "http"
        or parsed.hostname != "127.0.0.1"
        or not parsed.port
        or parsed.username
        or parsed.password
        or parsed.path.rstrip("/") != "/v1"
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("视觉服务仅支持本机 http://127.0.0.1:<port>/v1")
    return url.rstrip("/")


def clean_environment(env):
    allowed = {
        "HOME",
        "PATH",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "LD_LIBRARY_PATH",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERPROFILE",
    }
    return {
        **{k: v for k, v in env.items() if k in allowed},
        "CUDA_VISIBLE_DEVICES": "",
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "YOLO_OFFLINE": "true",
        "PYTHONDONTWRITEBYTECODE": "1",
        "TOKENIZERS_PARALLELISM": "false",
        "YOLO_AUTOINSTALL": "false",
        "PYTHONNOUSERSITE": "1",
    }


class Backend:
    def __init__(self, env):
        self.weights = weights_root(env)
        self.inputs = Path(env.get("RSPI_INSPECTION_INPUT_DIR") or HERE / "inputs").resolve()
        self.outputs = Path(env.get("RSPI_INSPECTION_OUTPUT_DIR") or HERE / "outputs").resolve()
        self.sessions = self.outputs / "sessions"
        self.vision = env.get("RSPI_INSPECTION_VISION_URL")
        self.service = None

    def config(self):
        if self.outputs == self.outputs.parent or self.sessions.resolve() != self.sessions:
            raise ValueError("需要独立且无软链接的输出目录")
        if self.outputs.is_relative_to(self.inputs) or self.inputs.is_relative_to(self.outputs):
            raise ValueError("输入与输出目录必须彼此独立")
        config = read_json("profile.json")
        config.update(session_root=str(self.sessions), allowed_image_roots=[str(self.inputs)], providers={})
        for name, relative in WEIGHTS.items():
            prop = "weights" if name == "rs_airplane_detector" else "model_path"
            config["tools"][name[3:]][prop] = str(self.weights / relative)
        if self.vision:
            config["tools"]["vlm_observe"]["base_url"] = loopback(self.vision)
        else:
            config["tools"].pop("vlm_observe")
            config["tool_providers"].pop("vlm_observe")
        return config

    def load(self):
        if self.service is not None:
            return self.service
        from inspection_backend.mcp_runtime.service import InspectionService

        cfg = self.config()
        # Model processes share the current venv. Preserve the interpreter symlink.
        cfg["providers"] = {name: {"python": sys.executable} for name in set(cfg["tool_providers"].values())}
        self.service = InspectionService(cfg)
        return self.service

    def close(self):
        if self.service:
            self.service.close()
            self.service = None
