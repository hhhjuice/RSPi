"""Building uncertainty, spatial heterogeneity and view/model disagreement.

Entropy/JS scores are normalized to [0,1]. They describe predicted distributions,
not a calibrated error probability. Spatial and TTA disagreement are kept separate.
"""

from itertools import combinations

import numpy as np


def entropy(probabilities, axis=-1):
    p = np.asarray(probabilities, dtype=np.float64)
    return -(p * np.log(np.clip(p, 1e-12, 1))).sum(axis=axis)


def foreground_conditional(probs):
    """[4,N] probabilities -> conditional [N,3], with explicit zero-support fallback."""
    p = np.asarray(probs, dtype=np.float64)
    if p.ndim != 2 or p.shape[0] != 4 or not p.shape[1]:
        raise ValueError("Expected nonempty [4,N] building probability samples")
    if (
        not np.isfinite(p).all()
        or (p < -1e-7).any()
        or not np.allclose(p.sum(0), 1, atol=1e-4)
    ):
        raise ValueError("Invalid building probability distribution")
    foreground = p[1:].sum(0)
    conditional = np.full((3, p.shape[1]), 1 / 3, dtype=np.float64)
    np.divide(p[1:], foreground[None], out=conditional, where=foreground[None] > 1e-12)
    return conditional.T, foreground


def building_uncertainty(probs):
    conditional, foreground = foreground_conditional(probs)
    mean = conditional.mean(0)
    ent = float(entropy(mean) / np.log(3))
    pixel_ent = float(entropy(conditional).mean() / np.log(3))
    values = np.sort(mean)
    votes = np.bincount(conditional.argmax(1), minlength=3)
    bg_ent = entropy(np.stack([foreground, 1 - foreground], axis=-1)) / np.log(2)
    return {
        "entropy": round(ent, 6),
        "mean_pixel_entropy": round(pixel_ent, 6),
        "spatial_js": round(max(0, ent - pixel_ent), 6),
        "margin": round(float(values[-1] - values[-2]), 6),
        "variation_ratio": round(float(1 - votes.max() / votes.sum()), 6),
        "foreground_ambiguity": round(float(bg_ent.mean()), 6),
        "mean_foreground_probability": round(float(foreground.mean()), 6),
        "conditional_class_probabilities": mean.round(6).tolist(),
        "pixels": len(foreground),
    }


def uncertainty_evidence(samples):
    """Samples: aligned [4,N] arrays with model_family and method metadata."""
    if not samples:
        raise ValueError("No uncertainty evidence")
    groups = {}
    for item in samples:
        conditional, foreground = foreground_conditional(item["probabilities"])
        groups.setdefault(item["model_family"], []).append(
            (item["method"], conditional, foreground)
        )
    view_metrics, model_means = {}, {}
    for family, items in groups.items():
        stack = np.stack([i[1] for i in items])
        mean_per_pixel = stack.mean(0)
        js = (entropy(mean_per_pixel) - entropy(stack).mean(0)).mean() / np.log(3)
        labels = stack.argmax(-1)
        counts = np.stack([(labels == c).sum(0) for c in range(3)])
        disagreement = (1 - counts.max(0) / len(items)).mean()
        model_means[family] = mean_per_pixel.mean(0)
        view_metrics[family] = {
            "views": [i[0] for i in items],
            "view_count": len(items),
            "view_js": round(max(0, float(js)), 6),
            "vote_disagreement": round(float(disagreement), 6),
            "mean_foreground_probability": round(
                float(np.stack([i[2] for i in items]).mean()), 6
            ),
        }
    pairs = []
    for a, b in combinations(model_means, 2):
        p, q = model_means[a], model_means[b]
        # JS between two distributions is bounded by log(2), not log(3).
        js = float((entropy((p + q) / 2) - (entropy(p) + entropy(q)) / 2) / np.log(2))
        pairs.append(
            {
                "models": [a, b],
                "js": round(max(0, js), 6),
                "labels": [int(p.argmax()) + 1, int(q.argmax()) + 1],
                "class_conflict": bool(p.argmax() != q.argmax()),
            }
        )
    return {
        "initial": building_uncertainty(samples[0]["probabilities"]),
        "within_model": view_metrics,
        "between_models": {
            "model_count": len(model_means),
            "pairs": pairs,
            "max_js": max((p["js"] for p in pairs), default=0),
            "class_conflict": any(p["class_conflict"] for p in pairs),
        },
        "interpretation": "Spatial heterogeneity, same-model view instability and independent-model disagreement are separate signals",
    }
