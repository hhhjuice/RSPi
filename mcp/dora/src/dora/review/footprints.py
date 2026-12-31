"""Per-building evidence, crop budgets and decisions on fixed footprints."""

import math
from collections import defaultdict
from types import SimpleNamespace

import numpy as np


from .state import crop_box


LOCAL = ("context", "zoom", "flip", "rotate")

EVIDENCE_EDGE_MARGINS = {"edge_margin_32": 32, "edge_margin_64": 64}
MAX_BATCH = 12
THRESHOLDS = {
    "evidence_foreground": 0.55,
    "evidence_confidence": 0.80,
    "fused_margin": 0.20,
    "initial_conflict_weight": 0.16,
    "vegetation_priority_weight": 0.10,
    "scene_risk_trigger": 0.18,
}


def summary(samples):
    foreground = samples[1:].mean(axis=1, dtype=np.float64)
    support = float(foreground.sum())
    grade = int(foreground.argmax()) + 1 if support > 0 else None
    return {
        "grade": grade,
        "foreground": support,
        "probabilities": (foreground / support).tolist() if grade else [1 / 3] * 3,
    }


def strong(item):
    return (
        item["grade"] is not None
        and item["foreground"] >= THRESHOLDS["evidence_foreground"]
        and max(item["probabilities"]) >= THRESHOLDS["evidence_confidence"]
    )


def grade_evidence(obj, evidence_mode="all_equal"):
    observations = obj["evidence"].values()
    if evidence_mode == "all_equal":
        return observations
    if evidence_mode not in EVIDENCE_EDGE_MARGINS:
        raise ValueError(f"Unknown evidence mode: {evidence_mode}")
    cutoff = EVIDENCE_EDGE_MARGINS[evidence_mode]
    # Preserve older observations when their request or crop geometry is unknown.
    return [
        item
        for item in observations
        if not (
            item.get("method") in LOCAL
            and item.get("targeted") is False
            and item.get("edge_margin_px", cutoff) < cutoff
        )
    ]


def is_contrary_locked(obj, evidence_mode="all_equal"):
    """Two distinct strong observed grades veto every possible fused grade."""
    return (
        len(
            {
                item["grade"]
                for item in grade_evidence(obj, evidence_mode)
                if strong(item)
            }
        )
        >= 2
    )


def disaster_type(scene_id):
    event = scene_id.rsplit("_", 1)[0]
    if event.startswith("hurricane_"):
        return "hurricane"
    kind = event.rsplit("_", 1)[-1]
    return "wildfire" if kind == "fire" else kind


def judge(obj, evidence_mode="all_equal"):
    initial = obj["initial"]
    observations = list(grade_evidence(obj, evidence_mode))
    families = defaultdict(list)
    for item in [initial, *observations]:
        if (
            item["grade"] is not None
            and item["foreground"] >= THRESHOLDS["evidence_foreground"]
        ):
            families[item["family"]].append(item["probabilities"])
    fused = (
        np.mean([np.mean(items, axis=0) for items in families.values()], axis=0)
        if families
        else np.asarray(initial["probabilities"])
    )
    grade = int(fused.argmax()) + 1
    sorted_probs = sorted(fused)
    margin = float(sorted_probs[-1] - sorted_probs[-2])
    supporting = [
        item for item in observations if item["grade"] == grade and strong(item)
    ]
    contrary = any(strong(item) and item["grade"] != grade for item in observations)
    # One strong alternative can replace a weak initial prediction. For a strong
    # initial prediction, require new evidence from both model families.
    enough = bool(supporting) and (
        not strong(initial) or len({x["family"] for x in supporting}) >= 2
    )
    changed = (
        grade != initial["grade"]
        and enough
        and not contrary
        and margin >= THRESHOLDS["fused_margin"]
    )
    return {
        "fused_grade": grade,
        "margin": margin,
        "final_grade": grade if changed else initial["grade"],
        "status": "modified"
        if changed
        else "reviewed_keep"
        if observations
        else "unchanged_unreviewed",
        "supporting_evidence": [item["id"] for item in supporting],
        "all_grade_evidence": [item["id"] for item in observations],
    }


class FootprintReview:
    evidence_mode = "all_equal"

    @property
    def remaining(self):
        return self.budget - self.spent

    def box(self, bid, method):
        return tuple(crop_box(self.objects[bid]["box"], self.size, method))

    def cost(self, method, bbox=None):
        if method == "zoom":
            return 1
        x0, y0, x1, y1 = bbox
        return math.ceil((x1 - x0) / 518) * math.ceil((y1 - y0) / 518)

    def key(self, method, bid=None):
        return (method, self.box(bid, method) if method in LOCAL else None)

    def available(self, method, bid=None):
        key = self.key(method, bid)
        return key not in self.attempted and self.cost(*key) <= self.remaining

    def risk(self, obj):
        initial = obj["initial"]
        conflict = any(
            strong(item) and item["grade"] != initial["grade"]
            for item in grade_evidence(obj, self.evidence_mode)
        )
        vegetation = obj["native_vegetation"]
        environmental = (vegetation or 0) * (1 - initial["foreground"])
        return (
            obj["priority"]
            + THRESHOLDS["initial_conflict_weight"] * conflict
            + THRESHOLDS["vegetation_priority_weight"] * environmental
        )

    def ranked(self):
        return sorted(
            self.objects, key=lambda bid: (-self.risk(self.objects[bid]), bid)
        )

    def decision_view(self):
        """Expose the same admitted observations to downgrade protection and human triage."""
        if self.evidence_mode == "all_equal":
            return self
        return SimpleNamespace(
            objects={
                bid: {
                    **obj,
                    "evidence": {
                        item["id"]: item
                        for item in grade_evidence(obj, self.evidence_mode)
                    },
                }
                for bid, obj in self.objects.items()
            }
        )

    def _apply_grid(self, grid, method, bbox, evidence_id, requested_id=None):
        ox, oy, ex, ey = (
            bbox if bbox is not None else (0, 0, self.size[1], self.size[0])
        )
        affected = []
        for bid, obj in self.objects.items():
            x0, y0, x1, y1 = obj["box"]
            if not (ox <= x0 < x1 <= ex and oy <= y0 < y1 <= ey):
                continue
            if method == "vegetation":
                obj["native_vegetation"] = float(
                    np.mean(grid[y0:y1, x0:x1][obj["mask"]] == 255)
                )
            else:
                samples = grid[:, y0 - oy : y1 - oy, x0 - ox : x1 - ox][:, obj["mask"]]
                item = {
                    **summary(samples),
                    "id": evidence_id,
                    "method": method,
                    "family": "dora",
                }
                if method in LOCAL:
                    # Bboxes and crops share original pixel coordinates. A bbox at a
                    # coincident crop/image edge has zero clearance on that side.
                    item.update(
                        requested_id=requested_id,
                        targeted=bid == requested_id
                        if requested_id is not None
                        else None,
                        edge_margin_px=min(x0 - ox, y0 - oy, ex - x1, ey - y1),
                    )
                obj["evidence"][evidence_id] = item
            affected.append(bid)
        return affected

    def act(self, method, ids=None, *, reason=""):
        if method in LOCAL:
            if (
                not isinstance(ids, list)
                or not 1 <= len(ids) <= MAX_BATCH
                or any(not isinstance(x, str) or x not in self.objects for x in ids)
            ):
                outcome = {"status": "invalid_ids"}
            else:
                outcome = [
                    self.run_inference(method, bid) for bid in dict.fromkeys(ids)
                ]
        else:
            outcome = {"status": "invalid_action"}
        event = {
            "action": method,
            "ids": ids,
            "reason": reason,
            "outcome": outcome,
            "remaining": self.remaining,
        }
        self.actions.append(event)

        return outcome
