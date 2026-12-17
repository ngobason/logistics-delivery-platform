"""Evaluate the frozen Porto ETA estimator and baseline on the held-out test split."""

import argparse
import io
import os
import platform
import sys
import tempfile
from pathlib import Path
from time import perf_counter_ns

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from evaluation.frozen_inputs import PORTO_CHECKPOINT, FrozenCheckpoint, load_frozen_inputs
from training.observations import BASELINE_COLUMN, FEATURE_COLUMNS, TARGET_COLUMN, TIME_ZONE
from training.train_models import REPO_ROOT, require_new_directory, runtime_info, write_json
from training.training_data import FEATURE_SCHEMA, sha256_file
from training.training_metrics import PREDICTION_POLICY, score_predictions

BUCKETS = ((None, 120), (120, 300), (300, 600), (600, 1200), (1200, None))
SINGLE_WARMUP = 20
SINGLE_SAMPLES = 1_000
BATCH_WARMUP = 1
BATCH_REPETITIONS = 5
METRIC_DEFINITIONS = {
    "mae_seconds": "mean absolute prediction error",
    "rmse_seconds": "square root of the mean squared prediction error",
    "r2": "1 - residual sum of squares / centered target sum of squares; null for a constant or singleton target",
    "absolute_error_percentiles_seconds": "P50, P90 and P95 using linear interpolation of sorted absolute errors",
    "mean_signed_error_seconds": "mean of predicted minus actual remaining seconds after the prediction policy",
    "improvement_over_baseline_percent": "100 * (baseline - model) / baseline; null when the baseline error is zero",
    "buckets": "grouped by actual remaining seconds; lower bounds exclusive and upper bounds inclusive",
}


def percentiles(values, ranks: tuple[int, ...]) -> dict[str, float]:
    import numpy as np

    return {f"p{rank}": float(value) for rank, value in zip(ranks, np.percentile(values, ranks, method="linear"))}


def error_metrics(target, predictions, *, clip_negative: bool) -> dict:
    import numpy as np

    metrics = score_predictions(target, predictions, clip_negative=clip_negative)
    predictions = np.asarray(predictions, dtype=np.float64)
    residuals = (np.maximum(predictions, 0.0) if clip_negative else predictions) - target
    return metrics | {"absolute_error_percentiles_seconds": percentiles(np.abs(residuals), (50, 90, 95)),
                      "mean_signed_error_seconds": float(np.mean(residuals))}


def compare_predictions(target, predictions, baseline) -> dict:
    model_metrics = error_metrics(target, predictions, clip_negative=True)
    baseline_metrics = error_metrics(target, baseline, clip_negative=False)
    improvement = {}
    for metric in ("mae", "rmse"):
        reference = baseline_metrics[f"{metric}_seconds"]
        improvement[metric] = 100 * (reference - model_metrics[f"{metric}_seconds"]) / reference if reference else None
    return {"sample_count": len(target), "model": model_metrics, "baseline": baseline_metrics,
            "improvement_over_baseline_percent": improvement}


def duration_breakdown(target, predictions, baseline) -> dict:
    import numpy as np

    buckets = []
    for lower, upper in BUCKETS:
        mask = np.ones(len(target), dtype=bool)
        if lower is not None:
            mask &= target > lower
        if upper is not None:
            mask &= target <= upper
        result = (compare_predictions(target[mask], predictions[mask], baseline[mask]) if mask.any() else
                  {"sample_count": 0, "model": None, "baseline": None, "improvement_over_baseline_percent": None})
        buckets.append({"lower_exclusive_seconds": lower, "upper_inclusive_seconds": upper} | result)
    return {"buckets": buckets}


def check_predictions(predictions, expected_rows: int) -> None:
    import numpy as np

    if predictions.shape != (expected_rows,):
        raise ValueError("Expected exactly one model prediction per test observation")
    non_finite = int(np.count_nonzero(~np.isfinite(predictions)))
    if non_finite:
        raise ValueError(f"Model produced {non_finite} non-finite predictions")


def benchmark_predictions(model, features) -> dict:
    def measure(rows):
        started = perf_counter_ns()
        predictions = model.predict(rows)
        elapsed_ms = (perf_counter_ns() - started) / 1_000_000
        check_predictions(predictions, len(rows))
        return elapsed_ms

    sample_count = min(len(features), SINGLE_SAMPLES)
    positions = [index * len(features) // sample_count for index in range(sample_count)]
    for index in range(SINGLE_WARMUP):
        row = positions[index % sample_count]
        measure(features[row:row + 1])
    single_ms = [measure(features[row:row + 1]) for row in positions]
    for _ in range(BATCH_WARMUP):
        measure(features)
    batch_ms = [measure(features) for _ in range(BATCH_REPETITIONS)]
    batch_median_ms = percentiles(batch_ms, (50,))["p50"]
    return {
        "scope": "local offline estimator.predict only",
        "timer": "perf_counter_ns",
        "host": {"platform": platform.platform(), "logical_cpus": os.cpu_count()},
        "parallelism": {"joblib_workers": 1, "openmp_threads": 1, "blas_threads": 1},
        "single_observation": {"sample_count": sample_count, "timed_calls": sample_count,
                               "repetitions_per_sample": 1, "warmup_calls": SINGLE_WARMUP,
                               "sample_selection": "evenly spaced positions in test CSV order",
                               "latency_ms": percentiles(single_ms, (50, 95, 99))},
        "batch": {"rows_per_call": len(features), "repetitions": BATCH_REPETITIONS, "warmup_calls": BATCH_WARMUP,
                  "latency_ms": batch_ms, "p50_latency_ms": batch_median_ms,
                  "throughput_rows_per_second": len(features) * 1_000 / batch_median_ms},
    }


def evaluate_model(selection_record: Path, output_dir: Path, *, checkpoint: FrozenCheckpoint = PORTO_CHECKPOINT) -> dict:
    if output_dir.is_symlink():
        raise ValueError(f"Output directory already exists: {output_dir}")
    output_dir = output_dir.resolve()
    if output_dir.is_relative_to(REPO_ROOT):
        raise ValueError("Output directory must be outside the Git repository")
    require_new_directory(output_dir)
    inputs = load_frozen_inputs(selection_record, checkpoint)

    import joblib
    import numpy as np
    from threadpoolctl import threadpool_limits

    model = joblib.load(io.BytesIO(inputs.artifact))
    if (type(model).__name__ != inputs.estimator or model.n_features_in_ != len(FEATURE_COLUMNS)
            or tuple(getattr(model, "feature_names_in_", FEATURE_COLUMNS)) != FEATURE_COLUMNS):
        raise ValueError("Loaded estimator or feature schema does not match the frozen metadata")
    if model.get_params(deep=False).get("n_jobs", 1) not in (None, 1):
        raise ValueError("The frozen estimator must support single-worker prediction for this benchmark")
    features = np.frombuffer(inputs.data.features, dtype=np.float32).reshape(-1, len(FEATURE_COLUMNS))
    target = np.frombuffer(inputs.data.target, dtype=np.float64)
    baseline = np.frombuffer(inputs.data.baseline, dtype=np.float64)
    with joblib.parallel_config(backend="threading", n_jobs=1), threadpool_limits(limits=1):
        predictions = model.predict(features)
        check_predictions(predictions, len(target))
        metrics = compare_predictions(target, predictions, baseline)
        breakdown = duration_breakdown(target, predictions, baseline)
        benchmark = benchmark_predictions(model, features)
    metrics["model_artifact_size_bytes"] = len(inputs.artifact)

    _, environment = runtime_info()
    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".eta-evaluate-", dir=output_dir.parent) as work:
        staged = Path(work) / "result"
        staged.mkdir()
        reports = {}
        for name, report in (("metrics.json", metrics), ("error_breakdown.json", breakdown), ("benchmark.json", benchmark)):
            path = staged / name
            write_json(path, report)
            reports[name] = {"sha256": sha256_file(path)}
        manifest = {
            "status": "complete",
            "evaluation_version": "v1",
            "split": "test",
            "sample_count": len(target),
            "provenance": inputs.provenance,
            "environment": environment,
            "feature_columns": FEATURE_COLUMNS,
            "feature_schema": FEATURE_SCHEMA,
            "feature_dtype": "float32",
            "local_time_zone": TIME_ZONE,
            "target": {"column": TARGET_COLUMN, "unit": "seconds"},
            "baseline": {"column": BASELINE_COLUMN, "unit": "seconds"},
            "metadata_columns": ["trip_id"],
            "prediction_policy": PREDICTION_POLICY,
            "metric_definitions": METRIC_DEFINITIONS,
            "reports": reports,
        }
        write_json(staged / "manifest.json", manifest)
        require_new_directory(output_dir)
        staged.rename(output_dir)
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--selection-record", type=Path, required=True, help="Path to the frozen selection JSON")
    parser.add_argument("--output-dir", type=Path, required=True, help="New directory outside the Git repository")
    options = parser.parse_args(argv)
    try:
        manifest = evaluate_model(options.selection_record, options.output_dir)
    except (OSError, ValueError, ImportError, RuntimeError, ArithmeticError, AttributeError) as exc:
        print(f"Evaluation failed: {exc}", file=sys.stderr)
        return 1
    print(f"Evaluated {manifest['sample_count']:,} test observations. Output: {options.output_dir.resolve()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
