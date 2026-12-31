"""Execute explicit MCP actions with evidence, budgets and resumable state."""

from __future__ import annotations

import copy
import json
import os
import time
from typing import Any, Dict, List, Optional, Tuple

from ..data import raster as R
from ..modules.feedback_stop import EpisodeView, FeedbackAndStop
from ..schemas import (
    Action,
    Answer,
    EpisodeResult,
    Task,
    ToolResult,
    validate_bbox,
)
from ..tools import ToolRegistry
from ..tools.base import Tool, UnsupportedParams
from ..tools.crop import crop_within_regions, effective_crop
from .budget import BudgetLedger, PricingTable
from .evidence import EvidenceState
from .trajectory import TrajectoryWriter

EV_KINDS = ("detection_sets", "objects_global", "observation_text")


class Executor:
    def __init__(
        self,
        task: Task,
        asset: R.RasterAsset,
        registry: ToolRegistry,
        cfg: Dict[str, Any],
        run_dir: str,
        run_id: Optional[str] = None,
        config_path: str = "",
        resume: bool = False,
    ):
        self.task = task
        self.asset = asset
        self.registry = registry
        self.cfg = dict(cfg or {})
        self.run_dir = run_dir
        self.run_id = run_id or task.task_id
        self.config_path = config_path
        os.makedirs(os.path.join(run_dir, "crops"), exist_ok=True)

        self.pricing = PricingTable(self.cfg.get("pricing"))
        closing = self.cfg.get("closing") or {}
        self.ledger = BudgetLedger(
            self.cfg.get("budgets"),
            self.pricing,
            reserve_cu=closing.get("reserve_cu", None),
            reserve_steps=int(closing.get("reserve_steps", 1)),
        )
        self.needs_merge = task.task_type == "counting"
        self.required_coverage = float(self.cfg.get("required_coverage", 0.9))
        self.native_min_scale = float((self.cfg.get("completion") or {}).get("min_effective_scale", 0.9))
        self.max_retries = int(self.cfg.get("max_retries_per_action", 0))
        self.max_consecutive_rejections = int(self.cfg.get("max_consecutive_rejections", 6))
        self.cache_enabled = bool((self.cfg.get("cache") or {}).get("enabled"))
        self.allowed_tools: List[str] = list(task.allowed_tools) if task.allowed_tools else registry.names()

        self.region = self._resolve_region()
        self.evidence = EvidenceState(asset.width, asset.height, self.region, self.native_min_scale)
        from ..tools.base import ToolContext

        self.ctx = ToolContext(asset, run_dir)
        # resume=True 时轨迹以追加方式打开（同一次 episode 的恢复续写）；正常运行新开文件
        self.traj = TrajectoryWriter(os.path.join(run_dir, "trajectory.jsonl"), mode="a" if resume else "w")

        self.tool_breakdown: Dict[str, Dict[str, Any]] = {}
        self.provenance_used = set()
        self._cache: Dict[str, Tuple[str, ToolResult]] = {}
        self._alias: Dict[str, str] = {}  # 缓存副本 action_id -> 原动作 id
        self.n_iterations = 0
        self.traj_step = 0
        self.n_rejected = 0
        self.n_executed = 0
        self.timers = {"tool": 0.0, "policy": 0.0}
        self.warnings: List[str] = []
        self.final_answer: Optional[Answer] = None
        self.requested_closing = False
        self._feedback = FeedbackAndStop()
        self._t_start = time.time()
        self.state_path = os.path.join(run_dir, "state.json")
        self.in_flight_path = os.path.join(run_dir, "in_flight.json")

    # ---- 公共信息 ----
    def _resolve_region(self) -> List[int]:
        region = (self.task.constraints or {}).get("region")
        if region is None:
            return [0, 0, self.asset.width, self.asset.height]
        try:
            return validate_bbox(region, self.asset.width, self.asset.height, what="task.constraints.region")
        except ValueError as e:
            raise ValueError(f"任务 {self.task.task_id} 的区域非法：{e}") from e

    def label(self) -> Optional[str]:
        lbl = (self.task.constraints or {}).get("label")
        return lbl if isinstance(lbl, str) and lbl else None

    def _next_action_id(self) -> str:
        self.n_executed += 1
        return f"a{self.n_executed:03d}"

    def _observation(self, last_event: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        rem = self.ledger.remaining()
        return {
            "step": self.n_iterations + 1,
            "task": self.task.public_dict(),
            "asset": self.asset.public_dict(),
            "allowed_tools": list(self.allowed_tools),
            "remaining_budget": {
                "steps": rem["steps"],
                "cu": round(rem["cu"], 4),
                "pixels": rem["pixels"],
                "reserve_cu": self.ledger.reserve_cu,
                "reserve_steps": self.ledger.reserve_steps,
                "limits": dict(self.ledger.limits),
            },
            "pricing_public": self.pricing.public_view(),
            "required_coverage": self.required_coverage,
            "roi_protocol": self.cfg.get("roi_protocol") or {},
            "tool_specs": self.registry.scheduler_tool_specs(self.allowed_tools),
            "tool_output_kinds": self.registry.output_kinds(self.allowed_tools),
            "evidence": self.evidence.summary(),
            "last_event": last_event,
        }

    def apply_phase(self, phase: Dict[str, Any], consecutive_rejections: int = 0) -> Dict[str, Any]:
        """执行阶段：处理挂起决策（动作校验执行 / 答案协议 / 停止收尾），更新证据与成本。
        consecutive_rejections 为跨迭代的连续被拒计数（防 flood），由调用方传入并带回。"""
        d = phase["decision"]
        action = Action(
            tool_name=d["tool"],
            params=d.get("params") or {},
            roi=d.get("roi"),
            reason=d.get("reason", ""),
            origin=d.get("origin", "policy"),
        )
        # ---- 恢复边界（in-flight）----
        if self._read_in_flight():
            sig = action.signature()
            self.ledger.mark(sig)  # 不重做该动作：签名标记后，本 episode 内不会再次执行
            warn = (
                "存在未确认完成的动作记录（可能是上次中断时已在外部执行过一次），"
                "恢复后不重做、不重复计费；其外部效果与结果未记录，按待确认处理"
            )
            self.warnings.append(warn)
            self.traj.write({"type": "in_flight_unresolved", "tool": action.tool_name, "sig": sig})
            self._clear_in_flight()
            self._save_state()
            return {
                "terminal": False,
                "last_event": {
                    "kind": "rejected",
                    "tool_name": action.tool_name,
                    "reason_code": "in_flight_unresolved",
                    "message": warn,
                },
                "consecutive_rejections": consecutive_rejections + 1,
            }
        self._write_in_flight(action)
        last_event = self._process_action(action, origin=d.get("origin", "policy"))
        self._clear_in_flight()
        if last_event["kind"] == "executed":
            consecutive_rejections = 0
        else:
            consecutive_rejections += 1
            if consecutive_rejections >= self.max_consecutive_rejections:
                st, rs = self._close(
                    f"rejection_flood: 连续 {consecutive_rejections} 个动作被拒"
                    f"（最后原因 {last_event.get('reason_code')}）"
                )
                self._save_state()
                return {"terminal": True, "status": st, "reason": rs}
        self._save_state()
        return {"terminal": False, "last_event": last_event, "consecutive_rejections": consecutive_rejections}

    # ---- 可恢复状态 ----
    @staticmethod
    def _json_safe(x: Any) -> Any:
        if isinstance(x, (str, int, float, bool)) or x is None:
            return x
        if isinstance(x, set):
            return sorted(str(v) for v in x)
        if isinstance(x, dict):
            return {str(k): Executor._json_safe(v) for k, v in x.items()}
        if isinstance(x, (list, tuple)):
            return [Executor._json_safe(v) for v in x]
        return str(x)

    def snapshot(self) -> Dict[str, Any]:
        """可 JSON 序列化的执行器快照：动作结果、账本、证据可由结果重放、策略状态。
        不含影像张量、已加载模型、LLM 客户端或密钥。"""
        snap = {
            "counters": {
                "n_executed": self.n_executed,
                "n_rejected": self.n_rejected,
                "n_iterations": self.n_iterations,
                "traj_step": self.traj_step,
            },
            "ledger_used": dict(self.ledger.used),
            "signatures": [[k, v] for k, v in self.ledger._signatures.items()],
            "alias": dict(self._alias),
            "cache": [[sig, aid] for sig, (aid, _res) in self._cache.items()],
            "results": [r.to_dict() for r in self.ctx.results.values()],
            "tool_breakdown": self.tool_breakdown,
            "provenance_used": sorted(self.provenance_used),
            "warnings": list(self.warnings),
            "timers": dict(self.timers),
            "final_answer": self.final_answer.to_dict() if self.final_answer else None,
        }
        return self._json_safe(snap)

    def restore(self, snap: Dict[str, Any]) -> None:
        """从快照重建内存状态。证据不落盘，按执行顺序从结果重放（缓存命中不重复入证据）。"""
        from ..schemas import ToolResult as _ToolResult

        fields = set(_ToolResult.__dataclass_fields__)
        self.ctx.results = {}
        self.evidence = EvidenceState(self.asset.width, self.asset.height, self.region, self.native_min_scale)
        for d in snap.get("results", []):
            res = _ToolResult(**{k: d[k] for k in fields if k in d})
            self.ctx.record_result(res)
            self.evidence.update(res, cached=res.cache_hit)
            if not res.cache_hit:
                self.provenance_used.add(res.provenance)
        self.ledger.used = dict(snap.get("ledger_used") or {"steps": 0, "cu": 0.0, "pixels": 0.0})
        self.ledger._signatures = {k: v for k, v in snap.get("signatures", [])}
        self._alias = dict(snap.get("alias") or {})
        self._cache = {}
        for sig, aid in snap.get("cache", []):
            res = self.ctx.results.get(aid)
            if res is not None:
                self._cache[sig] = (aid, res)
        c = snap.get("counters") or {}
        self.n_executed, self.n_rejected = int(c.get("n_executed", 0)), int(c.get("n_rejected", 0))
        self.n_iterations, self.traj_step = int(c.get("n_iterations", 0)), int(c.get("traj_step", 0))
        self.tool_breakdown = dict(snap.get("tool_breakdown") or {})
        self.provenance_used = set(snap.get("provenance_used") or [])
        self.warnings = list(snap.get("warnings") or [])
        self.timers = dict(snap.get("timers") or {"tool": 0.0, "policy": 0.0})
        a = snap.get("final_answer")
        self.final_answer = Answer(**a) if a else None

    def _save_state(self, pending_phase: Optional[Dict[str, Any]] = None) -> None:
        """原子写状态文件：快照 + 挂起决策。进程死亡后的恢复入口。"""
        tmp = self.state_path + ".part"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {"snapshot": self.snapshot(), "pending_phase": pending_phase},
                f,
                ensure_ascii=False,
                default=str,
            )
        os.replace(tmp, self.state_path)

    def load_state_file(self) -> Optional[Dict[str, Any]]:
        """读取状态文件（快照 + 挂起决策 + in-flight 标记）。"""
        if not os.path.exists(self.state_path):
            return None
        with open(self.state_path, encoding="utf-8") as f:
            return json.load(f)

    def _write_in_flight(self, action: Action) -> None:
        tmp = self.in_flight_path + ".part"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "sig": action.signature(),
                    "tool": action.tool_name,
                    "params": self._json_safe(action.params),
                },
                f,
                ensure_ascii=False,
                default=str,
            )
        os.replace(tmp, self.in_flight_path)

    def _read_in_flight(self) -> Optional[Dict[str, Any]]:
        if os.path.exists(self.in_flight_path):
            with open(self.in_flight_path, encoding="utf-8") as f:
                return json.load(f)
        return None

    def _clear_in_flight(self) -> None:
        if os.path.exists(self.in_flight_path):
            os.remove(self.in_flight_path)

    def _run_initial_observation(self) -> None:
        """共同初始观察（配置启用时）：所有策略拿到完全相同的概览观察，费用照常计入。"""
        io_cfg = self.cfg.get("initial_observation") or {}
        if not io_cfg.get("enabled"):
            return
        for name in ("overview", "vlm_observe"):
            if self.registry.get(name) is None or name not in self.allowed_tools:
                raise ValueError(f"共同初始观察要求已注册且允许使用 {name}，不能静默退化为无观察")
        region = list(self.region)
        ev = self._process_action(
            Action(
                "overview",
                {"roi": region, "max_side": int(io_cfg.get("max_side", 1600))},
                reason="共同初始概览（各组相同）",
                origin="initial_observation",
            ),
            origin="initial_observation",
        )
        if ev["kind"] != "executed" or ev["status"] != "success":
            raise ValueError(f"初始概览未成功: {ev.get('reason_code') or ev.get('message')}")
        question = io_cfg.get("question", "")
        if isinstance(question, str) and "{" in question:
            try:
                question = question.format(**(io_cfg.get("format") or {}))
            except (KeyError, IndexError, ValueError):
                pass
        ev2 = self._process_action(
            Action(
                "vlm_observe",
                {"input_action_id": ev["action_id"], "question": question},
                reason="共同初始观察（各组相同）",
                origin="initial_observation",
            ),
            origin="initial_observation",
        )
        if ev2["kind"] != "executed" or ev2["status"] != "success":
            raise ValueError(f"初始观察未成功: {ev2.get('reason_code') or ev2.get('message')}")

    # ---- 动作处理 ----
    def _reject(self, info: Dict[str, Any], code: str, message: str) -> Dict[str, Any]:
        self.n_rejected += 1
        self._record_step(info, "rejected", None, code, message)
        return {"kind": "rejected", "tool_name": info["tool"], "reason_code": code, "message": message}

    def _process_action(self, action: Action, origin: str = "policy") -> Dict[str, Any]:
        name = action.tool_name
        info = {
            "origin": origin,
            "tool": name,
            "policy_reason": (action.reason or "")[:300],
            "params": action.params,
        }
        tool = self.registry.get(name)
        if tool is None:
            return self._reject(
                info, "unknown_tool", f"工具未注册: {name}（已注册: {self.registry.names()}）"
            )
        if name not in self.allowed_tools:
            return self._reject(
                info, "tool_not_allowed", f"任务不允许使用 {name}（允许: {self.allowed_tools}）"
            )
        protocol = self.cfg.get("roi_protocol") or {}
        if protocol.get("fixed_candidates") and origin in ("policy", "mcp_client"):
            cells = (self.task.constraints or {}).get("grid_cells") or []
            if name == "roi_crop" and (
                action.params.get("roi") not in cells or action.params.get("context_px", 0) != 0
            ):
                return self._reject(
                    info, "roi_protocol", "第一阶段只允许原样选择一个候选 ROI，不能合并或扩边"
                )
            if tool.output_kind == "detections":
                expected = protocol.get("detector_params") or {"conf": 0.25, "tile": 0}
                defaults = {"conf": 0.25, "tile": 0, "tile_overlap": 0}
                if any(action.params.get(k, defaults.get(k)) != v for k, v in expected.items()):
                    return self._reject(info, "roi_protocol", "第一阶段检测参数已冻结")
        crop_regions = (self.task.constraints or {}).get("crop_regions")
        if name == "roi_crop" and crop_regions is not None:
            try:
                extent = effective_crop(action.params, self.asset.width, self.asset.height)
            except ValueError as exc:
                return self._reject(info, "invalid_params", str(exc))
            if not crop_within_regions(extent, crop_regions) or not crop_within_regions(
                extent, [self.region]
            ):
                return self._reject(info, "roi_protocol", "实际裁剪范围（含上下文）必须在一个公开允许区域内")
        sig = json.dumps(
            {"tool": name, "params": self._canonical(action.params)},
            sort_keys=True,
            ensure_ascii=False,
            default=str,
        )
        if self.ledger.seen(sig):
            cached = self._cache.get(sig) if self.cache_enabled else None
            if cached is None:
                return self._reject(
                    info, "duplicate_action", "与已执行动作签名完全相同（如需重跑请调整参数）"
                )
            return self._run_cached(info, tool, cached)
        try:
            tool.validate_params(action.params, self.ctx)
        except UnsupportedParams as e:
            return self._reject(info, "invalid_params", str(e))
        except Exception as e:  # 校验器自身的异常同样视为参数问题
            return self._reject(info, "invalid_params", f"参数校验异常: {type(e).__name__}: {e}")
        try:
            est = tool.estimate_work(action.params, self.ctx)
        except Exception:
            est = None
        calls, pixels = (max(1, int(est[0])), float(est[1])) if est else (1, 0.0)
        ok, code, msg, est_cu = self.ledger.preflight(name, calls, pixels, tool.is_closing)
        info["estimate"] = {"calls": calls, "pixels": pixels, "cu": round(est_cu, 4)}
        if not ok:
            return self._reject(info, code, msg)

        self.ledger.mark(sig)
        aid = self._next_action_id()
        result = self._execute_with_retries(tool, action, aid, calls, pixels)
        if result is None:
            return self._reject(info, "cu_budget", "执行前重新检查预算：已不足")
        self._after_execution(info, aid, result, cached=False)
        if result.status == "success":
            self._cache[sig] = (aid, result)
        return {
            "kind": "executed",
            "action_id": aid,
            "tool_name": name,
            "status": result.status,
            "reason_code": result.status if result.status != "success" else "",
            "message": result.error,
            "result": result.to_dict(),
        }

    def _canonical(self, params: Any) -> Any:
        """把指向"缓存副本"动作 id 的引用换回它所复用的原动作 id。

        否则 缓存命中的裁剪会得到新 id，对它再做检测时签名就变了，缓存形同虚设。
        """

        def canon(v):
            if isinstance(v, str):
                return self._alias.get(v, v)
            if isinstance(v, list):
                return [canon(x) for x in v]
            if isinstance(v, dict):
                return {k: canon(x) for k, x in v.items()}
            return v

        return canon(params)

    def _execute_with_retries(
        self, tool: Tool, action: Action, aid: str, calls: int, pixels: float
    ) -> Optional[ToolResult]:
        """执行（含重试）。每次尝试都重新检查预算、单独计费并留下一条记录；结果上的费用是各次
        尝试的累计值——失败的尝试真实消耗了资源，不能只留最后一次的账。"""
        result: Optional[ToolResult] = None
        records: List[Dict[str, Any]] = []
        tot = {"calls": 0, "pixels": 0.0, "cu": 0.0, "wall_time_s": 0.0}
        for k in range(1, self.max_retries + 2):
            if k > 1:  # 每次重试重新检查预算
                ok, code, msg, _ = self.ledger.preflight(tool.name, calls, pixels, tool.is_closing)
                if not ok:
                    self.warnings.append(f"第 {k} 次尝试前预算不足（{code}），停止重试")
                    break
            t0 = time.time()
            try:
                res = tool.apply(action.params, self.ctx, aid)
            except UnsupportedParams as e:
                res = tool.result(aid, "unsupported", error=str(e))
            except Exception as e:
                res = tool.result(aid, "error", error=f"{type(e).__name__}: {e}")
            wall = time.time() - t0
            billed_calls = int(res.cost["calls"]) if res.cost.get("calls") is not None else calls
            billed_pixels = float(res.cost["pixels"]) if res.cost.get("pixels") is not None else pixels
            cu = self.pricing.estimate(tool.name, billed_pixels, billed_calls, status=res.status)
            self.ledger.commit_execution(cu, billed_pixels)
            rec = {
                "attempt": k,
                "status": res.status,
                "error": (res.error or "")[:300],
                "wall_time_s": round(wall, 4),
                "calls_billed": billed_calls,
                "cu_billed": round(cu, 6),
                "pixels_billed": billed_pixels,
            }
            records.append(rec)
            tot["calls"] += billed_calls
            tot["pixels"] += billed_pixels
            tot["cu"] += cu
            tot["wall_time_s"] += wall
            self.timers["tool"] += wall
            result = res
            if res.status == "success":
                break
        if result is not None:
            result.attempts = records
            result.attempt = len(records)
            result.cost.update(
                {
                    "calls": tot["calls"],
                    "pixels": tot["pixels"],
                    "cu": round(tot["cu"], 6),
                    "wall_time_s": round(tot["wall_time_s"], 4),
                    "attempts_made": len(records),
                }
            )
        return result

    def _run_cached(self, info: Dict[str, Any], tool: Tool, cached: Tuple[str, ToolResult]) -> Dict[str, Any]:
        orig_id, orig = cached
        aid = self._next_action_id()
        res = ToolResult(
            action_id=aid,
            tool_name=tool.name,
            status="success",
            provenance="cached",
            tool_version=tool.version,
            outputs=dict(orig.outputs),
            structured=copy.deepcopy(orig.structured),
            cache_hit=True,
            cached_from=orig_id,
            cost={"calls": 0, "pixels": 0.0, "cu": 0.0, "wall_time_s": 0.0},
        )
        self._alias[aid] = orig_id
        self._after_execution({**info, "cache": True}, aid, res, cached=True)
        return {
            "kind": "executed",
            "action_id": aid,
            "tool_name": tool.name,
            "status": "success",
            "reason_code": "",
            "message": f"cache hit (from {orig_id})",
            "result": res.to_dict(),
        }

    def _after_execution(self, info: Dict[str, Any], aid: str, result: ToolResult, cached: bool) -> None:
        self.ctx.record_result(result)
        self.ledger.commit_step()
        b = self.tool_breakdown.setdefault(
            result.tool_name,
            {
                "calls": 0,
                "cache_hits": 0,
                "errors": 0,
                "retries": 0,
                "cu": 0.0,
                "pixels": 0.0,
                "wall_time_s": 0.0,
                "subcalls": 0,
            },
        )
        if cached:
            b["cache_hits"] += 1
        else:
            b["calls"] += 1
            b["errors"] += int(result.status != "success")
            b["retries"] += len(result.attempts) - 1
            b["failed_attempts"] = b.get("failed_attempts", 0) + sum(
                1 for a in result.attempts if a["status"] != "success"
            )
            b["cu"] = round(b["cu"] + float(result.cost.get("cu", 0.0)), 6)
            b["pixels"] += float(result.cost.get("pixels", 0.0))
            b["wall_time_s"] += float(result.cost.get("wall_time_s", 0.0))
            b["subcalls"] += int(result.cost.get("calls", 1))
            self.provenance_used.add(result.provenance)
        self.evidence.update(result, cached=cached)
        self._record_step(info, "executed", result, "", result.error)

    def _record_step(
        self,
        info: Dict[str, Any],
        status: str,
        result: Optional[ToolResult],
        code: str = "",
        message: str = "",
    ) -> None:
        self.traj_step += 1
        self.traj.write(
            {
                "type": "step",
                "step": self.traj_step,
                "origin": info.get("origin"),
                "tool": info.get("tool"),
                "policy_reason": info.get("policy_reason"),
                "params": info.get("params"),
                "validation": {
                    "status": status,
                    "code": code,
                    "message": message,
                    "estimate": info.get("estimate"),
                },
                "result": result.to_dict() if result is not None else None,
                "cost_after": self.ledger.snapshot(),
                "evidence_after": {
                    "coverage": self.evidence.coverage(),
                    "n_raw": len(self.evidence.raw_candidates),
                    "n_candidates": len(self.evidence.candidates),
                    "n_observations": len(self.evidence.observations),
                },
            }
        )

    # ---- 答案协议（委托"反馈与停止"模块；此处只构造证据视图）----
    def _check_answer(self, answer: Answer) -> Tuple[Answer, bool, List[str]]:
        view = EpisodeView(
            task_type=self.task.task_type,
            label=self.label(),
            required_coverage=self.required_coverage,
            native_coverage=self.evidence.native_inspected_fraction,
            merged=bool(self.evidence.merge_action_ids),
            merge_ids=list(self.evidence.merge_action_ids),
            n_candidates_for_label=len(self.evidence.candidates_for(self.label())),
            width=self.asset.width,
            height=self.asset.height,
            get_result=self.ctx.get_result,
        )
        ok, msgs = self._feedback.check_answer(answer, view)
        count_source = (
            answer.payload.get("count_source_action_id") if isinstance(answer.payload, dict) else None
        )
        source_id = (
            count_source if count_source is not None else (view.merge_ids[-1] if view.merge_ids else None)
        )
        if (
            self.task.task_type == "counting"
            and source_id in view.merge_ids
            and source_id in answer.evidence_refs
        ):
            receipt = self.ctx.get_result(source_id)
            answer.payload["source"] = receipt.tool_name
            answer.payload.pop("method", None)
            if "method" in receipt.structured:
                answer.payload["method"] = receipt.structured["method"]
        if (self.task.constraints or {}).get("mask_must_not_touch_boundary"):
            if self.task.task_type == "single_object_box":
                mask_ok, mask_msgs = self._feedback.check_target_mask(answer, view)
            else:
                mask_ok, mask_msgs = self._feedback.check_mask_boundary(self.evidence.segmentations)
            ok = ok and mask_ok
            msgs.extend(mask_msgs)
        return answer, ok, msgs

    def _close(self, reason: str) -> Tuple[str, str]:
        self.traj.write({"type": "closing", "reason": reason})
        if self.needs_merge and self.evidence.detection_action_ids and not self.evidence.merge_action_ids:
            self.requested_closing = True
            self._process_action(
                Action(
                    "merge_count",
                    {"input_action_ids": list(self.evidence.detection_action_ids)},
                    reason=f"执行器收尾合并（{reason[:80]}）",
                    origin="executor_closing",
                ),
                origin="executor_closing",
            )
        answer = self._default_partial_answer()
        if answer is not None:
            answer, _, msgs = self._check_answer(answer)
            parts = (
                ([answer.explanation] if answer.explanation else []) + msgs + [f"终止原因：{reason[:200]}"]
            )
            answer.explanation = " | ".join(p for p in parts if p)
            answer.status = "partial" if self.evidence.has_any() else "failed"
        self.final_answer = answer
        return ("partial" if self.evidence.has_any() else "failed"), reason

    def _default_partial_answer(self) -> Optional[Answer]:
        ev = self.evidence
        if self.task.task_type == "region_detection":
            # Never infer a submitted detection set from one high-scoring box.
            return None
        cov = ev.native_inspected_fraction
        if self.task.task_type == "counting":
            if ev.merge_action_ids:
                return Answer(
                    {"type": "count", "count": len(ev.candidates_for(self.label())), "source": "merge_count"},
                    evidence_refs=list(ev.merge_action_ids),
                    explanation=f"执行器收尾：合并去重后的候选计数；原生分辨率有效覆盖 {cov:.0%}"
                    "（已观察区域的候选检出数，可能含漏检与误检，不是严格下限）",
                )
            if ev.detection_action_ids:
                return Answer(
                    {"type": "count", "count": None},
                    evidence_refs=list(ev.detection_action_ids),
                    explanation="执行器收尾：已有检测但未能合并，计数未知",
                )
            return None
        if ev.candidates:
            best = max(ev.candidates, key=lambda c: float(c.get("score", 0.0)))
            return Answer(
                {"type": "box", "bbox": [round(v) for v in best["bbox"]]},
                evidence_refs=list(ev.merge_action_ids),
                explanation="执行器收尾：合并候选中的最高分目标框",
            )
        if ev.raw_candidates:
            best = max(ev.raw_candidates, key=lambda c: float(c.get("score", 0.0)))
            return Answer(
                {"type": "box", "bbox": [round(v) for v in best["bbox"]]},
                evidence_refs=[best["source_action_id"]],
                explanation="执行器收尾：未合并候选中的最高分目标框",
            )
        return None

    # ---- 结果 ----
    def build_final(self, status: str, reason: str, wall: Optional[float] = None) -> EpisodeResult:
        wall = time.time() - self._t_start if wall is None else wall
        policy_meta = {}
        extra_files = {}
        used = dict(self.ledger.used)
        result = EpisodeResult(
            task_id=self.task.task_id,
            task_type=self.task.task_type,
            task=self.task.public_dict(),
            policy="mcp_client",
            status=status,
            termination_reason=reason,
            answer=self.final_answer.to_dict() if self.final_answer else None,
            cost={
                "cu_used": round(used["cu"], 6),
                "pixels_processed": used["pixels"],
                "accounting_status": "unresolved_external_cost"
                if any("未确认完成" in w for w in self.warnings)
                else "recorded",
                "steps_used": used["steps"],
                "tool_time_s": round(self.timers["tool"], 4),
                "policy_decision_time_s": round(self.timers["policy"], 4),
                "wall_time_s": round(wall, 4),
                "budget": self.ledger.snapshot(),
            },
            evidence_summary=self.evidence.summary(),
            candidates_all=list(self.evidence.candidates),
            tool_breakdown=self.tool_breakdown,
            policy_meta=policy_meta,
            provenance_used=sorted(self.provenance_used),
            n_iterations=self.n_iterations,
            n_rejected=self.n_rejected,
            warnings=list(self.warnings),
            run_dir=self.run_dir,
            wall_time_s=round(wall, 4),
        )
        summary = result.to_dict()
        summary["extra_files"] = extra_files
        summary["config_path"] = self.config_path
        with open(os.path.join(self.run_dir, "run_summary.json"), "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=1, default=str)
        self.traj.write(
            {"type": "final", "status": status, "termination_reason": reason, "cost": summary["cost"]}
        )
        return result
