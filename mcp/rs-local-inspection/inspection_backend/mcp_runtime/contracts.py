"""Opt-in task binding and non-closing answer checks for external Agent clients."""

import copy
import hashlib
import json
import uuid
from pathlib import Path

from inspection_backend.schemas import Answer, detection_candidates, local_to_source


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


class InspectionContracts:
    def _contract_meta(self):
        contract = self.config.get("task_contract")
        if not contract:
            return {}
        return {
            "task_contract_sha256": fingerprint(contract),
            "target_point": contract.get("target_point"),
            "requirements_source": "deployment_bound_public_task",
        }

    def start(
        self,
        image_path,
        region=None,
        question="局部精查",
        task_type="counting",
        label="airplane",
        budgets=None,
        constraints=None,
    ):
        contract = self.config.get("task_contract")
        if not contract:
            return self._start(image_path, region, question, task_type, label, budgets, constraints)
        if Path(image_path).resolve() != Path(contract["image_uri"]).resolve():
            raise ValueError("原图与服务绑定任务不一致")
        binding = self.root / "bound-session.json"
        if binding.exists():
            saved = json.loads(binding.read_text(encoding="utf-8"))
            if saved["contract_sha256"] != fingerprint(contract):
                raise ValueError("工作区已绑定另一任务；请使用新工作区")
            result = self.status(saved["session_id"])
            if result["closed"]:
                raise ValueError("绑定任务已结束；本工作区不能新建会话重置预算")
            result["binding_reused"] = True
            return result
        required = copy.deepcopy(contract.get("constraints", {}))
        result = self._start(
            contract["image_uri"],
            required.pop("region"),
            contract["question"],
            contract["task_type"],
            required.pop("label", "airplane"),
            copy.deepcopy(contract["budgets"]),
            required,
        )
        temp = binding.with_suffix(".part")
        temp.write_text(
            json.dumps({"session_id": result["session_id"], "contract_sha256": fingerprint(contract)}),
            encoding="utf-8",
        )
        temp.replace(binding)
        result["task_bound"] = True
        return result

    def _evaluate_answer(self, ex, meta, answer, evidence_refs):
        if (
            not isinstance(answer, dict)
            or not isinstance(evidence_refs, list)
            or not all(isinstance(r, str) for r in evidence_refs)
        ):
            return None, False, ["需要answer对象与真实evidence_refs字符串列表"]
        candidate = Answer(copy.deepcopy(answer), list(evidence_refs))
        try:
            candidate, valid, issues = ex._check_answer(candidate)
        except (ValueError, TypeError, KeyError) as error:
            return candidate, False, [str(error)]
        point = ex.task.meta.get("target_point")
        if point is not None:
            box = candidate.payload.get("bbox")
            if not box or not (box[0] <= point[0] < box[2] and box[1] <= point[1] < box[3]):
                valid = False
                issues.append("最终框未包含绑定目标点，不能换成另一个目标")
        if meta["closed"] or meta["busy"]:
            valid = False
            issues.append("会话已关闭或存在未确认调用")
        return candidate, valid, issues

    @staticmethod
    def _answer_key(ex, candidate):
        return fingerprint(
            {
                "answer": candidate.payload,
                "evidence_refs": candidate.evidence_refs,
                "revision": ex.n_iterations,
            }
        )

    def validate_answer(self, sid, answer, evidence_refs, reason=""):
        ex, meta, path = self._get(sid)
        candidate, valid, issues = self._evaluate_answer(ex, meta, answer, evidence_refs)
        result = {
            "session_id": sid,
            "valid": valid,
            "issues": issues,
            "session_open": not meta["closed"],
            "revision": ex.n_iterations,
            "normalized_answer": candidate.payload if candidate else None,
            "evidence_refs": candidate.evidence_refs if candidate else [],
            "remaining_budget": ex._observation(None)["remaining_budget"],
            "note": "只检查提交协议与绑定要求；不关闭会话，不执行算法，不证明科学准确率。",
        }
        meta["validated_answer_key"] = self._answer_key(ex, candidate) if valid else None
        meta.pop("pending_submission", None)
        if (
            valid
            and self.config.get("inspection_library_v2")
            and self.config.get("require_answer_validation")
        ):
            result["validation_id"] = uuid.uuid4().hex
            meta["pending_submission"] = dict(
                id=result["validation_id"], revision=ex.n_iterations, answer=answer, refs=evidence_refs
            )
        self._save_meta(path, meta)
        with (path / "answer_checks.jsonl").open("a", encoding="utf-8") as log:
            log.write(
                json.dumps(
                    {
                        "request": {"answer": answer, "evidence_refs": evidence_refs, "reason": reason},
                        "response": result,
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
        return result

    def finish(
        self,
        sid,
        answer=None,
        explanation="MCP 检查结束",
        evidence_refs=None,
        allow_partial=False,
        validation_id=None,
    ):
        if validation_id is not None:
            if (
                not self.config.get("inspection_library_v2")
                or not self.config.get("require_answer_validation")
                or answer is not None
                or evidence_refs is not None
                or allow_partial
            ):
                raise ValueError("validation_id 只能单独提交已校验答案，不能混用答案、证据或部分提交")
            ex, meta, path = self._get(sid)
            pending = meta.get("pending_submission") or {}
            if (
                not validation_id
                or pending.get("id") != validation_id
                or pending.get("revision") != ex.n_iterations
            ):
                return {
                    "session_id": sid,
                    "status": "validation_required",
                    "session_open": not meta["closed"],
                    "issues": ["校验编号与当前会话或动作版本不一致，请重新校验"],
                }
            answer, evidence_refs = pending["answer"], pending["refs"]
        if not self.config.get("require_answer_validation"):
            return self._finish(sid, answer, explanation, evidence_refs)
        ex, meta, path = self._get(sid)
        if meta["closed"]:
            return json.loads((path / "run_summary.json").read_text(encoding="utf-8"))
        if not allow_partial:
            candidate, valid, issues = self._evaluate_answer(ex, meta, answer, evidence_refs)
            checked = valid and meta.get("validated_answer_key") == self._answer_key(ex, candidate)
            if not checked:
                return {
                    "session_id": sid,
                    "status": "validation_required",
                    "session_open": True,
                    "issues": issues
                    or ["请先调用rs_inspection_validate_answer；新增动作或修改答案后需要重新检查"],
                    "note": "未关闭会话，可修正格式或继续观察；放弃时显式allow_partial=true。",
                }
            answer, evidence_refs = candidate.payload, candidate.evidence_refs
        return self._finish(sid, answer, explanation, evidence_refs, force_partial=bool(allow_partial))

    def result_page(self, sid, action_id, section="metadata", offset=0, limit=10):
        if (
            not isinstance(offset, int)
            or isinstance(offset, bool)
            or offset < 0
            or not isinstance(limit, int)
            or isinstance(limit, bool)
            or not 1 <= limit <= 20
        ):
            raise ValueError("分页参数要求offset>=0、1<=limit<=20")
        ex, _, path = self._get(sid)
        result = ex.ctx.get_result(action_id)
        if result is None:
            raise ValueError("本会话没有该动作回执")
        st = result.structured
        if section == "detections":
            rows = [
                {
                    "candidate_id": cid,
                    "source_action_id": group["source_action_id"],
                    "bbox_global": local_to_source(group["transform"], det["bbox"]),
                    **det,
                }
                for cid, group, det in detection_candidates(action_id, st.get("detection_sets", []))
            ]
        elif section == "segments":
            rows = [
                {k: v for k, v in seg.items() if k != "rle"}
                for group in st.get("segmentation_sets", [])
                for seg in group.get("segments", [])
            ]
        elif section in ("objects", "ranked_rois"):
            rows = st.get("objects_global" if section == "objects" else section, [])
        elif section == "metadata":
            rows = [
                {
                    k: v
                    for k, v in st.items()
                    if k not in ("detection_sets", "segmentation_sets", "objects_global", "ranked_rois")
                }
            ]
        else:
            raise ValueError("未知结果分区")
        return {
            "session_id": sid,
            "action_id": action_id,
            "section": section,
            "total": len(rows),
            "offset": offset,
            "items": rows[offset : offset + limit],
            "has_more": offset + limit < len(rows),
            "result_ref": str(path / (action_id + ".result.json")),
        }
