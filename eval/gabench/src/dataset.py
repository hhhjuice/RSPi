from __future__ import annotations

import csv
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

PRESETS: dict[str, list[int]] = {
    "smoke5": [2, 3, 9, 27, 44],
    "stratified18": [1, 2, 3, 5, 8, 9, 13, 14, 22, 23, 27, 32, 35, 39, 42, 44, 49, 53],
}

_DATASET_REF_RE = re.compile(r"dataset/[^\s:,;\"'()\[\]{}]+")


@dataclass(frozen=True)
class TaskSpec:
    id: int
    domain: str
    task_description: str
    data_description: str
    drawing_style: str
    toolchain_length: int
    result: str


def load_tasks(
    csv_path: Path,
    preset: str | None = None,
    ids: Iterable[int] | None = None,
) -> list[TaskSpec]:
    """Load GABench tasks from benchmark.csv and optionally filter by preset or explicit IDs."""
    tasks: list[TaskSpec] = []
    with open(csv_path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            raw_id = (row.get("ID") or "").strip()
            if not raw_id:
                continue
            tasks.append(
                TaskSpec(
                    id=int(raw_id),
                    domain=(row.get("Domain") or "").strip(),
                    task_description=(row.get("Task Description") or "").strip(),
                    data_description=(row.get("Data Description") or "").strip(),
                    drawing_style=(row.get("Drawing Style") or "").strip(),
                    toolchain_length=int((row.get("Toolchain Length") or "0").strip() or 0),
                    result=(row.get("Result") or "").strip(),
                )
            )

    selected_ids: set[int] | None = None
    if ids is not None:
        selected_ids = {int(i) for i in ids}
    elif preset and preset != "all":
        if preset not in PRESETS:
            raise ValueError(f"Unknown preset: {preset}. Expected one of {sorted(PRESETS)} or 'all'.")
        selected_ids = set(PRESETS[preset])

    if selected_ids is not None:
        by_id = {t.id: t for t in tasks}
        missing = sorted(selected_ids - set(by_id))
        if missing:
            raise ValueError(f"Requested task IDs not found in benchmark.csv: {missing}")
        return [t for t in tasks if t.id in selected_ids]
    return tasks


def extract_input_refs(task: TaskSpec) -> list[str]:
    """Extract normalized relative dataset/... paths from task & data descriptions."""
    text = f"{task.data_description}\n{task.task_description}"
    refs: list[str] = []
    seen: set[str] = set()
    for match in _DATASET_REF_RE.findall(text):
        cleaned = match.rstrip(".,;")
        if cleaned == "dataset/result" or cleaned.startswith("dataset/result/"):
            raise ValueError(f"Task {task.id} prompt references restricted result directory: {cleaned}")
        if cleaned not in seen:
            seen.add(cleaned)
            refs.append(cleaned)
    return refs


def _clone_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        subprocess.run(["cp", "-c", str(src), str(dst)], check=True, capture_output=True)
    except (subprocess.CalledProcessError, FileNotFoundError):
        shutil.copy2(src, dst)


def _expand_companion_files(src_path: Path, dataset_root: Path) -> list[Path]:
    result_dir = (dataset_root / "dataset" / "result").resolve()
    resolved = src_path.resolve()
    if resolved == result_dir or result_dir in resolved.parents:
        raise ValueError(f"Refusing to expose ground truth file: {src_path}")

    if src_path.is_dir():
        files: list[Path] = []
        for dirpath, _, filenames in os.walk(src_path):
            dp = Path(dirpath)
            if dp.resolve() == result_dir or result_dir in dp.resolve().parents:
                continue
            for fn in sorted(filenames):
                files.append(dp / fn)
        return files

    if not src_path.is_file():
        raise FileNotFoundError(f"Input dataset path not found: {src_path}")

    parent = src_path.parent
    stem = src_path.stem
    files = []
    for candidate in sorted(parent.iterdir()):
        if not candidate.is_file():
            continue
        if candidate.name == src_path.name or candidate.name.startswith(stem + "."):
            cand_res = candidate.resolve()
            if cand_res == result_dir or result_dir in cand_res.parents:
                continue
            files.append(candidate)
    return files


def prepare_workspace(task: TaskSpec, dataset_root: Path, workspace_dir: Path) -> list[Path]:
    """Create an isolated task workspace containing only the task's input and companion files."""
    dataset_root = dataset_root.resolve()
    workspace_dir.mkdir(parents=True, exist_ok=True)
    ws_resolved = workspace_dir.resolve()

    ws_dataset = workspace_dir / "dataset"
    if ws_dataset.exists():
        shutil.rmtree(ws_dataset)
    ws_dataset.mkdir(parents=True, exist_ok=True)

    refs = extract_input_refs(task)
    if not refs:
        raise ValueError(f"Task {task.id} yielded no dataset input references")

    cloned: list[Path] = []
    seen_dst: set[Path] = set()
    for ref in refs:
        src = dataset_root / ref
        for src_file in _expand_companion_files(src, dataset_root):
            rel = src_file.relative_to(dataset_root)
            if rel.parts[:2] == ("dataset", "result"):
                raise ValueError(f"Blocked attempt to clone ground truth file: {rel}")
            dst = workspace_dir / rel
            if dst in seen_dst:
                continue
            _clone_file(src_file, dst)
            dst_resolved = dst.resolve()
            if ws_resolved not in dst_resolved.parents:
                raise ValueError(f"Cloned file escapes workspace: {dst_resolved}")
            seen_dst.add(dst)
            cloned.append(dst)

    if (workspace_dir / "dataset" / "result").exists():
        raise AssertionError("Ground truth directory dataset/result must never exist in task workspace")
    return cloned


def output_contract_for(task: TaskSpec) -> str:
    """Build a minimal, leak-free output contract specifying only filename and schema key."""
    res = task.result.strip()
    if res.startswith("CHECK:JSON_VALUE:"):
        parts = res.split(":")
        if len(parts) < 5:
            raise ValueError(f"Invalid CHECK rule in Task {task.id}: {res}")
        filename = parts[2].lstrip("*")
        key = parts[3]
        return (
            f'Save the final JSON output to "./{filename}" (relative to workspace root) '
            f'and ensure the JSON object contains the key "{key}".'
        )
    if res.lower().endswith(".csv"):
        return (
            f'Save the final CSV result to "./{res}" (relative to workspace root) '
            'with column "percentage_deforestation" expressed as a decimal ratio in [0, 1] '
            "(for example, 0.25 represents 25%)."
        )
    return (
        f'Save the final map visualization image to "./{res}" (relative to workspace root). '
        "Include clear layout, titles, legends, and labels as requested, and visually inspect the saved image before finishing."
    )


def build_prompt(task: TaskSpec) -> str:
    """Construct the task prompt without leaking GT Toolchain JSON, intermediate layers, or check thresholds."""
    sections = [
        "Please complete the following geospatial analysis task inside the current workspace.",
        f"## Task Description\n{task.task_description}",
        f"## Available Input Files\n{task.data_description}",
    ]
    style = task.drawing_style.strip()
    if style and style.lower() != "no style":
        sections.append(f"## Required Visualization Style\n{style}")

    sections.append(f"## Output Contract\n{output_contract_for(task)}")
    sections.append(
        "## Execution Notes\n"
        "- Only the input files for this task are present under `./dataset/`.\n"
        "- Inspect the source data (CRS, bounds, attributes, bands, NoData) before processing.\n"
        "- You can use built-in geospatial tools (`geo_*`, `asset_*`, `plan_*`) as well as `bash` with `python`/`python3` "
        "(pre-installed with geopandas, rasterio, shapely, pyproj, matplotlib, numpy, scipy, pandas, scikit-learn, xarray, netCDF4, openpyxl, networkx, mapclassify, pykrige, esda, libpysal, whitebox).\n"
        "- Write any intermediate scripts or temporary files neatly inside the current workspace and verify that the final output file exists at the required path."
    )
    return "\n\n".join(sections)
