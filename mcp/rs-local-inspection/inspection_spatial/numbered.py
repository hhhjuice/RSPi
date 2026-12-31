"""Annotate numbered candidates without modifying the source image."""

import math
from pathlib import Path
import time

from PIL import ImageDraw, ImageFont

from inspection_backend.schemas import COORD_PROTOCOL, validate_bbox
from inspection_backend.tools import register_tool_factory
from inspection_backend.tools.base import Tool, UnsupportedParams, sha256_file
from inspection_backend.tools.crop import expand_with_context
from .spatial_ops import require, resolve


def intersection(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def paint(image, marks):
    """Only label placement uses geometry. No decisions about which targets to review."""
    w, h = image.size
    unit = max(1, round(max(w, h) / 960))
    try:
        font = ImageFont.truetype("DejaVuSans-Bold.ttf", 12 * unit)
    except OSError:
        font = ImageFont.load_default()
    draw = ImageDraw.Draw(image)
    boxes = [m["local_box"] for m in marks]
    labels = []
    for m in marks:
        x, y, u, v = m["local_box"]
        cx, cy = (x + u) // 2, (y + v) // 2
        text = str(m["number"])
        l, t, r, b = draw.textbbox((0, 0), text, font=font)
        tw, th = r - l + 4 * unit, b - t + 4 * unit
        require(tw <= w and th <= h, "图片过小，无法显示编号")
        options = []
        for pad in (2 * unit, th, 2 * th):
            for X, Y in (
                (cx - tw // 2, y - th - pad),
                (cx - tw // 2, v + pad),
                (x - tw - pad, cy - th // 2),
                (u + pad, cy - th // 2),
                (x - tw - pad, y - th - pad),
                (u + pad, y - th - pad),
                (x - tw - pad, v + pad),
                (u + pad, v + pad),
            ):
                X, Y = min(max(0, X), w - tw), min(max(0, Y), h - th)
                rect = [X, Y, X + tw, Y + th]
                overlap = sum(intersection(rect, q) for q in boxes + labels)
                options.append((overlap, math.hypot(X + tw / 2 - cx, Y + th / 2 - cy), rect))
        overlap, _, rect = min(options)
        labels.append(rect)
        m.update(label_rect=rect, label_overlap_px=overlap)
        L, T, R, B = rect
        ax, ay = max(L, min(cx, R - 1)), max(T, min(cy, B - 1))
        bx, by = max(x, min(ax, u - 1)), max(y, min(ay, v - 1))
        draw.line((ax, ay, bx, by), fill="#101728", width=unit * 2)
        draw.line((ax, ay, bx, by), fill="#ffdf49", width=unit)
    for x, y, u, v in boxes:
        draw.rectangle((x, y, u - 1, v - 1), outline="#00fff2", width=unit)
    for m in marks:
        L, T, R, B = m["label_rect"]
        text = str(m["number"])
        l, t, _, _ = draw.textbbox((0, 0), text, font=font)
        draw.rectangle((L, T, R - 1, B - 1), fill="#101728")
        draw.text((L + 2 * unit - l, T + 2 * unit - t), text, font=font, fill="#ffdf49")


class Overlay(Tool):
    name = "candidate_overlay"
    version = "candidate-overlay-v1"
    module = "局部图像处理"
    output_kind = "image"
    scheduler_visible = True
    description = "在检测窗口绘制候选外接框和编号。可用 vlm_observe 查看本动作图像。marks 给出编号与 candidate_id 的对应。"
    preconditions = "本会话单一来源的非空真实检测或空间结果。"
    limits = "最多200个编号，编号不是位置顺序。标注图仅供观察，不能当作原始检测证据。"

    def params_schema(self):
        return dict(
            type="object",
            additionalProperties=False,
            required=["input_action_id"],
            properties=dict(
                input_action_id=dict(type="string", pattern="^a[0-9]+$"),
                context_px=dict(
                    type="integer",
                    minimum=0,
                    description="在检测窗口四边额外显示的原图像素，默认0，不新增检测。",
                ),
            ),
        )

    def inputs(self, p, ctx):
        require(
            "input_action_id" in p and set(p) <= {"input_action_id", "context_px"},
            "请提供有效的检测或空间动作编号",
        )
        pad = p.get("context_px", 0)
        require(type(pad) is int and pad >= 0, "context_px 应为非负整数")
        ref = p["input_action_id"]
        root, table, ids, _ = resolve(ctx, ref)
        det = ctx.require_result(root)
        sets = det.structured["detection_sets"]
        require(len(sets) == 1 and ids, "需要单一来源的非空检测候选或其空间子集")
        require(len(ids) <= 200, "编号过密，请用空间工具指定较小的候选集")
        tr = sets[0]["transform"]
        try:
            source = validate_bbox(tr["roi_effective"], ctx.asset.width, ctx.asset.height)
        except (KeyError, ValueError, TypeError) as exc:
            raise UnsupportedParams("来源窗口无效") from exc
        require(tr["origin"] == source[:2], "来源原点与窗口不一致")
        roi = expand_with_context(source, pad, ctx.asset.width, ctx.asset.height)
        marks = []
        for k in ids:
            x, y, u, v = table[k]["bbox"]
            require(source[0] <= x < u <= source[2] and source[1] <= y < v <= source[3], "框不在来源窗口")
            local = [
                math.floor(x) - roi[0],
                math.floor(y) - roi[1],
                math.ceil(u) - roi[0],
                math.ceil(v) - roi[1],
            ]
            marks.append(
                dict(number=int(k.split(":d")[1]), candidate_id=k, label=table[k]["label"],
                     bbox=table[k]["bbox"], local_box=local)
            )
        return root, source, roi, marks

    def validate_params(self, params, ctx):
        self.inputs(params, ctx)

    def estimate_work(self, params, ctx):
        _, _, (x, y, u, v), _ = self.inputs(params, ctx)
        return 1, float((u - x) * (v - y))

    def apply(self, params, ctx, action_id):
        start = time.monotonic()
        root, source, roi, marks = self.inputs(params, ctx)
        im = ctx.asset.crop(roi).convert("RGB")
        require(im.size == (roi[2] - roi[0], roi[3] - roi[1]), "裁剪尺寸不符")
        paint(im, marks)
        relative = Path("overlays") / (action_id + ".png")
        dst = Path(ctx.run_dir) / relative
        dst.parent.mkdir(exist_ok=True)
        im.save(dst)
        tr = dict(
            origin=roi[:2],
            scale=1.0,
            local_size=list(im.size),
            roi_requested=source,
            roi_effective=roi,
            coord_protocol=COORD_PROTOCOL,
        )
        return self.result(
            action_id,
            "success",
            outputs=dict(image_png=str(relative)),
            structured=dict(
                transform=tr,
                root_id=root,
                parent_id=params["input_action_id"],
                marks=marks,
                detector=ctx.require_result(root).tool_name,
                source_image_id=ctx.require_result(root).structured["detection_sets"][0]["source_action_id"],
                coordinates="bbox 为原图外接框，local_box 为标注图框，均为 XYXY",
                evidence_note="视觉复核可引用本图。提交须引用 root_id 和原始 candidate_id，图上数字仅用于对应。",
                png_sha256=sha256_file(dst),
                source_roi=source,
                count=len(marks),
            ),
            cost=dict(calls=1, pixels=float(im.width * im.height), wall_time_s=time.monotonic() - start),
        )


def factory(options):
    if options:
        raise ValueError("绘图工具不接受模型配置")
    return Overlay()


register_tool_factory("candidate_overlay", factory)
