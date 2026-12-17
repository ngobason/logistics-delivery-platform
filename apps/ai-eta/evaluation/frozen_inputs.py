"""Verify the frozen selection and its input files before deserialization."""

import csv
import hashlib
import io
import json
import math
import re
from array import array
from dataclasses import dataclass
from pathlib import Path

from training.observations import BASELINE_COLUMN, CSV_COLUMNS, FEATURE_COLUMNS, TARGET_COLUMN, TIME_ZONE
from training.training_data import FEATURE_SCHEMA, FIT_SPLITS, SplitData, read_contract, validate_row
from training.training_metrics import PREDICTION_POLICY


@dataclass(frozen=True)
class FrozenCheckpoint:
    experiment: str
    candidate: str
    artifact_sha256: str
    test_csv_sha256: str
    test_rows: int


PORTO_CHECKPOINT = FrozenCheckpoint(
    experiment="v2-mae",
    candidate="hgb-b-mae",
    artifact_sha256="81b7f01f3c094598d4e6409161a6c0939ba580a3acd30f15b4e6f0265416e5e9",
    test_csv_sha256="af17d525c3b53aaa46e85e39e6c889100a1d0a1f1e29dcebe2450e57a779939d",
    test_rows=100_000,
)


@dataclass(frozen=True)
class FrozenInputs:
    artifact: bytes
    estimator: str
    data: SplitData
    provenance: dict


def read_json_object(raw: bytes, label: str) -> dict:
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError) as exc:
        raise ValueError(f"Invalid {label} JSON: {exc}") from exc
    if not isinstance(value, dict):
        raise ValueError(f"Invalid {label}: expected a JSON object")
    return value


def verify_digest(label: str, actual: str, expected: str) -> None:
    if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError(f"Invalid {label} SHA-256 in the frozen metadata")
    if actual != expected:
        raise ValueError(f"{label} SHA-256 mismatch")


def verified_json(path: Path, label: str, expected: str) -> dict:
    raw = path.read_bytes()
    verify_digest(label, hashlib.sha256(raw).hexdigest(), expected)
    return read_json_object(raw, label)


def local_path(value: str, label: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"{label} must be an absolute local path")
    return path.resolve(strict=True)


def read_verified_test(path: Path, checkpoint: FrozenCheckpoint, max_trip_seconds: int) -> SplitData:
    # Parse exactly the bytes whose digest was checked, even if the path later changes.
    raw = path.read_bytes()
    verify_digest("Test CSV", hashlib.sha256(raw).hexdigest(), checkpoint.test_csv_sha256)
    data = SplitData(array("f"), array("d"), array("d"))
    previous_limit = csv.field_size_limit()
    csv.field_size_limit(max(previous_limit, 1024 * 1024))
    try:
        with io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8", newline="") as stream:
            reader = csv.reader(stream, strict=True)
            if next(reader, []) != list(CSV_COLUMNS):
                raise ValueError("test.csv: invalid CSV header or feature order")
            for row_number, row in enumerate(reader, start=1):
                if row_number > checkpoint.test_rows:
                    raise ValueError(f"test.csv: row count exceeds {checkpoint.test_rows}")
                try:
                    values, _ = validate_row(row, max_trip_seconds)
                except ValueError as exc:
                    raise ValueError(f"test.csv, record {row_number}: {exc}") from exc
                data.features.extend(values[:len(FEATURE_COLUMNS)])
                data.target.append(values[-2])
                data.baseline.append(values[-1])
    except (csv.Error, UnicodeError) as exc:
        raise ValueError(f"test.csv: {exc}") from exc
    finally:
        csv.field_size_limit(previous_limit)
    if len(data.target) != checkpoint.test_rows:
        raise ValueError(f"test.csv: row count {len(data.target)} does not match {checkpoint.test_rows}")
    return data


def verify_training_contract(manifest: dict, metrics: dict, record: dict, checkpoint: FrozenCheckpoint,
                             dataset_dir: Path, artifact: Path) -> dict:
    if manifest["status"] != "complete" or manifest["run_mode"] != "full" or metrics["run_mode"] != "full":
        raise ValueError("Expected a completed full training run")
    selection = manifest["model_selection"]
    if (selection["selected_candidate"] != checkpoint.candidate or checkpoint.candidate not in manifest["candidates"]
            or selection["criterion"] != ["validation.mae_seconds", "validation.rmse_seconds", "candidate_name"]):
        raise ValueError("Training manifest selection does not match the frozen candidate and criterion")
    candidate = metrics["candidates"][checkpoint.candidate]
    selected_artifact = selection["selected_artifact"]
    if (selected_artifact != candidate["artifact"] or selected_artifact["file"] != artifact.name
            or selected_artifact["sha256"] != checkpoint.artifact_sha256):
        raise ValueError("Selected artifact metadata does not match the frozen candidate")
    validation = candidate["validation"]
    for metric in ("mae_seconds", "rmse_seconds"):
        value = record[f"validation_{metric}"]
        if type(value) not in (float, int) or not math.isfinite(value) or value < 0 or validation[metric] != value:
            raise ValueError(f"Frozen validation {metric} does not match training metrics")
    if selection["selected_validation_mae_seconds"] != validation["mae_seconds"]:
        raise ValueError("Training manifest validation MAE does not match training metrics")

    data = manifest["data"]
    held_out = data["held_out_split"]
    if held_out["split"] != "test" or held_out["accessed"] is not False or set(data["inputs"]) != set(FIT_SPLITS):
        raise ValueError("Training manifest must confirm the test split was untouched")
    if held_out["expected_rows_from_manifest"] != checkpoint.test_rows:
        raise ValueError("Training manifest test row count does not match the frozen checkpoint")
    if (Path(data["processed_directory"]).resolve() != dataset_dir or data["preprocessing_version"] != "v1"
            or data["preprocessing_manifest"] != {"file": "manifest.json", "sha256": record["dataset_manifest_sha256"]}):
        raise ValueError("Training dataset provenance does not match the frozen preprocessing manifest")
    if (manifest["feature_columns"] != list(FEATURE_COLUMNS) or manifest["feature_schema"] != list(FEATURE_SCHEMA)
            or manifest["feature_dtype"] != "float32" or manifest["local_time_zone"] != TIME_ZONE
            or manifest["target"] != {"column": TARGET_COLUMN, "unit": "seconds"}
            or manifest["baseline"] != {"column": BASELINE_COLUMN, "unit": "seconds"}
            or manifest["metadata_columns"] != ["trip_id"] or manifest["prediction_policy"] != PREDICTION_POLICY):
        raise ValueError("Training manifest feature schema or prediction policy differs from v1")
    return candidate


def load_frozen_inputs(selection_record: Path, checkpoint: FrozenCheckpoint) -> FrozenInputs:
    selection_record = selection_record.resolve(strict=True)
    raw_record = selection_record.read_bytes()
    record = read_json_object(raw_record, "frozen selection record")
    try:
        if (record["status"] != "frozen" or record["final_test_evaluation_completed"] is not False
                or record["selection_criterion"] != ["validation_mae_seconds", "validation_rmse_seconds"]
                or record["experiment"] != checkpoint.experiment or record["candidate"] != checkpoint.candidate):
            raise ValueError("Expected the frozen, validation-selected candidate awaiting test evaluation")
        verify_digest("Selection record artifact", record["artifact_sha256"], checkpoint.artifact_sha256)
        verify_digest("Selection record test CSV", record["test_csv_sha256"], checkpoint.test_csv_sha256)
        artifact_path = local_path(record["artifact"], "Model artifact")
        if artifact_path.name != f"{checkpoint.candidate}.joblib" or artifact_path.parent.name != checkpoint.experiment:
            raise ValueError("Model artifact path does not match the frozen experiment and candidate")
        dataset_dir = local_path(record["dataset_dir"], "Dataset directory")
        training = verified_json(artifact_path.with_name("manifest.json"), "Training manifest",
                                 record["training_manifest_sha256"])
        if training["metrics"] != {"file": "metrics.json", "sha256": record["metrics_sha256"]}:
            raise ValueError("Training manifest metrics fingerprint does not match the selection record")
        metrics = verified_json(artifact_path.with_name("metrics.json"), "Training metrics", record["metrics_sha256"])
        candidate = verify_training_contract(training, metrics, record, checkpoint, dataset_dir, artifact_path)

        contract = read_contract(dataset_dir / "manifest.json")
        verify_digest("Preprocessing manifest", contract.manifest_sha256, record["dataset_manifest_sha256"])
        if contract.archive_sha256 != training["data"]["source_archive_sha256"]:
            raise ValueError("Preprocessing source archive fingerprint does not match the training manifest")
        if contract.split_counts["test"] != checkpoint.test_rows:
            raise ValueError("Preprocessing manifest test row count does not match the frozen checkpoint")

        # Keep the verified artifact bytes for the later joblib load instead of reopening the path.
        artifact = artifact_path.read_bytes()
        verify_digest("Model artifact", hashlib.sha256(artifact).hexdigest(), checkpoint.artifact_sha256)
        if len(artifact) != candidate["artifact"]["size_bytes"]:
            raise ValueError("Model artifact size does not match the training manifest")
        data = read_verified_test(dataset_dir / "test.csv", checkpoint, contract.max_trip_seconds)
        provenance = {
            "selection_record": {"path": str(selection_record), "sha256": hashlib.sha256(raw_record).hexdigest()},
            "model": {"experiment": checkpoint.experiment, "candidate": checkpoint.candidate,
                      "artifact": str(artifact_path), "sha256": checkpoint.artifact_sha256,
                      "size_bytes": len(artifact), "estimator": candidate["estimator"]},
            "training": {"version": training["training_version"], "environment": training["environment"],
                         "manifest_sha256": record["training_manifest_sha256"], "metrics_sha256": record["metrics_sha256"],
                         "validation": {key: candidate["validation"][key] for key in ("mae_seconds", "rmse_seconds")}},
            "dataset": {"directory": str(dataset_dir), "preprocessing_version": training["data"]["preprocessing_version"],
                        "manifest_sha256": contract.manifest_sha256, "source_archive_sha256": contract.archive_sha256,
                        "test_file": "test.csv", "test_sha256": checkpoint.test_csv_sha256, "test_rows": len(data.target)},
        }
    except (TypeError, KeyError) as exc:
        raise ValueError(f"Missing or invalid frozen metadata field: {exc}") from exc
    return FrozenInputs(artifact, candidate["estimator"], data, provenance)
