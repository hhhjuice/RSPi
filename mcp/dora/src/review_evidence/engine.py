"""Server calculations adapted from the building-review combined workflow for DORA b11a1dd."""

import functools
import hashlib
import json
from pathlib import Path

import numpy as np
from dora.paths import CHECKPOINTS_DIR
from dora.review.footprints import (
    THRESHOLDS,
    FootprintReview,
    grade_evidence,
    is_contrary_locked,
    judge,
    summary,
)
from dora.review.policy import (
    building_needs,
    get_context as get_context,
    guard_downgrade as guard_downgrade,
    mission_queue as mission_queue,
    priority_set,
    queue_features as queue_features,
    rematch as rematch,
    severe_signal as severe_signal,
)
from dora.review.vlm_verifier import parse_vlm as parse_vlm
from dora.review.phase2_probes import (
    edge_translate as edge_translate,
)
from dora.review.phase2_probes import (
    freeze_cloud as freeze_cloud,
)
from dora.review.phase2_probes import (
    probe_flags as probe_flags,
)
from dora.review.phase2_probes import (
    raster_footprint,
    scene_probes,
)
from dora.review.phase2_probes import (
    rule_cause as rule_cause,
)

from dora.review.uncertainty import building_uncertainty
from PIL import Image
from shapely.geometry import shape

HERE = Path(__file__).resolve().parent


def read_text(p):
    return Path(p).read_text(encoding="utf-8-sig")


def get(p):
    return json.loads(read_text(p))


def sha(p):
    with Path(p).open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def put(p, v):
    p = Path(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".part")
    tmp.write_text(
        json.dumps(
            v, ensure_ascii=False, allow_nan=False, indent=2, default=lambda x: x.item()
        ),
        encoding="utf8",
    )
    tmp.replace(p)


CAL = get(HERE / "thresholds.json")


@functools.lru_cache(1)
def weight_hash():
    p = CHECKPOINTS_DIR / "seg_building_damage.safetensors"
    if not p.is_file():
        raise FileNotFoundError(f"Missing {p.name}. See mcp/dora/weights/README.md")
    return sha(p)


def scene_disagreements(scene):
    stats = dict(
        unresolved=0, high_risk=0, low_foreground=0, disagreements=0, contrary_locked=0
    )
    for obj in scene.objects.values():
        observations = tuple(grade_evidence(obj, scene.evidence_mode))
        dispute, low_fg, _ = building_needs(obj, observations)
        locked = is_contrary_locked(obj, scene.evidence_mode)
        high = scene.risk(obj) >= THRESHOLDS["scene_risk_trigger"]
        if judge(obj, scene.evidence_mode)["status"] != "modified" and (
            high or low_fg or dispute or locked
        ):
            stats["unresolved"] += 1
            stats["high_risk"] += int(high)
            stats["low_foreground"] += int(low_fg)
            stats["disagreements"] += int(dispute)
            stats["contrary_locked"] += int(locked)
    return stats


def rgb(path):
    # Pillow also exposes 16-bit truecolour PNGs as RGB, losing precision.
    with Path(path).open("rb") as stream:
        header = stream.read(26)
        if (
            header[:8] != b"\x89PNG\r\n\x1a\n"
            or header[12:16] != b"IHDR"
            or header[24:26] not in (b"\x08\x02", b"\x08\x06")
        ):
            raise ValueError("Expected 8-bit RGB or RGBA PNG")
        if header[16:24] != b"\x00\x00\x04\x00" * 2:
            raise ValueError("Expected 1024x1024 PNG")
        stream.seek(0)
        with Image.open(stream) as im:
            if im.size != (1024, 1024):
                raise ValueError("Expected 1024x1024 PNG")
            return np.array(im.convert("RGB"))


def review_budget(count, percent):
    full = (15 * max(100, count) + 99) // 100
    return max(1, full * percent // 100)


def grid(paths, method, box=None):
    """Return building probabilities or a road mask using the gateway's model cache."""
    import torch
    from dora.tools import perception

    if method not in ("full", "context", "road"):
        raise ValueError("Unsupported evidence mode")
    images = [rgb(p) for p in paths]
    if box is not None:
        x, y, right, bottom = box
        images = [a[y:bottom, x:right] for a in images]
    h, w = images[0].shape[:2]
    mean = np.array([123.675, 116.28, 103.53] * 2, dtype=np.float32)
    std = np.array([58.395, 57.12, 57.375] * 2, dtype=np.float32)
    # Match DORA review.inference including float32 multiplication order.
    image = (np.concatenate(images, axis=2).astype(np.float32) - mean) * (1.0 / std)
    tensor = torch.from_numpy(image)
    name = "road_damage" if method == "road" else "building_damage"

    def predict(model):
        return perception.predict_probs(
            model, tensor, 518, 518, device=perception.DEVICE
        )

    probs, _ = perception._run_on_device(name, predict)
    if method == "road":
        return probs.argmax(dim=0).numpy().astype("uint8")
    out = probs.numpy()
    if (
        out.shape != (4, h, w)
        or not np.isfinite(out).all()
        or not np.allclose(out.sum(axis=0), 1, atol=1e-4)
    ):
        raise ValueError("Invalid damage probability tensor")
    return out


class Scene(FootprintReview):
    def __init__(self, sid, percent, paths, features):
        self.row = {"scene_id": sid}
        self.image_paths = tuple(paths)
        self.evidence_mode = "edge_margin_32"
        self.features = {f["properties"]["building_id"]: f for f in features}
        if not self.features or len(self.features) != len(features):
            raise ValueError("missing or duplicate IDs")
        self.objects = {}
        self.jobs, self.actions, self.spent, self.attempted = [], [], 0, set()
        self.probe_images = tuple(rgb(p) for p in self.image_paths)
        if any(a.shape != (1024, 1024, 3) for a in self.probe_images):
            raise ValueError("expected 1024 RGB")
        self.size = (1024, 1024)
        footprints = {
            bid: raster_footprint(shape(f["geometry"]), self.size)
            for bid, f in self.features.items()
        }
        probs = grid(self.image_paths, "full")
        self.profile = scene_probes(*self.probe_images, 1 - probs[0], footprints)
        for bid, (box, inside) in footprints.items():
            x0, y0, x1, y1 = box
            samples = probs[:, y0:y1, x0:x1][:, inside]
            if not samples[1:].any():
                raise ValueError("Missing foreground probabilities for " + bid)
            u = building_uncertainty(samples)
            risk = (
                0.5 * u["entropy"]
                + 0.2 * (1 - u["margin"])
                + 0.1 * u["spatial_js"]
                + 0.1 * u["foreground_ambiguity"]
            ) / 0.9
            self.objects[bid] = dict(
                box=box,
                mask=inside,
                initial=dict(**summary(samples), family="dora", id="initial"),
                uncertainty=u,
                priority=risk,
                evidence={},
                native_vegetation=None,
            )
        self.budget = review_budget(len(self.objects), percent)

    def run_inference(self, method, bid=None):
        if not self.available(method, bid):
            raise ValueError("duplicate window or budget exhausted")
        key = self.key(method, bid)
        cost = self.cost(*key)
        data = grid(self.image_paths, *key)
        index = f"E{len(self.jobs) + 1:03d}"
        affected = self._apply_grid(data, method, key[1], index, bid)
        self.attempted.add(key)
        self.spent += cost
        job = dict(
            method=method,
            box=key[1],
            id=index,
            cost=cost,
            requested_id=bid,
            affected_ids=affected,
            status="ok",
        )
        self.jobs.append(job)
        return job

    def priority_ids(self):
        roads = grid(self.image_paths, "road")
        return priority_set(
            roads > 0,
            {k: (o["box"], o["mask"]) for k, o in self.objects.items()},
            {k: shape(f["geometry"]).area for k, f in self.features.items()},
        )[0]
