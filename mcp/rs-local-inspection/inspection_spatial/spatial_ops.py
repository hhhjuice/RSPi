"""Spatial operations on candidate metadata. Never read the question, image, annotation or run identifier."""

import math
import re
import time

from .config import DETECTORS
from inspection_backend.modules.region_answer import candidates
from inspection_backend.schemas import validate_bbox, is_number
from inspection_backend.tools import register_tool_factory
from inspection_backend.tools.base import Tool, UnsupportedParams

OPERATIONS = {
    "spatial_group": "rows 按 y 分行，columns 按 x 分列，可用 angle_deg 旋转投影轴。指定 gap_px 为相邻投影点最大间隔，超过则另起组。行从上到下，列从左到右。",
    "spatial_sort": "按当前候选中心沿指定方向排序，可指定旋转轴。limit 从排序首项起截取。并列时保持输入顺序。",
    "spatial_filter": "按原图像素筛选中心满足全部坐标范围的候选。x_min 等含等号，roi 为左闭右开。至少给一个条件。",
    "spatial_subset": "取候选子集。按已有顺序取 start 到 end（从1开始，含两端），或明确指定 candidate_ids。可单独指定 group_index。",
}
DIRECTIONS = ("left_to_right", "right_to_left", "top_to_bottom", "bottom_to_top")
N = dict(type="integer", minimum=1)
POINT = dict(type="number")
ANGLE = dict(type="number", minimum=-180, maximum=180, description="原图 x 轴顺时针旋转度数，默认0")
CID = dict(type="array", minItems=1, uniqueItems=True, items=dict(type="string"))
BOX = dict(type="array", minItems=4, maxItems=4, items=dict(type="integer"))
FIELDS = {
    "spatial_group": (
        dict(
            axis=dict(type="string", enum=["rows", "columns"]),
            gap_px=dict(type="number", minimum=0),
            angle_deg=ANGLE,
        ),
        ["axis", "gap_px"],
    ),
    "spatial_sort": (
        dict(direction=dict(type="string", enum=list(DIRECTIONS)), limit=N, angle_deg=ANGLE),
        ["direction"],
    ),
    "spatial_filter": (dict(roi=BOX, x_min=POINT, x_max=POINT, y_min=POINT, y_max=POINT), []),
    "spatial_subset": (dict(start=N, end=N, candidate_ids=CID), []),
}


def require(condition, msg):
    if not condition:
        raise UnsupportedParams(msg)


def resolve(ctx, ref):
    """Rehydrate candidate coordinates from the original validated detection, not a model payload."""
    require(isinstance(ref, str) and re.fullmatch(r"a[0-9]+", ref), "请提供检测或空间回执的动作编号")
    source = ctx.require_result(ref)
    require(
        source.action_id == ref and source.provenance == "real" and source.status == "success",
        "仅限真实成功回执",
    )
    chained = source.tool_name in OPERATIONS
    origin = source.structured["root_id"] if chained else ref
    det = ctx.require_result(origin)
    require(
        det.action_id == origin and det.status == "success" and det.provenance == "real", "无有效检测来源"
    )
    require(det.tool_name in DETECTORS, "请引用原始检测器或空间运算回执，不能引用融合、绘图或视觉意见")
    sets = det.structured.get("detection_sets")
    require(isinstance(sets, list) and sets, "需要检测回执，不能使用图像、切片或文字观察编号")
    for group in sets:
        _, _, tr = ctx.require_image(group.get("source_action_id"))
        require(tr == group.get("transform") and tr.get("scale", 1) > 0, "坐标变换不匹配")
    table = {}
    try:
        for r in candidates(origin, det, None):
            x, y, u, v = r["bbox"]
            require(all(is_number(k) for k in (x, y, u, v)) and x < u and y < v, "检测框非法")
            table[r["candidate_id"]] = dict(
                id=r["candidate_id"], center=[(x + u) / 2, (y + v) / 2], bbox=r["bbox"], label=r["label"],
                score=r["score"], **({"obb": r["obb"]} if "obb" in r else {})
            )
    except (KeyError, TypeError, ValueError) as err:
        raise UnsupportedParams(str(err)) from err
    ids = source.structured["candidate_ids"] if chained else list(table)
    require(len(ids) == len(set(ids)) and all(k in table for k in ids), "空间回执引用非法")
    groups = source.structured.get("groups", []) if chained else []
    return origin, table, ids, groups


class SpatialTool(Tool):
    module = "证据整合"
    version = "spatial-ops-v1"
    output_kind = "generic"
    scheduler_visible = True
    preconditions = "input_action_id 引用本会话单次真实检测或空间动作。按原图外接框中心计算，左上为原点。"
    limits = "不新增检测。输出 root_id 为检测证据，candidate_ids 为有序子集。空筛选不等于零检出。"

    def __init__(self, name):
        self.name = name
        self.description = OPERATIONS[name]

    def params_schema(self):
        fields, required = FIELDS[self.name]
        props = dict(
            input_action_id=dict(type="string", pattern="^a[0-9]+$", description="检测或空间动作编号"),
            group_index=dict(**N, description="仅直接引用 spatial_group 时可传，从1开始。排序、筛选后不沿用旧组号"),
            **fields
        )
        return dict(
            type="object",
            properties=props,
            required=["input_action_id", *required],
            additionalProperties=False,
        )

    def compute(self, p, ctx):
        schema = self.params_schema()
        require(set(schema["required"]) <= set(p) <= set(schema["properties"]), "参数缺失或多余")
        for k in ("group_index", "limit", "start", "end"):
            if k in p:
                require(type(p[k]) is int and p[k] >= 1, k + " 应为正整数")
        angle = p.get("angle_deg", 0)
        require(is_number(angle) and -180 <= angle <= 180, "角度须为 -180 到 180 度")
        root, table, ids, prior = resolve(ctx, p["input_action_id"])
        if "group_index" in p:
            require(p["group_index"] <= len(prior), "须引用分组动作和有效的组序号")
            ids = prior[p["group_index"] - 1]
        cs, sn = math.cos(math.radians(angle)), math.sin(math.radians(angle))

        def axis(k, vertical):
            x, y = table[k]["center"]
            return round(y * cs - x * sn if vertical else x * cs + y * sn, 8)

        groups = []
        before = list(ids)
        if self.name == "spatial_group":
            gap = p["gap_px"]
            require(is_number(gap) and gap >= 0 and p["axis"] in ("rows", "columns"), "轴或分组间距非法")
            metric = lambda k: axis(k, p["axis"] == "rows")
            ids = sorted(ids, key=metric)
            for key in ids:
                if not groups or metric(key) - metric(groups[-1][-1]) > gap:
                    groups.append([])
                groups[-1].append(key)
        elif self.name == "spatial_sort":
            direction = p["direction"]
            require(direction in DIRECTIONS, "排序方向无效")
            ids = sorted(
                ids,
                key=lambda k: axis(k, direction in DIRECTIONS[2:]),
                reverse=direction in ("right_to_left", "bottom_to_top"),
            )[: p.get("limit")]
        elif self.name == "spatial_filter":
            require(set(p) & set(FIELDS[self.name][0]), "缺少筛选条件")
            for k in ("x_min", "x_max", "y_min", "y_max"):
                if k in p:
                    require(is_number(p[k]), "坐标须为有限数值")
            x0, x1 = p.get("x_min", -math.inf), p.get("x_max", math.inf)
            y0, y1 = p.get("y_min", -math.inf), p.get("y_max", math.inf)
            require(x0 <= x1 and y0 <= y1, "上下限颠倒")
            box = p.get("roi")
            if "roi" in p:
                require(
                    isinstance(box, list) and len(box) == 4 and all(type(n) is int for n in box),
                    "需要原图整数范围",
                )
                try:
                    validate_bbox(box, ctx.asset.width, ctx.asset.height)
                except ValueError as e:
                    raise UnsupportedParams(str(e)) from e

            def inside(k):
                x, y = table[k]["center"]
                return (
                    x0 <= x <= x1
                    and y0 <= y <= y1
                    and (not box or box[0] <= x < box[2] and box[1] <= y < box[3])
                )

            ids = [k for k in ids if inside(k)]
        elif "candidate_ids" in p:
            chosen = p["candidate_ids"]
            require(
                "start" not in p
                and "end" not in p
                and isinstance(chosen, list)
                and chosen
                and all(isinstance(k, str) and k in ids for k in chosen)
                and len(set(chosen)) == len(chosen),
                "候选编号错误、重复或混用序号",
            )
            ids = list(chosen)
        else:
            require(set(p) & {"start", "end", "group_index"}, "需要指定组、序号区间或候选编号")
            first, last = p.get("start", 1), p.get("end", len(ids))
            require(first <= last <= len(ids), "序号超出当前候选集")
            ids = ids[first - 1 : last]
        detection = ctx.require_result(root)
        sources = [
            dict(image_id=group["source_action_id"], roi=group["transform"]["roi_effective"])
            for group in detection.structured["detection_sets"]
        ]
        return dict(
            root_id=root,
            detector=detection.tool_name,
            sources=sources,
            coordinates="原图像素 XYXY，center 为外接框中心，obb 为原图四角坐标",
            detection_count=len(table),
            selection_state="selected" if ids else "empty_selection" if table else "zero_detections",
            parent_id=p["input_action_id"],
            input_count=len(before),
            count=len(ids),
            candidate_ids=ids,
            items=[table[k] for k in ids],
            groups=groups,
            excluded_ids=[k for k in before if k not in ids],
            operation=self.name,
            parameters=p,
        )

    def validate_params(self, params, ctx):
        self.compute(params, ctx)

    def estimate_work(self, params, ctx):
        return 1, 0.0

    def apply(self, params, ctx, action_id):
        start = time.monotonic()
        result = self.compute(params, ctx)
        return self.result(
            action_id,
            "success",
            structured=result,
            cost=dict(calls=1, pixels=0.0, wall_time_s=time.monotonic() - start),
        )


def factory(name):
    def build(options):
        if options:
            raise ValueError("空间工具没有模型或部署参数")
        return SpatialTool(name)

    return build


for op in OPERATIONS:
    register_tool_factory(op, factory(op))
