"""Persistent inference sessions; the same executor enforces every MCP action."""

import copy
import json
import re
import time
import uuid
from pathlib import Path

from inspection_backend.data.raster import load_raster
from inspection_backend.runtime.executor import Executor
from inspection_backend.schemas import TASK_TYPES, Answer, Task
from inspection_backend.tools import build_registry

from .contracts import InspectionContracts
from .dispatch import IsolatedTool, WorkerManager


class InspectionService(InspectionContracts):
    def __init__(self, config):
        if config.get("inspection_library_v2") and (
            config.get("tools", {}).get("ship_obb_detector") or {}
        ).get("enabled"):
            config = copy.deepcopy(config)
            config["tools"]["ship_obb_detector"].setdefault("multiscale", True)
        self.config = config
        self.root = Path(config["session_root"]).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.manager = WorkerManager(config)
        self.registry = build_registry(config)
        self.sessions = {}
        for name, provider in config.get("tool_providers", {}).items():
            tool = self.registry.get(name)
            if tool:
                self.registry.register(IsolatedTool(tool, self.manager, provider))

    @property
    def task_types(self):
        return TASK_TYPES

    def _path(self, sid):
        if not re.fullmatch(r"[a-f0-9]{32}", sid):
            raise ValueError("无效 session_id")
        return self.root / sid

    def _save_meta(self, path, meta):
        temp = path / "session.json.part"
        temp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(path / "session.json")

    def _start(
        self,
        image_path,
        region=None,
        question="局部精查",
        task_type="counting",
        label="airplane",
        budgets=None,
        constraints=None,
    ):
        source = Path(image_path).resolve()
        if not any(source.is_relative_to(Path(p).resolve()) for p in self.config["allowed_image_roots"]):
            raise ValueError("影像必须位于配置的算法数据或示例目录")
        if source.suffix.lower() not in (".png", ".jpg", ".jpeg", ".tif", ".tiff"):
            raise ValueError("不支持的影像类型")
        asset = load_raster(str(source))
        sid = uuid.uuid4().hex
        path = self._path(sid)
        if task_type not in self.task_types:
            raise ValueError("不支持的任务类型")
        extra = dict(constraints or {})
        if set(extra) - {"grid_cells", "crop_regions", "mask_must_not_touch_boundary"}:
            raise ValueError("不支持的附加任务约束")
        for name in ("grid_cells", "crop_regions"):
            from inspection_backend.schemas import validate_bbox

            for cell in extra.get(name, []):
                validate_bbox(cell, asset.width, asset.height)
        task = Task(
            task_id=sid,
            image_id=source.stem,
            image_uri=str(source),
            question=question,
            task_type=task_type,
            constraints={**extra, "region": region or [0, 0, asset.width, asset.height], "label": label},
            allowed_tools=self.registry.names(),
            meta={"transport": "mcp_stdio", **self._contract_meta()},
        )
        task.validate()
        cfg = {**self.config, "budgets": budgets or {"max_steps": 40, "max_cu": 200, "max_pixels": 30000000}}
        ex = Executor(task, asset, self.registry, cfg, str(path), run_id=sid)
        ex.traj.write({"type": "episode_start", "transport": "mcp_stdio", "task": task.public_dict()})
        ex._save_state()
        self.sessions[sid] = ex
        self._save_meta(
            path,
            {
                "task": task.public_dict(),
                "budgets": cfg["budgets"],
                "closed": False,
                "busy": False,
                "created_at": time.time(),
            },
        )
        return {"session_id": sid, "observation": ex._observation(None)}

    def _get(self, sid):
        path = self._path(sid)
        meta = json.loads(path.joinpath("session.json").read_text(encoding="utf-8"))
        if sid not in self.sessions:
            task = Task(**meta["task"])
            ex = Executor(
                task,
                load_raster(task.image_uri),
                self.registry,
                {**self.config, "budgets": meta["budgets"]},
                str(path),
                run_id=sid,
                resume=True,
            )
            ex._t_start = meta["created_at"]
            ex.restore(json.loads(path.joinpath("state.json").read_text(encoding="utf-8"))["snapshot"])
            self.sessions[sid] = ex
        return self.sessions[sid], meta, path

    @staticmethod
    def _public_event(event):
        event = copy.deepcopy(event)
        result = event.get("result")
        if result:
            for group in result.get("structured", {}).get("segmentation_sets", []):
                for segment in group.get("segments", []):
                    segment.pop("rle", None)
        return event

    def call(self, sid, name, params, reason="MCP 客户端提出的推理动作", origin="mcp_client"):
        ex, meta, path = self._get(sid)
        if meta["closed"]:
            raise ValueError("session 已结束，请新建检查任务")
        if meta["busy"]:
            raise ValueError("先前调用未确认完成，请结束为 partial 并核对成本，不能静默重做")
        if name not in self.registry.names():
            raise ValueError("未注册的推理工具")
        if name == "vlm_observe" and self.config.get("inspection_library_v2"):
            params = {**params, "target_label": ex.task.constraints.get("label") or "target"}
        if (
            name == "airplane_detector"
            and self.config.get("inspection_library_v2")
            and ex.task.task_type == "counting"
        ):
            params = {**params, "adaptive_count_scale": True}
            # Preserve baseline inference when the optional review exceeds the remaining budget.
            if params.get("count_review", True):
                tool = self.registry.get(name)
                try:
                    estimate = tool.estimate_work(params, ex.ctx)
                except (ValueError, TypeError):
                    estimate = None  # Normal validation reports malformed tool arguments.
                if estimate and not ex.ledger.preflight(name, *estimate, False)[0]:
                    params["count_review"] = False
        ex.n_iterations += 1
        if ex.n_iterations > ex.ledger.limits["max_steps"] * 4 + 20:
            raise ValueError("调用次数上限")
        meta["busy"] = True
        self._save_meta(path, meta)
        phase = {
            "decision": {"kind": "action", "tool": name, "params": params, "reason": reason, "origin": origin}
        }
        outcome = ex.apply_phase(phase)
        event = outcome.get("last_event") or {"kind": "stopped", "message": outcome.get("reason")}
        meta["busy"] = False
        self._save_meta(path, meta)
        if event.get("action_id"):
            result = ex.ctx.get_result(event["action_id"])
            ref = path / (event["action_id"] + ".result.json")
            ref.write_text(json.dumps(result.to_dict(), ensure_ascii=False), encoding="utf-8")
        else:
            ref = None
        return {
            "session_id": sid,
            "event": self._public_event(event),
            "result_ref": str(ref) if ref else None,
            "observation": ex._observation(self._public_event(event)),
        }

    def status(self, sid):
        ex, meta, path = self._get(sid)
        return {
            "session_id": sid,
            "closed": meta["closed"],
            "unconfirmed_call": meta["busy"],
            "observation": ex._observation(None),
            "run_dir": str(path),
        }

    def _finish(self, sid, answer=None, explanation="MCP 检查结束", evidence_refs=None, force_partial=False):
        ex, meta, path = self._get(sid)
        if meta["closed"]:
            return json.loads(path.joinpath("run_summary.json").read_text(encoding="utf-8"))
        if meta["busy"]:
            ex.warnings.append("未确认完成的外部调用，实际成本待核对")
        if evidence_refs is None:
            evidence_refs = list(ex.evidence.merge_action_ids or ex.evidence.detection_action_ids)
            if ex.task.task_type == "single_object_box" and ex.task.constraints.get(
                "mask_must_not_touch_boundary"
            ):
                evidence_refs = list(ex.evidence.detection_action_ids) + [
                    item["action_id"] for item in ex.evidence.segmentations
                ]
        candidate = (
            Answer(payload=answer, evidence_refs=list(evidence_refs), explanation=explanation)
            if answer
            else ex._default_partial_answer()
        )
        if candidate and not meta["busy"]:
            candidate, ok, msgs = ex._check_answer(candidate)
            candidate.explanation += " | " + " | ".join(msgs)
            candidate.status = "completed" if ok and not force_partial else "partial"
            ex.final_answer = candidate
            status = candidate.status
        else:
            status, _ = ex._close(explanation)
        ex.build_final(status, "mcp_client_finish")
        ex._save_state()
        ex.traj.close()
        meta["closed"] = True
        self._save_meta(path, meta)
        return json.loads(path.joinpath("run_summary.json").read_text(encoding="utf-8"))

    def close(self):
        for ex in self.sessions.values():
            ex.traj.close()
        self.manager.close()
