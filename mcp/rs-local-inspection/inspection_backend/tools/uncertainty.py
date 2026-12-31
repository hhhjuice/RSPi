"""Prioritize already detected ROIs using an explicitly uncalibrated score proxy."""

import math
import time

from .base import Tool, UnsupportedParams


class DetectionUncertaintyRanker(Tool):
    name = "uncertainty_roi_ranker"
    version = "detection-score-entropy-v1"
    module = "ROI搜索筛选"
    output_kind = "generic"
    description = "对已经检测过的候选 ROI 排序，按检测分数的二元熵或低分框比例优先回查。"
    preconditions = "input_action_ids 必须引用本任务内成功的检测结果，每个结果只对应一个来源图像"
    limits = "检测置信度不是校准后的概率；本分数只是复查启发式，不是准确率，也不能发现尚未检出的目标。空结果单独标记。"

    def params_schema(self):
        return {
            "type": "object",
            "properties": {
                "input_action_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 64,
                    "uniqueItems": True,
                },
                "method": {"type": "string", "enum": ["score_entropy", "low_score_fraction"]},
                "top_k": {"type": "integer", "minimum": 1},
                "empty_priority": {"type": "number", "minimum": 0, "maximum": 1},
            },
            "required": ["input_action_ids"],
        }

    def _records(self, p, c):
        ids = p.get("input_action_ids")
        if (
            not isinstance(ids, list)
            or not ids
            or len(ids) > 64
            or not all(isinstance(i, str) for i in ids)
            or len(set(ids)) != len(ids)
        ):
            raise UnsupportedParams("需要1到64个不同的检测动作引用")
        if p.get("method", "score_entropy") not in ("score_entropy", "low_score_fraction"):
            raise UnsupportedParams("未知排序方法")
        k = p.get("top_k", len(ids))
        if not isinstance(k, int) or isinstance(k, bool) or k < 1:
            raise UnsupportedParams("top_k 必须为正整数")
        ep = p.get("empty_priority", 1.0)
        if (
            not isinstance(ep, (int, float))
            or isinstance(ep, bool)
            or not math.isfinite(ep)
            or not 0 <= ep <= 1
        ):
            raise UnsupportedParams("empty_priority 必须在0到1之间")
        records = []
        for aid in ids:
            result = c.require_result(aid)
            sets = result.structured.get("detection_sets", [])
            if not sets:
                raise UnsupportedParams("输入必须产出 detection_sets")
            sources = {s.get("source_action_id") for s in sets}
            if len(sources) != 1 or None in sources:
                raise UnsupportedParams("一次检测须对应一个来源图像")
            source = next(iter(sources))
            image, path, transform = c.require_image(source)
            detections = [d for s in sets for d in s.get("detections", [])]
            scores = [float(d["score"]) for d in detections]
            if any(not math.isfinite(s) or not 0 <= s <= 1 for s in scores):
                raise UnsupportedParams("检测分数必须在0到1之间")
            records.append((aid, source, transform, scores))
        return records

    def validate_params(self, p, c):
        self._records(p, c)

    def estimate_work(self, p, c):
        return (1, 0.0)

    def apply(self, p, c, action_id):
        started = time.time()
        rows = []
        method = p.get("method", "score_entropy")
        for aid, source, tr, scores in self._records(p, c):
            if not scores:
                score = float(p.get("empty_priority", 1))
                condition = "empty_detection_requires_review"
            elif method == "score_entropy":
                entropy = lambda s: 0.0 if s in (0.0, 1.0) else -s * math.log2(s) - (1 - s) * math.log2(1 - s)
                score = sum(entropy(s) for s in scores) / len(scores)
                condition = "uncalibrated_score_proxy"
            else:
                score = sum(s < 0.5 for s in scores) / len(scores)
                condition = "uncalibrated_score_proxy"
            rows.append(
                {
                    "input_action_id": source,
                    "detection_action_id": aid,
                    "roi": tr["roi_effective"],
                    "score": score,
                    "n_detections": len(scores),
                    "condition": condition,
                }
            )
        rows.sort(key=lambda r: (-r["score"], r["detection_action_id"]))
        return self.result(
            action_id,
            "success",
            structured={
                "ranked_rois": rows[: p.get("top_k", len(rows))],
                "method": method,
                "note": self.limits,
                "empty_priority": p.get("empty_priority", 1.0),
            },
            cost={"calls": 1, "pixels": 0.0, "wall_time_s": time.time() - started},
        )
