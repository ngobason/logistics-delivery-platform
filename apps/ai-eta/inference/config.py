"""Local inference configuration and the accepted artifact identity."""

import os
from pathlib import Path
from typing import Literal

ModelVersion = Literal["v2-mae/hgb-b-mae"]
MODEL_VERSION: ModelVersion = "v2-mae/hgb-b-mae"
ARTIFACT_SHA256 = "81b7f01f3c094598d4e6409161a6c0939ba580a3acd30f15b4e6f0265416e5e9"
ARTIFACT_SIZE_BYTES = 815_539
MODEL_PYTHON_VERSION = (3, 14)
MODEL_DEPENDENCIES = {
    "numpy": "2.5.5",
    "scipy": "1.18.1",
    "scikit-learn": "1.10.0",
    "joblib": "1.6.0",
    "threadpoolctl": "3.8.0",
}
MAX_BATCH_SIZE = 100  # Matches the Core API shipment list page limit.


def configured_artifact_path() -> Path:
    value = os.environ.get("ETA_MODEL_PATH", "")
    path = Path(value)
    if not path.is_absolute():
        raise RuntimeError("ETA_MODEL_PATH must identify a trusted local artifact using an absolute path.")
    return path
