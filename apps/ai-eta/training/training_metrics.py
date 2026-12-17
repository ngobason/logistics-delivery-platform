"""Regression metrics and the v1 prediction policy."""

import math
from array import array

PREDICTION_POLICY = {
    "negative_model_prediction": "clip_to_zero_before_scoring",
    "non_finite_prediction": "fail_run",
    "invalid_baseline_prediction": "fail_run",
    "coverage": "finite_predictions / expected_rows",
    "validity": "finite_nonnegative_predictions / expected_rows after the prediction policy",
    "raw_validity": "finite_nonnegative_predictions / expected_rows before clipping",
    "r2_undefined": "null for fewer than two rows or a constant target",
}


def score_predictions(target, predictions, *, clip_negative: bool) -> dict:
    count = len(target)
    if not count or len(predictions) != count:
        raise ValueError("Expected one prediction for each row of a nonempty split")
    negative = 0
    non_finite = 0
    valid = array("d")
    for raw in predictions:
        prediction = float(raw)
        if not math.isfinite(prediction):
            non_finite += 1
            continue
        if prediction < 0:
            negative += 1
            if clip_negative:
                prediction = 0.0
        valid.append(prediction)
    if non_finite or (negative and not clip_negative):
        raise ValueError(f"Invalid predictions: {non_finite} non-finite and {negative} negative of {count}")

    squared_error = math.fsum((actual - predicted) ** 2 for actual, predicted in zip(target, valid))
    mean = math.fsum(target) / count
    target_variation = math.fsum((actual - mean) ** 2 for actual in target)
    return {
        "mae_seconds": math.fsum(abs(actual - predicted) for actual, predicted in zip(target, valid)) / count,
        "rmse_seconds": math.sqrt(squared_error / count),
        "r2": 1 - squared_error / target_variation if count > 1 and target_variation else None,
        "expected_rows": count,
        "prediction_coverage": len(valid) / count,
        "prediction_validity": len(valid) / count,
        "raw_prediction_validity": (count - negative - non_finite) / count,
        "negative_predictions": negative,
        "non_finite_predictions": non_finite,
        "invalid_predictions_after_policy": 0,
        "clipped_predictions": negative if clip_negative else 0,
    }


def select_model(candidates: dict, baseline_validation: dict) -> dict:
    def rank(name: str) -> tuple[float, float, str]:
        validation = candidates[name]["validation"]
        return validation["mae_seconds"], validation["rmse_seconds"], name

    order = sorted(candidates, key=rank)
    best = order[0]
    best_mae = candidates[best]["validation"]["mae_seconds"]
    baseline_mae = baseline_validation["mae_seconds"]
    return {
        "criterion": ["validation.mae_seconds", "validation.rmse_seconds", "candidate_name"],
        "validation_ranking": order,
        "selected_candidate": best,
        "selected_artifact": candidates[best]["artifact"],
        "baseline_validation_mae_seconds": baseline_mae,
        "selected_validation_mae_seconds": best_mae,
        "mae_improvement_over_baseline_seconds": baseline_mae - best_mae,
        "outperforms_baseline_on_validation_mae": best_mae < baseline_mae,
    }
