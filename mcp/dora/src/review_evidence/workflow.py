"""One process-local, single-tenant review.evidence workflow. Register once per gateway."""

import json
import math
import re
import secrets

import numpy as np
from PIL import Image
from shapely.geometry import mapping, shape

from .engine import (
    CAL,
    Scene,
    edge_translate,
    freeze_cloud,
    get_context,
    grid,
    guard_downgrade,
    is_contrary_locked,
    judge,
    mission_queue,
    parse_vlm,
    probe_flags,
    put,
    queue_features,
    rematch,
    rule_cause,
    scene_disagreements,
    severe_signal,
    sha,
    weight_hash,
)

TOKEN_TTL = 1800
PAGE = 12000


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def encode(x):
    return json.dumps(
        x,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
        default=lambda t: t.item(),
    ).encode()


def freeze(x):
    return json.loads(encode(x))


def checked_inputs(paths, doc):
    def blind(x):
        if isinstance(x, dict):
            check(
                not set(x).intersection(
                    {
                        "reference",
                        "reference_grade",
                        "ground_truth",
                        "correct",
                        "post_uid_matched",
                        "pre_post_footprint_iou",
                        "xbd_post_subtype",
                    }
                ),
                "Evaluation field in public input",
            )
            for value in x.values():
                blind(value)
        elif isinstance(x, list):
            for value in x:
                blind(value)

    blind(doc)
    check(
        doc.get("width") == doc.get("height") == 1024
        and doc.get("type") == "FeatureCollection",
        "Expected 1024 pixel grid",
    )
    check(
        isinstance(doc.get("features"), list) and 1 <= len(doc["features"]) <= 5000,
        "Invalid building count",
    )
    ids = set()
    for f in doc["features"]:
        check(f.get("type") == "Feature", "Expected GeoJSON Feature")
        bid = f["properties"]["building_id"]
        geom = shape(f["geometry"])
        check(
            isinstance(bid, str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", bid)
            and bid not in ids,
            "Invalid or duplicate building ID",
        )
        check(
            geom.geom_type in ("Polygon", "MultiPolygon")
            and geom.is_valid
            and geom.area > 0
            and min(geom.bounds) >= -0.001
            and max(geom.bounds) <= 1024.001,
            "Invalid pixel geometry",
        )
        ids.add(bid)
    return ids


def quality(s):
    p = s.profile
    return dict(
        shift=p["shift"],
        cloud=p["cloud"]["scene_score"],
        flags=probe_flags(p, CAL),
        alignment_confirmed=p["shift"]["confidence"] >= CAL["shift_confidence"],
        suggested_cause=rule_cause(p, CAL),
        uncertainty=scene_disagreements(s),
    )


def summary_for(s, fpkey):
    return freeze(
        dict(
            count=len(s.objects),
            budget=s.budget,
            scene_id=s.row["scene_id"],
            images=[sha(x) for x in s.image_paths],
            footprints=fpkey,
            model=weight_hash(),
            quality=quality(s),
            calibration=CAL,
        )
    )


def scene_plan(raw, budget):
    fields = {"target_focus", "max_context_jobs", "queue_weights", "reason"}
    check(
        isinstance(raw, dict) and set(raw) == fields,
        "Expected target_focus, max_context_jobs, queue_weights and reason only",
    )
    focus = raw["target_focus"]
    check(focus in ("balanced", "destroyed", "priority"), "Unknown focus")
    weights = raw["queue_weights"]
    check(
        isinstance(weights, dict)
        and set(weights) == {"uncertainty", "destroyed", "priority"}
        and all(type(v) in (int, float) and 0 <= v <= 5 for v in weights.values()),
        "Invalid queue weights",
    )
    reason = raw["reason"]
    check(
        isinstance(reason, str) and 1 <= len(reason.strip()) <= 500,
        "Invalid plan reason",
    )
    road = 4 if focus == "priority" and budget > 4 else 0
    jobs = raw["max_context_jobs"]
    check(
        type(jobs) is int and 0 <= jobs <= min(100, budget - road),
        "Invalid context budget",
    )
    return dict(raw, road_cost=road)


def border_voids(scene):
    # Conservative flag only. An all-black edge strip does not establish a translation.
    mask = np.zeros((1024, 1024), dtype=bool)
    for rgb in scene.probe_images:
        black = np.all(rgb == 0, axis=2)
        for axis in (0, 1):
            full = black.all(axis=axis)
            edge = (
                np.logical_and.accumulate(full)
                | np.logical_and.accumulate(full[::-1])[::-1]
            )
            mask |= edge[None, :] if axis == 0 else edge[:, None]
    affected = []
    for bid, obj in scene.objects.items():
        x, y, r, b = obj["box"]
        if np.any(mask[y:b, x:r] & obj["mask"]):
            affected.append(bid)
    return sorted(affected)


def outside_observed_area(scene, dx, dy):
    """The edge pixels copied by translation are not observations."""
    affected = set()
    for bid, obj in scene.objects.items():
        x, y, r, b = obj["box"]
        if x < dx or y < dy or r > 1024 + dx or b > 1024 + dy:
            affected.add(bid)
    return affected


def recover(scene, root, sam_file=None):
    p = scene.profile
    flags = probe_flags(p, CAL)
    changes = []
    original_scene = scene
    dx = dy = 0
    blocked = set()
    voids = border_voids(scene)
    blocked.update(voids)
    if voids:
        changes.append(dict(black_border=voids))
    if flags["global_shift"]:
        dx, dy = -p["shift"]["dx"], -p["shift"]["dy"]
        aligned = root / ("aligned_" + secrets.token_hex(12) + ".png")
        if not aligned.exists():
            Image.fromarray(edge_translate(scene.probe_images[1], dx, dy)).save(aligned)
        scene = Scene(
            scene.row["scene_id"],
            100,
            paths=(scene.image_paths[0], aligned),
            features=list(scene.features.values()),
        )
        scene.budget = original_scene.budget
        blocked.update(outside_observed_area(scene, dx, dy))
        blocked.update(border_voids(scene))
        changes.append("shift_corrected")
        flags = probe_flags(scene.profile, CAL)
    if flags["noisy_footprint"]:
        if callable(sam_file):
            sam_file = sam_file(scene)
        if sam_file is None:
            changes.append("no_sam_candidates")
        else:
            probs = grid(scene.image_paths, "full")
            features, matches = rematch(scene.features, sam_file, probs)
            if matches:
                previous = scene
                scene = Scene(
                    scene.row["scene_id"],
                    100,
                    paths=scene.image_paths,
                    features=list(features.values()),
                )
                scene.budget = original_scene.budget
                if previous is not original_scene:
                    scene.artifacts = getattr(previous, "artifacts", [])
                if dx or dy:
                    blocked.update(outside_observed_area(scene, dx, dy))
                blocked.update(border_voids(scene))
            changes.append(dict(rematched=sorted(matches), links=matches))
    cloud = scene.profile["cloud"]
    frozen = {
        k for k, v in cloud["building_scores"].items() if v >= CAL["cloud_building"]
    }
    return scene, blocked, frozen, changes


def dispatch(s, plan, root, sam_file=None, visual=None):
    original_s = s
    s, blocked, frozen, changes = recover(s, root, sam_file)
    if s is not original_s:
        original_s.recovered = s
    priority = s.priority_ids() if plan.get("road_cost") else set()
    s.spent += plan.get("road_cost", 0)
    excluded = frozen | blocked
    excluded.update(
        k for k, o in s.objects.items() if is_contrary_locked(o, s.evidence_mode)
    )
    stop = get_context(s, plan, excluded, priority, early_stop=True)
    s.visual = {}
    if visual:
        for bid in sorted(
            frozen - blocked,
            key=lambda b: (-s.profile["cloud"]["building_scores"][b], b),
        )[:3]:
            record = parse_vlm(json.dumps(visual(s, bid, "cloud")))
            s.visual[bid] = {
                k: record[k] for k in ("visual_cues", "artifact", "reason")
            }
    d = {}
    for bid, obj in s.objects.items():
        old = original_s.objects[bid]["initial"]
        dec = guard_downgrade(
            dict(obj, initial=old), judge(obj, s.evidence_mode), require_human=True
        )
        # judge compares with the recovered image. The report starts before recovery.
        if dec["final_grade"] != old["grade"]:
            dec["status"] = "modified"
        elif dec["status"] == "modified":
            dec["status"] = "reviewed_keep"
        if bid in frozen:
            dec = freeze_cloud(
                old["grade"],
                dec,
                s.profile["cloud"]["building_scores"][bid],
                CAL["cloud_building"],
                dict(success=True, parsed=s.visual[bid]) if bid in s.visual else None,
            )
        if bid in blocked:
            dec.update(final_grade=old["grade"], status="invalid_border")
            dec["manual_reason"] = "建筑涉及无效影像边界，保留初判，需人工核查。" + (
                dec.get("manual_reason") or ""
            )
        if dec.get("downgrade_guard"):
            dec["manual_reason"] = (
                dec.get("manual_reason") or ""
            ) + "保留初判毁坏等级，拟降级送人工确认。"
        d[bid] = dict(dec, initial_grade=old["grade"])
    q = mission_queue(s, d, plan, priority)
    must = sorted(blocked) + sorted(
        frozen - blocked, key=lambda b: (-s.profile["cloud"]["building_scores"][b], b)
    )
    queue = list(dict.fromkeys(must + [x["building_id"] for x in q]))[: len(d) // 10]
    check(
        len(queue) == len(d) // 10
        and s.spent <= s.budget
        and len(s.attempted) == len(s.jobs),
        "Invalid accounting",
    )
    return dict(
        decisions=d,
        queue=queue,
        priority=priority,
        spent=s.spent,
        plan=plan,
        stop=stop,
        changes=changes,
        blocked=sorted(blocked),
        frozen=sorted(
            frozen, key=lambda b: (-s.profile["cloud"]["building_scores"][b], b)
        ),
    )


def evidence_bundle(s, plan, work, sam_file=None, visual=None):
    root = s
    data = dispatch(s, plan, work, sam_file, visual)
    s = getattr(s, "recovered", s)
    decisions = data["decisions"]
    check(
        data["spent"] == sum(j["cost"] for j in s.jobs) + data["plan"]["road_cost"],
        "Cost mismatch",
    )
    rows = []
    priority = set(data["priority"])
    for k, obj in s.decision_view().objects.items():
        row = decisions[k]
        risk = queue_features(obj, row["final_grade"])["risk"]
        rows.append(
            dict(
                id=k,
                box=list(obj["box"]),
                initial=row["initial_grade"],
                final=row["final_grade"],
                hold=bool(row.get("downgrade_guard")),
                vision_hold=bool(row.get("vlm_hold")),
                status=row["status"],
                risk=risk,
                destroyed=severe_signal(obj, s.evidence_mode)
                if row["final_grade"] != 3
                else 0,
                priority=k in priority,
                initial_support=root.objects[k]["initial"]["foreground"],
                initial_probs=root.objects[k]["initial"]["probabilities"],
                recovered_initial=obj["initial"],
                manual_reason=row.get("manual_reason"),
                evidence=list(obj["evidence"].values()),
            )
        )
    return freeze(
        dict(
            mode="combined",
            spent=data["spent"],
            budget=s.budget,
            plan=data["plan"],
            stop=data["stop"],
            vision=getattr(s, "visual", {}),
            actions=[
                {k: j[k] for k in ("id", "method", "requested_id", "box", "cost")}
                for j in s.jobs
            ],
            changes=data.get("changes", []),
            frozen=data.get("frozen", []),
            blocked=data.get("blocked", []),
            artifacts=getattr(root, "artifacts", [])
            + ([] if root is s else getattr(s, "artifacts", [])),
            geometry={k: f["geometry"] for k, f in s.features.items()},
            queue=data["queue"],
            rows=rows,
        )
    )


def spatial_outputs(scene, data, scale, root):
    """Write vectors on the same worker/grid as the analysis tools."""
    from shapely.ops import unary_union

    prefix = "review_" + secrets.token_hex(12)

    def remote(name):
        return (root / name).resolve().as_posix()

    check(
        scale is None
        or (type(scale) in (int, float) and math.isfinite(scale) and scale > 0),
        "Invalid pixel size",
    )
    pending = set(data["queue"]) | set(data["frozen"]) | set(data["blocked"])
    pending.update(r["id"] for r in data["rows"] if r["hold"] or r["vision_hold"])
    selected, features = [], []
    for row in data["rows"]:
        bid = row["id"]
        geometry = data["geometry"][bid]
        flags = dict(
            building_id=bid,
            final_grade=row["final"],
            pending=bid in pending,
            pixel_size_m=scale,
        )
        features.append(dict(type="Feature", geometry=geometry, properties=flags))
        if row["final"] == 3 and bid not in pending:
            selected.append(shape(geometry))

    def save(suffix, rows):
        path = root / (prefix + suffix + ".geojson")
        put(
            path, dict(type="FeatureCollection", width=1024, height=1024, features=rows)
        )
        return remote(path.name)

    # A single multipart geometry prevents double counting where buffers overlap.
    destroyed = None
    if scale is not None and selected:
        union = unary_union(selected)
        check(union.is_valid and not union.is_empty, "Invalid union")
        destroyed = save(
            "_destroyed",
            [
                dict(
                    type="Feature",
                    geometry=mapping(union),
                    properties=dict(pixel_size_m=scale, building_count=len(selected)),
                )
            ],
        )
    pre, post = scene.image_paths
    return dict(
        scene_id=scene.row["scene_id"],
        coordinate_space="pixel",
        axes="x_right_y_down",
        width=1024,
        height=1024,
        scale_unit="m/pixel",
        pixel_size_m=scale,
        pre_image_path=pre.resolve().as_posix(),
        post_image_path=post.resolve().as_posix(),
        reviewed_vector_path=save("_buildings", features),
        destroyed_vector_path=destroyed,
        destroyed_count=len(selected),
        pending_count=len(pending),
        shift_corrected="shift_corrected" in data["changes"],
    )
