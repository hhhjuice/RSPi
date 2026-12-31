"""Bound region class selection for the existing DOTA OBB checkpoint."""

from inspection_backend.tools import register_tool_factory
from inspection_backend.tools.base import UnsupportedParams
from inspection_backend.tools.ship_obb import ShipObbDetectorTool

RD_DOTA_TOOL = "rd_dota_obb_detector"


LABELS = {
    "ship": "ship",
    "airplane": "plane",
    "plane": "plane",
    "small-vehicle": "small-vehicle",
    "large-vehicle": "large-vehicle",
    "storage-tank": "storage-tank",
    "swimming-pool": "swimming-pool",
}


class RDDotaObbTool(ShipObbDetectorTool):
    name = RD_DOTA_TOOL
    version = "yolov8s-obb-dotav1-test-classes-v1"
    limits = (
        "Returns original oriented corners and their horizontal envelope. The task fixes the detector class."
    )

    def __init__(self, model_path, model_sha256, target_label, target_class, device="cpu", imgsz=1024):
        super().__init__(model_path, model_sha256, device=device, imgsz=imgsz)
        if LABELS.get(target_label) != target_class:
            raise ValueError("Unsupported official task label and DOTA class mapping.")
        self.target_label = target_label
        self.target_class = target_class
        self.description = (
            f"Detect {target_label} in a crop. The configured DOTA class is {target_class}. "
            "Returns oriented bounding boxes. Cite this detector receipt to submit the task boxes."
        )

    def _load(self):
        if self._model is not None:
            return self._model
        model = super()._load()
        names = model.names.items() if isinstance(model.names, dict) else enumerate(model.names)
        ids = [
            int(key)
            for key, name in names
            if str(name).strip().casefold().replace(" ", "-") == self.target_class
        ]
        if len(ids) != 1:
            self._model = None
            raise UnsupportedParams(f"The pinned DOTA checkpoint lacks the {self.target_class} class.")
        self._ship_classes = ids
        return model

    def _detection(self, corners, score, width, height):
        answer = super()._detection(corners, score, width, height)
        if answer is not None:
            answer["label"] = self.target_label
        return answer

    def apply(self, params, context, action_id):
        result = super().apply(params, context, action_id)
        if result.status == "success":
            result.structured["inference"]["dota_class"] = self.target_class
        return result


def _factory(options):
    return RDDotaObbTool(**options)


register_tool_factory(RD_DOTA_TOOL, _factory)
