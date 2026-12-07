from __future__ import annotations

import csv
import json
import re
import subprocess
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageStat

from .dataset import TaskSpec

SCORE_MATRIX: dict[tuple[str, str], int] = {
    ("EXACT", "PERFECT"): 100,
    ("EXACT", "MINOR_DIFF"): 90,
    ("EXACT", "MISMATCH"): 60,
    ("ACCEPTABLE", "PERFECT"): 85,
    ("ACCEPTABLE", "MINOR_DIFF"): 75,
    ("ACCEPTABLE", "MISMATCH"): 50,
    ("MAJOR_ERROR", "PERFECT"): 30,
    ("MAJOR_ERROR", "MINOR_DIFF"): 30,
    ("MAJOR_ERROR", "MISMATCH"): 20,
    ("FAILURE", "NA"): 0,
    ("FAILURE", "MISMATCH"): 0,
}

_EXCLUDED_ROOT_DIRS = {"dataset", ".pi", ".git", "node_modules"}


@dataclass
class TaskScore:
    task_id: int
    domain: str
    eval_type: str  # json_check | csv | png_vlm | png_precheck
    artifact_found: bool
    artifact_path: str | None
    score: float
    score_std: float = 0.0
    scores: list[float] = field(default_factory=list)
    data_category: str = ""
    style_category: str = ""
    reason: str = ""
    comparison_image: str | None = None
    judge_usage: dict[str, Any] | None = None
    details: dict[str, Any] = field(default_factory=dict)


def _is_excluded(rel: Path) -> bool:
    return bool(rel.parts) and rel.parts[0] in _EXCLUDED_ROOT_DIRS


def locate_output_file(workspace_dir: Path, expected_result: str) -> Path | None:
    """Locate predicted artifact inside workspace_dir while ignoring input dataset/ and .pi/."""
    pattern = expected_result.split(":")[2] if expected_result.startswith("CHECK:") else expected_result
    pattern = pattern.strip()
    if not pattern:
        return None

    if "*" not in pattern and "?" not in pattern:
        direct = workspace_dir / pattern
        if direct.is_file():
            return direct

    candidates: list[Path] = []
    for match in sorted(workspace_dir.rglob(pattern)):
        if not match.is_file():
            continue
        rel = match.relative_to(workspace_dir)
        if _is_excluded(rel):
            continue
        candidates.append(match)

    if not candidates:
        return None
    # Prefer shallower paths outside outputs/ first
    candidates.sort(key=lambda p: (p.relative_to(workspace_dir).parts[0] == "outputs", len(p.parts), str(p)))
    return candidates[0]


def score_json_check(rule_str: str, workspace_dir: Path) -> tuple[bool, float, str, Path | None]:
    """Evaluate GABench deterministic CHECK:JSON_VALUE:pattern:key:condition rule."""
    parts = rule_str.split(":")
    if len(parts) < 5 or parts[1] != "JSON_VALUE":
        return False, 0.0, f"Invalid CHECK rule: {rule_str}", None

    filename_pattern, key, condition = parts[2], parts[3], parts[4].strip()
    target = locate_output_file(workspace_dir, f"CHECK:JSON_VALUE:{filename_pattern}:{key}:{condition}")
    if target is None:
        return False, 0.0, f"File {filename_pattern} not found", None

    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except Exception as exc:
        return True, 0.0, f"Invalid JSON in {target.name}: {exc}", target

    if not isinstance(data, dict) or key not in data or data[key] is None:
        return True, 0.0, f"Key '{key}' missing or null in {target.name}", target

    val = data[key]
    passed = False
    if condition == "EXISTS":
        passed = True
    elif condition.lower() == "==true":
        passed = val is True or (isinstance(val, str) and val.strip().lower() == "true")
    elif condition.lower() == "==false":
        passed = val is False or (isinstance(val, str) and val.strip().lower() == "false")
    else:
        num_val = val
        if isinstance(num_val, str):
            try:
                num_val = float(num_val)
            except ValueError:
                pass
        range_match = re.fullmatch(r"([\d.]+)-([\d.]+)", condition)
        op_match = re.fullmatch(r"([<>=!]+)([\d.]+)", condition)
        if range_match and isinstance(num_val, (int, float)) and not isinstance(num_val, bool):
            lo, hi = float(range_match.group(1)), float(range_match.group(2))
            passed = lo <= float(num_val) <= hi
        elif op_match and isinstance(num_val, (int, float)) and not isinstance(num_val, bool):
            op, thr = op_match.group(1), float(op_match.group(2))
            v = float(num_val)
            ops = {
                ">": v > thr,
                ">=": v >= thr,
                "<": v < thr,
                "<=": v <= thr,
                "==": v == thr,
                "!=": v != thr,
            }
            passed = ops.get(op, False)
        else:
            passed = str(val).strip() == condition

    return True, (100.0 if passed else 0.0), f"Value {val!r} vs condition '{condition}' -> {'PASS' if passed else 'FAIL'}", target


def score_csv_task(gt_path: Path, pred_path: Path) -> tuple[float, str, dict[str, Any]]:
    """Score Task 9 deforestation_rate.csv with unit normalization ([0,1] vs percentage)."""
    with open(gt_path, "r", encoding="utf-8-sig", newline="") as f:
        gt_rows = list(csv.reader(f))
    if len(gt_rows) < 2:
        raise ValueError(f"Unexpected GT CSV format: {gt_path}")
    gt_val = float(gt_rows[1][0])

    with open(pred_path, "r", encoding="utf-8-sig", newline="") as f:
        pred_rows = [row for row in csv.reader(f) if any(cell.strip() for cell in row)]
    if not pred_rows:
        return 0.0, "Predicted CSV is empty", {}

    pred_val: float | None = None
    headers = [h.strip().lower() for h in pred_rows[0]]
    if "percentage_deforestation" in headers and len(pred_rows) >= 2:
        idx = headers.index("percentage_deforestation")
        pred_val = float(pred_rows[1][idx])
    else:
        for row in pred_rows:
            for cell in row:
                try:
                    pred_val = float(cell.strip().rstrip("%"))
                    break
                except ValueError:
                    continue
            if pred_val is not None:
                break

    if pred_val is None:
        return 0.0, "No numeric value found in predicted CSV", {}

    pred_norm = pred_val / 100.0 if 1.0 < pred_val <= 100.0 else pred_val
    rel_err = abs(pred_norm - gt_val) / abs(gt_val)
    if rel_err <= 0.02:
        score = 100.0
    elif rel_err <= 0.05:
        score = 85.0
    elif rel_err <= 0.10:
        score = 60.0
    else:
        score = 0.0

    detail = (
        f"gt={gt_val:.6f}, pred_raw={pred_val:.6f}, pred_norm={pred_norm:.6f}, "
        f"rel_err={rel_err * 100:.2f}%"
    )
    return score, detail, {
        "gt": gt_val,
        "pred_raw": pred_val,
        "pred_norm": pred_norm,
        "rel_error": round(rel_err, 6),
    }


def precheck_png(pred_path: Path) -> tuple[bool, str]:
    """Check that PNG exists, opens cleanly, has reasonable size, and is not blank."""
    try:
        with Image.open(pred_path) as img:
            img.load()
            w, h = img.size
            if w < 100 or h < 100:
                return False, f"Image too small ({w}x{h})"
            stat = ImageStat.Stat(img.convert("RGB"))
            if max(stat.stddev) <= 1.0:
                return False, f"Image appears blank or uniform (max stddev={max(stat.stddev):.3f})"
            return True, f"Valid image ({w}x{h})"
    except Exception as exc:
        return False, f"Corrupt or unreadable image: {exc}"


def stitch_images(
    gt_path: Path,
    pred_path: Path,
    save_path: Path,
    label1: str = "Ground Truth (Left)",
    label2: str = "Prediction (Right)",
) -> Path:
    """Stitch GT and Prediction images side-by-side in official GABench format."""
    save_path.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(gt_path) as im1_raw, Image.open(pred_path) as im2_raw:
        im1 = im1_raw.convert("RGB")
        im2 = im2_raw.convert("RGB")
        if im1.height != im2.height:
            new_h = im1.height
            new_w = max(1, int(new_h * (im2.width / max(1, im2.height))))
            im2 = im2.resize((new_w, new_h), Image.Resampling.LANCZOS)

        gap = 20
        header_h = 50
        canvas = Image.new("RGB", (im1.width + im2.width + gap, im1.height + header_h), (255, 255, 255))
        canvas.paste(im1, (0, header_h))
        canvas.paste(im2, (im1.width + gap, header_h))
        draw = ImageDraw.Draw(canvas)
        try:
            font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 28)
        except Exception:
            font = ImageFont.load_default()
        draw.text((10, 10), label1, fill=(0, 0, 0), font=font)
        draw.text((im1.width + gap + 10, 10), label2, fill=(0, 0, 0), font=font)
        canvas.save(save_path, format="JPEG", quality=85)
    return save_path


def calculate_categorical_score(data_cat: str, style_cat: str) -> int:
    d_key = str(data_cat).upper().strip()
    s_key = str(style_cat).upper().strip()
    if d_key == "FAILURE":
        return 0
    if d_key == "MAJOR_ERROR" and (d_key, s_key) not in SCORE_MATRIX:
        return 30
    return SCORE_MATRIX.get((d_key, s_key), 0)


def build_vlm_judge_prompt(task_instruction: str, style_instruction: str) -> str:
    style_text = style_instruction.strip() if style_instruction.strip() else "N/A"
    return f"""You are a Senior GIS QA Engineer evaluating an AI-generated map.
Your goal is to compare a **Prediction Image (Right)** against a **Ground Truth Image (Left)** based on the provided Task Instructions.
- **User Instruction**: "{task_instruction}"
- **Required Style**: "{style_text}"

The input image is a side-by-side comparison:
- **LEFT**: Ground Truth (GT) - The standard correct answer.
- **RIGHT**: Prediction (Pred) - The agent's output.

You must perform the evaluation in two steps.
**STEP 1: Visual Analysis (Chain of Thought)**
First, analyze the images and write down your observations. You must explicitly check the following specific GIS features:
1. **Geographic Extent (BBox)**: Does the Pred cover the exact same geographic region as the GT? Look at the coastlines, borders, and shapes.
2. **Data Distribution**: Are the high/low value areas (hotspots) in the same location?
3. **Geometry/Features**: Are the vector shapes (polygons, lines, points) consistent with the GT?
4. **Style & Legend**: Does the color scheme (colormap) match the GT? Is the legend present and correct?
5. **Major Artifacts**: Is the map blank, broken, or containing error text?
*Note: Ignore minor pixel-level differences, anti-aliasing issues, or slight text positioning shifts. Focus on SEMANTIC correctness.*

**STEP 2: Scoring & JSON Output**
Based *strictly* on your analysis in Step 1, classify the result using the criteria below.
### Dimension 1: Data & Spatial Accuracy
- "EXACT": The map shows the same region and data. Visually, it conveys the exact same information as GT. (Allows for tiny rendering differences).
- "ACCEPTABLE": Correct region and general data pattern, but has minor missing features (e.g., missing specific labels) or slight resolution drop.
- "MAJOR_ERROR": Wrong geographic region, wrong data values (e.g., hotspot in wrong place), or hallucinated features.
- "FAILURE": Blank image, error message, or completely unintelligible noise.
### Dimension 2: Style Adherence
- "PERFECT": Follows the requested style (e.g., Heatmap/Choropleth) AND uses the same color palette/ramp as GT.
- "MINOR_DIFF": Follows the general style (e.g., correct chart type) but uses a different color scheme or font than GT.
- "MISMATCH": Violates the requested style (e.g., asked for Heatmap, drew Scatter) or uses a misleading visualization.
- "NA": Use this ONLY if Data Accuracy is "FAILURE".

Your final output must contain the analysis followed by a single JSON object inside ```json ... ```:
```json
{{
  "data_category": "EXACT",
  "style_category": "PERFECT",
  "reason": "Brief summary of spatial accuracy and style comparison."
}}
```"""


def extract_judge_json(text: str) -> dict[str, Any]:
    """Parse JSON verdict from VLM judge response, tolerating leading CoT text or markdown fences."""
    cleaned = text.strip()
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict):
            return obj
    except json.JSONDecodeError:
        pass

    fenced = re.findall(r"```(?:json)?\s*([\s\S]*?)```", cleaned, flags=re.IGNORECASE)
    for block in reversed(fenced):
        try:
            obj = json.loads(block.strip())
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            continue

    for match in reversed(re.findall(r"\{[\s\S]*?\}", cleaned)):
        try:
            obj = json.loads(match)
            if isinstance(obj, dict) and ("data_category" in obj or "style_category" in obj):
                return obj
        except json.JSONDecodeError:
            continue

    raise ValueError(f"Could not extract JSON object from VLM response: {cleaned[:300]}")


def call_vlm_judge_via_pi(
    vlm_script: Path,
    agent_dir: Path,
    model_ref: str,
    prompt: str,
    image_path: Path,
    timeout_ms: int = 120_000,
    node_bin: str = "node",
) -> dict[str, Any]:
    payload = json.dumps(
        {
            "agentDir": str(agent_dir.resolve()),
            "modelRef": model_ref,
            "prompt": prompt,
            "imagePath": str(image_path.resolve()),
            "timeoutMs": timeout_ms,
        },
        ensure_ascii=False,
    )
    proc = subprocess.run(
        [node_bin, str(vlm_script.resolve())],
        input=payload,
        text=True,
        capture_output=True,
        timeout=max(60, int(timeout_ms / 1000) + 160),
    )
    stdout = proc.stdout.strip().splitlines()
    last_line = stdout[-1] if stdout else ""
    if not last_line:
        raise RuntimeError(f"vlm_call.mjs returned empty output (code={proc.returncode}): {proc.stderr[:400]}")
    res = json.loads(last_line)
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or f"vlm_call.mjs failed: {proc.stderr[:400]}")
    return res


def evaluate_task(
    task: TaskSpec,
    workspace_dir: Path,
    dataset_root: Path,
    comparisons_dir: Path,
    vlm_script: Path,
    agent_dir: Path,
    judge_model: str = "zai-coding-cn/glm-5.4",
    judge_runs: int = 1,
    skip_vlm: bool = False,
) -> TaskScore:
    """Evaluate a task's workspace output against GABench ground truth."""
    res = task.result.strip()
    if res.startswith("CHECK:JSON_VALUE:"):
        found, sc, detail, path = score_json_check(res, workspace_dir)
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="json_check",
            artifact_found=found,
            artifact_path=str(path.relative_to(workspace_dir)) if path else None,
            score=sc,
            scores=[sc],
            reason=detail,
        )

    pred_file = locate_output_file(workspace_dir, res)
    gt_file = dataset_root / "dataset" / "result" / res

    if res.lower().endswith(".csv"):
        if pred_file is None:
            return TaskScore(
                task_id=task.id,
                domain=task.domain,
                eval_type="csv",
                artifact_found=False,
                artifact_path=None,
                score=0.0,
                scores=[0.0],
                reason=f"Prediction CSV missing: {res}",
            )
        sc, detail, extra = score_csv_task(gt_file, pred_file)
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="csv",
            artifact_found=True,
            artifact_path=str(pred_file.relative_to(workspace_dir)),
            score=sc,
            scores=[sc],
            reason=detail,
            details=extra,
        )

    # PNG thematic map task
    if pred_file is None:
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="png_precheck" if skip_vlm else "png_vlm",
            artifact_found=False,
            artifact_path=None,
            score=0.0,
            scores=[0.0],
            data_category="FAILURE",
            style_category="NA",
            reason=f"Prediction PNG missing: {res}",
        )

    ok_img, img_msg = precheck_png(pred_file)
    if not ok_img:
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="png_precheck" if skip_vlm else "png_vlm",
            artifact_found=True,
            artifact_path=str(pred_file.relative_to(workspace_dir)),
            score=0.0,
            scores=[0.0],
            data_category="FAILURE",
            style_category="NA",
            reason=img_msg,
        )

    if not gt_file.is_file():
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="png_precheck" if skip_vlm else "png_vlm",
            artifact_found=True,
            artifact_path=str(pred_file.relative_to(workspace_dir)),
            score=0.0,
            scores=[0.0],
            reason=f"GT image missing: {gt_file}",
        )

    comp_path = stitch_images(gt_file, pred_file, comparisons_dir / f"task-{task.id}.jpg")
    if skip_vlm:
        return TaskScore(
            task_id=task.id,
            domain=task.domain,
            eval_type="png_precheck",
            artifact_found=True,
            artifact_path=str(pred_file.relative_to(workspace_dir)),
            score=0.0,
            scores=[],
            reason=f"Precheck passed ({img_msg}); VLM skipped",
            comparison_image=str(comp_path),
        )

    prompt = build_vlm_judge_prompt(task.task_description, task.drawing_style)
    run_scores: list[float] = []
    reasons: list[str] = []
    last_data_cat = ""
    last_style_cat = ""
    agg_usage: dict[str, Any] = {"input": 0, "output": 0, "totalTokens": 0, "cost": 0.0}

    for _ in range(max(1, judge_runs)):
        try:
            resp = call_vlm_judge_via_pi(vlm_script, agent_dir, judge_model, prompt, comp_path)
            parsed = extract_judge_json(resp["text"])
            d_cat = str(parsed.get("data_category", "FAILURE")).upper().strip()
            s_cat = str(parsed.get("style_category", "NA")).upper().strip()
            r_txt = str(parsed.get("reason", "")).strip()
            sc = float(calculate_categorical_score(d_cat, s_cat))
            run_scores.append(sc)
            reasons.append(f"[{d_cat}/{s_cat}] {r_txt}")
            last_data_cat, last_style_cat = d_cat, s_cat
            u = resp.get("usage") or {}
            agg_usage["input"] += int(u.get("input") or 0)
            agg_usage["output"] += int(u.get("output") or 0)
            agg_usage["totalTokens"] += int(u.get("totalTokens") or 0)
            agg_usage["cost"] += float((u.get("cost") or {}).get("total") or 0.0)
        except Exception as exc:
            run_scores.append(0.0)
            reasons.append(f"[VLM_ERROR] {exc}")
            last_data_cat, last_style_cat = "VLM_ERROR", "NA"

    mean_sc = round(sum(run_scores) / len(run_scores), 2)
    std_sc = 0.0
    if len(run_scores) > 1:
        mean_raw = sum(run_scores) / len(run_scores)
        var = sum((x - mean_raw) ** 2 for x in run_scores) / (len(run_scores) - 1)
        std_sc = round(var**0.5, 2)

    return TaskScore(
        task_id=task.id,
        domain=task.domain,
        eval_type="png_vlm",
        artifact_found=True,
        artifact_path=str(pred_file.relative_to(workspace_dir)),
        score=mean_sc,
        score_std=std_sc,
        scores=run_scores,
        data_category=last_data_cat,
        style_category=last_style_cat,
        reason=" | ".join(reasons),
        comparison_image=str(comp_path),
        judge_usage=agg_usage,
    )
