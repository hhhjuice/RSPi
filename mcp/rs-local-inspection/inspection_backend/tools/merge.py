"""合并与计数：先把各检测统一到原图坐标，再去重。

合并规则（可解释、保守；标签必须**完全相等**，不做子串匹配）：
1. IoU >= nms_iou：同一对象的高度重叠框（跨窗/跨切片重复）。
2. 切边包含：小框至少 contain_ratio 落在大框内，且其中至少一个贴着它来源窗口/切片的边缘
   （只有被窗口切开的同一对象才会以"碎片"形式出现）。并入后保留框取并集。
2b. 同线相邻碎片：两个框分别贴着**同一条窗口边界线**的两侧（一个贴上窗底边、一个贴下窗顶边，
   或左右同理），沿边界方向的投影重叠 >= adjacent_overlap，且在法向间隔不超过 2*edge_px。
   这是同一对象被不重叠窗口切成两段的情形。并入后保留框取并集。
   残余风险：两架不同的飞机恰好隔着窗口线首尾紧贴会被误并（需要法向间隔 <= 2*edge_px）。
3. 嵌套观察的跨尺度重复：两次观察的来源窗口互为包含（如整区粗查 + 局部放大精查），
   小框至少 contain_ratio 落在大框内且其中心在大框内。保留**有效分辨率更高**的那个框。

不满足上述条件的"小框落在大框内"（例如同一窗口里相邻的两架飞机、大框偏松）不合并：
宁可多计也不凭几何臆断同一对象。覆盖情况见 tests/test_merge.py。
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from ..schemas import (
    ToolResult,
    bbox_area,
    bbox_intersection_area,
    bbox_iou,
    bbox_union,
    canonical_label,
    is_number,
    local_to_source,
    validate_bbox,
)
from .base import Tool, ToolContext, UnsupportedParams


def _inside_ratio(small: List[float], large: List[float]) -> float:
    a = bbox_area(small)
    return bbox_intersection_area(small, large) / a if a > 0 else 0.0


def _center_inside(small: List[float], large: List[float]) -> bool:
    cx, cy = (small[0] + small[2]) / 2.0, (small[1] + small[3]) / 2.0
    return large[0] <= cx <= large[2] and large[1] <= cy <= large[3]


def _edge_adjacent(a: Dict[str, Any], b: Dict[str, Any], edge_px: float, min_overlap: float) -> bool:
    """规则 2b：a 与 b 是否为被同一条窗口边界线切开的相邻碎片。"""
    for top, bottom in ((a, b), (b, a)):  # 水平边界线：top 在上、bottom 在下
        rt, rb = top.get("obs_roi"), bottom.get("obs_roi")
        if rt and rb and rt[3] == rb[1] and "b" in top["edges"] and "t" in bottom["edges"]:
            if abs(top["bbox"][3] - rt[3]) > edge_px or abs(bottom["bbox"][1] - rb[1]) > edge_px:
                continue
            gap = bottom["bbox"][1] - top["bbox"][3]
            ix = min(top["bbox"][2], bottom["bbox"][2]) - max(top["bbox"][0], bottom["bbox"][0])
            wt, wb = top["bbox"][2] - top["bbox"][0], bottom["bbox"][2] - bottom["bbox"][0]
            if -edge_px <= gap <= 2 * edge_px and wt > 0 and wb > 0 and ix / min(wt, wb) >= min_overlap:
                return True
    for left, right in ((a, b), (b, a)):  # 垂直边界线
        rl, rr = left.get("obs_roi"), right.get("obs_roi")
        if rl and rr and rl[2] == rr[0] and "r" in left["edges"] and "l" in right["edges"]:
            if abs(left["bbox"][2] - rl[2]) > edge_px or abs(right["bbox"][0] - rr[0]) > edge_px:
                continue
            gap = right["bbox"][0] - left["bbox"][2]
            iy = min(left["bbox"][3], right["bbox"][3]) - max(left["bbox"][1], right["bbox"][1])
            hl, hr = left["bbox"][3] - left["bbox"][1], right["bbox"][3] - right["bbox"][1]
            if -edge_px <= gap <= 2 * edge_px and hl > 0 and hr > 0 and iy / min(hl, hr) >= min_overlap:
                return True
    return False


def _nested(roi_a: Optional[List[int]], roi_b: Optional[List[int]], min_area_ratio: float = 1.5) -> bool:
    """两次观察是否为"粗查区域 ⊃ 精查子区域"。两个窗口必须一大一小：同一个窗口（或面积几乎
    相同的窗口）不算嵌套——否则同窗里"小框落在大框内"会被误当成跨尺度重复。"""
    if not roi_a or not roi_b:
        return False
    small, large = (roi_a, roi_b) if bbox_area(roi_a) <= bbox_area(roi_b) else (roi_b, roi_a)
    if bbox_area(large) < min_area_ratio * bbox_area(small):
        return False
    return _inside_ratio([float(v) for v in small], [float(v) for v in large]) >= 0.98


def gather_detections(ctx: ToolContext, input_action_ids: List[str], edge_px: float) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for aid in input_action_ids:
        res = ctx.require_result(aid)
        sets = res.structured.get("detection_sets")
        if not sets:
            raise UnsupportedParams(f"动作 {aid}（{res.tool_name}）没有 detection_sets，不能参与合并")
        inference = res.structured.get("inference") or {}
        imgsz = inference.get("imgsz")
        plane_source = (
            "dota"
            if inference.get("dota_class") == "plane"
            else "airplane"
            if inference.get("adaptive_count_scale")
            else None
        )
        for ds in sets:
            tr = ds.get("transform") or {}
            lw, lh = tr.get("local_size") or [0, 0]
            model_scale = (float(imgsz) / max(lw, lh)) if imgsz and max(lw, lh) else 1.0
            eff_scale = model_scale * float(tr.get("scale", 1.0))
            tiled = inference.get("mode") == "ship_tiles"
            rows = ds["detections"] + ds.get("count_only", []) if tiled else ds["detections"]
            for d in rows:
                lb = [float(v) for v in d["bbox"]]
                src = local_to_source(tr, lb) if tr else lb
                bx0, by0, bx1, by1 = d.get("tile") or [0, 0, lw, lh]
                touches = (
                    lb[0] <= bx0 + edge_px
                    or lb[1] <= by0 + edge_px
                    or lb[2] >= bx1 - edge_px
                    or lb[3] >= by1 - edge_px
                )
                # 相对"观察窗口"（裁剪本身）贴了哪些边：规则 2b 用它判断是否被同一条窗口线切开
                edges = set()
                if lb[0] <= edge_px:
                    edges.add("l")
                if lb[1] <= edge_px:
                    edges.add("t")
                if lb[2] >= lw - edge_px:
                    edges.add("r")
                if lb[3] >= lh - edge_px:
                    edges.add("b")
                out.append(
                    {
                        "bbox": [round(v, 2) for v in src],
                    "label": canonical_label(d.get("label", "")),
                        **(
                            {
                                "ship_poly": [
                                    local_to_source(tr, [x, y, x, y])[:2] for x, y in d["obb_corners"]
                                ]
                            }
                            if tiled
                            else {}
                        ),
                        **({"plane_source": plane_source} if plane_source else {}),
                        "score": float(d.get("score", 0.0)),
                        "source_action_id": aid,
                        "touches_edge": bool(touches),
                        "edges": edges,
                        "obs_roi": tr.get("roi_effective"),
                        "eff_scale": eff_scale,
                        "merged_by": [],
                    }
                )
    return out


def nms_merge(
    dets: List[Dict[str, Any]],
    iou_thr: float = 0.5,
    contain_ratio: float = 0.8,
    edge_px: float = 2.0,
    adjacent_overlap: float = 0.6,
    cross_plane: bool = False,
) -> tuple:
    """返回 (保留对象列表, 合并日志)。贪心：按分数降序（同分按输入顺序），结果与输入顺序无关。"""
    order = sorted(range(len(dets)), key=lambda i: (-dets[i]["score"], i))
    kept: List[Dict[str, Any]] = []
    log: List[Dict[str, Any]] = []
    for i in order:
        d = dict(dets[i])
        target, rule = None, None
        for k in kept:
            if d["label"] != k["label"]:
                continue
            if "ship_poly" in d and "ship_poly" in k:
                # A single tiled result already went through oriented suppression.
                if d["source_action_id"] in k["merge_sources"] or not bbox_intersection_area(
                    d["bbox"], k["bbox"]
                ):
                    continue
                import numpy as np

                from .ship_tiles import same_hull

                if same_hull(np.float32(d["ship_poly"]), np.float32(k["ship_poly"])):
                    target, rule = k, "oriented_ship"
                    break
                continue
            iou = bbox_iou(d["bbox"], k["bbox"])
            if iou >= iou_thr:
                target, rule = k, f"iou={iou:.2f}"
                break
            # The envelope of an oriented plane box can be larger than the
            # direct detection. Require reciprocal center inclusion as well.
            if (
                cross_plane
                and iou >= 0.4
                and d["label"] in ("plane", "airplane")
                and {d.get("plane_source"), k.get("plane_source")} == {"dota", "airplane"}
                and d["source_action_id"] not in k["merge_sources"]
                and _center_inside(d["bbox"], k["bbox"])
                and _center_inside(k["bbox"], d["bbox"])
            ):
                target, rule = k, f"cross_plane_iou={iou:.2f}"
                break
            small, large = (d, k) if bbox_area(d["bbox"]) <= bbox_area(k["bbox"]) else (k, d)
            ratio = _inside_ratio(small["bbox"], large["bbox"])
            if ratio >= contain_ratio and (d["touches_edge"] or k["touches_edge"]):
                target, rule = k, f"edge_cut_containment={ratio:.2f}"
                break
            if _edge_adjacent(d, k, edge_px, adjacent_overlap):
                target, rule = k, "same_boundary_adjacent_fragments"
                break
            if (
                ratio >= contain_ratio
                and _nested(d["obs_roi"], k["obs_roi"])
                and _center_inside(small["bbox"], large["bbox"])
            ):
                target, rule = k, f"nested_cross_scale={ratio:.2f}"
                break
        if target is None:
            d.setdefault("merged_by", [])
            d["merge_sources"] = [d["source_action_id"]]
            d["n_merged"] = 1
            kept.append(d)
            continue
        if rule == "oriented_ship":
            if target["touches_edge"] and not d["touches_edge"]:
                target.update(bbox=d["bbox"], ship_poly=d["ship_poly"])
        elif rule.startswith("edge_cut") or rule.startswith("same_boundary"):
            target["bbox"] = [round(v, 2) for v in bbox_union(d["bbox"], target["bbox"])]
        elif d["eff_scale"] > target["eff_scale"] * 1.05:
            target["bbox"] = list(d["bbox"])  # 同一对象以更高有效分辨率被观察到：保留更清晰的框
            target["eff_scale"] = d["eff_scale"]
        target["touches_edge"] = target["touches_edge"] or d["touches_edge"]
        target["score"] = max(target["score"], d["score"])
        target["n_merged"] += 1
        if d["source_action_id"] not in target["merge_sources"]:
            target["merge_sources"].append(d["source_action_id"])
        target.setdefault("merged_by", []).append(rule)
        log.append(
            {
                "merged": {"bbox": d["bbox"], "source_action_id": d["source_action_id"]},
                "into": target["bbox"],
                "rule": rule,
            }
        )
    kept.sort(key=lambda o: (o["bbox"][1], o["bbox"][0]))
    return kept, log


def view_disagreements(runs, selected, limit=8):
    """Report spatial differences without adding or suppressing any detection."""
    examples = []
    total = 0
    for name, (objects, _) in runs.items():
        for obj in objects:
            missing = [
                other for other, (rows, _) in runs.items()
                if other != name and selected in (name, other)
                and not any(_center_inside(obj["bbox"], row["bbox"]) for row in rows)
            ]
            if not missing:
                continue
            total += 1
            if len(examples) < limit:
                examples.append(dict(view=name, bbox_global=obj["bbox"], score=obj["score"],
                                     center_not_covered_by=missing))
    return {"rows": total, "examples": examples}


def median_plane_view(ctx, ids, label):
    """Verify three distinct full-coverage views before selecting a count."""
    if len(ids) != 3 or len(set(ids)) != 3 or canonical_label(label) not in (None, "airplane"):
        raise UnsupportedParams("三视图要求同一窗口的飞机整窗、飞机切片、DOTA 飞机检测各一份")
    views = {}
    source = None
    for aid in ids:
        result = ctx.require_result(aid)
        groups = result.structured.get("detection_sets", [])
        inf = result.structured.get("inference") or {}
        if (
            result.status != "success"
            or result.provenance != "real"
            or len(groups) != 1
            or not groups[0].get("source_action_id")
            or not groups[0].get("transform")
            or any(canonical_label(d.get("label")) != "airplane" for d in groups[0]["detections"])
        ):
            raise UnsupportedParams("需要具有明确来源的真实飞机检测结果")
        ref = (groups[0]["source_action_id"], groups[0]["transform"])
        if source is not None and source != ref:
            raise UnsupportedParams("三视图必须使用同一次裁剪和变换")
        source = ref
        if result.tool_name == "rd_dota_obb_detector" and inf.get("dota_class") == "plane":
            if len(groups[0]["detections"]) >= inf.get("max_detections", 0):
                raise UnsupportedParams("DOTA 可能已达到候选上限，请提高上限或分区核查")
            key = "dota"
        elif result.tool_name == "airplane_detector" and inf.get("mode") == "full_window":
            key = "full"
        elif (
            result.tool_name == "airplane_detector"
            and inf.get("plan_n_tiles", 0) > 1
            and inf.get("tile_overlap", 0) > 0
        ):
            key = "tiled"
        else:
            raise UnsupportedParams("需要飞机整窗、重叠多块检测、DOTA 飞机整窗检测")
        if key in views:
            raise UnsupportedParams("不能重复同一种视图")
        views[key] = aid
    return views


class MergeCountTool(Tool):
    name = "merge_count"
    version = "merge-v3"
    provenance = "real"
    is_closing = True
    module = "证据整合"
    output_kind = "merged_objects"
    description = "把多次检测统一到原图坐标并去重计数。密集停机坪可用 view_median 比较整窗、重叠切片和 DOTA 三个去重计数。"
    preconditions = "input_action_ids 必须引用成功的检测动作（detection_sets）"
    limits = (
        "合并规则：IoU / 切边包含 / 同线相邻碎片 / 嵌套观察跨尺度；相邻独立对象可能漏并或误并（见设计文档）"
    )

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_ids": {"type": "array", "items": {"type": "string"}},
                "view_median": {
                    "type": "boolean",
                    "default": False,
                    "description": "限同一次裁剪的飞机整窗、重叠分块和 DOTA 整窗，分别计数，选中位数对应的真实对象列表，另报并集。",
                },
                "nms_iou": {"type": "number"},
                "contain_ratio": {"type": "number"},
                "edge_px": {"type": "number"},
                "adjacent_overlap": {"type": "number"},
                "label": {"type": "string"},
            },
            "required": ["input_action_ids"],
        }

    def validate_params(self, params: Dict[str, Any], ctx: ToolContext) -> None:
        ids = params.get("input_action_ids")
        if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
            raise UnsupportedParams("input_action_ids 必须是非空的检测动作 id 列表")
        gather_detections(ctx, ids, float(params.get("edge_px", 2.0)))  # 引用必须存在且成功
        defaults = {"nms_iou": 0.5, "contain_ratio": 0.8, "edge_px": 2.0, "adjacent_overlap": 0.6}
        for key, lo, hi in (
            ("nms_iou", 0.0, 1.0),
            ("contain_ratio", 0.0, 1.0),
            ("edge_px", 0.0, 100.0),
            ("adjacent_overlap", 0.0, 1.0),
        ):
            v = params.get(key, defaults[key])
            if not is_number(v) or not (lo <= v <= hi):
                raise UnsupportedParams(f"{key} 必须在 [{lo},{hi}] 内，收到 {v!r}")
        if params.get("label") is not None and not isinstance(params["label"], str):
            raise UnsupportedParams("label 必须是字符串")
        if not isinstance(params.get("view_median", False), bool):
            raise UnsupportedParams("view_median 必须是布尔值")
        if params.get("view_median"):
            median_plane_view(ctx, ids, params.get("label"))

    def apply(self, params: Dict[str, Any], ctx: ToolContext, action_id: str) -> ToolResult:
        ids: List[str] = list(params["input_action_ids"])
        edge_px = float(params.get("edge_px", 2.0))
        raw = gather_detections(ctx, ids, edge_px)
        cross_plane = "nms_iou" not in params and {"airplane", "dota"}.issubset(
            {d.get("plane_source") for d in raw}
        )
        thresholds = dict(
            iou_thr=float(params.get("nms_iou", 0.5)),
            contain_ratio=float(params.get("contain_ratio", 0.8)),
            edge_px=edge_px,
            adjacent_overlap=float(params.get("adjacent_overlap", 0.6)),
        )
        kept, log = nms_merge(raw, **thresholds, cross_plane=cross_plane)
        diagnostics = {}
        if params.get("view_median"):
            views = median_plane_view(ctx, ids, params.get("label"))
            runs = {
                name: nms_merge([row for row in raw if row["source_action_id"] == aid], **thresholds)
                for name, aid in views.items()
            }
            totals = {name: len(run[0]) for name, run in runs.items()}
            middle = sorted(totals.values())[1]
            choice = next(name for name in ("full", "tiled", "dota") if totals[name] == middle)
            diagnostics["view_comparison"] = dict(
                counts=totals,
                sources=views,
                union_count=len(kept),
                union_raw=len(raw),
                selected=choice,
                selected_id=views[choice],
                spread=max(totals.values()) - min(totals.values()),
                disagreements=view_disagreements(runs, choice),
            )
            kept, log = runs[choice]
            raw = [row for row in raw if row["source_action_id"] == views[choice]]
        for o in kept:  # 进入证据与策略观察的对象必须可 JSON 序列化
            o["edges"] = sorted(o.get("edges", set()))
            o["touches_edge"] = bool(o.get("touches_edge", False))
        label = canonical_label(params.get("label"))
        if label is not None:
            kept = [o for o in kept if o["label"] == label]
        regions = params.get("regions") or []
        counts = []
        for r in regions:
            rb = validate_bbox(
                r["bbox"], ctx.asset.width, ctx.asset.height, what="merge_count.regions[].bbox"
            )
            counts.append(
                {
                    "name": r.get("name", str(rb)),
                    "bbox": rb,
                    "count": sum(
                        1
                        for o in kept
                        if o["bbox"][0] >= rb[0]
                        and o["bbox"][1] >= rb[1]
                        and o["bbox"][2] <= rb[2]
                        and o["bbox"][3] <= rb[3]
                    ),
                }
            )
        return self.result(
            action_id,
            "success",
            structured={
                "objects_global": kept,
                "total_count": len(kept),
                **diagnostics,
                "raw_detection_count": len(raw),
                "n_merged_away": len(raw) - len(kept),
                "input_action_ids": ids,
                "params": {
                    "nms_iou": params.get("nms_iou", 0.5),
                    **({"view_median": True} if diagnostics else {}),
                    "contain_ratio": params.get("contain_ratio", 0.8),
                    "edge_px": edge_px,
                    **({"cross_plane_iou": 0.4} if cross_plane else {}),
                    "adjacent_overlap": params.get("adjacent_overlap", 0.6),
                    "label": label,
                },
                "merge_log": log,
                "counts_by_region": counts,
                "note": (
                    "三个视图分别去重后取中位数。整窗与切片共享检测器，可能同时漏检。"
                    "disagreements 列出与选中视图对比时，中心未被另一视图覆盖的原图框，不能直接加减数量。"
                    "局部复核可保留周边停机位作参照，过紧的小窗会改变推理尺度，零检出不等于排除。"
                    "可对采信的整窗检测单独调用 rs_merge_count，或同局部检测一起去重，以实际合并回执为准。"
                    if diagnostics
                    else "total_count 为原图坐标下去重合并后的对象数，不是各窗检出数之和"
                ),
            },
            cost={"calls": 1, "pixels": 0.0, "wall_time_s": 0.0},
        )
