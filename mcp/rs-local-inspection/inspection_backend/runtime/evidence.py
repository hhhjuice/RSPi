"""证据状态：已获取 / 已检查 / 候选 / 观察 / 合并结果 与覆盖。

- **获取 ≠ 检查**：roi_crop 成功只记入 acquired；只有检测或观察成功才记入 inspected。
- 覆盖率是任务区域内"被成功观察的窗口并集"的网格近似（cell 像素）。
- 另外统计**原生分辨率**覆盖：检测/观察的有效缩放（模型输入尺度 × 裁剪缩放）低于阈值的
  观察只算普通覆盖——整幅缩小后检测一遍不等于完成了对小目标的检查。完成协议使用原生覆盖。
- 候选坐标统一回填到原图像素并保留来源动作。
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import numpy as np

from ..schemas import canonical_label, local_to_source

XLIKE_KEYS = ("detection_sets",)


def _resolution_class(scale: float, native_min: float) -> str:
    return "native" if scale >= native_min else "reduced"


class EvidenceState:
    def __init__(
        self, width: int, height: int, region: List[int], native_min_scale: float = 0.9, cell: int = 8
    ):
        self.width, self.height, self.cell = width, height, cell
        self.region = list(region)
        self.native_min_scale = float(native_min_scale)
        nx, ny = -(-width // cell) + 1, -(-height // cell) + 1
        self._acq = np.zeros((ny, nx), dtype=bool)
        self._ins = np.zeros((ny, nx), dtype=bool)
        self._ins_native = np.zeros((ny, nx), dtype=bool)
        self.acquired_regions: List[Dict[str, Any]] = []
        self.roi_rankings: List[Dict[str, Any]] = []
        self.segmentations: List[Dict[str, Any]] = []
        self.inspected_regions: List[Dict[str, Any]] = []
        self.raw_candidates: List[Dict[str, Any]] = []
        self.observations: List[Dict[str, Any]] = []
        self.candidates: List[Dict[str, Any]] = []
        self.merge_action_ids: List[str] = []
        self.last_consolidation = {}
        self.detection_action_ids: List[str] = []
        self.failures: List[Dict[str, Any]] = []

    # ---- 覆盖网格 ----
    def _slices(self, roi: List[int]):
        c = self.cell
        x0, y0 = max(0, roi[0] // c), max(0, roi[1] // c)
        x1 = min(self._acq.shape[1], -(-roi[2] // c))
        y1 = min(self._acq.shape[0], -(-roi[3] // c))
        return slice(y0, max(y0, y1)), slice(x0, max(x0, x1))

    def _region_slices(self):
        return self._slices(
            [
                max(0, self.region[0]),
                max(0, self.region[1]),
                min(self.width, self.region[2]),
                min(self.height, self.region[3]),
            ]
        )

    def _frac(self, grid: np.ndarray) -> float:
        ys, xs = self._region_slices()
        sub = grid[ys, xs]
        return float(sub.mean()) if sub.size else 0.0

    @property
    def acquired_fraction(self) -> float:
        return self._frac(self._acq)

    @property
    def inspected_fraction(self) -> float:
        return self._frac(self._ins)

    @property
    def native_inspected_fraction(self) -> float:
        return self._frac(self._ins_native)

    def coverage(self) -> Dict[str, Any]:
        return {
            "acquired_fraction": round(self.acquired_fraction, 4),
            "inspected_fraction": round(self.inspected_fraction, 4),
            "native_inspected_fraction": round(self.native_inspected_fraction, 4),
            "native_min_effective_scale": self.native_min_scale,
            "note": "任务区域内被成功获取/观察的窗口并集的网格近似；覆盖不代表目标召回完美",
        }

    # ---- 更新 ----
    def _observe(self, result, roi: List[int], scale: float, kind: str, cached: bool) -> None:
        ys, xs = self._slices(roi)
        self._ins[ys, xs] = True
        if scale >= self.native_min_scale:
            self._ins_native[ys, xs] = True
        self.inspected_regions.append(
            {
                "roi": list(roi),
                "tool": result.tool_name,
                "action_id": result.action_id,
                "effective_scale": round(float(scale), 4),
                "resolution": _resolution_class(scale, self.native_min_scale),
                "kind": kind,
                "provenance": result.provenance,
            }
        )

    def update(self, result, cached: bool = False) -> None:
        if result.status != "success":
            if not cached:
                self.failures.append(
                    {
                        "action_id": result.action_id,
                        "tool": result.tool_name,
                        "status": result.status,
                        "error": (result.error or "")[:300],
                    }
                )
            return
        st = result.structured
        if result.outputs.get("image_png") and "transform" in st:
            tr = st["transform"]
            ys, xs = self._slices(tr["roi_effective"])
            self._acq[ys, xs] = True
            if not cached:
                self.acquired_regions.append(
                    {
                        "roi": list(tr["roi_effective"]),
                        "action_id": result.action_id,
                        "tool": result.tool_name,
                        "scale": tr.get("scale", 1.0),
                    }
                )
        if "detection_sets" in st:
            inf = st.get("inference") or {}
            scale = inf.get("effective_scale_min")
            for ds in st["detection_sets"]:
                tr = ds.get("transform") or {}
                s = float(scale) if scale is not None else float(tr.get("scale", 1.0))
                self._observe(result, tr.get("roi_effective", self.region), s, "detection", cached)
                if cached:
                    continue  # 缓存命中不重复加入证据
                self.detection_action_ids.append(result.action_id)
                for d in ds.get("detections", []):
                    bbox = local_to_source(tr, d["bbox"]) if tr else list(d["bbox"])
                    self.raw_candidates.append(
                        {
                            "bbox": [round(v, 2) for v in bbox],
                            "label": d.get("label", ""),
                            "score": d.get("score", 0.0),
                            "source_action_id": result.action_id,
                        }
                    )
        elif "observation_text" in st:
            tr = st.get("transform") or {}
            pre = st.get("preprocess") or {}
            s = float(tr.get("scale", 1.0)) * float(pre.get("scale_vs_crop", 1.0))
            self._observe(result, tr.get("roi_effective", self.region), s, "observation", cached)
            if cached:
                return
            self.observations.append(
                {
                    "action_id": result.action_id,
                    "roi": tr.get("roi_effective"),
                    "text": st["observation_text"],
                    "json": st.get("observation_json"),
                    "parse_status": st.get("parse_status"),
                    "provenance": result.provenance,
                }
            )
        elif "objects_global" in st:
            if cached:
                return
            self.candidates = list(st["objects_global"])
            self.last_consolidation = {"source": result.tool_name}
            if "method" in st:
                self.last_consolidation["method"] = st["method"]
            if result.action_id not in self.merge_action_ids:
                self.merge_action_ids.append(result.action_id)
        elif "ranked_rois" in st and not cached:
            self.roi_rankings.append(
                {
                    "action_id": result.action_id,
                    "query": st.get("query"),
                    "n_candidates": st.get("n_candidates"),
                    "ranked_rois": st["ranked_rois"][:25],
                    "provenance": result.provenance,
                }
            )
        elif "segmentation_sets" in st and not cached:
            self.segmentations.append(
                {
                    "action_id": result.action_id,
                    "n_segments": st.get("n_segments"),
                    "provenance": result.provenance,
                    "segments": [
                        {
                            k: seg.get(k)
                            for k in (
                                "bbox_global",
                                "area",
                                "score",
                                "candidate_id",
                                "detection_action_id",
                                "touches_source_boundary",
                            )
                        }
                        for group in st["segmentation_sets"]
                        for seg in group.get("segments", [])
                    ][:25],
                }
            )

    # ---- 查询 ----
    def candidates_for(self, label: Optional[str]) -> List[Dict[str, Any]]:
        if not label:
            return list(self.candidates)
        target = canonical_label(label)
        return [c for c in self.candidates if canonical_label(c.get("label")) == target]

    def has_any(self) -> bool:
        return bool(
            self.acquired_regions
            or self.inspected_regions
            or self.raw_candidates
            or self.candidates
            or self.observations
        )

    def summary(self, max_items: int = 60) -> Dict[str, Any]:
        raw_sorted = sorted(self.raw_candidates, key=lambda c: -float(c.get("score", 0.0)))
        by_label: Dict[str, int] = {}
        for c in self.candidates:
            by_label[str(c.get("label", ""))] = by_label.get(str(c.get("label", "")), 0) + 1
        return {
            "region": list(self.region),
            "coverage": self.coverage(),
            "n_acquired_regions": len(self.acquired_regions),
            "n_inspected_regions": len(self.inspected_regions),
            "acquired": self.acquired_regions[-12:],
            "inspected": self.inspected_regions[-12:],
            "n_raw_candidates": len(self.raw_candidates),
            "raw_candidates": raw_sorted[:max_items],
            "n_candidates": len(self.candidates),
            "candidate_counts_by_label": by_label,  # 完整计数（下面的列表可能被截断）
            "candidates": self.candidates[:max_items],
            "merge_action_ids": list(self.merge_action_ids),
            "last_consolidation": dict(self.last_consolidation),
            "detection_action_ids": list(self.detection_action_ids),
            "observations": self.observations[-6:],
            "roi_rankings": self.roi_rankings[-6:],
            "segmentations": self.segmentations[-6:],
            "n_failures": len(self.failures),
            "failures": self.failures[-6:],
        }
