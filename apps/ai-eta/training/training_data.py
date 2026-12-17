"""Read and validate the C4.1 training inputs without opening the holdout."""

import csv
import hashlib
import io
import json
import math
import re
from array import array
from dataclasses import dataclass
from pathlib import Path

from training.observations import (
    BASELINE_COLUMN, CSV_COLUMNS, EARTH_RADIUS_METRES, FEATURE_COLUMNS, INTERVAL_SECONDS,
    MAX_SPEED_KMH, MIN_SPEED_KMH, TARGET_COLUMN, TIME_ZONE,
)

SMOKE_ROW_CAPS = {"train": 5_000, "validation": 2_000}
FIT_SPLITS = ("train", "validation")
FEATURE_SCHEMA = (
    {"name": FEATURE_COLUMNS[0], "unit": "metres", "minimum": 0, "maximum": math.pi * EARTH_RADIUS_METRES},
    {"name": FEATURE_COLUMNS[1], "unit": "km/h", "minimum": MIN_SPEED_KMH, "maximum": MAX_SPEED_KMH},
    {"name": FEATURE_COLUMNS[2], "unit": "local hour (0–23)", "minimum": 0, "maximum": 23},
    {"name": FEATURE_COLUMNS[3], "unit": "local weekday (Monday=0)", "minimum": 0, "maximum": 6},
)


@dataclass
class SplitData:
    features: array
    target: array
    baseline: array


@dataclass(frozen=True)
class DataContract:
    manifest_sha256: str
    archive_sha256: str
    split_counts: dict[str, int]
    max_trip_seconds: int


def sha256_file(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def read_contract(path: Path) -> DataContract:
    raw = path.read_bytes()
    manifest = json.loads(raw)
    try:
        if manifest["preprocessing_version"] != "v1":
            raise ValueError("Expected preprocessing_version v1")
        if (manifest["csv_columns"] != list(CSV_COLUMNS)
                or manifest["feature_columns"] != list(FEATURE_COLUMNS)
                or manifest["target_column"] != TARGET_COLUMN
                or manifest["baseline_column"] != BASELINE_COLUMN
                or manifest["metadata_columns"] != ["trip_id"]):
            raise ValueError("Preprocessing manifest schema does not match the v1 feature contract")
        config = manifest["configuration"]
        if (config["gps_interval_seconds"] != INTERVAL_SECONDS or config["time_zone"] != TIME_ZONE
                or config["speed_kmh_range_inclusive"] != [MIN_SPEED_KMH, MAX_SPEED_KMH]
                or config["earth_radius_metres"] != EARTH_RADIUS_METRES):
            raise ValueError("Preprocessing manifest configuration does not match the v1 feature definitions")
        max_trip_seconds = config["max_trip_seconds"]
        if type(max_trip_seconds) is not int or max_trip_seconds < 2 * INTERVAL_SECONDS:
            raise ValueError("Preprocessing manifest max_trip_seconds is invalid")
        counts = {split: manifest["splits"][split]["sampled_observations"]
                  for split in (*FIT_SPLITS, "test")}
        if any(type(count) is not int or count < 1 for count in counts.values()):
            raise ValueError("Preprocessing manifest split counts must be positive integers")
        archive = manifest["dataset"]["sha256"]
        if not isinstance(archive, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", archive):
            raise ValueError("Preprocessing manifest dataset SHA-256 is invalid")
    except (KeyError, TypeError) as exc:
        raise ValueError(f"Missing or invalid preprocessing manifest field: {exc}") from exc
    return DataContract(hashlib.sha256(raw).hexdigest(), archive.lower(), counts, max_trip_seconds)


def validate_row(row: list[str], max_trip_seconds: int) -> tuple[list[float], str]:
    if len(row) != len(CSV_COLUMNS):
        raise ValueError("unexpected number of columns")
    try:
        numeric = [float(value) for value in row[:-1]]
    except ValueError as exc:
        raise ValueError("missing or non-numeric value") from exc
    if not all(map(math.isfinite, numeric)):
        raise ValueError("non-finite numeric value")

    distance, speed, hour, weekday, target, baseline = numeric
    if not 0 <= distance <= FEATURE_SCHEMA[0]["maximum"]:
        raise ValueError("distance_metres out of range")
    if not MIN_SPEED_KMH <= speed <= MAX_SPEED_KMH:
        raise ValueError("speed_kmh out of range")
    if not (0 <= hour <= 23 and hour.is_integer() and 0 <= weekday <= 6 and weekday.is_integer()):
        raise ValueError("hour_of_day or day_of_week out of range or non-integer")
    if not (0 < target <= max_trip_seconds - INTERVAL_SECONDS and target % INTERVAL_SECONDS == 0):
        raise ValueError("remaining_seconds must be a positive 15-second multiple within the trip duration limit")
    if baseline < 0 or not math.isclose(baseline, distance / speed * 3.6, rel_tol=1e-9, abs_tol=1e-8):
        raise ValueError("baseline_remaining_seconds disagrees with distance_metres / speed_kmh * 3.6")
    trip_id = row[-1]
    if not trip_id or trip_id != trip_id.strip():
        raise ValueError("trip_id is missing or has surrounding whitespace")
    return numeric, trip_id


def read_split(path: Path, expected: int, limit: int, max_trip_seconds: int,
               train_ids: set[str], *, is_train: bool) -> tuple[SplitData, str]:
    data = SplitData(array("f"), array("d"), array("d"))
    previous_limit = csv.field_size_limit()
    csv.field_size_limit(max(previous_limit, 1024 * 1024))
    try:
        with path.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
            source.seek(0)
            with io.TextIOWrapper(source, encoding="utf-8", newline="") as stream:
                reader = csv.reader(stream, strict=True)
                if next(reader, []) != list(CSV_COLUMNS):
                    raise ValueError(f"{path.name}: invalid CSV header or feature order")
                count = 0
                for count, row in enumerate(reader, start=1):
                    if count > expected:
                        raise ValueError(f"{path.name}: row count exceeds manifest count of {expected}")
                    try:
                        values, trip_id = validate_row(row, max_trip_seconds)
                        if is_train:
                            train_ids.add(trip_id)
                        elif trip_id in train_ids:
                            raise ValueError("trip_id overlaps between train and validation")
                    except ValueError as exc:
                        raise ValueError(f"{path.name}, record {count}: {exc}") from exc
                    # Select evenly spaced positions for smoke runs while checking every source row.
                    selected = len(data.target)
                    if selected < limit and count - 1 == selected * expected // limit:
                        data.features.extend(values[:len(FEATURE_COLUMNS)])
                        data.target.append(values[-2])
                        data.baseline.append(values[-1])
                if count != expected:
                    raise ValueError(f"{path.name}: row count {count} does not match manifest count of {expected}")
    except (csv.Error, UnicodeError) as exc:
        raise ValueError(f"{path.name}: {exc}") from exc
    finally:
        csv.field_size_limit(previous_limit)
    return data, digest


def load_training_data(directory: Path, smoke: bool) -> tuple[dict[str, SplitData], dict]:
    contract = read_contract(directory / "manifest.json")
    data = {}
    train_ids: set[str] = set()
    fingerprints = {}
    for split in FIT_SPLITS:
        expected = contract.split_counts[split]
        limit = min(expected, SMOKE_ROW_CAPS[split]) if smoke else expected
        data[split], digest = read_split(directory / f"{split}.csv", expected, limit, contract.max_trip_seconds,
                                         train_ids, is_train=split == "train")
        fingerprints[split] = {"file": f"{split}.csv", "sha256": digest,
                               "source_rows": expected, "used_rows": len(data[split].target)}
    provenance = {
        "processed_directory": str(directory),
        "preprocessing_version": "v1",
        "preprocessing_manifest": {"file": "manifest.json", "sha256": contract.manifest_sha256},
        "source_archive_sha256": contract.archive_sha256,
        "inputs": fingerprints,
        "held_out_split": {"split": "test", "expected_rows_from_manifest": contract.split_counts["test"],
                           "accessed": False},
    }
    return data, provenance
