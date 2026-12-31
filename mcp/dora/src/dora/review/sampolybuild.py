"""Official SAMPolyBuild automatic building footprints for the review workflow.

Adapted from MjcLeo/DORA main at c1f84bc. Runs infer_auto.py in its own environment.
"""

import hashlib
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

from ..paths import REPO_ROOT
from ._gpu_lease import gpu_lease

INSTANCE_LIMIT = 100
SCORE_THRESHOLD = 0.1


def backend_settings():
    """Resolve local shared-filesystem paths without importing SAM dependencies."""
    repo = (
        Path(os.environ.get("DORA_SAMPOLY_REPO", REPO_ROOT.parent / "SAMPolyBuild"))
        .expanduser()
        .resolve()
    )
    sibling_env = Path(sys.prefix).parent / "sampoly"
    executable = "python.exe" if os.name == "nt" else "bin/python"
    default_python = sibling_env / executable
    if not default_python.is_file():
        default_python = REPO_ROOT.parent / "sampoly-env" / executable
    python = (
        Path(os.environ.get("DORA_SAMPOLY_PYTHON", default_python))
        .expanduser()
        .resolve()
    )
    from ..paths import CHECKPOINTS_DIR
    from ..weights import checked

    checkpoint = checked(
        Path(os.getenv("DORA_SAMPOLY_CHECKPOINT", CHECKPOINTS_DIR / "auto_whumix.pth"))
        .expanduser()
        .resolve(),
        "auto_whumix.pth",
    )
    for path, setting in [
        (repo / "infer_auto.py", "DORA_SAMPOLY_REPO"),
        (python, "DORA_SAMPOLY_PYTHON"),
        (checkpoint, "DORA_SAMPOLY_CHECKPOINT"),
    ]:
        if not path.is_file():
            raise FileNotFoundError(
                f"SAMPolyBuild backend missing: {path}. Configure {setting}."
            )
    return repo, python, checkpoint


def _validate_rgb(src):
    from rasterio.enums import ColorInterp

    # The official OpenCV color loader reads RGB and discards a PNG/TIFF alpha
    # channel. Do not reject the existing xBD RGBA images or confuse alpha with NIR.
    rgba = src.count == 4 and src.colorinterp[-1] == ColorInterp.alpha
    if src.count != 3 and not rgba:
        raise ValueError(
            "SAMPolyBuild automatic mode requires RGB or RGBA imagery, not multispectral bands."
        )


def export_polygons(rows, image_path: Path, vector_path: Path):
    """Preserve official instance identity; express geometry in the source image frame."""
    import numpy as np
    import rasterio
    import shapely
    from shapely.affinity import affine_transform
    from shapely.geometry import Polygon, mapping

    with rasterio.open(image_path) as src:
        width, height, crs, transform = src.width, src.height, src.crs, src.transform
        _validate_rgb(src)
    bounds = shapely.box(0, 0, width, height)
    features, edits, rejected = [], [], []
    if not isinstance(rows, list) or len(rows) > INSTANCE_LIMIT:
        raise ValueError("Invalid official output or instance limit exceeded.")
    for i, row in enumerate(rows, 1):
        if row.get("image_id") != image_path.stem:
            raise ValueError("Official result belongs to a different input image.")
        segments = row.get("segmentation")
        if not isinstance(segments, list) or len(segments) != 1:
            raise ValueError("Expected one polygon per official automatic instance.")
        points = np.asarray(segments[0], dtype=float)
        if points.size < 6 or points.size % 2 or not np.isfinite(points).all():
            raise ValueError("Invalid polygon coordinates in official output.")
        geom = Polygon(points.reshape(-1, 2))
        changes = []
        if not geom.is_valid:
            changes.append(shapely.is_valid_reason(geom))
            geom = shapely.make_valid(geom)
        if not bounds.covers(geom):
            changes.append("clipped to source image bounds")
            geom = geom.intersection(bounds)
        parts = [
            p
            for p in shapely.get_parts(geom)
            if p.geom_type == "Polygon" and p.area > 0
        ]
        geom = shapely.union_all(parts)
        if geom.is_empty:
            rejected.append({"id": i, "reason": "no polygon area after normalization"})
            continue
        area_px2 = geom.area
        if crs is not None:
            geom = affine_transform(
                geom,
                [
                    transform.a,
                    transform.b,
                    transform.d,
                    transform.e,
                    transform.c,
                    transform.f,
                ],
            )
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "id": i,
                    "class": 255,
                    "score": float(row["score"]),
                    "area_px2": area_px2,
                    "geometry_repaired": bool(changes),
                },
                "geometry": mapping(geom),
            }
        )
        if changes:
            edits.append({"id": i, "changes": changes})
    if rows and not features:
        raise ValueError(
            "All official instances have no polygon area after normalization."
        )
    data = {"type": "FeatureCollection", "features": features}
    if crs is not None:
        data["crs"] = {"type": "name", "properties": {"name": crs.to_string()}}
    else:
        data.update(width=width, height=height, coordinate_space="pixel")
    vector_path.write_text(
        json.dumps(data, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return {
        "count": len(features),
        "coordinate_space": "world"
        if crs is not None
        else "image_pixels_x_right_y_down",
        "crs": crs.to_string() if crs is not None else None,
        "image_size": [width, height],
        "geometry_adjustments": edits,
        "raw_instance_count": len(rows),
        "rejected_instances": rejected,
        "status": "partial" if rejected else "ok",
    }


def _run_official(command, repo: Path, log_path: Path, timeout: float):
    # The external inference process only needs the runtime and CUDA environment.
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.upper().endswith(("_TOKEN", "_KEY", "_SECRET", "_PASSWORD"))
        and k not in {"PYTHONPATH", "PYTHONHOME"}
    }
    env.update(MPLBACKEND="Agg", PYTHONUNBUFFERED="1")
    with gpu_lease(timeout) as lease, log_path.open("w", encoding="utf-8") as log:
        process = subprocess.Popen(
            command,
            cwd=repo,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=os.name != "nt",
        )
        try:
            code = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            if os.name != "nt":
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
            process.wait()
            raise TimeoutError(
                f"SAMPolyBuild timed out after {timeout:g}s; see {log_path}"
            ) from None
        if code:
            raise RuntimeError(
                f"Official SAMPolyBuild exited with code {code}; see {log_path}"
            )
        return lease


def extract_buildings(
    image_path: str, output_dir: Path, *, timing_runner: Path | None = None
) -> dict:
    import rasterio

    image = Path(image_path).expanduser().resolve()
    if not image.is_file():
        raise FileNotFoundError(f"Input image not found: {image}")
    if image.suffix.lower() not in {".png", ".jpg", ".jpeg", ".tif", ".tiff"}:
        raise ValueError("Expected a PNG, JPEG or GeoTIFF RGB image.")
    with rasterio.open(image) as src:
        _validate_rgb(src)
    if os.environ.get("CUDA_VISIBLE_DEVICES") in ("", "-1"):
        raise ValueError(
            "The official automatic backend requires CUDA; choose a GPU worker."
        )
    repo, python, checkpoint = backend_settings()
    folder = Path(output_dir).expanduser().resolve() / (
        "sampolybuild_" + uuid.uuid4().hex[:12]
    )
    inputs = folder / "inputs"
    inputs.mkdir(parents=True)
    shutil.copyfile(image, inputs / image.name)
    log_path = folder / "official.log"
    entrypoint = [str(repo / "infer_auto.py")]
    if timing_runner is not None:
        entrypoint.insert(0, str(timing_runner.resolve()))
    command = [
        str(python),
        *entrypoint,
        "--ckpt_path",
        str(checkpoint),
        "--img_dir",
        str(inputs),
        "--img_suffix",
        image.suffix,
        "--work_dir",
        str(folder / "official"),
        "--gpu",
        "0",
        "--score_thr",
        str(SCORE_THRESHOLD),
    ]
    timeout = float(os.environ.get("DORA_SAMPOLY_TIMEOUT", "600"))
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("DORA_SAMPOLY_TIMEOUT must be a positive finite number.")
    start = time.perf_counter()
    lease = _run_official(command, repo, log_path, timeout)
    official_path = folder / "official/whumix_auto/results.json"
    # Official CocoMetric deliberately does not write a file for zero polygons.
    rows = (
        json.loads(official_path.read_text(encoding="utf-8"))
        if official_path.is_file()
        else []
    )
    raw_path = folder / "official_polygons.json"
    raw_path.write_text(json.dumps(rows) + "\n", encoding="utf-8")
    vector_path = folder / "buildings.geojson"
    metadata = export_polygons(rows, image, vector_path)
    result = {
        "model": "sampolybuild",
        "vector_path": str(vector_path),
        **metadata,
        "input_image": str(image),
        "raw_results_path": str(raw_path),
        "log_path": str(log_path),
        "mode": "official_automatic",
        "score_threshold": SCORE_THRESHOLD,
        "instance_limit": INSTANCE_LIMIT,
        "instance_limit_reached": len(rows) == INSTANCE_LIMIT,
        "note": "count is extracted instances, not a guarantee of all buildings. No damage classes are predicted.",
        "elapsed_seconds": time.perf_counter() - start,
        "image_sha256": hashlib.sha256(image.read_bytes()).hexdigest(),
    }
    if isinstance(lease, dict):
        result.update(lease)
    if timing_runner is not None:
        timing_path = folder / "official" / "gpu_predict_timing.json"
        result["gpu_predict_batches"] = json.loads(timing_path.read_text())
        result["forward_seconds"] = sum(result["gpu_predict_batches"])
    (folder / "tool_result.json").write_text(
        json.dumps(result, indent=2) + "\n", encoding="utf-8"
    )
    return result
