"""Verify, load, and run the frozen CPU estimator."""

from __future__ import annotations

import hashlib
import io
import sys
import warnings
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING

from inference.config import ARTIFACT_SHA256, ARTIFACT_SIZE_BYTES, MODEL_DEPENDENCIES, MODEL_PYTHON_VERSION
from inference.schemas import Observation
from training.observations import FEATURE_COLUMNS

if TYPE_CHECKING:
    from sklearn.ensemble import HistGradientBoostingRegressor


class InferenceBusy(RuntimeError):
    """Another request is using the worker's model."""


class PredictionError(RuntimeError):
    """The estimator failed to produce valid predictions."""


class Predictor:
    def __init__(self, model: HistGradientBoostingRegressor):
        self._model = model
        self._prediction_slot = Lock()

    def predict(self, observations: list[Observation]) -> list[float]:
        import numpy as np
        from threadpoolctl import threadpool_limits

        if not self._prediction_slot.acquire(blocking=False):
            raise InferenceBusy
        try:
            features = np.asarray([[getattr(row, name) for name in FEATURE_COLUMNS] for row in observations],
                                  dtype=np.float32)
            # Apply native thread limits in the thread that actually runs prediction.
            with threadpool_limits(limits=1):
                predicted = np.asarray(self._model.predict(features))
            if predicted.shape != (len(observations),) or predicted.dtype.kind not in "fiu":
                raise PredictionError("Estimator returned an invalid prediction shape or type.")
            predicted = predicted.astype(np.float64, copy=False)
            if not np.isfinite(predicted).all():
                raise PredictionError("Estimator returned non-finite predictions.")
            return np.maximum(predicted, 0.0).tolist()
        except PredictionError:
            raise
        except Exception:
            raise PredictionError("Estimator prediction failed.") from None
        finally:
            self._prediction_slot.release()


def verify_model_runtime() -> None:
    if sys.version_info[:2] != MODEL_PYTHON_VERSION:
        raise RuntimeError("The frozen estimator requires Python 3.14.")
    for package, required in MODEL_DEPENDENCIES.items():
        try:
            installed = version(package)
        except PackageNotFoundError:
            raise RuntimeError(f"Missing model dependency: {package}=={required}.") from None
        if installed != required:
            raise RuntimeError(f"Incompatible model dependency: expected {package}=={required}.")


def load_predictor(path: Path) -> Predictor:
    verify_model_runtime()
    try:
        if not path.is_file():
            raise RuntimeError("The configured model artifact is missing or is not a regular file.")
        with path.open("rb") as source:
            artifact = source.read(ARTIFACT_SIZE_BYTES + 1)
    except OSError:
        raise RuntimeError("The configured model artifact could not be read.") from None
    if len(artifact) != ARTIFACT_SIZE_BYTES or hashlib.sha256(artifact).hexdigest() != ARTIFACT_SHA256:
        raise RuntimeError("Model artifact integrity check failed (unexpected size or SHA-256).")

    try:
        import joblib
        from sklearn.ensemble import HistGradientBoostingRegressor
        from sklearn.exceptions import InconsistentVersionWarning

        with warnings.catch_warnings():
            warnings.simplefilter("error", InconsistentVersionWarning)
            model = joblib.load(io.BytesIO(artifact))
    except Exception:
        raise RuntimeError("The verified artifact could not be loaded by the frozen model runtime.") from None

    if (type(model) is not HistGradientBoostingRegressor
            or getattr(model, "n_features_in_", None) != len(FEATURE_COLUMNS)
            or tuple(getattr(model, "feature_names_in_", FEATURE_COLUMNS)) != FEATURE_COLUMNS):
        raise RuntimeError("The loaded estimator type or feature schema is incompatible.")
    predictor = Predictor(model)
    try:
        predictor.predict([Observation(distance_metres=2500, speed_kmh=30, hour_of_day=14, day_of_week=3)])
    except PredictionError:
        raise RuntimeError("The frozen estimator failed its startup prediction.") from None
    return predictor
