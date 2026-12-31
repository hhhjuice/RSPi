"""Context selection, triage and building matching for review.evidence."""

import cv2
import math
import numpy as np
import json
from pathlib import Path
from shapely import STRtree
from shapely.geometry import mapping, shape
from .footprints import THRESHOLDS, strong, grade_evidence
from .phase2_probes import raster_footprint


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def building_needs(obj, observations=None):
    initial = obj["initial"]
    if observations is None:
        observations = obj["evidence"].values()
    observations = tuple(observations)
    reliable = [item for item in observations if strong(item)]
    disagreement = any(item["grade"] != initial["grade"] for item in reliable)
    support = THRESHOLDS["evidence_foreground"]
    low_foreground = initial["foreground"] < support or any(
        item["foreground"] < support for item in observations
    )
    destruction_conflict = any(
        (item["grade"] == 3) != (initial["grade"] == 3) for item in reliable
    )
    return disagreement, low_foreground, destruction_conflict


DESTROYED = 3

DESTROYED_SIGNAL_MIN = 0.55


def destruction_signal(item):
    return (
        item["grade"] == DESTROYED
        and item["foreground"] >= THRESHOLDS["evidence_foreground"]
        and item["probabilities"][DESTROYED - 1] >= DESTROYED_SIGNAL_MIN
    )


def guard_downgrade(obj, decision, *, require_human=False):
    """Retain the initial destroyed grade pending human review."""
    proposed = decision["final_grade"]
    if obj["initial"]["grade"] != DESTROYED or proposed == DESTROYED:
        return decision
    evidence = obj["evidence"].values()
    lower_support = {
        item["family"]
        for item in evidence
        if item["grade"] == proposed and strong(item)
    }
    has_new_destroyed_conflict = any(destruction_signal(item) for item in evidence)
    return {
        **decision,
        "final_grade": DESTROYED,
        "status": "reviewed_keep",
        "downgrade_guard": {
            "proposed_grade": proposed,
            "supporting_families": sorted(lower_support),
            "new_destroyed_conflict": has_new_destroyed_conflict,
            "require_human": require_human,
        },
    }


def queue_features(obj, final_grade):
    initial = obj["initial"]
    evidence = [initial, *obj["evidence"].values()]
    supported = [x for x in evidence if x["foreground"] >= 0.55 and x["grade"]]
    by_family = {
        family: np.mean(
            [x["probabilities"] for x in supported if x["family"] == family], axis=0
        )
        for family in {x["family"] for x in supported}
    }
    distribution = (
        np.mean(list(by_family.values()), axis=0)
        if by_family
        else initial["probabilities"]
    )
    confidence = float(distribution[final_grade - 1])
    conflict = any(strong(x) and x["grade"] != final_grade for x in evidence)
    severe_probability = (
        max(float(x["probabilities"][2]) * x["foreground"] for x in evidence)
        if final_grade != 3
        else 0.0
    )
    uncertain = 1 - confidence
    low_support = 1 - max(x["foreground"] for x in evidence)
    spatial = obj["uncertainty"]["spatial_js"]
    risk = (
        0.35 * uncertain
        + 0.25 * low_support
        + 0.15 * spatial
        + 0.25 * conflict
        + 0.25 * severe_probability
    )
    return {
        "risk": risk,
        "confidence": confidence,
        "low_support": low_support,
        "conflict": conflict,
        "severe_probability": severe_probability,
        "evidence_labels": sorted(
            {x["grade"] for x in evidence if x["grade"] is not None}
        ),
    }


def queue_candidates(state, decisions):
    rows = []
    for bid, obj in state.objects.items():
        final_grade = decisions[bid]["final_grade"]
        rows.append(
            {
                "id": bid,
                "initial_grade": obj["initial"]["grade"],
                "final_grade": final_grade,
                **queue_features(obj, final_grade),
            }
        )
    return sorted(rows, key=lambda x: (-x["risk"], x["id"]))


def priority_set(road_mask, footprints, areas, radius=64):
    """Union of buildings within a Euclidean road buffer and the largest 30%."""
    if set(footprints) != set(areas):
        raise ValueError("Footprints and areas must have identical IDs")
    if road_mask.any():
        distance = cv2.distanceTransform(
            (road_mask == 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE
        )
        near = {
            bid
            for bid, ((x0, y0, x1, y1), mask) in footprints.items()
            if np.any(distance[y0:y1, x0:x1][mask] <= radius)
        }
    else:
        near = set()
    count = math.ceil(0.30 * len(areas))
    large = set(sorted(areas, key=lambda bid: (-areas[bid], bid))[:count])
    return near | large, near, large


def severe_signal(obj, mode):
    layers = [obj["initial"], *grade_evidence(obj, mode)]
    return max(
        item["probabilities"][2] * (0.4 + 0.6 * item["foreground"]) for item in layers
    )


def order_context(scene, eligible, *, early_stop):
    for bid in eligible:
        obj = scene.objects[bid]
        if not scene.available("context", bid):
            continue
        grade_layers = grade_evidence(obj, scene.evidence_mode)
        if any(
            x["method"] == "context"
            and (x.get("targeted") or x.get("edge_margin_px", 0) >= 32)
            for x in grade_layers
        ):
            continue
        risk = scene.risk(obj)
        if (
            early_stop
            and strong(obj["initial"])
            and risk < THRESHOLDS["scene_risk_trigger"]
        ):
            continue
        yield bid, risk


def rematch(features, vector_path, grid):
    """Conservative one-to-one matching. Reserve unsupported or ambiguous footprints."""
    detections = [
        (f["properties"]["id"], shape(f["geometry"]))
        for f in read(vector_path)["features"]
    ]
    if not detections:
        return features, {}
    polygons = [geom for _, geom in detections]
    tree = STRtree(polygons)
    candidates = []

    def support(geom):
        (x0, y0, x1, y1), mask = raster_footprint(geom, grid.shape[1:])
        return float(1 - grid[0, y0:y1, x0:x1][mask].mean())

    for bid, feature in features.items():
        source = shape(feature["geometry"])
        source_support = support(source)
        for index in tree.query(source.centroid.buffer(16)):
            proposed = polygons[index]
            ratio = proposed.area / source.area
            distance = source.centroid.distance(proposed.centroid)
            overlap = source.intersection(proposed).area / source.union(proposed).area
            if not 0.45 <= ratio <= 2.1 or distance > 15 or overlap < 0.09:
                continue
            candidate_support = support(proposed)
            gain = candidate_support - source_support
            if candidate_support < 0.40 or gain < 0.035:
                continue
            match = {
                "instance_id": detections[index][0],
                "distance_px": distance,
                "iou": overlap,
                "original_support": source_support,
                "matched_support": candidate_support,
                "geometry": mapping(proposed),
            }
            candidates.append(
                (-(overlap + 0.5 * gain - 0.025 * distance), bid, int(index), match)
            )
    assigned, used = {}, set()
    for _, bid, index, match in sorted(candidates):
        if bid not in assigned and index not in used:
            assigned[bid] = match
            used.add(index)
    recovered = {
        bid: {**feature, "geometry": assigned[bid]["geometry"]}
        if bid in assigned
        else feature
        for bid, feature in features.items()
    }
    return recovered, assigned


def get_context(scene, plan, frozen, priority, early_stop):
    def preference(item):
        bid, risk = item
        obj = scene.objects[bid]
        if plan["target_focus"] == "priority":
            return (-(bid in priority), -risk, bid)
        if plan["target_focus"] == "destroyed":
            return (
                -severe_signal(obj, scene.evidence_mode)
                * (obj["initial"]["grade"] != 3),
                -risk,
                bid,
            )
        return (-risk, bid)

    eligible = set(scene.objects) - frozen
    limit = plan["max_context_jobs"]
    count = 0
    for _ in range(limit):
        candidates = list(order_context(scene, eligible, early_stop=early_stop))
        if not candidates:
            break
        bid = min(candidates, key=preference)[0]
        scene.act("context", [bid], reason=f"目标优先级 {plan['target_focus']}")
        count += 1
    return "context_cap" if count == limit else "no_eligible_context"


def mission_queue(scene, decisions, plan, priority):
    weights = plan["queue_weights"]

    def rank(row):
        bid = row["id"]
        p_destroyed = (
            severe_signal(scene.objects[bid], scene.evidence_mode)
            if row["final_grade"] != 3
            else 0
        )
        score = (
            weights["uncertainty"] * row["risk"]
            + weights["destroyed"] * p_destroyed
            + weights["priority"] * (bid in priority)
        )
        return (not bool(decisions[bid].get("downgrade_guard")), -score, bid)

    sorted_rows = sorted(queue_candidates(scene.decision_view(), decisions), key=rank)
    return [
        {
            "building_id": row["id"],
            "reason": decisions[row["id"]].get("manual_reason")
            or "按任务指令权重与模型证据排序。",
        }
        for row in sorted_rows[: len(decisions) // 10]
    ]
