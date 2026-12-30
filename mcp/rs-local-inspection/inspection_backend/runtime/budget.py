"""预算与计费。

- CU 是**未校准的记账单位**，不是实测算力；实测以延迟、调用数、像素为准。
- 每次执行按 ``per_call_cu[tool] * calls + per_mpixel_cu * pixels / 1e6`` 计。切片检测的
  calls 是子调用数、pixels 含重叠——15 次子推理不能按一次整窗计费。
- 前置拒绝（参数非法、重复、预算不足）不执行、不计费；执行后失败是否计费由
  ``charge_on_failure`` 决定；unsupported（缺权重/缺依赖等配置问题）不计费。
- **收尾预留**：非收尾动作必须在支付自身费用后，仍留出一次 merge_count 的 CU 与一步步数，
  避免策略把预算花光后连合并都做不了（历史"预算收尾"问题）。
"""

from __future__ import annotations

from typing import Any, Dict, Optional, Tuple

DEFAULT_PRICING: Dict[str, Any] = {
    "per_call_cu": {
        "roi_crop": 1.0,
        "overview": 1.0,
        "sim_detector": 3.0,
        "airplane_detector": 3.0,
        "vlm_observe": 20.0,
        "merge_count": 2.0,
    },
    "per_mpixel_cu": 1.0,
    "charge_on_failure": True,
    "default_call_cu": 5.0,
    "_note": "CU 为未校准记账单位；模拟工具沿用对应真实工具的名义价，只为离线验收预算行为",
}


class PricingTable:
    def __init__(self, pricing: Optional[Dict[str, Any]] = None):
        import json

        self.p = json.loads(json.dumps(DEFAULT_PRICING))
        if pricing:
            self.p["per_call_cu"].update(pricing.get("per_call_cu", {}) or {})
            for k in ("per_mpixel_cu", "charge_on_failure", "default_call_cu"):
                if k in pricing:
                    self.p[k] = pricing[k]

    def call_cu(self, tool_name: str) -> float:
        return float(self.p["per_call_cu"].get(tool_name, self.p["default_call_cu"]))

    @property
    def per_mpixel_cu(self) -> float:
        return float(self.p["per_mpixel_cu"])

    def estimate(self, tool_name: str, pixels: float = 0.0, calls: int = 1, status: str = "success") -> float:
        if status == "unsupported":
            return 0.0
        if status != "success" and not self.p["charge_on_failure"]:
            return 0.0
        return self.call_cu(tool_name) * max(1, int(calls)) + self.per_mpixel_cu * (float(pixels) / 1e6)

    def public_view(self) -> Dict[str, Any]:
        import json

        return json.loads(json.dumps(self.p))


class BudgetLedger:
    """步数 / CU / 像素三个维度的预算、已用量、重复动作签名与收尾预留。"""

    def __init__(
        self,
        budgets: Optional[Dict[str, Any]],
        pricing: PricingTable,
        reserve_cu: Optional[float] = None,
        reserve_steps: int = 1,
    ):
        b = budgets or {}
        self.limits = {
            "max_steps": int(b.get("max_steps", 60)),
            "max_cu": float(b.get("max_cu", 1e9)),
            "max_pixels": float(b.get("max_pixels", 1e12)),
        }
        self.pricing = pricing
        self.reserve_cu = pricing.call_cu("merge_count") if reserve_cu is None else float(reserve_cu)
        self.reserve_steps = int(reserve_steps)
        self.used = {"steps": 0, "cu": 0.0, "pixels": 0.0}
        self._signatures: Dict[str, int] = {}

    def remaining(self) -> Dict[str, float]:
        return {
            "steps": max(0, self.limits["max_steps"] - self.used["steps"]),
            "cu": max(0.0, self.limits["max_cu"] - self.used["cu"]),
            "pixels": max(0.0, self.limits["max_pixels"] - self.used["pixels"]),
        }

    def preflight(
        self, tool_name: str, calls: int, pixels: float, is_closing: bool
    ) -> Tuple[bool, str, str, float]:
        """执行前检查。返回 (通过, 拒绝码, 说明, 估算CU)。拒绝码：
        step_budget / pixel_budget / cu_budget / reserve_protection。"""
        est_cu = self.pricing.estimate(tool_name, pixels, calls)
        rem = self.remaining()
        need_steps = 1 + (0 if is_closing else self.reserve_steps)
        if rem["steps"] < need_steps:
            return (
                False,
                "step_budget",
                f"步数预算不足：本动作需 {need_steps} 步余量，剩余 {rem['steps']}",
                est_cu,
            )
        if pixels > rem["pixels"] + 1e-9:
            return False, "pixel_budget", f"像素预算不足：需要 {pixels:.0f}，剩余 {rem['pixels']:.0f}", est_cu
        if est_cu > rem["cu"] + 1e-9:
            return False, "cu_budget", f"CU 不足：需要 {est_cu:.2f}，剩余 {rem['cu']:.2f}", est_cu
        if not is_closing and rem["cu"] - est_cu < self.reserve_cu - 1e-9:
            return (
                False,
                "reserve_protection",
                (
                    f"该动作花费 {est_cu:.2f} CU 后剩余 {rem['cu'] - est_cu:.2f} CU，"
                    f"将侵占收尾合并的预留 {self.reserve_cu:.2f} CU"
                ),
                est_cu,
            )
        return True, "", "", est_cu

    def seen(self, sig: str) -> bool:
        return sig in self._signatures

    def mark(self, sig: str) -> None:
        self._signatures[sig] = self._signatures.get(sig, 0) + 1

    def commit_step(self) -> None:
        self.used["steps"] += 1

    def commit_execution(self, cu: float, pixels: float) -> None:
        self.used["cu"] += float(cu)
        self.used["pixels"] += float(pixels)

    def snapshot(self) -> Dict[str, Any]:
        return {
            "limits": dict(self.limits),
            "used": dict(self.used),
            "remaining": self.remaining(),
            "reserve_cu": self.reserve_cu,
            "reserve_steps": self.reserve_steps,
        }
