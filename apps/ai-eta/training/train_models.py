"""Fit CPU ETA regressors and select a candidate using the validation split."""

import argparse
import json
import platform
import sys
import tempfile
import time
from importlib.metadata import version
from pathlib import Path

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from training.observations import BASELINE_COLUMN, FEATURE_COLUMNS, SEED, TARGET_COLUMN, TIME_ZONE
from training.training_data import FEATURE_SCHEMA, FIT_SPLITS, SMOKE_ROW_CAPS, load_training_data, sha256_file
from training.training_metrics import PREDICTION_POLICY, score_predictions, select_model

REPO_ROOT = Path(__file__).resolve().parents[3]
TRAINING_VERSION = "v1"
DEFAULT_JOBS = 8
RUNTIME_DEPENDENCIES = ("numpy", "scipy", "scikit-learn", "joblib", "threadpoolctl")
CANDIDATES = {
    "linear": ("LinearRegression", {}),
    "rf-a": ("RandomForestRegressor", {"n_estimators": 80, "max_depth": 14, "min_samples_leaf": 20,
                                       "random_state": SEED}),
    "rf-b": ("RandomForestRegressor", {"n_estimators": 120, "max_depth": 18, "min_samples_leaf": 10,
                                       "random_state": SEED}),
    "hgb-a": ("HistGradientBoostingRegressor", {"max_iter": 200, "learning_rate": 0.1,
                                                "max_leaf_nodes": 31, "early_stopping": False,
                                                "random_state": SEED}),
    "hgb-b": ("HistGradientBoostingRegressor", {"max_iter": 300, "learning_rate": 0.05,
                                                "max_leaf_nodes": 63, "early_stopping": False,
                                                "random_state": SEED}),
}
DEFAULT_CANDIDATES = tuple(CANDIDATES)
SMOKE_OVERRIDES = {
    "linear": {},
    "rf-a": {"n_estimators": 8, "max_depth": 5, "min_samples_leaf": 2},
    "rf-b": {"n_estimators": 12, "max_depth": 7, "min_samples_leaf": 2},
    "hgb-a": {"max_iter": 12, "max_leaf_nodes": 7, "min_samples_leaf": 5},
    "hgb-b": {"max_iter": 18, "max_leaf_nodes": 11, "min_samples_leaf": 5},
}

for base_name in ("hgb-a", "hgb-b"):
    estimator_name, base_parameters = CANDIDATES[base_name]
    mae_name = f"{base_name}-mae"
    CANDIDATES[mae_name] = (estimator_name, base_parameters | {"loss": "absolute_error"})
    SMOKE_OVERRIDES[mae_name] = SMOKE_OVERRIDES[base_name].copy()


def runtime_info() -> tuple[int, dict[str, str]]:
    from joblib import cpu_count

    return cpu_count(), {"python": platform.python_version()} | {name: version(name) for name in RUNTIME_DEPENDENCIES}


def fit_candidate(name: str, smoke: bool, jobs: int, data: dict, output: Path) -> dict:
    import joblib
    import numpy as np
    from sklearn.ensemble import HistGradientBoostingRegressor, RandomForestRegressor
    from sklearn.linear_model import LinearRegression
    from threadpoolctl import threadpool_limits

    classes = {cls.__name__: cls for cls in (LinearRegression, RandomForestRegressor, HistGradientBoostingRegressor)}
    estimator, parameters = CANDIDATES[name]
    if smoke:
        parameters = parameters | SMOKE_OVERRIDES[name]
    forest = estimator == "RandomForestRegressor"
    boosting = estimator == "HistGradientBoostingRegressor"
    if not boosting:
        parameters = parameters | {"n_jobs": jobs if forest else 1}
    openmp_threads = jobs if boosting else 1
    joblib_workers = jobs if forest else 1
    model = classes[estimator](**parameters)
    fit_parameters = model.get_params(deep=False)
    features = {
        split: np.frombuffer(data[split].features, dtype=np.float32).reshape(-1, len(FEATURE_COLUMNS))
        for split in FIT_SPLITS
    }
    target = np.frombuffer(data["train"].target, dtype=np.float64)

    results = {}
    with (joblib.parallel_config(backend="threading", n_jobs=joblib_workers),
          threadpool_limits(limits=1, user_api="blas"),
          threadpool_limits(limits=openmp_threads, user_api="openmp")):
        started = time.perf_counter()
        model.fit(features["train"], target)
        fit_seconds = time.perf_counter() - started
        if forest:
            # Ordered tree summation keeps validation scores reproducible across thread schedules.
            model.set_params(n_jobs=1)
        for split in FIT_SPLITS:
            started = time.perf_counter()
            predictions = model.predict(features[split])
            prediction_seconds = time.perf_counter() - started
            if predictions.shape != (len(data[split].target),):
                raise ValueError(f"{name}, {split}: expected one prediction per row")
            try:
                results[split] = score_predictions(data[split].target, predictions, clip_negative=True)
            except ValueError as exc:
                raise ValueError(f"{name}, {split}: {exc}") from exc
            results[split]["batch_prediction_seconds"] = prediction_seconds

    artifact = output / f"{name}.joblib"
    joblib.dump(model, artifact, compress=3)
    return results | {
        "estimator": estimator,
        "fit_parameters": fit_parameters,
        "fit_seconds": fit_seconds,
        "parallelism": {"fit_joblib_workers": joblib_workers, "predict_joblib_workers": 1,
                        "openmp_threads": openmp_threads, "blas_threads": 1},
        "artifact": {"file": artifact.name, "size_bytes": artifact.stat().st_size, "sha256": sha256_file(artifact)},
    }


def require_new_directory(path: Path) -> None:
    if path.is_symlink() or path.exists():
        raise ValueError(f"Output directory already exists: {path}")


def write_json(path: Path, document: dict) -> None:
    with path.open("w", encoding="utf-8", newline="\n") as output:
        json.dump(document, output, indent=2, ensure_ascii=False, allow_nan=False)
        output.write("\n")


def train_models(dataset_dir: Path, output_dir: Path, *, candidates: tuple[str, ...] = DEFAULT_CANDIDATES,
                 jobs: int = DEFAULT_JOBS, smoke: bool = False) -> dict:
    started = time.perf_counter()
    if jobs < 1:
        raise ValueError("--jobs must be a positive integer")
    if not candidates or len(set(candidates)) != len(candidates) or any(name not in CANDIDATES for name in candidates):
        raise ValueError("Select one or more distinct candidate names from --help")
    if output_dir.is_symlink():
        raise ValueError(f"Output directory already exists: {output_dir}")
    output_dir = output_dir.resolve()
    if output_dir.is_relative_to(REPO_ROOT):
        raise ValueError("Output directory must be outside the Git repository")
    require_new_directory(output_dir)

    data, provenance = load_training_data(dataset_dir.resolve(strict=True), smoke)
    available, dependencies = runtime_info()
    effective_jobs = min(jobs, available)
    run_mode = "smoke" if smoke else "full"
    baseline = {
        split: score_predictions(data[split].target, data[split].baseline, clip_negative=False)
        | {"batch_prediction_seconds": None} for split in FIT_SPLITS
    }
    baseline.update({"fit_seconds": None, "artifact": None, "prediction_source": BASELINE_COLUMN})
    output_dir.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix=".eta-train-", dir=output_dir.parent) as work:
        staged = Path(work) / "result"
        staged.mkdir()
        results = {}
        for name in candidates:
            print(f"[{run_mode}] Fitting {name} with up to {effective_jobs} CPU jobs/threads", file=sys.stderr)
            results[name] = fit_candidate(name, smoke, effective_jobs, data, staged)
        selection = select_model(results, baseline["validation"])
        metrics_path = staged / "metrics.json"
        write_json(metrics_path, {"run_mode": run_mode, "baseline": baseline, "candidates": results})
        manifest = {
            "status": "complete",
            "training_version": TRAINING_VERSION,
            "run_mode": run_mode,
            "metrics_scope": "smoke_diagnostic_only" if smoke else "train_diagnostics_and_validation_selection",
            "random_seed": SEED,
            "feature_columns": FEATURE_COLUMNS,
            "feature_schema": FEATURE_SCHEMA,
            "feature_dtype": "float32",
            "local_time_zone": TIME_ZONE,
            "target": {"column": TARGET_COLUMN, "unit": "seconds"},
            "baseline": {"column": BASELINE_COLUMN, "unit": "seconds"},
            "metadata_columns": ["trip_id"],
            "prediction_policy": PREDICTION_POLICY,
            "environment": dependencies,
            "resources": {"requested_jobs": jobs, "available_cpus": available, "effective_jobs": effective_jobs},
            "data": provenance,
            "smoke_row_caps": SMOKE_ROW_CAPS if smoke else None,
            "candidates": list(candidates),
            "model_selection": selection,
            "metrics": {"file": metrics_path.name, "sha256": sha256_file(metrics_path)},
            "elapsed_seconds": time.perf_counter() - started,
        }
        write_json(staged / "manifest.json", manifest)
        require_new_directory(output_dir)
        staged.rename(output_dir)
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset-dir", type=Path, required=True, help="Directory containing the C4.1 processed data")
    parser.add_argument("--output-dir", type=Path, required=True, help="New model directory outside the Git repository")
    parser.add_argument("--candidates", nargs="+", choices=tuple(CANDIDATES), default=DEFAULT_CANDIDATES,
                        help="Candidates to fit (default: linear rf-a rf-b hgb-a hgb-b)")
    parser.add_argument("--jobs", type=int, default=DEFAULT_JOBS, help="Maximum CPU jobs/threads (default: 8)")
    parser.add_argument("--smoke", action="store_true", help="Reduced rows and models for smoke checks")
    options = parser.parse_args(argv)
    try:
        manifest = train_models(options.dataset_dir, options.output_dir, candidates=tuple(options.candidates),
                                jobs=options.jobs, smoke=options.smoke)
    except (OSError, ValueError, ImportError, RuntimeError, ArithmeticError) as exc:
        print(f"Training failed: {exc}", file=sys.stderr)
        return 1

    selection = manifest["model_selection"]
    mode = "SMOKE (diagnostic only)" if options.smoke else "FULL"
    print(f"{mode} training complete. Output: {options.output_dir.resolve()}")
    print(f"Selected {selection['selected_candidate']} at validation MAE "
          f"{selection['selected_validation_mae_seconds']:.3f} s "
          f"(baseline {selection['baseline_validation_mae_seconds']:.3f} s).")
    if not selection["outperforms_baseline_on_validation_mae"]:
        print("No fitted candidate improved on the baseline validation MAE.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
