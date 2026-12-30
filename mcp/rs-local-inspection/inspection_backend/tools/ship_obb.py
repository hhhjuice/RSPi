"""Local ship proposals from the official DOTA YOLOv8 OBB checkpoint."""

import math
import re
import time
from pathlib import Path

from ..schemas import is_int, is_number
from . import register_tool_factory
from .base import Tool, UnsupportedParams, sha256_file


class ShipObbDetectorTool(Tool):
    name = "ship_obb_detector"
    version = "yolov8s-obb-dotav1-v1"
    module = "局部视觉识别"
    output_kind = "detections"
    description = "在给定航拍或遥感窗口内检测各艘船舶，返回旋转框四点和可用于分割的外接矩形。"
    preconditions = "input_action_id 引用本会话成功的图像动作，配置需要本地 DOTA OBB 权重与校验哈希。"
    limits = "输出 DOTA 船舶候选及局部细化证据。长船拼接框标注组成段，bbox 为窗内水平外接框。"

    def __init__(self, model_path, model_sha256, device="cpu", imgsz=1024, multiscale=False):
        if not isinstance(model_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", model_sha256):
            raise ValueError("model_sha256 必须为 64 位小写十六进制")
        if not is_int(imgsz) or imgsz < 64:
            raise ValueError("imgsz 必须为大于等于 64 的整数")
        self.model_path = str(Path(model_path).expanduser())
        self.model_sha256 = model_sha256
        self.device = str(device)
        self.imgsz = imgsz
        self.multiscale = multiscale
        if multiscale:
            self.version = "yolov8s-obb-dotav1-multiscale-v9"
            self.description += "小船优先原分辨率 refine_hulls=true。跨视角补检默认开启，view_consensus 候选保留实际分数，低于主阈值的候选需结合独立视角数核查。"
            self.description += (
                "密集细化的 hull_evidence 按候选编号列出旋转框重叠和像素证据，优先以此判断相邻船体是否重复。"
            )
            self.description += "原分辨率所有视角无检测且 conf≤0.25 时，默认尝试岸边小船像素补检，输出旋转框，score_kind 为图像支持度，需独立核查。"
            self.description += (
                "原分辨率下船体细化默认按原图坐标稳定采样，两组错位网格分开复核，比单组多四次推理。"
            )
            self.description += (
                "极小密集船舶可用 refine_hulls=true 增加低放大率复查并按局部亮度边界细化，自动启用 dense。"
            )
            self.description += (
                "密集小船可设 dense=true，在原窗口增加三次方向复查，逆变换后按船体旋转框去重。"
            )
            self.description += "小窗口保留原推理尺度并补充近原图尺度，按旋转框去重。每个尺度独立计费，密集小船可能合并为长框。"
        self._model = None
        self._ship_classes = []

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_id": {"type": "string"},
                **(
                    {
                        "zoom_review": {
                            "type": "boolean",
                            "default": False,
                            "description": "原分辨率 refine_hulls=true 可选重叠分块放大复查。常规复查增加最多四次推理。显式同时开启 dense、refine_hulls、zoom_review 改用高预算原生分块计数，多尺度按块计费，完整数取 merge_count。",
                        },
                        "recover_weak": {
                            "type": "boolean",
                            "default": True,
                            "description": "原分辨率细化时复用已有推理，复查多个不同方向或尺度支持的弱框，不增加推理次数。关闭可仅保留原有细化路径。",
                        },
                        "shoreline": {
                            "type": "boolean",
                            "default": True,
                            "description": "原分辨率空结果时核查水面、码头方向和船体反光。若只需模型结果可关闭。",
                        },
                        "stable_grid": {
                            "type": "boolean",
                            "default": True,
                            "description": "仅用于 refine_hulls，原分辨率窗口默认两组原图网格，设 false 可节省四次推理。",
                        },
                        "refine_hulls": {
                            "type": "boolean",
                            "default": False,
                            "description": "密集微小平行船体的方向与像素复查。原分辨率默认比 dense 多五次推理。分段候选沿用父框分数。",
                        },
                        "dense": {
                            "type": "boolean",
                            "default": False,
                            "description": "密集小船方向复查，附加三次推理及填充画布像素费用。",
                        },
                    }
                    if self.multiscale
                    else {}
                ),
                "conf": {"type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 1, "default": 0.25},
                "max_detections": {"type": "integer", "minimum": 1, "maximum": 100, "default": 25},
            },
            "required": ["input_action_id"],
            "additionalProperties": False,
        }

    def validate_params(self, params, context):
        if set(params) - set(self.params_schema()["properties"]):
            raise UnsupportedParams("未知参数")
        if not isinstance(params.get("refine_hulls", False), bool):
            raise UnsupportedParams("refine_hulls 必须是布尔值")
        if not isinstance(params.get("stable_grid", True), bool):
            raise UnsupportedParams("stable_grid 必须是布尔值")
        if not isinstance(params.get("shoreline", True), bool):
            raise UnsupportedParams("shoreline 必须是布尔值")
        if not isinstance(params.get("recover_weak", True), bool):
            raise UnsupportedParams("recover_weak 必须是布尔值")
        if not isinstance(params.get("zoom_review", False), bool):
            raise UnsupportedParams("zoom_review 必须是布尔值")
        if params.get("zoom_review") and not params.get("refine_hulls"):
            raise UnsupportedParams("zoom_review 需开启 refine_hulls")
        if not isinstance(params.get("dense", False), bool):
            raise UnsupportedParams("dense 必须是布尔值")
        context.require_image(params.get("input_action_id"))
        conf = params.get("conf", 0.25)
        limit = params.get("max_detections", 25)
        if not is_number(conf) or not 0 < conf < 1:
            raise UnsupportedParams("conf 必须是 (0,1) 内的有限数值")
        if not is_int(limit) or not 1 <= limit <= 100:
            raise UnsupportedParams("max_detections 必须是 1 至 100 的整数")

    def scales(self, width, height):
        # Avoid excessive enlargement of short crops. Use one pass for large windows.
        native = max(320, 32 * math.ceil(max(width, height) * 1.25 / 32))
        if self.multiscale and native < self.imgsz:
            return [self.imgsz, native]
        return [self.imgsz]

    def tiled_count(self, params, transform):
        return (
            self.multiscale
            and transform.get("scale") == 1
            and params.get("dense")
            and params.get("refine_hulls")
            and params.get("zoom_review")
        )

    def estimate_work(self, params, context):
        _, path, transform = context.require_image(params["input_action_id"])
        if self.tiled_count(params, transform):
            from .ship_tiles import load_image, plan, work

            review = params.get("recover_weak", True) and 0.05 <= params.get("conf", 0.25) <= 0.25
            return work(plan(load_image(path, transform["local_size"]), review)[0])
        width, height = transform["local_size"]
        n = len(self.scales(width, height))
        if params.get("dense") or params.get("refine_hulls"):
            extra = 4 * len(self.grid_offsets(params, transform)) if params.get("refine_hulls") else 3
            tiles = self.zoom_tiles(params, transform)
            return (
                n + extra + len(tiles),
                float(
                    n * width * height
                    + extra * self.canvas_side(width, height) ** 2
                    + sum(w * h for _, _, w, h in tiles)
                ),
            )
        return n, float(n * width * height)

    def _load(self):
        if self._model is not None:
            return self._model
        if not Path(self.model_path).is_file():
            raise UnsupportedParams("缺少已配置的本地船舶 OBB 权重")
        if sha256_file(self.model_path) != self.model_sha256:
            raise UnsupportedParams("船舶 OBB 权重的 SHA256 与配置不匹配")
        try:
            from ultralytics import YOLO
        except ImportError as exc:
            raise UnsupportedParams("船舶 OBB 工作环境缺少 ultralytics") from exc
        model = YOLO(self.model_path)
        names = model.names
        label_items = names.items() if isinstance(names, dict) else enumerate(names)
        ship_classes = [int(index) for index, name in label_items if str(name).strip().casefold() == "ship"]
        if model.task != "obb" or not ship_classes:
            raise UnsupportedParams("权重必须是含 ship 类的旋转框检测模型")
        self._model = model
        self._ship_classes = ship_classes
        return model

    @staticmethod
    def _detection(corners, score, width, height):
        if (
            not isinstance(corners, list)
            or len(corners) != 4
            or any(
                not isinstance(point, list) or len(point) != 2 or not all(is_number(value) for value in point)
                for point in corners
            )
            or not is_number(score)
            or not 0 <= score <= 1
        ):
            raise ValueError("模型的旋转框或置信度不符合回执格式")
        xs, ys = zip(*corners)
        raw_bbox = [min(xs), min(ys), max(xs), max(ys)]
        bbox = [
            max(0.0, raw_bbox[0]),
            max(0.0, raw_bbox[1]),
            min(width, raw_bbox[2]),
            min(height, raw_bbox[3]),
        ]
        if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
            return None
        return {
            "label": "ship",
            "score": float(score),
            "bbox": bbox,
            "obb_corners": corners,
            "clipped_to_tile": bbox != raw_bbox,
        }

    def infer_local(self, model, image_path, size, conf, limit, imgsz=None):
        result = model.predict(
            source=image_path,
            imgsz=imgsz or self.imgsz,
            device=self.device,
            conf=conf,
            classes=self._ship_classes,
            max_det=limit,
            verbose=False,
        )[0]
        width, height = size
        if tuple(result.orig_shape) != (height, width) or result.obb is None:
            raise ValueError("模型缺少旋转框结果或输出尺寸与裁剪图不一致")
        obb = result.obb
        detections = []
        for corners, score, class_id in zip(
            obb.xyxyxyxy.tolist(), obb.conf.tolist(), obb.cls.tolist(), strict=True
        ):
            if class_id in self._ship_classes:
                box = self._detection(corners, score, width, height)
                if box is not None:
                    detections.append(box)
        return detections

    @staticmethod
    def merge_scales(proposals, limit):
        # The model already applied NMS within each pass. Suppress only cross-scale
        # duplicates and keep original corners, including partly clipped boxes.
        import cv2
        import numpy as np

        kept = []
        for det in sorted(proposals, key=lambda row: -row["score"]):
            poly = cv2.convexHull(np.asarray(det["obb_corners"], dtype=np.float32))
            area = cv2.contourArea(poly)
            if area <= 0:
                continue
            for other, prev, other_area in kept:
                if other["inference_size"] == det["inference_size"]:
                    continue
                intersection = cv2.intersectConvexConvex(poly, prev)[0]
                if intersection >= 0.4 * (area + other_area - intersection):
                    break
            else:
                kept.append((det, poly, area))
                if len(kept) == limit:
                    break
        return [det for det, _, _ in kept]

    @staticmethod
    def canvas_side(width, height):
        return 64 * math.ceil(math.hypot(width, height) / 64)

    @staticmethod
    def grid_offsets(params, transform):
        # In source pixels, stagger the two stride-8 sampling grids by half a
        # stride in each axis. Their rounding boundaries do not coincide.
        origin = transform.get("origin")
        if (
            not params.get("refine_hulls")
            or not params.get("stable_grid", True)
            or transform.get("scale") != 1
            or not origin
            or len(origin) != 2
        ):
            return [(0, 0)]
        stride = 8

        def offset(value, phase):
            return phase + stride * round((value - phase) / stride) - value

        return [(offset(origin[0], u), offset(origin[1], v)) for u, v in ((stride // 2, 0), (0, stride // 2))]

    @staticmethod
    def aligned_rotation(width, height, side, angle, offset):
        import cv2
        import numpy as np

        center = (width / 2, height / 2)
        matrix = cv2.getRotationMatrix2D(center, angle, 1)
        # Keep every input pixel in the canvas even if padding is very tight.
        shift = matrix[:, :2] @ np.asarray(offset)
        slack = np.maximum(0, (side - np.abs(matrix[:, :2]) @ np.array([width, height])) / 2)
        matrix[:, 2] += np.array([side / 2, side / 2]) - center
        matrix[:, 2] -= np.clip(shift, -slack, slack)
        return matrix

    def review_angles(self, detections, side):
        # Estimate the common hull direction modulo 90 degrees, so that
        # either the length or the beam can provide the axis.
        import numpy as np

        vectors = []
        for det in detections:
            p = np.asarray(det["obb_corners"])
            edges = p - np.roll(p, 1, axis=0)
            lengths = np.linalg.norm(edges, axis=1)
            if max(lengths) < 2 * min(lengths):
                continue
            dx, dy = edges[lengths.argmax()]
            theta = 4 * math.atan2(dy, dx)
            vectors.append(complex(math.cos(theta), math.sin(theta)))
        mean = sum(vectors) / max(1, len(vectors))
        angle = math.degrees(math.atan2(mean.imag, mean.real)) / 4 if abs(mean) > 0.5 else 0
        axis = 10 * round((angle % 90) / 10)
        if axis in (0, 90):
            axis = 90
        size = min(self.imgsz, 32 * math.ceil(side * 1.2 / 32))
        detail = min(self.imgsz, 32 * math.ceil(side / 24))
        return [
            (axis, size),
            (axis - 90 if axis != 90 else 180, size),
            (45 * (round(axis / 45) or 1) if axis != 90 else 270, detail),
        ]

    def review_views(
        self,
        model,
        path,
        width,
        height,
        detections,
        passes,
        conf,
        limit,
        refine=False,
        offset=(0, 0),
        image=None,
        detail=None,
    ):
        import cv2
        import numpy as np

        if image is None:
            image = cv2.imread(str(path))
        if image is None or image.shape[:2] != (height, width):
            raise ValueError("复查图像与裁剪尺寸不一致")
        side = self.canvas_side(width, height)
        # A cropped carrier does not determine the headings of its small craft.
        angles = self.review_angles([] if detail and "deck" in detail else detections, side)
        if refine:
            angles.append((angles[0][0], min(self.imgsz, 32 * math.ceil(1.1 * side / 32))))
        for j, (angle, size) in enumerate(angles):
            if (
                j == 3
                and detail
                and "anchor" in detail
                and not any(d["score"] >= detail["threshold"] for d in detections)
            ):
                # Replace the repeated angle only in sparse scenes. Both unpadded
                # views share one source-pixel grid, independent of crop origin.
                angle, dx, dy = detail["anchor"]
                patch = cv2.warpAffine(
                    image,
                    np.float32([[1, 0, -dx], [0, 1, -dy]]),
                    (width, height),
                    flags=cv2.INTER_NEAREST,
                    borderMode=cv2.BORDER_REPLICATE,
                )
                if angle:
                    patch = cv2.rotate(patch, cv2.ROTATE_90_CLOCKWISE)
                raw = self.infer_local(model, patch, patch.shape[1::-1], 0.0002, limit)
                rows = []
                for d in raw:
                    if d["clipped_to_tile"]:
                        continue
                    p = [
                        [y + dx, height - x + dy] if angle else [x + dx, y + dy] for x, y in d["obb_corners"]
                    ]
                    row = self._detection(p, d["score"], width, height)
                    if row and not row["clipped_to_tile"]:
                        rows.append(row)
                detail["views"][angle] = rows
                passes.append(
                    dict(
                        imgsz=self.imgsz,
                        rotation_deg=angle,
                        grid_offset=[dx, dy],
                        anchor_proposals=len(rows),
                        n_detections=0,
                    )
                )
                continue
            matrix = self.aligned_rotation(width, height, side, angle, offset)
            inverse = cv2.invertAffineTransform(matrix)
            frame = cv2.warpAffine(
                image, matrix, (side, side), flags=cv2.INTER_CUBIC, borderValue=(114, 114, 114)
            )
            cutoff = 0.00009 if detail and "deck" in detail else conf
            batch = self.infer_local(model, frame, (side, side), cutoff, limit, imgsz=size)
            count = 0
            for det in batch:
                corners = cv2.transform(np.float32([det["obb_corners"]]), inverse)[0]
                x, y = corners.mean(0)
                if not (0 <= x < width and 0 <= y < height):
                    continue
                restored = self._detection(corners.tolist(), det["score"], width, height)
                if restored:
                    restored.update(inference_size=size, rotation_deg=angle)
                    if detail and "deck" in detail:
                        detail["deck"].append(restored)
                    if restored["score"] >= conf:
                        detections.append(restored)
                        count += 1
            passes.append(
                dict(
                    imgsz=size, rotation_deg=angle, canvas=side, n_detections=count, grid_offset=list(offset)
                )
            )
        return image

    @staticmethod
    def merge_dense(proposals, limit):
        import cv2
        import numpy as np

        rows = []
        for det in proposals:
            p = cv2.convexHull(np.asarray(det["obb_corners"], dtype=np.float32))
            area = cv2.contourArea(p)
            if area > 0:
                length = max(cv2.minAreaRect(p)[1])
                rows.append((det, p, area, length))
        kept = []
        # Prefer tight detections when a loose proposal spans several hulls.
        # Scores and corners in the receipt always come from a real view.
        for row in sorted(rows, key=lambda r: -r[0]["score"] / math.sqrt(r[3])):
            det, poly, area, length = row
            for other, prev, prev_area, _ in kept:
                intersection = cv2.intersectConvexConvex(poly, prev)[0]
                if intersection >= 0.35 * (area + prev_area - intersection):
                    break
            else:
                kept.append(row)
        result = []
        for det, poly, area, length in kept:
            inside = sum(
                other_len < 0.75 * length
                and cv2.pointPolygonTest(poly, tuple(map(float, prev.mean(0)[0])), False) >= 0
                for _, prev, _, other_len in kept
            )
            if inside < 2:
                result.append(det)
        return sorted(result, key=lambda r: -r["score"])[:limit]

    @staticmethod
    def _runs(mask):
        import numpy as np

        bounds = np.flatnonzero(np.diff(np.r_[False, mask, False]))
        return list(zip(bounds[::2], bounds[1::2]))

    def refine_hulls(self, image, detections, angle, proposals=None, offset=(0, 0)):
        """Measure visible hull extents along a common axis, keeping parent provenance."""
        import cv2
        import numpy as np

        if len(detections) < 4:
            return detections
        height, width = image.shape[:2]
        side = self.canvas_side(width, height)
        points = np.float32([d["obb_corners"] for d in detections])
        edges = points - np.roll(points, 1, axis=1)
        lengths = np.linalg.norm(edges, axis=2)
        beams = lengths.min(1)
        longs = lengths.max(1)
        major = edges[np.arange(len(points)), lengths.argmax(1)]
        az = np.arctan2(major[:, 1], major[:, 0])
        # Only examine narrow, elongated groups with a well-defined common heading.
        thin = (beams <= 8) & (longs >= 3 * beams)
        if thin.sum() < 4 or abs(np.exp(2j * az[thin]).mean()) < 0.9:
            return detections
        if np.median(abs(np.cos(az[thin] - math.radians(angle)))) > 0.7:
            angle += 90
        matrix = self.aligned_rotation(width, height, side, angle, offset)
        inverse = cv2.invertAffineTransform(matrix)
        frame = cv2.warpAffine(image, matrix, (side, side)).mean(axis=2)
        hulls = cv2.transform(points, matrix)
        typical = float(np.median(longs[thin]))
        result = []
        for i, (p, det) in enumerate(zip(hulls, detections)):
            left, top = np.rint(p.min(0)).astype(int)
            right, bottom = np.rint(p.max(0)).astype(int)
            x = int(round(float(p[:, 0].mean())))
            w, h = right - left, bottom - top
            if (
                left < 1
                or right >= side
                or top < 1
                or bottom >= side
                or h < 12
                or w < 3
                or h < 2 * w
                or det.get("clipped_to_tile")
            ):
                result.append(det)
                continue
            roi = frame[top:bottom, left:right]
            pieces = []
            if h > 2.5 * typical and w >= 10:
                # An elongated group can contain multiple end-to-end bright hulls.
                column = roi.mean(0)
                peak = int(column.argmax())
                bands = self._runs(column > (column.min() + column.max()) * 0.5)
                l, r = next(((l, r) for l, r in bands if l <= peak < r), (0, 0))
                if 3 <= r - l <= 0.6 * w and column[peak] - column.min() >= 60:
                    profile = roi[:, l:r].mean(1)
                    lo, hi = np.percentile(profile, [10, 90])
                    spans = self._runs(profile > lo + 0.48 * (hi - lo))
                    if spans:
                        a, b = max(spans, key=lambda pair: pair[1] - pair[0])
                        margin = max(8, int(0.35 * (b - a)))
                        if b - a > 2 * margin:
                            mid = a + margin + int(profile[a + margin : b - margin].argmin())
                            dip = min(profile[a:mid].max(), profile[mid:b].max()) - profile[mid]
                            if dip > 30 and b - a > 7 * (r - l):
                                pieces = [
                                    (left + l - 1, top + start, left + r + 1, top + stop, "axial_split")
                                    for start, stop in ((a, mid), (mid, b))
                                ]
            elif w <= 9 and h <= 2 * typical:
                core = frame[top:bottom, x - 1 : x + 2].mean(1)
                lo, hi = np.percentile(core, [10, 90])
                runs = [(a, b) for a, b in self._runs(core > lo + 0.33 * (hi - lo)) if b - a >= 5]
                if hi - lo >= 28 and runs:
                    a, b = max(runs, key=lambda pair: pair[1] - pair[0])
                    # Keep a margin for dark ends. A tiny glint cannot replace a hull.
                    if 0.35 * h <= b - a < 0.8 * h and b - a >= w:
                        pad = 2 if b - a <= 12 else 1
                        half = min(w / 2, max(1.8, (b - a + 2 * pad) / 8))
                        pieces = [
                            (x - half, top + max(0, a - pad), x + half, top + min(h, b + pad), "axial_trim")
                        ]
                        # Retain a second resolved ridge only within the original
                        # proposal. Require contrast on both sides and a saddle
                        # separating it from the main intensity peak.
                        for start, stop in ((0, a - pad), (b + pad, h)):
                            if not (6 <= stop - start <= 0.45 * h and 4 <= x < side - 4):
                                continue
                            stripe = frame[top + start : top + stop, x - 4 : x + 4].mean(0)
                            ridge = stripe[3:5].mean()
                            peak = core[start:stop].max()
                            valley = core[stop - 1 : a + 1] if start == 0 else core[b - 1 : start + 1]
                            if (
                                ridge - max(stripe[:2].mean(), stripe[5:7].mean()) >= 20
                                and len(valley)
                                and peak - valley.min() >= 15
                            ):
                                pieces.append((x - 2, top + start, x + 2, top + stop, "axial_secondary"))
            updated = []
            for l, t, r, b, reason in pieces:
                corners = cv2.transform(np.float32([[[l, t], [r, t], [r, b], [l, b]]]), inverse)[0]
                out = self._detection(corners.tolist(), det["score"], width, height)
                if out is not None:
                    if reason == "axial_split":
                        out["saddle_drop"] = round(float(dip), 2)
                    updated.append(
                        dict(
                            det,
                            **out,
                            refinement=reason,
                            parent_index=i,
                            parent_corners=det["obb_corners"],
                            profile_angle=angle,
                        )
                    )
            result.extend(updated if len(updated) == len(pieces) and updated else [det])
        # Look for unassigned narrow ridges between aligned neighbours. Require
        # an actual detector proposal over the gap and contrast on both sides.
        measured = cv2.transform(np.float32([d["obb_corners"] for d in result]), matrix)
        proposals = proposals or detections
        raw = cv2.transform(np.float32([d["obb_corners"] for d in proposals]), matrix)
        extra = []
        for i, p in enumerate(measured):
            if result[i].get("refinement") != "axial_trim":
                continue
            for j, q in enumerate(measured):
                x0, x1 = p[:, 0].mean(), q[:, 0].mean()
                if abs(x1 - x0) > 2 or np.ptp(q[:, 0]) > 8:
                    continue
                x = int(round((float(x0) + float(x1)) / 2))
                t, b = int(round(float(p[:, 1].max()))), int(round(float(q[:, 1].min())))
                if not (8 <= b - t <= typical and 2 <= x < side - 2 and 0 <= t < b <= side):
                    continue
                ridge = frame[t:b, x] - np.maximum(frame[t:b, x - 2], frame[t:b, x + 2])
                active = ridge >= 10
                for a, z in self._runs(active):
                    # An endpoint touching an existing hull can be its bow.
                    if a == 0 or z - a < 3:
                        continue
                    for next_a, next_b in self._runs(active):
                        if z <= next_a <= z + 2 and next_b - next_a >= 2:
                            z = next_b
                    if z == b - t or z - a < 6 or active[a:z].mean() < 0.7 or ridge[a:z].max() < 25:
                        continue
                    c = (float(x), float(t + (a + z) / 2))
                    if any(cv2.pointPolygonTest(poly, c, False) >= 0 for poly in [*measured, *extra]):
                        continue
                    support = [n for n, poly in enumerate(raw) if cv2.pointPolygonTest(poly, c, False) >= 0]
                    views = {
                        (proposals[n].get("inference_size"), proposals[n].get("rotation_deg", 0))
                        for n in support
                    }
                    if len(views) < 2:
                        continue
                    corners = cv2.transform(
                        np.float32(
                            [[[x - 1.5, t + a], [x + 1.5, t + a], [x + 1.5, t + z], [x - 1.5, t + z]]]
                        ),
                        inverse,
                    )[0]
                    match = self._detection(corners.tolist(), float(active[a:z].mean()), width, height)
                    if match and not match["clipped_to_tile"]:
                        extra.append(cv2.transform(corners[None], matrix)[0])
                        result.append(
                            dict(
                                match,
                                refinement="ridge",
                                score_kind="ridge_support",
                                supporting_views=len(views),
                                supporting_corners=[proposals[n]["obb_corners"] for n in support],
                            )
                        )
                        break
        # A short, isolated bright hull may have a matching neighbour along
        # the same mooring line. Search only around actual measured templates.
        for parent in list(result):
            if parent.get("refinement") != "axial_trim":
                continue
            poly = cv2.transform(np.float32([parent["obb_corners"]]), matrix)[0]
            x, y = np.rint(poly.mean(0)).astype(int)
            l, t = np.rint(poly.min(0)).astype(int)
            r, b = np.rint(poly.max(0)).astype(int)
            radius = (b - t) // 2
            if not (5 <= radius <= 9 and r - l <= 5 and x >= 7 and x + 7 <= side):
                continue
            template = frame[y - radius : y + radius, x - 5 : x + 5].astype(np.float32)
            if template.shape != (2 * radius, 10):
                continue
            core = template[:, 4:6].mean(1)
            if np.ptp(core) < 60 or core.max() < 130:
                continue
            start = max(0, y - 7 * radius)
            search = frame[start : y + 7 * radius, x - 7 : x + 7].astype(np.float32)
            corr = cv2.matchTemplate(search, template, cv2.TM_CCOEFF_NORMED)
            for row, col in zip(*np.where(corr >= 0.8)):
                cx, cy = x + col - 2, start + row + radius
                if abs(cy - y) <= 2 * radius:
                    continue
                strip = frame[cy - radius : cy + radius, cx - 1 : cx + 1].mean(1)
                lo, hi = np.percentile(strip, [10, 90])
                if hi - lo < 35:
                    continue
                a, b = next(((a, b) for a, b in self._runs(strip > (lo + hi) / 2) if a <= radius < b), (0, 0))
                if b - a < 5 or b - a > 1.5 * radius or not a or b == 2 * radius:
                    continue
                top, bottom = cy - radius + a, cy - radius + b
                corners = cv2.transform(
                    np.float32([[[cx - 2, top], [cx + 2, top], [cx + 2, bottom], [cx - 2, bottom]]]), inverse
                )[0]
                center = tuple(map(float, corners.mean(0)))
                if any(
                    cv2.pointPolygonTest(np.float32(other["obb_corners"]), center, True) >= -2
                    for other in result
                ):
                    continue
                match = self._detection(corners.tolist(), float(np.clip(corr[row, col], 0, 1)), width, height)
                if match and not match["clipped_to_tile"]:
                    result.append(
                        dict(
                            match,
                            refinement="template_match",
                            score_kind="normalized_correlation",
                            parent_index=parent["parent_index"],
                            template_corners=parent["obb_corners"],
                        )
                    )
                    break
        return result

    @staticmethod
    def grid_support(objects, proposals):
        # Score distinct detected hulls supported by other views. A split
        # parent votes once. Template correlations are not detector scores.
        import cv2
        import numpy as np

        raw = [
            (
                cv2.convexHull(np.float32(p["obb_corners"])),
                (p.get("rotation_deg", 0), p.get("inference_size")),
            )
            for p in proposals
        ]
        seen = set()
        support = 0.0
        for det in objects:
            if det.get("score_kind"):
                continue
            parent = det.get("parent_index")
            if parent is not None and parent in seen:
                continue
            seen.add(parent)
            poly = cv2.convexHull(np.float32(det.get("parent_corners", det["obb_corners"])))
            area = cv2.contourArea(poly)
            views = set()
            for other, view in raw:
                inter = cv2.intersectConvexConvex(poly, other)[0]
                if inter > 0 and inter >= 0.3 * (area + cv2.contourArea(other) - inter):
                    views.add(view)
            support += det["score"] * min(len(views), 2) / 2
        return round(support, 6)

    @staticmethod
    def suppress_bridges(objects):
        """Remove a weak raw box spanning two already resolved, disjoint hulls."""
        import cv2
        import numpy as np

        kept, removed = [], []
        for obj in sorted(objects, key=lambda row: -row["score"]):
            poly = cv2.convexHull(np.float32(obj["obb_corners"]))
            area = cv2.contourArea(poly)
            covered = []
            if not obj.get("refinement") and not obj.get("score_kind") and area > 0:
                for other, prev in kept:
                    if other.get("score_kind") or other["score"] < 2 * obj["score"]:
                        continue
                    inter = cv2.intersectConvexConvex(poly, prev)[0]
                    if inter >= 0.2 * area:
                        covered.append((prev, inter))
            if any(
                min(x, y) > 0 and x + y >= 0.5 * area and cv2.intersectConvexConvex(a, b)[0] <= 0.01 * area
                for i, (a, x) in enumerate(covered)
                for b, y in covered[:i]
            ):
                removed.append(obj)
            else:
                kept.append((obj, poly))
        rejected = {id(row) for row in removed}
        return [row for row in objects if id(row) not in rejected], removed

    @staticmethod
    def hull_evidence(objects, action_id):
        """Expose measured separation even when the MCP preview omits OBB corners."""
        import cv2
        import numpy as np

        polys = [cv2.convexHull(np.float32(o["obb_corners"])) for o in objects]
        areas = [cv2.contourArea(p) for p in polys]
        evidence = {}
        for i, det in enumerate(objects):
            reason = det.get("refinement")
            if reason not in (
                "axial_split",
                "axial_secondary",
                "ridge",
                "template_match",
                "view_consensus",
                "zoom_tile",
                "shore_ridge",
                "shore_ends",
                "joined_hull",
                "profile_split",
                "dark_pair",
                "deck_tender",
                "parallel_pair",
                "moored_consensus",
                "tender_consensus",
            ):
                continue
            overlap = 0.0
            for j, p in enumerate(polys):
                if i == j:
                    continue
                inter = cv2.intersectConvexConvex(polys[i], p)[0]
                overlap = max(overlap, inter / max(1e-6, areas[i] + areas[j] - inter))
            info = dict(method=reason, max_obb_iou=round(min(1.0, overlap), 4))
            if reason == "axial_split":
                info.update(parent_index=det["parent_index"], saddle_drop=det["saddle_drop"])
            elif reason == "ridge":
                info.update(supporting_views=det["supporting_views"], ridge_support=round(det["score"], 4))
            elif reason == "view_consensus":
                info.update(
                    supporting_views=det["supporting_views"],
                    directions=sorted({v["angle"] for v in det["support"]}),
                )
            elif reason in ("moored_consensus", "tender_consensus"):
                info.update(
                    directions=det["directions"],
                    peak=round(det["score"], 6),
                    full_support=len(set(det["directions"])),
                )
                if reason == "moored_consensus":
                    info.update(peer_score=round(det["peer_score"], 6), pixel_trim=True)
                else:
                    info.update(
                        deck_contrast=det["deck_contrast"],
                        review="独立方向定位一致。剔除前请在无编号局部原图辨认固定连接，编号覆盖或低分不足以判为舱室。",
                    )
            elif reason == "profile_split":
                info.update(water_gaps=det["water_gaps"], score_kind=det["score_kind"])
            elif reason == "dark_pair":
                info.update(deck_contrast=det["deck_contrast"], score_kind=det["score_kind"])
            elif reason == "deck_tender":
                info.update(supporting_tiles=det["supporting_tiles"], full_support=det["full_support"])
            elif reason == "parallel_pair":
                info.update(correlation=det["correlation"], score_kind=det["score_kind"])
            elif reason == "joined_hull":
                info.update(fragment_scores=[round(p["score"], 4) for p in det["fragments"]])
            elif reason == "zoom_tile" and "deck_contrast" in det:
                info.update(
                    deck_contrast=det["deck_contrast"],
                    full_support=det["full_support"],
                    edge_support=det["edge_support"],
                    outer_boundary=det["clipped_to_tile"],
                    bank_context=det.get("bank_context", False),
                )
            elif reason == "template_match":
                info.update(
                    template_correlation=round(det["score"], 4),
                    center_distance_px=round(
                        float(
                            np.linalg.norm(
                                polys[i].mean(0).ravel() - np.mean(det["template_corners"], axis=0)
                            )
                        ),
                        2,
                    ),
                )
            evidence[f"{action_id}:d{i}"] = info
        return evidence

    @staticmethod
    def zoom_tiles(params, transform):
        if not params.get("zoom_review") or transform.get("scale") != 1:
            return []
        w, h = transform["local_size"]
        side = max(288, 16 * math.floor(0.6 * max(w, h) / 16))
        if max(w, h) <= side:
            return []
        tw, th = min(w, side), min(h, side)
        return [(x, y, tw, th) for y in sorted({0, h - th}) for x in sorted({0, w - tw})]

    @staticmethod
    def recover_consensus(objects, proposals, size, limit, action_id, zoom=()):
        """Keep the primary detections intact. Grid phase alone is not a new view."""
        import cv2
        import numpy as np

        def hull(d):
            return cv2.convexHull(np.float32(d["obb_corners"]))

        existing = [(p, cv2.contourArea(p)) for p in map(hull, objects)]
        # Crowded lots produce many repeatable responses on trailers and roofs.
        if len(objects) >= limit or sum(a for _, a in existing) >= 0.05 * size[0] * size[1]:
            return [], {}

        def conflicts(p, area):
            return any(cv2.intersectConvexConvex(p, q)[0] >= 0.25 * min(area, a) for q, a in existing)

        raw = [(p, hull(p)) for p in proposals if not p["clipped_to_tile"]]
        added, proof = [], {}
        for d in sorted(zoom, key=lambda item: -item["score"]):
            if len(objects) + len(added) >= limit:
                break
            p = hull(d)
            area = cv2.contourArea(p)
            if area <= 0 or conflicts(p, area):
                continue
            cid = f"{action_id}:d{len(objects) + len(added)}"
            proof[cid] = dict(tile=d["zoom_tile"], peak=round(d["score"], 4))
            added.append(dict(d, refinement="zoom_tile"))
            existing.append((p, area))
        for d, poly in sorted(raw, key=lambda item: -item[0]["score"]):
            if d["score"] < 0.05 or len(objects) + len(added) >= limit:
                break
            beam, length = sorted(cv2.minAreaRect(poly)[1])
            if beam < 3 or length < 1.5 * beam:
                continue
            area = cv2.contourArea(poly)
            if conflicts(poly, area):
                continue
            views = {}
            for other, q in raw:
                inter = cv2.intersectConvexConvex(poly, q)[0]
                if inter < 0.45 * (area + cv2.contourArea(q) - inter):
                    continue
                view = other.get("rotation_deg", 0), other.get("inference_size", 0)
                views[view] = max(views.get(view, 0), other["score"])
            if len(views) < 3 or len({angle for angle, _ in views}) < 2 or sum(views.values()) < 0.12:
                continue
            cid = f"{action_id}:d{len(objects) + len(added)}"
            proof[cid] = dict(
                views=len(views), directions=len({a for a, _ in views}), peak=round(d["score"], 4)
            )
            added.append(
                dict(
                    d,
                    refinement="view_consensus",
                    supporting_views=len(views),
                    support=[dict(angle=a, size=z, score=v) for (a, z), v in views.items()],
                )
            )
            existing.append((poly, area))
        return added, proof

    @classmethod
    def join_hulls(cls, objects, width, height):
        """Join overlapping fore/aft fragments, never bridge a gap between vessels."""
        import cv2
        import numpy as np

        segments = []
        for i, d in enumerate(objects):
            if d.get("refinement") or d["clipped_to_tile"] or d["score"] < 0.20:
                continue
            p = np.float32(d["obb_corners"])
            edges = p - np.roll(p, 1, axis=0)
            lengths = np.linalg.norm(edges, axis=1)
            length, beam = max(lengths), min(lengths)
            if beam < 6 or length < max(48, 4.5 * beam):
                continue
            segments.append((i, p, edges[lengths.argmax()] / length, length, beam))
        pairs = []
        for idx, (i, p, u, a, b) in enumerate(segments):
            for j, q, v, c, d in segments[:idx]:
                if abs(u @ v) < 0.996 or min(b, d) < 0.74 * max(b, d) or min(a, c) < 0.55 * max(a, c):
                    continue
                if max(objects[i]["score"], objects[j]["score"]) < 0.55:
                    continue
                axis = u + (v if u @ v > 0 else -v)
                axis /= np.linalg.norm(axis)
                delta = p.mean(0) - q.mean(0)
                across = abs(delta @ [-axis[1], axis[0]])
                overlap = ((a + c) * 0.5 - abs(axis @ delta)) / min(a, c)
                if across > 0.3 * min(b, d) or not 0.05 <= overlap <= 0.32:
                    continue
                rect = cv2.minAreaRect(np.vstack((p, q)))
                if max(rect[1]) < 8 * min(rect[1]) or min(rect[1]) > 1.32 * max(b, d):
                    continue
                box = cls._detection(
                    cv2.boxPoints(rect).tolist(), max(objects[i]["score"], objects[j]["score"]), width, height
                )
                if box and not box["clipped_to_tile"]:
                    pairs.append((i, j, box))
        # A chain of compatible segments is ambiguous. Only contract isolated pairs.
        from collections import Counter

        degree = Counter(k for i, j, _ in pairs for k in (i, j))
        result = list(objects)
        for i, j, box in pairs:
            if degree[i] == degree[j] == 1:
                result[j] = dict(
                    box,
                    refinement="joined_hull",
                    fragments=[
                        dict(corners=objects[k]["obb_corners"], score=objects[k]["score"]) for k in (j, i)
                    ],
                )
                result[i] = None
        return [d for d in result if d is not None]

    @staticmethod
    def check_zoom(image, rows, weak, conf, recover, primary=()):
        """Validate detail using unscaled source pixels and non-tile evidence."""
        import cv2
        import numpy as np

        accepted, shoreline, isolated = [], [], []
        primary_sizes = [max(cv2.minAreaRect(np.float32(p["obb_corners"]))[1]) for p in primary]
        typical = float(np.percentile(primary_sizes, 40)) if len(primary_sizes) >= 3 else 0
        refs = [(cv2.convexHull(np.float32(d["obb_corners"])), d) for d in weak]
        for row in rows:
            p = np.float32(row["obb_corners"])
            edges = p - np.roll(p, 1, axis=0)
            lengths = np.linalg.norm(edges, axis=1)
            idx = lengths.argmax()
            length, beam = max(lengths), min(lengths)
            if beam < 3:
                continue
            # Compare the middle of the deck to both flanks, ignoring tip pixels.
            grid = (
                p.mean(0)
                + np.linspace(-0.43, 0.43, 31)[:, None, None] * edges[idx]
                + np.linspace(-1.4, 1.4, 15)[None, :, None] * edges[(idx + 1) % 4]
            )
            strip = cv2.remap(
                image, grid.astype(np.float32), None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101
            )
            light = cv2.cvtColor(strip, cv2.COLOR_BGR2GRAY)
            deck = np.median(light[:, 6:9])
            flank = np.median(light[:, [2, 3, 4, 10, 11, 12]])
            # A narrow, flat continuation of a pier beside a brighter parallel hull.
            if length >= 3 * beam and abs(deck - flank) < 18 and np.std(light[:, 7]) < 28:
                continue
            poly = cv2.convexHull(p)
            support = []
            for q, d in refs:
                inter = cv2.intersectConvexConvex(poly, q)[0]
                if inter >= 0.42 * (cv2.contourArea(poly) + cv2.contourArea(q) - inter):
                    support.append(d)
            if row["clipped_to_tile"] and (not support or row["score"] < conf):
                continue
            if recover and length > 75 and abs(deck - flank) < 10 and row["score"] < 0.3:
                continue
            if row["score"] < conf:
                if typical and (
                    length < min(0.7 * typical, 22) or (row.get("edge_support") and 0 < len(support) < 3)
                ):
                    continue
                if not recover or length > 55 or beam < 5 or length < 1.6 * beam:
                    continue
                # Require either scale corroboration with real deck contrast or
                # a high-scoring fragment in the adjacent overlapping crop.
                views = {(d.get("rotation_deg", 0), d.get("inference_size", 0)) for d in support}
                corroborated = (
                    support
                    and deck - flank >= 14
                    and (
                        max([row["score"]] + [d["score"] for d in support]) >= 0.01
                        or (len(views) >= 3 and deck - flank >= 45)
                    )
                )
                solitary = False
                if (
                    not primary
                    and not corroborated
                    and not row.get("edge_support")
                    and length <= 20
                    and beam <= 10
                    and deck - flank >= 20
                    and np.std(light[:, 6:9]) >= 35
                ):
                    if row["score"] >= 0.01:
                        solitary = True
                    elif deck - flank >= 50 and row.get("zoom_tile"):
                        # Overlap is useful only when two distinct tiles support
                        # the same small hull, well away from their cut edges.
                        for alt in rows:
                            if alt.get("zoom_tile") == row["zoom_tile"]:
                                continue
                            q = cv2.convexHull(np.float32(alt["obb_corners"]))
                            inter = cv2.intersectConvexConvex(poly, q)[0]
                            if inter > 0.65 * (cv2.contourArea(poly) + cv2.contourArea(q) - inter):
                                solitary = True
                                break
                    if solitary:
                        # Reject linear markings that continue beyond either tip.
                        tips = (
                            p.mean(0)
                            + np.array([-0.5, 0.5])[:, None, None] * edges[idx]
                            + np.linspace(-0.25, 0.25, 5)[None, :, None] * edges[(idx + 1) % 4]
                        )
                        ends = cv2.remap(image, np.float32(tips), None, cv2.INTER_LINEAR)
                        if (
                            light[5:-5, 6:9].mean() - cv2.cvtColor(ends, cv2.COLOR_BGR2GRAY).mean(1).max()
                            >= 12
                        ):
                            isolated.append(
                                dict(
                                    row,
                                    deck_contrast=round(float(deck - flank), 1),
                                    full_support=len(support),
                                    tip_check=True,
                                )
                            )
                if not corroborated and not (row.get("edge_support") and deck - flank >= 14):
                    # Track similar covered boats along the same bank. Require a
                    # smooth blue flank, a textured hull and a distinct land side.
                    if length <= 40 and np.std(light[:, 6:9]) >= 30 and not row["clipped_to_tile"]:
                        for band, other in ((strip[:, :3], strip[:, -3:]), (strip[:, -3:], strip[:, :3])):
                            water = band.astype(float).mean(2)
                            b, g, r = np.median(band, axis=(0, 1))
                            if (
                                b - r >= 30
                                and g > r
                                and water.std() < 8
                                and np.median(other.mean(2)) > np.median(water) + 25
                                and np.percentile(strip[:, 6:9].mean(2), 20) < np.median(water) + 10
                            ):
                                shoreline.append(
                                    dict(
                                        row,
                                        deck_contrast=round(float(deck - flank), 1),
                                        full_support=len(support),
                                        bank_context=True,
                                    )
                                )
                                break
                    continue
            accepted.append(dict(row, deck_contrast=round(float(deck - flank), 1), full_support=len(support)))
        # A shoreline cue alone cannot start or propagate a new group.
        anchors = [
            cv2.minAreaRect(np.float32(d["obb_corners"]))
            for d in accepted
            if d.get("edge_support") and not d["clipped_to_tile"]
        ]
        for d in shoreline:
            center, size, _ = cv2.minAreaRect(np.float32(d["obb_corners"]))
            for origin, shape, _ in anchors:
                ratios = np.sort(size) / np.sort(shape)
                if (
                    min(ratios) >= 0.7
                    and max(ratios) <= 1.4
                    and max(shape) < math.dist(center, origin) < 6 * max(shape)
                ):
                    accepted.append(d)
                    break
        return accepted or isolated

    def apply(self, params, context, action_id):
        self.validate_params(params, context)
        try:
            model = self._load()
        except UnsupportedParams as error:
            return self.result(action_id, "unsupported", error=str(error), cost={"calls": 0, "pixels": 0.0})
        _, path, transform = context.require_image(params["input_action_id"])
        width, height = transform["local_size"]
        conf, limit = params.get("conf", 0.25), params.get("max_detections", 25)
        started = time.monotonic()
        if self.tiled_count(params, transform):
            from .ship_tiles import detect, load_image

            return detect(
                self, model, load_image(path, (width, height)), transform, params, action_id, started
            )
        sizes = self.scales(width, height)
        recover = (
            self.multiscale
            and params.get("refine_hulls")
            and params.get("recover_weak", True)
            and transform.get("scale") == 1
            and 0.05 <= conf <= 0.25
        )
        tiles = self.zoom_tiles(params, transform)
        floor = (0.0015 if tiles else 0.015) if recover else conf
        candidates_weak, seeds = [], []
        detections, passes = [], []
        for size in sizes:
            seed_view = recover and tiles and size == self.imgsz
            args = (model, path, (width, height), 0.00075 if seed_view else floor, limit)
            batch = self.infer_local(*args) if size == self.imgsz else self.infer_local(*args, imgsz=size)
            if seed_view:
                seeds = [d for d in batch if d["score"] < 0.01 and not d["clipped_to_tile"]]
                batch = [d for d in batch if d["score"] >= floor]
            if len(sizes) > 1:
                for det in batch:
                    det["inference_size"] = size
            if recover:
                candidates_weak.extend(d for d in batch if d["score"] < conf)
                batch = [d for d in batch if d["score"] >= conf]
            detections.extend(batch)
            passes.append({"imgsz": size, "n_detections": len(batch)})
        calls, pixels = self.estimate_work(params, context)
        refine = params.get("refine_hulls", False)
        grid = {}
        image = None
        detail, carrier = {}, None
        if params.get("dense") or refine:
            offsets = self.grid_offsets(params, transform)
            groups, stats = [], []
            if recover and tiles and len(offsets) > 1:
                import cv2
                import numpy as np

                if any(
                    d["clipped_to_tile"]
                    and d["score"] >= 0.035
                    and cv2.contourArea(np.float32(d["obb_corners"])) >= 0.2 * width * height
                    for d in detections + candidates_weak
                ):
                    detail["deck"] = []
                elif not detections and max(width, height) <= 768:
                    detail.update(views={}, threshold=conf)
            for phase, offset in enumerate(offsets):
                if "views" in detail:
                    x, y = transform["origin"]
                    detail["anchor"] = (90 * phase, 16 * round(x / 16) - x, 16 * round(y / 16) - y)
                proposals = list(detections)
                image = self.review_views(
                    model,
                    path,
                    width,
                    height,
                    proposals,
                    passes,
                    floor,
                    limit,
                    refine,
                    offset,
                    image,
                    **({"detail": detail} if detail else {}),
                )
                if recover:
                    cursor = len(detections)
                    for view in passes[-4:]:
                        end = cursor + view["n_detections"]
                        weak = [p for p in proposals[cursor:end] if p["score"] < conf]
                        candidates_weak.extend(weak)
                        view["n_detections"] -= len(weak)
                        cursor = end
                    proposals = [p for p in proposals if p["score"] >= conf]
                group = self.merge_dense(proposals, limit)
                if refine:
                    group = self.refine_hulls(image, group, passes[-1]["rotation_deg"], proposals, offset)[
                        :limit
                    ]
                groups.append(group)
                if len(offsets) > 1:
                    stats.append(
                        dict(
                            offset=list(offset), count=len(group), support=self.grid_support(group, proposals)
                        )
                    )
            selected = max(range(len(stats)), key=lambda i: stats[i]["support"]) if stats else 0
            detections = groups[selected]
            if stats:
                grid = dict(grid_selection=dict(stride=8, groups=stats, selected=selected))
            if refine and len(detections) >= 3:
                detections, removed = self.suppress_bridges(detections)
                if removed:
                    grid["suppressed_bridges"] = removed
        elif len(sizes) > 1:
            detections = self.merge_scales(detections, limit)
        if (
            self.multiscale
            and params.get("shoreline", True)
            and conf <= 0.25
            and transform.get("scale") == 1
            and not any(p["n_detections"] for p in passes)
            and min(width, height) >= 64
            and width * height <= 2048**2
        ):
            import cv2

            from .shore_hulls import marina_hulls

            if image is None:
                image = cv2.imread(str(path))
            if image is None or image.shape[:2] != (height, width):
                raise ValueError("岸边复查图像与裁剪尺寸不一致")
            candidates = marina_hulls(image)
            for corners, support, kind in candidates[:limit]:
                box = self._detection(corners, support, width, height)
                if box is not None:
                    detections.append(dict(box, refinement=kind, score_kind="shore_pixel_support"))
            grid["shoreline_review"] = dict(
                trigger="no_model_proposals",
                candidates=len(candidates),
                source="image_geometry",
                returned=len(detections),
            )
        if refine and self.multiscale and len(detections) >= 2:
            before = len(detections)
            detections = self.join_hulls(detections, width, height)
            if before != len(detections):
                grid["joined_pairs"] = before - len(detections)
        if recover and tiles:
            import cv2

            from .hull_profile import (
                companion_tenders,
                dark_pairs,
                deck_context,
                matched_decks,
                moored_group,
                parallel_pair,
                partial_carrier,
                pier_artifacts,
                same_partial_hull,
                split_run,
                tenders,
            )

            gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
            if grid.get("joined_pairs"):
                bad = pier_artifacts(gray, detections)
                grid["suppressed_pier_fragments"] = len(bad)
                detections = [d for i, d in enumerate(detections) if i not in bad]
            elif len(detections) == 1:
                split = split_run(gray, detections[0], self._detection)
                if split and len(split) <= limit:
                    detections = split
        zoom, edge = [], []
        if "deck" in detail and len(detections) <= 1:
            carrier = deck_context(detections + candidates_weak, gray.size)
            if (
                detections
                and detections[0]["clipped_to_tile"]
                and cv2.contourArea(np.float32(detections[0]["obb_corners"])) >= 0.2 * gray.size
            ):
                carrier = detections[0]
        turn = recover and not detections and carrier is None
        tile_image = image
        dx = dy = 0
        matches = matched_decks(gray, detail["views"], self._detection) if "views" in detail and turn else []
        if carrier or matches:
            # Align overlapping crops to the same source grid. Ignore proposals
            # on synthetic boundaries after transforming back to the real crop.
            ox, oy = transform["origin"]
            dx, dy = 16 * round(ox / 16) - ox, 16 * round(oy / 16) - oy
            tile_image = cv2.warpAffine(
                image,
                np.float32([[1, 0, -dx], [0, 1, -dy]]),
                (width, height),
                flags=cv2.INTER_NEAREST,
                borderMode=cv2.BORDER_REPLICATE,
            )
            grid["zoom_grid_offset"] = [dx, dy]
        for x, y, tw, th in tiles:
            import cv2
            import numpy as np

            tile = tile_image[y : y + th, x : x + tw]
            if turn:
                tile = cv2.rotate(tile, cv2.ROTATE_90_CLOCKWISE)
            batch = self.infer_local(
                model, tile, (tile.shape[1], tile.shape[0]), 0.001 if turn else floor, limit
            )
            for d in batch:
                corners = [
                    [py + x + dx, th - px + y + dy] if turn else [px + x + dx, py + y + dy]
                    for px, py in d["obb_corners"]
                ]
                row = self._detection(corners, d["score"], width, height)
                if row:
                    left, top, right, bottom = row["bbox"]
                    if (dx or dy) and (row["clipped_to_tile"] or d["clipped_to_tile"]):
                        continue
                    if (
                        (x and left < x + dx + 2)
                        or (y and top < y + dy + 2)
                        or (x + tw < width and right > x + dx + tw - 2)
                        or (y + th < height and bottom > y + dy + th - 2)
                    ):
                        if row["score"] >= conf:
                            edge.append(cv2.convexHull(np.float32(corners)))
                        continue
                    cx, cy = np.mean(corners, axis=0)
                    if 0 <= cx < width and 0 <= cy < height:
                        zoom.append(dict(row, zoom_tile=[x + dx, y + dy, tw, th]))
            passes.append(
                dict(
                    imgsz=self.imgsz,
                    zoom_tile=[x, y, tw, th],
                    clockwise=90 if turn else 0,
                    n_detections=len(batch),
                )
            )
        if zoom:
            for row in zoom:
                poly = cv2.convexHull(np.float32(row["obb_corners"]))
                row["edge_support"] = any(
                    cv2.intersectConvexConvex(poly, q)[0] >= 0.4 * cv2.contourArea(poly) for q in edge
                )
            if recover and (carrier or len(detections) == 1) and len(detections) < limit:
                parent = carrier or detections[0]
                anchors = tenders(gray, parent, zoom, candidates_weak)
                if carrier and anchors:
                    peers = companion_tenders(gray, parent, anchors, detail["deck"])
                    grid["deck_context"] = dict(views=len(detail["deck"]), peers=len(peers))
                    # Do not remove a real primary if its supporting group would
                    # be cut short by max_detections. Keep the original geometry.
                    if len(anchors) + len(peers) <= limit:
                        host = partial_carrier(parent, anchors, peers, gray.shape)
                        if host:
                            grid["deck_context"].update(
                                host=host,
                                review=(
                                    "外框越过窗口边界，作为甲板环境保留。请以无编号原图核对各独立小艇；"
                                    "通用检测覆盖同一截断外框不构成新增完整船体的证据。"
                                ),
                            )
                            if detections and same_partial_hull(detections[0], parent):
                                host["excluded_candidate"] = detections.pop(0)["obb_corners"]
                    anchors.extend(peers)
                    # Responses on deck hardware need the same corroboration as the tenders.
                    zoom = [
                        q
                        for q in zoom
                        if cv2.pointPolygonTest(
                            np.float32(parent["obb_corners"]), tuple(np.mean(q["obb_corners"], axis=0)), False
                        )
                        < 0
                    ]
                detections.extend(anchors[: limit - len(detections)])
            zoom = self.check_zoom(image, zoom, candidates_weak + matches, conf, recover, detections)
            grid["zoom_verified"] = len(zoom)
        if recover and tiles:
            candidates_weak = [d for d in candidates_weak if d["score"] >= 0.015]
        if (candidates_weak or zoom) and not grid.get("shoreline_review", {}).get("returned"):
            added, proof = self.recover_consensus(
                detections, candidates_weak, (width, height), limit, action_id, zoom
            )
            detections.extend(added)
            grid["weak_review"] = dict(
                floor=max(0.015, floor) if recover else floor,
                zoom_floor=0.001 if turn else floor if tiles else None,
                proposals=len(candidates_weak),
                accepted=proof,
            )
        if recover and tiles and not detections and params.get("shoreline", True) and limit >= 2:
            aligned = [r for r in detail.get("views", {}).get(0, []) if 0.00075 <= r["score"] < 0.01]
            pairs = (
                dark_pairs(gray, self._detection)
                or parallel_pair(gray, seeds, self._detection)
                or parallel_pair(gray, aligned, self._detection)
            )
            grid["pair_review"] = dict(seed_floor=0.00075, seeds=len(seeds), returned=len(pairs))
            if 2 <= len(pairs) <= limit:
                detections = pairs
        if "views" in detail and detections and limit - len(detections) >= 2:
            peers = moored_group(gray, detail["views"], detections, self._detection)
            if peers and len(detections) + len(peers) <= limit:
                detections.extend(peers)
        if self.multiscale and detections and (refine or "shoreline_review" in grid):
            evidence = self.hull_evidence(detections, action_id)
            if evidence:
                grid["hull_evidence"] = evidence
        return self.result(
            action_id,
            "success",
            structured={
                "detection_sets": [
                    {
                        "source_action_id": params["input_action_id"],
                        "transform": transform,
                        "detections": detections,
                    }
                ],
                "n_detections": len(detections),
                "inference": {
                    "mode": "hull_detail"
                    if refine
                    else "dense"
                    if params.get("dense")
                    else "multiscale"
                    if len(sizes) > 1
                    else "full_window",
                    "plan_n_tiles": 1,
                    "zoom_tiles": len(tiles),
                    "imgsz": self.imgsz,
                    "passes": passes,
                    **grid,
                    "device": self.device,
                    "model_sha256": self.model_sha256,
                    "conf": conf,
                    "max_detections": limit,
                    "image_size": [width, height],
                    "obb_coordinate_space": "input_image_pixels",
                    "bbox_conversion": "axis_aligned_envelope_clipped_to_input_image",
                },
            },
            cost={"calls": calls, "pixels": pixels, "wall_time_s": time.monotonic() - started},
        )


def _factory(options):
    return ShipObbDetectorTool(**options)


register_tool_factory(ShipObbDetectorTool.name, _factory)
