"""真实视觉观察：把裁剪图实际发送给本地 Qwen3-VL（OpenAI 兼容服务），返回文字观察。

- 图像以 base64 数据形式随请求发送，不是本地路径文字。长边超过 max_side 时等比缩放
  （不拉伸成正方形），缩放比记入结果。
- 提示要求模型最后一行输出一个扁平 JSON（是否可见飞机 / 能否判断 / 证据限制 / 可选的候选
  网格）。保留原文与解析状态；解析失败时 observation_json 为 null，绝不臆造结构。
- 没有"不确定"字样不等于高置信：can_determine 与 evidence_limits 以模型明示的内容为准，
  本工具不从关键词推断置信度。
- 服务不可达或返回非 200：status=error，不伪造观察。
"""

from __future__ import annotations

import base64
import io
import json
import re
import time
from typing import Any, Dict, Optional, Tuple

import requests
from PIL import Image

from ..schemas import ToolResult, is_int
from .base import Tool, ToolContext, UnsupportedParams

_JSON_TAIL = re.compile(r"\{[^{}]*\}\s*$")
_CELL = re.compile(r"^[rR]?\d{1,2}[cC]\d{1,2}$|^[cC]\d{1,2}[rR]\d{1,2}$")

INSTRUCTION = (
    "请先观察图像，用一到两句话描述与问题直接相关的可见内容。"
    "然后另起一行，只输出一个扁平 JSON 对象（不要代码块、不要嵌套）："
    '{"aircraft_present": "yes|no|unknown", "can_determine": true, '
    '"evidence_limits": "看不清或无法判断的原因；没有则写 none"}。'
    '如果问题要求给出候选网格，再在同一个 JSON 里加 "candidate_cells": ["r2c3", ...]。'
    "看不清、目标太小或无法判断时如实写 unknown / false，不要猜测。"
)


def _sent_pixels(local_size, max_side: int) -> Tuple[int, float]:
    w, h = local_size
    s = min(1.0, max_side / float(max(w, h)))
    return int(round(w * s) * round(h * s)), s


def observation_instruction(label):
    if not label:
        return INSTRUCTION
    return (
        f"本次观察的目标类别为 {json.dumps(label, ensure_ascii=False)}。"
        "target_present 仅表示画面中是否可见该类目标，不能据此认定没有漏检。"
        "注意密集排列和微小目标，分辨不清时请明确说明。"
        + INSTRUCTION.replace("aircraft_present", "target_present")
    )


def parse_observation(text: str, label=None) -> Tuple[Optional[Dict[str, Any]], str]:
    m = _JSON_TAIL.search(text.strip())
    if not m:
        return None, "unparsed"
    try:
        obj = json.loads(m.group(0))
    except ValueError:
        return None, "unparsed"
    if not isinstance(obj, dict):
        return None, "unparsed"
    out: Dict[str, Any] = {}
    key = "target_present" if label else "aircraft_present"
    if label:
        out["target_label"] = label
    ap = str(obj.get(key, "unknown")).lower()
    out[key] = ap if ap in ("yes", "no", "unknown") else "unknown"
    out["can_determine"] = obj.get("can_determine") is True and (not label or out[key] != "unknown")
    out["evidence_limits"] = str(obj.get("evidence_limits", ""))[:300]
    cells = obj.get("candidate_cells")
    out["candidate_cells"] = (
        [c for c in cells if isinstance(c, str) and _CELL.match(c)][:20] if isinstance(cells, list) else []
    )
    return out, "parsed"


class QwenObserveTool(Tool):
    name = "vlm_observe"
    version = "qwen-openai-compat-v1"
    provenance = "real"
    module = "局部视觉识别"
    output_kind = "observation"
    description = (
        "让本地视觉语言模型实际查看一次裁剪（图像以 base64 随请求发送），"
        "返回文字观察、可判断性与证据限制。不输出坐标框。"
    )
    preconditions = "input_action_id 必须引用一次成功的裁剪；question 非空"
    limits = (
        "文字观察不含坐标；can_determine/evidence_limits 由模型自报，"
        "没有说不确定不等于高置信；服务不可达时返回 error，不伪造观察"
    )

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_id": {"type": "string"},
                "question": {"type": "string", "description": "对该裁剪要回答的具体问题"},
                "max_side": {"type": "integer", "description": "发送图像长边上限，默认 1536"},
            },
            "required": ["input_action_id", "question"],
        }

    def __init__(
        self,
        base_url: str,
        model: str,
        max_tokens: int = 512,
        timeout_s: float = 180.0,
        max_side: int = 1536,
        temperature: float = 0.0,
    ):
        if not base_url or not model:
            raise UnsupportedParams("vlm_observe(kind=qwen) 需要配置 base_url 与 model")
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.max_tokens = int(max_tokens)
        self.timeout_s = float(timeout_s)
        self.max_side = int(max_side)
        self.temperature = float(temperature)

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        ctx.require_image(params.get("input_action_id"))
        if not isinstance(params.get("question"), str) or not params["question"].strip():
            raise UnsupportedParams("vlm_observe 需要非空的 question")
        if "max_side" in params and (not is_int(params["max_side"]) or params["max_side"] < 64):
            raise UnsupportedParams("max_side 必须是 >=64 的整数")

    def estimate_work(self, params: Dict[str, Any], ctx: ToolContext):
        src = ctx.get_result(params.get("input_action_id"))
        if src is None or src.status != "success" or "transform" not in src.structured:
            return None
        ms = int(params.get("max_side", self.max_side))
        px, _ = _sent_pixels(src.structured["transform"]["local_size"], ms)
        return 1, float(px)

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        src, path, tr = ctx.require_image(params["input_action_id"])
        ms = int(params.get("max_side", self.max_side))
        with Image.open(path) as im:
            im = im.convert("RGB")
            sent_px, scale = _sent_pixels(im.size, ms)
            if scale < 1.0:
                im = im.resize(
                    (max(1, round(im.size[0] * scale)), max(1, round(im.size[1] * scale))), Image.LANCZOS
                )
            buf = io.BytesIO()
            if im.size[0] * im.size[1] > 1_000_000:
                im.save(buf, format="JPEG", quality=92)
                fmt = "jpeg"
            else:
                im.save(buf, format="PNG")
                fmt = "png"
        b64 = base64.b64encode(buf.getvalue()).decode()
        question = params["question"].strip()
        label = params.get("target_label")
        body = {
            "model": self.model,
            "temperature": self.temperature,
            "max_tokens": self.max_tokens,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": f"data:image/{fmt};base64,{b64}"}},
                        {"type": "text", "text": f"{question}\n\n{observation_instruction(label)}"},
                    ],
                }
            ],
        }
        sess = requests.Session()
        sess.trust_env = False  # 直连本地服务，忽略代理环境变量
        t0 = time.time()
        try:
            r = sess.post(
                f"{self.base_url}/chat/completions", json=body, allow_redirects=False, timeout=self.timeout_s
            )
        except requests.RequestException as e:
            return self.result(
                action_id,
                "error",
                error=f"VLM 服务不可达: {type(e).__name__}（服务是否已启动？）",
                cost={"calls": 1, "pixels": float(sent_px), "wall_time_s": round(time.time() - t0, 3)},
            )
        wall = time.time() - t0
        if r.status_code != 200:
            return self.result(
                action_id,
                "error",
                error=f"VLM 服务返回 {r.status_code}: {r.text[:300]}",
                cost={"calls": 1, "pixels": float(sent_px), "wall_time_s": round(wall, 3)},
            )
        try:
            data = r.json()
            text = data["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError):
            return self.result(
                action_id,
                "error",
                error="VLM 响应无法解析",
                cost={"calls": 1, "pixels": float(sent_px), "wall_time_s": round(wall, 3)},
            )
        obs, status = parse_observation(text or "", label)
        return self.result(
            action_id,
            "success",
            structured={
                "observation_text": text,
                "observation_json": obs,
                "parse_status": status,
                "transform": tr,
                "source": {"action_id": params["input_action_id"], "roi_effective": tr.get("roi_effective")},
                "preprocess": {
                    "sent_size": [im.size[0], im.size[1]],
                    "scale_vs_crop": scale,
                    "format": fmt,
                    "aspect_preserved": True,
                },
                "model": self.model,
                "service_usage": data.get("usage"),
                "note": "文字/结构观察，不含坐标框；parse_status 表示 JSON 是否解析成功；"
                "can_determine/evidence_limits 取模型明示内容，不由关键词推断置信",
            },
            cost={"calls": 1, "pixels": float(sent_px), "wall_time_s": round(wall, 4)},
        )
