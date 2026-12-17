"""Build the version 1 remaining-travel-time dataset from the Porto archive."""

import argparse
import csv
import hashlib
import json
import math
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import zipfile
import zlib
from collections import Counter
from contextlib import closing
from dataclasses import asdict, dataclass, field
from itertools import pairwise
from pathlib import Path
from typing import NamedTuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from training.observations import (
    BASELINE_COLUMN, CSV_COLUMNS, EARTH_RADIUS_METRES, FEATURE_COLUMNS, INTERVAL_SECONDS,
    MAX_SPEED_KMH, MIN_SPEED_KMH, SEED, SPLITS, TARGET_COLUMN, TIME_ZONE, TRAIN_END,
    VALIDATION_END, Reservoir, TripExcluded, local_datetime, make_observation, parse_points,
    parse_timestamp, segment_speed_kmh, speed_exclusion, split_for_trip,
)

VERSION = "v1"
PORTO_SHA256 = "a33e2a5e145607ae2bad0db5d21b7548c88b7e0f9db1ce15839f24c4c61f8c76"
INNER_MEMBER = "train.csv.zip"
CSV_MEMBER = "train.csv"
SOURCE_COLUMNS = ("TRIP_ID", "TIMESTAMP", "MISSING_DATA", "POLYLINE")
MAX_CSV_RECORD_BYTES = 1024 * 1024
SQLITE_CACHE_KIB = 32 * 1024
PROGRESS_INTERVAL = 100_000
REPO_ROOT = Path(__file__).resolve().parents[3]
TRIP_EXCLUSIONS = (
    "missing_trip_id", "duplicate_trip_id", "conflicting_trip_id", "invalid_missing_data_flag",
    "missing_gps", "invalid_timestamp", "invalid_polyline_json", "invalid_polyline_structure",
    "short_trajectory", "excessive_duration", "invalid_coordinate", "cross_split_boundary",
    "implausible_gps_jump", "degenerate_trajectory",
)
OBSERVATION_EXCLUSIONS = ("low_speed", "high_speed", "rejected_trajectory")


@dataclass(frozen=True)
class Config:
    expected_sha256: str = PORTO_SHA256
    train_cap: int = 500_000
    validation_cap: int = 100_000
    test_cap: int = 100_000
    max_trip_seconds: int = 7_200
    max_jump_kmh: float = 200.0

    def validate(self) -> None:
        if not re.fullmatch(r"[0-9a-fA-F]{64}", self.expected_sha256):
            raise ValueError("--expected-sha256 must contain exactly 64 hexadecimal characters")
        if min(self.train_cap, self.validation_cap, self.test_cap) < 1:
            raise ValueError("Observation caps must be positive integers")
        if self.max_trip_seconds < 2 * INTERVAL_SECONDS:
            raise ValueError("--max-trip-seconds must be at least 30 to admit a nonterminal observation")
        if not math.isfinite(self.max_jump_kmh) or self.max_jump_kmh <= MAX_SPEED_KMH:
            raise ValueError(f"--max-jump-kmh must be finite and greater than {MAX_SPEED_KMH}")


class SourceRow(NamedTuple):
    trip_id: str
    timestamp: str
    missing_data: str
    polyline: str


@dataclass
class SplitStats:
    accepted_trips: int = 0
    trips_with_eligible_observations: int = 0
    candidate_observations: int = 0
    implausible_segments: int = 0
    observation_exclusions: Counter = field(default_factory=Counter)

    def report(self, reservoir: Reservoir) -> dict:
        sampled = len(reservoir.trip_keys)
        return {
            "accepted_trips": self.accepted_trips,
            "trips_with_eligible_observations": self.trips_with_eligible_observations,
            "candidate_observations": self.candidate_observations,
            "observation_exclusions": dict.fromkeys(OBSERVATION_EXCLUSIONS, 0) | self.observation_exclusions,
            "implausible_segments": self.implausible_segments,
            "eligible_observations": reservoir.seen,
            "sampled_trips": len(set(reservoir.trip_keys)),
            "sampled_observations": sampled,
            "eligible_observations_not_sampled": reservoir.seen - sampled,
        }


def required_member(archive: zipfile.ZipFile, name: str) -> zipfile.ZipInfo:
    matches = [entry for entry in archive.infolist() if entry.filename == name]
    if len(matches) != 1 or matches[0].is_dir():
        raise ValueError(f"Archive must contain exactly one file named {name}")
    return matches[0]


def stage_inner_zip(dataset: Path, destination: Path, config: Config) -> str:
    with dataset.open("rb") as source:
        checksum = hashlib.file_digest(source, "sha256").hexdigest()
        if checksum != config.expected_sha256.lower():
            raise ValueError(f"Dataset SHA-256 mismatch (expected {config.expected_sha256}, got {checksum})")
        source.seek(0)
        with zipfile.ZipFile(source) as outer:
            with outer.open(required_member(outer, INNER_MEMBER)) as member, destination.open("wb") as inner:
                shutil.copyfileobj(member, inner, length=1024 * 1024)
    return checksum


def source_rows(archive: zipfile.ZipFile):
    """Stream CSV records with a byte limit even for quoted multiline fields."""
    with archive.open(required_member(archive, CSV_MEMBER)) as stream:
        remaining_bytes = MAX_CSV_RECORD_BYTES

        def bounded_lines():
            nonlocal remaining_bytes
            while raw_line := stream.readline(remaining_bytes + 1):
                remaining_bytes -= len(raw_line)
                if remaining_bytes < 0:
                    raise ValueError(f"CSV record exceeds the {MAX_CSV_RECORD_BYTES}-byte limit")
                yield raw_line.decode("utf-8")

        previous_limit = csv.field_size_limit(MAX_CSV_RECORD_BYTES)
        try:
            reader = csv.reader(bounded_lines(), strict=True)
            header = next(reader, [])
            if header:
                header[0] = header[0].removeprefix("\ufeff")
            if any(header.count(column) != 1 for column in SOURCE_COLUMNS):
                raise ValueError(f"CSV must contain each required column once: {', '.join(SOURCE_COLUMNS)}")
            positions = [header.index(column) for column in SOURCE_COLUMNS]
            remaining_bytes = MAX_CSV_RECORD_BYTES
            for row in reader:
                if len(row) != len(header):
                    raise ValueError(f"CSV record ending at line {reader.line_num} has the wrong field count")
                remaining_bytes = MAX_CSV_RECORD_BYTES
                trip_id, timestamp, missing_data, polyline = (row[position] for position in positions)
                yield SourceRow(trip_id.strip(), timestamp, missing_data, polyline)
        finally:
            csv.field_size_limit(previous_limit)


def index_trip_ids(archive: zipfile.ZipFile, db: sqlite3.Connection) -> dict:
    db.execute(f"PRAGMA cache_size = -{SQLITE_CACHE_KIB}")
    db.execute("""CREATE TABLE trip_ids (
        id TEXT NOT NULL UNIQUE, fingerprint BLOB, occurrences INTEGER DEFAULT 1, conflicting INTEGER DEFAULT 0
    )""")

    def entries(rows):
        for number, row in enumerate(rows, start=1):
            if number % PROGRESS_INTERVAL == 0:
                print(f"Indexed {number:,} input rows", file=sys.stderr)
            if row.trip_id:
                # JSON framing preserves field boundaries and detects differences in raw field values.
                payload = json.dumps(row[1:], ensure_ascii=False).encode("utf-8")
                yield row.trip_id, hashlib.sha256(payload).digest()

    with db, closing(source_rows(archive)) as rows:
        db.executemany("""INSERT INTO trip_ids (id, fingerprint) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET
                occurrences = occurrences + 1,
                conflicting = conflicting OR fingerprint != excluded.fingerprint""", entries(rows))
    identical, conflicting = db.execute("""SELECT
        count(*) FILTER (WHERE conflicting = 0), count(*) FILTER (WHERE conflicting = 1)
        FROM trip_ids WHERE occurrences > 1""").fetchone()
    return {"identical_id_groups": identical, "conflicting_id_groups": conflicting}


def process_trip(row: SourceRow, trip_key: int, config: Config, zone: ZoneInfo,
                 stats: dict[str, SplitStats], reservoirs: dict[str, Reservoir]) -> None:
    flag = row.missing_data.strip().upper()
    if flag == "TRUE":
        raise TripExcluded("missing_gps")
    if flag != "FALSE":
        raise TripExcluded("invalid_missing_data_flag")
    start = parse_timestamp(row.timestamp)
    local_datetime(start, zone)
    points = parse_points(row.polyline, config.max_trip_seconds)
    end = start + (len(points) - 1) * INTERVAL_SECONDS
    local_datetime(end, zone)
    split = split_for_trip(start, end)

    speeds = [segment_speed_kmh(previous, current) for previous, current in pairwise(points)]
    jumps = sum(speed > config.max_jump_kmh for speed in speeds)
    trip_issue = None
    if jumps:
        trip_issue = "implausible_gps_jump"
    elif not any(speeds):
        trip_issue = "degenerate_trajectory"

    split_stats, reservoir = stats[split], reservoirs[split]
    split_stats.candidate_observations += len(points) - 2
    split_stats.implausible_segments += jumps
    eligible_before = reservoir.seen
    for index in range(1, len(points) - 1):
        speed = speeds[index - 1]
        speed_issue = speed_exclusion(speed)
        if speed_issue:
            split_stats.observation_exclusions[speed_issue] += 1
        elif trip_issue:
            split_stats.observation_exclusions["rejected_trajectory"] += 1
        else:
            slot = reservoir.offer()
            if slot is not None:
                reservoir.store(slot, make_observation(points, start, index, speed, zone), trip_key)

    if trip_issue:
        raise TripExcluded(trip_issue)
    split_stats.accepted_trips += 1
    split_stats.trips_with_eligible_observations += reservoir.seen > eligible_before


def sample_trips(archive: zipfile.ZipFile, db: sqlite3.Connection, config: Config, zone: ZoneInfo,
                 stats: dict[str, SplitStats], reservoirs: dict[str, Reservoir]) -> tuple[int, dict]:
    excluded = dict.fromkeys(TRIP_EXCLUSIONS, 0)
    scanned = 0
    with closing(source_rows(archive)) as rows, closing(db.cursor()) as lookup:
        for scanned, row in enumerate(rows, start=1):
            if scanned % PROGRESS_INTERVAL == 0:
                print(f"Processed {scanned:,} input rows", file=sys.stderr)
            try:
                if not row.trip_id:
                    raise TripExcluded("missing_trip_id")
                trip_key, occurrences, conflicting = lookup.execute(
                    "SELECT rowid, occurrences, conflicting FROM trip_ids WHERE id = ?", (row.trip_id,)
                ).fetchone()
                if occurrences > 1:
                    raise TripExcluded("conflicting_trip_id" if conflicting else "duplicate_trip_id")
                process_trip(row, trip_key, config, zone, stats, reservoirs)
            except TripExcluded as exc:
                excluded[str(exc)] += 1
    return scanned, excluded


def write_splits(result: Path, db: sqlite3.Connection, reservoirs: dict[str, Reservoir]) -> None:
    with closing(db.cursor()) as lookup:
        for split, reservoir in reservoirs.items():
            with (result / f"{split}.csv").open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream, lineterminator="\n")
                writer.writerow(CSV_COLUMNS)
                for *values, trip_key in reservoir.rows():
                    trip_id, = lookup.execute("SELECT id FROM trip_ids WHERE rowid = ?", (trip_key,)).fetchone()
                    writer.writerow((*values, trip_id))


def build_manifest(dataset: Path, checksum: str, config: Config, scanned: int, duplicates: dict,
                   excluded: dict, stats: dict[str, SplitStats], reservoirs: dict[str, Reservoir]) -> dict:
    return {
        "preprocessing_version": VERSION,
        "dataset": {
            "name": "Porto Taxi Trajectory",
            "archive": str(dataset),
            "sha256": checksum,
            "archive_members": [INNER_MEMBER, CSV_MEMBER],
            "source_columns": SOURCE_COLUMNS,
        },
        "configuration": asdict(config) | {
            "gps_interval_seconds": INTERVAL_SECONDS,
            "speed_kmh_range_inclusive": [MIN_SPEED_KMH, MAX_SPEED_KMH],
            "time_zone": TIME_ZONE,
            "earth_radius_metres": EARTH_RADIUS_METRES,
            "max_csv_record_bytes": MAX_CSV_RECORD_BYTES,
        },
        "split_boundaries_utc": {
            "train": {"start_inclusive": None, "end_exclusive": TRAIN_END.isoformat()},
            "validation": {"start_inclusive": TRAIN_END.isoformat(), "end_exclusive": VALIDATION_END.isoformat()},
            "test": {"start_inclusive": VALIDATION_END.isoformat(), "end_exclusive": None},
        },
        "feature_columns": FEATURE_COLUMNS,
        "feature_definitions": {
            "distance_metres": "Spherical Haversine from the current [longitude, latitude] fix to the "
                               "last recorded fix, an experimental proxy for a destination assumed known in advance. "
                               "The true destination is unobserved. Approximates production PostGIS geography distance.",
            "speed_kmh": "Haversine distance from the previous to the current fix divided by 15 seconds, in km/h.",
            "hour_of_day": "Hour (0–23) of trip start + index * 15 seconds in Europe/Lisbon, with DST.",
            "day_of_week": "Local observation weekday in Europe/Lisbon, Monday=0 through Sunday=6.",
        },
        "target_column": TARGET_COLUMN,
        "target_definition": "(number_of_points - 1 - observation_index) * 15 seconds",
        "baseline_column": BASELINE_COLUMN,
        "baseline_definition": "distance_metres / speed_kmh * 3.6 seconds on the same sampled observations",
        "metadata_columns": ["trip_id"],
        "csv_columns": CSV_COLUMNS,
        "random_seed": SEED,
        "sampling": {
            "algorithm": "Uniform observation-level reservoir sampling without replacement (Algorithm R)",
            "seed_per_split": "f'{random_seed}:{split}' passed to Python random.Random",
            "observation_population": "Eligible nonterminal observations with a previous GPS fix in each full split",
            "trip_weighting": "No per-trip quota. Trips with more eligible observations have higher expected representation.",
            "output_order": "Reservoir slot order",
        },
        "input_trip_rows": scanned,
        "duplicate_policy": "Exclude every occurrence of repeated trimmed TRIP_IDs globally. Compare raw timestamp, "
                            "missing flag and polyline fields to distinguish identical from conflicting IDs.",
        "duplicate_id_groups": duplicates,
        "trip_row_exclusions": excluded,
        "count_definitions": {
            "trip_row_exclusions": "One reason per excluded input row, in processing order.",
            "candidate_observations": "Nonterminal fixes with a previous fix after ID, flag, timestamp, polyline, "
                                      "duration and split boundary checks, including jump and stationary trips.",
            "observation_exclusions": "Low and high speed counts include candidates from rejected trajectories. "
                                      "Rejected trajectory counts only in-range candidates from those trips.",
            "implausible_segments": "All segments above the GPS jump threshold, including segments ending at the last fix.",
        },
        "splits": {split: stats[split].report(reservoirs[split]) for split in SPLITS},
        "python_version": sys.version.split()[0],
    }


def prepare_dataset(dataset: Path, output_dir: Path, config: Config) -> dict:
    started = time.monotonic()
    config.validate()
    if output_dir.is_symlink():
        raise ValueError(f"Output directory already exists: {output_dir}")
    output_dir = output_dir.resolve()
    if output_dir.is_relative_to(REPO_ROOT):
        raise ValueError("Output directory must be outside the Git repository")
    if output_dir.exists():
        raise ValueError(f"Output directory already exists: {output_dir}")
    dataset = dataset.resolve(strict=True)
    zone = ZoneInfo(TIME_ZONE)
    output_dir.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix=".eta-preprocess-", dir=output_dir.parent) as work_dir:
        work = Path(work_dir)
        inner_zip = work / INNER_MEMBER
        checksum = stage_inner_zip(dataset, inner_zip, config)
        reservoirs = {split: Reservoir(split, getattr(config, f"{split}_cap")) for split in SPLITS}
        stats = {split: SplitStats() for split in SPLITS}
        result = work / "result"
        with closing(sqlite3.connect(work / "trip-ids.sqlite")) as db:
            with zipfile.ZipFile(inner_zip) as archive:
                duplicates = index_trip_ids(archive, db)
                scanned, excluded = sample_trips(archive, db, config, zone, stats, reservoirs)
            empty = [split for split in SPLITS if not reservoirs[split].seen]
            if empty:
                raise ValueError(f"Required splits have no eligible observations: {', '.join(empty)}")
            result.mkdir()
            write_splits(result, db, reservoirs)
        manifest = build_manifest(dataset, checksum, config, scanned, duplicates, excluded, stats, reservoirs)
        manifest["elapsed_seconds"] = round(time.monotonic() - started, 3)
        with (result / "manifest.json").open("w", encoding="utf-8", newline="\n") as stream:
            json.dump(manifest, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
        if output_dir.exists() or output_dir.is_symlink():
            raise ValueError(f"Output directory already exists: {output_dir}")
        # Staging and destination share a filesystem. Readers see all files at once.
        result.rename(output_dir)
    return manifest


def main(argv: list[str] | None = None) -> int:
    defaults = Config()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True, help="Path to the outer Porto ZIP")
    parser.add_argument("--output-dir", type=Path, required=True, help="New directory outside the repository")
    parser.add_argument("--expected-sha256", default=defaults.expected_sha256, help="Expected outer ZIP hash")
    for split in SPLITS:
        parser.add_argument(f"--{split}-cap", type=int, default=getattr(defaults, f"{split}_cap"),
                            help=f"Maximum {split} observations")
    parser.add_argument("--max-trip-seconds", type=int, default=defaults.max_trip_seconds, help="Trip duration limit")
    parser.add_argument("--max-jump-kmh", type=float, default=defaults.max_jump_kmh, help="GPS jump speed threshold")
    options = vars(parser.parse_args(argv))
    dataset, output_dir = options.pop("dataset"), options.pop("output_dir")
    try:
        manifest = prepare_dataset(dataset, output_dir, Config(**options))
    except (OSError, ValueError, RuntimeError, EOFError, csv.Error, sqlite3.Error,
            zipfile.BadZipFile, zlib.error, ZoneInfoNotFoundError) as exc:
        print(f"Preprocessing failed: {exc}", file=sys.stderr)
        return 1

    print(f"Processed {manifest['input_trip_rows']:,} trip rows in {manifest['elapsed_seconds']:.3f} seconds")
    for split, counts in manifest["splits"].items():
        print(f"{split}: {counts['accepted_trips']:,} accepted trips, "
              f"{counts['eligible_observations']:,} eligible observations, {counts['sampled_observations']:,} sampled")
    print(f"Output: {output_dir.resolve()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
