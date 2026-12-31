"""Optional visual verification using an explicitly configured provider."""

import base64

import hashlib
import json
import logging
import math
import os
import re
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

PROMPT_VERSION = "building-quad-v1"
ARTIFACTS = {
    "none",
    "cloud_smoke",
    "shadow",
    "vegetation",
    "misalignment",
    "flood_glare",
    "blur",
}
PROMPT = """Independently assess the outlined building in the four pre/post satellite views.
Use visible changes in the roof, shape and debris. Grade 1 = no damage, 2 = damaged,
3 = destroyed. Distinguish physical damage from lighting, occlusion and registration artifacts.
Return only JSON: {"visual_cues": ["..."], "artifact":
"none|cloud_smoke|shadow|vegetation|misalignment|flood_glare|blur",
"grade": 1, "confidence": 0.0, "reason": "中文理由"}. Use one artifact and grade 1, 2 or 3.
If ambiguous, lower confidence. Output confidence between 0 and 1."""


def render_building_quad(pre_path, post_path, feature_geom, out_png):
    """Render only the geometry and optional disaster type from the supplied feature."""
    geom = feature_geom.get("geometry", feature_geom)
    polygons = (
        geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    )
    rings = [ring for polygon in polygons for ring in polygon]
    points = [point for ring in rings for point in ring]
    xs, ys = zip(*[(p[0], p[1]) for p in points])
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    extent = max(max(xs) - min(xs), max(ys) - min(ys))
    tight = max(48, math.ceil(extent * 1.4))
    context = max(144, tight * 3)
    with Image.open(pre_path) as source:
        pre = source.convert("RGB")
    with Image.open(post_path) as source:
        post = source.convert("RGB")
    if pre.size != post.size:
        raise ValueError("Quad images must have matching dimensions")
    panel, header, footer = 360, 25, 25
    pitch = panel + header
    output = Image.new("RGB", (panel * 2, pitch * 2 + footer), "#101820")
    draw = ImageDraw.Draw(output)
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", 14)
    except OSError:
        font = ImageFont.load_default()
    views = (
        (pre, tight, "Pre Tight"),
        (post, tight, "Post Tight"),
        (pre, context, "Pre Context"),
        (post, context, "Post Context"),
    )
    for index, (source, side, title) in enumerate(views):
        width, height = min(side, source.width), min(side, source.height)
        x0 = max(0, min(round(cx - width / 2), source.width - width))
        y0 = max(0, min(round(cy - height / 2), source.height - height))
        cropped = source.crop((x0, y0, x0 + width, y0 + height))
        cropped = cropped.resize((panel, panel), Image.Resampling.LANCZOS)
        overlay = ImageDraw.Draw(cropped)
        color = "#19f4fc" if index % 2 == 0 else "#ffee27"
        for ring in rings:
            line = [
                ((p[0] - x0) * panel / width, (p[1] - y0) * panel / height)
                for p in ring
            ]
            overlay.line(line + line[:1], fill="#18212a", width=4)
            overlay.line(line + line[:1], fill=color, width=2)
        x, y = index % 2 * panel, index // 2 * pitch
        output.paste(cropped, (x, y + header))
        draw.text(
            (x + 8, y + 4),
            f"{title}  |  {width} × {height} px",
            font=font,
            fill="white",
        )
    disaster = str(feature_geom.get("disaster_type") or "unspecified")
    if not re.fullmatch(r"[a-zA-Z_ -]{1,40}", disaster):
        disaster = "unspecified"
    draw.text((8, pitch * 2 + 4), f"Disaster type: {disaster}", font=font, fill="white")
    out_png = Path(out_png)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    output.save(out_png)
    return out_png


def parse_json_object(content):
    if not isinstance(content, str):
        raise ValueError("Expected a JSON text response")
    content = content.strip()
    if content.startswith("```"):
        content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content, flags=re.I)
    result = json.loads(content)
    if not isinstance(result, dict):
        raise ValueError("Expected a JSON object")
    return result


def parse_vlm(content):
    row = parse_json_object(content)
    cues, artifact = row.get("visual_cues"), row.get("artifact")
    grade, confidence, reason = (
        row.get("grade"),
        row.get("confidence"),
        row.get("reason"),
    )
    if (
        not isinstance(cues, list)
        or any(not isinstance(s, str) for s in cues)
        or not isinstance(artifact, str)
        or artifact not in ARTIFACTS
        or type(grade) is not int
        or grade not in (1, 2, 3)
        or type(confidence) not in (int, float)
        or not 0 <= confidence <= 1
        or not isinstance(reason, str)
        or not reason.strip()
    ):
        raise ValueError("Invalid visual inspection schema")
    return dict(
        visual_cues=cues,
        artifact=artifact,
        grade=grade,
        confidence=float(confidence),
        reason=reason,
    )


def safe_error(exc, cfg):
    """Record provider diagnostics without request bodies, headers, URLs or credentials."""
    status = getattr(exc, "status_code", None)
    body = getattr(exc, "body", None)
    body = body.get("error", body) if isinstance(body, dict) else {}
    message = body.get("message", "") if isinstance(body, dict) else ""
    message = message if isinstance(message, str) else ""
    key_env = cfg.get("api_key_env") or "DORA_VLM_API_KEY"
    for secret in (cfg.get("api_key"), os.environ.get(key_env)):
        if secret:
            message = message.replace(str(secret), "[redacted]")
    message = re.sub(r"(?:https?://|data:image/)\S+", "[redacted URI]", message)
    message = re.sub(
        r"(?i)(?:bearer\s+\S+|(?:sk|key)-[\w-]{6,})", "[redacted]", message
    )
    return {"type": type(exc).__name__, "status_code": status, "message": message[:500]}


def request_chat(messages, cfg, *, parser, retries=0):
    # Disable SDK request logging and automatic retries so the audit counts physical calls.
    for logger in ("openai", "httpcore", "httpx"):
        logging.getLogger(logger).setLevel(logging.WARNING)
    from openai import OpenAI

    args = dict(cfg.get("generate_args") or {})
    args.setdefault("temperature", 0.1)
    args.setdefault("max_tokens", 768)
    args["thinking"] = {"type": "disabled"}
    attempts = []
    usage = dict(input_tokens=0, output_tokens=0, total_tokens=0)
    parsed = None
    error = None
    status = None
    image_unsupported = False
    remaining = retries
    started = time.perf_counter()
    try:
        with OpenAI(
            api_key=os.environ[cfg.get("api_key_env") or "DORA_VLM_API_KEY"],
            base_url=cfg.get("base_url"),
            timeout=30,
            max_retries=0,
        ) as client:
            while True:
                attempt_started = time.perf_counter()
                try:
                    reply = client.chat.completions.create(
                        model=cfg["model"],
                        messages=messages,
                        temperature=args["temperature"],
                        max_tokens=args["max_tokens"],
                        extra_body={
                            k: v
                            for k, v in args.items()
                            if k not in {"temperature", "max_tokens"}
                        },
                    )
                except Exception as exc:
                    error = safe_error(exc, cfg)
                    status = error["status_code"]
                    attempts.append(
                        {
                            "status_code": status,
                            "error": error,
                            "elapsed_seconds": time.perf_counter() - attempt_started,
                        }
                    )
                    message = error["message"].lower()
                    if (
                        parser is parse_vlm
                        and "thinking" in args
                        and status in (400, 422)
                        and "thinking" in message
                    ):
                        args.pop("thinking")
                        continue
                    image_unsupported = status in (400, 415, 422) and (
                        "image_url" in message
                        or (
                            any(
                                term in message
                                for term in ("image", "vision", "multimodal")
                            )
                            and any(
                                term in message
                                for term in ("unsupported", "not support", "text-only")
                            )
                        )
                    )
                    if remaining and (status is None or status == 429 or status >= 500):
                        remaining -= 1
                        time.sleep(0.5 * (retries - remaining))
                        continue
                    break
                status = 200
                error = None
                attempts.append(
                    {
                        "status_code": status,
                        "elapsed_seconds": time.perf_counter() - attempt_started,
                    }
                )
                if reply.usage:
                    usage = dict(
                        input_tokens=reply.usage.prompt_tokens,
                        output_tokens=reply.usage.completion_tokens,
                        total_tokens=reply.usage.total_tokens,
                    )
                try:
                    content = reply.choices[0].message.content
                    key_env = cfg.get("api_key_env") or "DORA_VLM_API_KEY"
                    for secret in (cfg.get("api_key"), os.environ.get(key_env)):
                        if secret and isinstance(content, str):
                            content = content.replace(str(secret), "[redacted]")
                    parsed = parser(content)
                except (ValueError, IndexError) as exc:
                    error = {
                        "type": type(exc).__name__,
                        "status_code": status,
                        "message": "Unexpected response schema",
                    }
                break
    except Exception as exc:
        error = safe_error(exc, cfg)
    elapsed = time.perf_counter() - started
    return dict(
        success=parsed is not None,
        status_code=status,
        error=error,
        parsed=parsed,
        image_unsupported=image_unsupported,
        usage=usage,
        attempts=attempts,
        elapsed_seconds=elapsed,
        actual_api_seconds=sum(a["elapsed_seconds"] for a in attempts),
        cached_equivalent_seconds=0.0,
        actual_requests=len(attempts),
        cache_hit=False,
    )


def inspect_building_vlm(quad_path, meta, model_cfg, cache_dir=None, *, retries=2):
    image_bytes = Path(quad_path).read_bytes()
    image_hash = hashlib.sha256(image_bytes).hexdigest()

    def inspect():
        data = base64.b64encode(image_bytes).decode("ascii")
        media = "jpeg" if image_bytes.startswith(b"\xff\xd8") else "png"
        messages = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": PROMPT},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/{media};base64,{data}"},
                    },
                ],
            }
        ]
        return dict(
            request_chat(messages, model_cfg, parser=parse_vlm, retries=retries),
            image_sha256=image_hash,
            prompt_version=PROMPT_VERSION,
        )

    return inspect()
