import csv
import hashlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from training import observations as obs
from training import prepare_dataset as prep


APP_DIR = Path(__file__).resolve().parents[1]
STARTS = ("2014-01-01T00:00:00+00:00", "2014-04-01T00:00:00+00:00", "2014-06-01T00:00:00+00:00")
POINTS = [[-8.62 + index * 0.00045, 41.15] for index in range(5)]


def timestamp(iso_date: str) -> int:
    return int(datetime.fromisoformat(iso_date).timestamp())


def trip(trip_id, start=STARTS[0], flag="False", points=POINTS):
    raw = points if isinstance(points, str) else json.dumps(points)
    return (trip_id, str(timestamp(start)), flag, raw)


def required_trips():
    return [trip(split, start) for split, start in zip(obs.SPLITS, STARTS)]


class ObservationTests(unittest.TestCase):
    def test_haversine_and_speed_in_longitude_latitude_order(self):
        start = [-8.62, 41.15]
        east = [-8.619, 41.15]
        north = [-8.62, 41.151]
        self.assertAlmostEqual(obs.haversine_metres(start, east), 83.728, delta=0.02)
        self.assertAlmostEqual(obs.haversine_metres(start, north), 111.195, places=3)
        self.assertAlmostEqual(obs.segment_speed_kmh(start, east), 20.095, delta=0.01)
        self.assertEqual(obs.haversine_metres([180, 40], [-180, 40]), 0)
        self.assertEqual(obs.haversine_metres([0, 90], [23, 90]), 0)
        self.assertAlmostEqual(obs.haversine_metres([0, 0], [180, 0]), 20_015_114.442, places=3)

    def test_target_baseline_and_feature_sources(self):
        zone = ZoneInfo(obs.TIME_ZONE)
        start = timestamp(STARTS[2])
        speed = obs.segment_speed_kmh(POINTS[1], POINTS[2])
        record = obs.make_observation(POINTS, start, 2, speed, zone)
        self.assertEqual(record.remaining_seconds, 30)
        self.assertEqual(record.distance_metres, obs.haversine_metres(POINTS[2], POINTS[-1]))
        self.assertEqual(record.baseline_remaining_seconds, record.distance_metres / speed * 3.6)
        self.assertEqual(record[2:4], (1, 6))
        # An altered intermediate future fix and a new point count change only the label.
        future_changed = [*POINTS[:3], [-8.61, 41.14], [-8.60, 41.17], POINTS[-1]]
        updated = obs.make_observation(future_changed, start, 2, speed, zone)
        self.assertEqual(record[:4], updated[:4])
        self.assertEqual(updated.remaining_seconds, 45)

    def test_utc_split_boundaries_and_end_at_boundary(self):
        for cutoff, previous_split, next_split in zip(obs.BOUNDARIES, obs.SPLITS, obs.SPLITS[1:]):
            with self.subTest(cutoff=cutoff):
                self.assertEqual(obs.split_for_trip(cutoff - 31, cutoff - 1), previous_split)
                self.assertEqual(obs.split_for_trip(cutoff, cutoff + 30), next_split)
                for end in (cutoff, cutoff + 1):
                    with self.assertRaisesRegex(obs.TripExcluded, "cross_split_boundary"):
                        obs.split_for_trip(cutoff - 30, end)

    def test_lisbon_dst_and_local_weekday(self):
        zone = ZoneInfo(obs.TIME_ZONE)
        cases = (
            ("2014-03-30T00:59:45+00:00", (0, 6, 0)),
            ("2014-03-30T01:00:00+00:00", (2, 6, 0)),
            ("2013-10-27T00:30:00+00:00", (1, 6, 0)),
            ("2013-10-27T01:30:00+00:00", (1, 6, 1)),
            ("2014-06-01T23:30:00+00:00", (0, 0, 0)),
        )
        for date, expected in cases:
            with self.subTest(date=date):
                local = obs.local_datetime(timestamp(date), zone)
                self.assertEqual((local.hour, local.weekday(), local.fold), expected)
        start = timestamp("2014-03-30T00:59:45+00:00")
        stepped = obs.make_observation(POINTS, start, 1, 10.0, zone)
        self.assertEqual(stepped.hour_of_day, 2)

    def test_production_speed_bounds_are_inclusive(self):
        self.assertEqual(obs.speed_exclusion(0), "low_speed")
        self.assertEqual(obs.speed_exclusion(4.999), "low_speed")
        self.assertIsNone(obs.speed_exclusion(5.0))
        self.assertIsNone(obs.speed_exclusion(120.0))
        self.assertEqual(obs.speed_exclusion(120.001), "high_speed")


class PipelineTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="eta-test-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.dataset = self.work / "synthetic.zip"
        self.result = self.work / "processed"

    def archive(self, trips, header=prep.SOURCE_COLUMNS, inner_member=prep.INNER_MEMBER,
                csv_member=prep.CSV_MEMBER, damage_crc=False):
        csv_file = io.StringIO(newline="")
        writer = csv.writer(csv_file)
        writer.writerow(header)
        writer.writerows(trips)
        nested = io.BytesIO()
        with zipfile.ZipFile(nested, "w", compression=zipfile.ZIP_STORED) as inner:
            inner.writestr(csv_member, csv_file.getvalue())
        inner_bytes = nested.getvalue()
        if damage_crc:
            inner_bytes = inner_bytes.replace(b"trip-to-damage", b"trip-to-change", 1)
        with zipfile.ZipFile(self.dataset, "w", compression=zipfile.ZIP_DEFLATED) as outer:
            outer.writestr(inner_member, inner_bytes)
            outer.writestr("../ignore-me", "This member must never be extracted")
        return hashlib.sha256(self.dataset.read_bytes()).hexdigest()

    def prepare(self, trips, **options):
        config = prep.Config(expected_sha256=self.archive(trips), **options)
        return prep.prepare_dataset(self.dataset, self.result, config)

    def records(self, split: str, result: Path | None = None):
        result = result or self.result
        with (result / f"{split}.csv").open(encoding="utf-8", newline="") as csv_file:
            reader = csv.DictReader(csv_file)
            self.assertEqual(tuple(reader.fieldnames), obs.CSV_COLUMNS)
            return list(reader)

    def assert_unpublished(self):
        self.assertFalse(self.result.exists())
        self.assertEqual(list(self.work.glob(".eta-preprocess-*")), [])

    def test_cli_nested_zip_schema_manifest_and_eligible_rows(self):
        manifest_input = [trip("train", points=json.dumps(POINTS, indent=2)), *required_trips()[1:]]
        checksum = self.archive(manifest_input)
        run = subprocess.run(
            [sys.executable, "-B", "training/prepare_dataset.py", "--dataset", str(self.dataset),
             "--output-dir", str(self.result), "--expected-sha256", checksum],
            cwd=APP_DIR, capture_output=True, text=True,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("Processed 3 trip rows", run.stdout)
        self.assertEqual({file.name for file in self.result.iterdir()},
                         {"train.csv", "validation.csv", "test.csv", "manifest.json"})
        manifest = json.loads((self.result / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["dataset"]["sha256"], checksum)
        self.assertEqual(manifest["dataset"]["archive_members"], ["train.csv.zip", "train.csv"])
        self.assertEqual(manifest["preprocessing_version"], "v1")
        self.assertGreaterEqual(manifest["elapsed_seconds"], 0)
        self.assertEqual(manifest["random_seed"], 42)
        self.assertEqual(manifest["input_trip_rows"], 3)
        self.assertEqual(manifest["feature_columns"], ["distance_metres", "speed_kmh", "hour_of_day", "day_of_week"])
        self.assertEqual(manifest["target_column"], "remaining_seconds")
        self.assertEqual(manifest["baseline_column"], "baseline_remaining_seconds")
        self.assertEqual(manifest["metadata_columns"], ["trip_id"])
        self.assertEqual(manifest["split_boundaries_utc"]["validation"]["start_inclusive"],
                         "2014-03-18T00:00:00+00:00")
        for split in obs.SPLITS:
            records = self.records(split)
            self.assertEqual([int(row["remaining_seconds"]) for row in records], [45, 30, 15])
            self.assertEqual({row["trip_id"] for row in records}, {split})
            self.assertEqual(manifest["splits"][split]["sampled_observations"], len(records))
            for row in records:
                speed = float(row["speed_kmh"])
                self.assertTrue(5 <= speed <= 120)
                self.assertAlmostEqual(float(row["baseline_remaining_seconds"]),
                                       float(row["distance_metres"]) / speed * 3.6)
        self.assertFalse((self.work / "ignore-me").exists())
        self.assertEqual(list(self.work.glob(".eta-preprocess-*")), [])

    def test_repeated_ids_and_cross_boundary_trips_are_excluded_globally(self):
        rows = [*required_trips(), trip("dup"), trip(" dup "), trip("conflict"),
                trip("conflict", STARTS[2], flag="True"), trip("cross-1", "2014-03-17T23:59:00+00:00"),
                trip("cross-2", "2014-05-10T23:59:45+00:00"),
                trip("on-1", "2014-03-18T00:00:00+00:00"), trip("on-2", "2014-05-11T00:00:00+00:00")]
        manifest = self.prepare(rows)
        excluded = manifest["trip_row_exclusions"]
        self.assertEqual(excluded["duplicate_trip_id"], 2)
        self.assertEqual(excluded["conflicting_trip_id"], 2)
        self.assertEqual(excluded["cross_split_boundary"], 2)
        self.assertEqual(manifest["duplicate_id_groups"], {"identical_id_groups": 1, "conflicting_id_groups": 1})
        self.assertEqual({row["trip_id"] for row in self.records("train")}, {"train"})
        self.assertEqual({row["trip_id"] for row in self.records("validation")}, {"validation", "on-1"})
        self.assertEqual({row["trip_id"] for row in self.records("test")}, {"test", "on-2"})

    def test_quality_exclusions_and_observation_counts(self):
        rows = [*required_trips(), trip(""), trip("missing", flag="TRUE"), trip("bad-flag", flag="unknown"),
                ("bad-timestamp", "2014-01-01", "False", json.dumps(POINTS)),
                ("overflow", "999999999999", "False", json.dumps(POINTS)),
                trip("bad-json", points="["), trip("bad-structure", points="{}"),
                trip("short", points=POINTS[:2]), trip("long", points=[*POINTS, POINTS[-1]]),
                trip("stationary", points=[POINTS[0]] * 3),
                trip("low", points=[POINTS[0], POINTS[0], POINTS[1]]),
                trip("high", points=[[0, 0], [0, 0.005], [0, 0.0051]]),
                trip("terminal-jump", points=[POINTS[0], POINTS[1], [0, 0]]),
                trip("candidate-jump", points=[POINTS[0], [0, 0], [0.0001, 0]])]
        for number, malformed in enumerate(([1], [True, 0], [0, "41"], [float("nan"), 0],
                                             [0, float("inf")], [181, 0], [0, 91])):
            rows.append(trip(f"bad-coordinate-{number}", points=[POINTS[0], malformed, POINTS[1]]))
        manifest = self.prepare(rows, max_trip_seconds=60)
        expected = {"missing_trip_id": 1, "missing_gps": 1, "invalid_missing_data_flag": 1,
                    "invalid_timestamp": 2, "invalid_polyline_json": 1, "invalid_polyline_structure": 1,
                    "short_trajectory": 1, "excessive_duration": 1, "invalid_coordinate": 7,
                    "degenerate_trajectory": 1, "implausible_gps_jump": 2}
        self.assertEqual(manifest["trip_row_exclusions"], dict.fromkeys(prep.TRIP_EXCLUSIONS, 0) | expected)
        train = manifest["splits"]["train"]
        self.assertEqual(train["accepted_trips"], 3)
        self.assertEqual(train["trips_with_eligible_observations"], 1)
        self.assertEqual(train["candidate_observations"], 8)
        self.assertEqual(train["eligible_observations"], 3)
        self.assertEqual(train["implausible_segments"], 2)
        self.assertEqual(train["observation_exclusions"], {"low_speed": 2, "high_speed": 2, "rejected_trajectory": 1})
        self.assertEqual(manifest["input_trip_rows"], sum(expected.values()) + 5)

    def test_sampling_is_deterministic_capped_and_spans_each_split(self):
        rows = [trip(f"{split}-{index:02d}", start) for split, start in zip(obs.SPLITS, STARTS) for index in range(40)]
        config = prep.Config(expected_sha256=self.archive(rows), train_cap=7, validation_cap=5, test_cap=3)
        first = prep.prepare_dataset(self.dataset, self.result, config)
        second_dir = self.work / "processed-again"
        second = prep.prepare_dataset(self.dataset, second_dir, config)
        split_ids = []
        for split, cap in zip(obs.SPLITS, (7, 5, 3)):
            counts = first["splits"][split]
            self.assertEqual(counts, second["splits"][split])
            self.assertEqual((counts["accepted_trips"], counts["eligible_observations"]), (40, 120))
            self.assertEqual(counts["sampled_observations"], cap)
            self.assertEqual(counts["eligible_observations_not_sampled"], 120 - cap)
            self.assertEqual((self.result / f"{split}.csv").read_bytes(), (second_dir / f"{split}.csv").read_bytes())
            records = self.records(split)
            self.assertEqual(len({(row["trip_id"], row["remaining_seconds"]) for row in records}), cap)
            ids = {row["trip_id"] for row in records}
            self.assertTrue(any(int(trip_id[-2:]) > 20 for trip_id in ids))
            self.assertEqual(counts["sampled_trips"], len(ids))
            split_ids.append(ids)
        self.assertEqual(len(set.union(*split_ids)), sum(map(len, split_ids)))

    def test_checksum_and_corrupt_archives_fail_without_publishing(self):
        self.archive(required_trips())
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256="0" * 64))
        self.assert_unpublished()

        checksum = self.archive([trip("trip-to-damage"), *required_trips()], damage_crc=True)
        with self.assertRaisesRegex(zipfile.BadZipFile, "Bad CRC"):
            prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
        self.assert_unpublished()

        self.dataset.write_bytes(b"not-zipped")
        checksum = hashlib.sha256(self.dataset.read_bytes()).hexdigest()
        with self.assertRaises(zipfile.BadZipFile):
            prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
        self.assert_unpublished()

    def test_missing_members_invalid_csv_and_oversized_records_fail(self):
        cases = (
            ({"inner_member": "other.zip"}, "exactly one file named train.csv.zip"),
            ({"csv_member": "other.csv"}, "exactly one file named train.csv"),
            ({"header": ("TRIP_ID", "TIMESTAMP", "MISSING_DATA", "TAXI_ID")}, "required column"),
        )
        for options, error in cases:
            with self.subTest(options=options):
                checksum = self.archive(required_trips(), **options)
                with self.assertRaisesRegex(ValueError, error):
                    prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
                self.assert_unpublished()
        checksum = self.archive([trip("long-line", points="\n".join([" " * 75] * 4))])
        with patch.object(prep, "MAX_CSV_RECORD_BYTES", 250):
            with self.assertRaisesRegex(ValueError, "CSV record exceeds"):
                prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
        self.assert_unpublished()

    def test_invalid_configuration_empty_split_and_existing_output(self):
        checksum = self.archive(required_trips()[:1])
        for options, error in (({"train_cap": 0}, "caps must be positive"),
                               ({"max_trip_seconds": 15}, "must be at least 30"),
                               ({"max_jump_kmh": 120}, "must be finite and greater than 120"),
                               ({"max_jump_kmh": float("nan")}, "must be finite")):
            with self.subTest(options=options):
                with self.assertRaisesRegex(ValueError, error):
                    prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum, **options))
        with self.assertRaisesRegex(ValueError, "no eligible observations: validation, test"):
            prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
        self.assert_unpublished()
        with self.assertRaisesRegex(ValueError, "outside the Git repository"):
            prep.prepare_dataset(self.dataset, APP_DIR / "should-not-exist", prep.Config(expected_sha256=checksum))
        self.result.mkdir()
        sentinel = self.result / "manifest.json"
        sentinel.write_text("previous output", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "already exists"):
            prep.prepare_dataset(self.dataset, self.result, prep.Config(expected_sha256=checksum))
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "previous output")

    def test_failure_after_writing_a_staged_file_does_not_publish(self):
        def fail_after_write(result, *_):
            (result / "train.csv").write_text("partial", encoding="utf-8")
            raise OSError("simulated write failure")

        with patch.object(prep, "write_splits", side_effect=fail_after_write):
            with self.assertRaisesRegex(OSError, "simulated write failure"):
                self.prepare(required_trips())
        self.assert_unpublished()


if __name__ == "__main__":
    unittest.main()
