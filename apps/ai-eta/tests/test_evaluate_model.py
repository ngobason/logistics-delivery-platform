import csv
import json
import math
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from evaluation import evaluate_model as evaluation
from evaluation.frozen_inputs import FrozenCheckpoint
from training.observations import BASELINE_COLUMN, CSV_COLUMNS, EARTH_RADIUS_METRES, FEATURE_COLUMNS, TARGET_COLUMN
from training.training_data import FEATURE_SCHEMA, sha256_file
from training.training_metrics import PREDICTION_POLICY


@unittest.skipIf(sys.platform == "win32", "Evaluation tests use the Ubuntu numerical dependencies")
class EvaluationMetricsTests(unittest.TestCase):
    def test_baseline_model_metrics_signed_error_and_percentiles(self):
        import numpy as np

        result = evaluation.compare_predictions(np.array([15, 30, 45, 60]), [-5, 25, 65, 60], [30, 30, 30, 30])
        model, baseline = result["model"], result["baseline"]
        self.assertEqual(model["mae_seconds"], 10)
        self.assertAlmostEqual(model["rmse_seconds"], math.sqrt(162.5))
        self.assertAlmostEqual(model["r2"], 1 - 650 / 1125)
        self.assertEqual(model["mean_signed_error_seconds"], 0)
        self.assertEqual(model["absolute_error_percentiles_seconds"], {"p50": 10.0, "p90": 18.5, "p95": 19.25})
        self.assertEqual(model["clipped_predictions"], 1)
        self.assertEqual(model["prediction_coverage"], 1)
        self.assertEqual(model["prediction_validity"], 1)
        self.assertEqual(model["raw_prediction_validity"], 0.75)
        self.assertEqual(baseline["mae_seconds"], 15)
        self.assertAlmostEqual(baseline["rmse_seconds"], math.sqrt(337.5))
        self.assertEqual(baseline["mean_signed_error_seconds"], -7.5)
        self.assertAlmostEqual(result["improvement_over_baseline_percent"]["mae"], 100 / 3)
        self.assertAlmostEqual(result["improvement_over_baseline_percent"]["rmse"],
                               100 * (1 - math.sqrt(162.5 / 337.5)))

    def test_boundary_buckets_and_empty_bucket(self):
        import numpy as np

        actual = np.array([120, 135, 300, 315, 600, 615, 1200, 1215])
        buckets = evaluation.duration_breakdown(actual, actual + 15, actual)["buckets"]
        self.assertEqual([bucket["sample_count"] for bucket in buckets], [1, 2, 2, 2, 1])
        self.assertEqual([bucket["upper_inclusive_seconds"] for bucket in buckets], [120, 300, 600, 1200, None])
        self.assertTrue(all(bucket["improvement_over_baseline_percent"]["mae"] is None for bucket in buckets))
        sparse = evaluation.duration_breakdown(actual[:1], actual[:1], actual[:1])["buckets"]
        self.assertIsNone(sparse[0]["model"]["r2"])
        self.assertEqual(sparse[1]["sample_count"], 0)
        self.assertIsNone(sparse[1]["baseline"])


@unittest.skipIf(sys.platform == "win32", "Evaluation tests fit trusted local fixtures in Ubuntu")
class FrozenEvaluationTests(unittest.TestCase):
    def setUp(self):
        import joblib
        from sklearn.linear_model import LinearRegression

        temp = tempfile.TemporaryDirectory(prefix="eta-evaluation-test-")
        self.addCleanup(temp.cleanup)
        work = Path(temp.name)
        self.dataset = work / "processed"
        self.experiment = work / "fixture-run"
        self.output = work / "evaluation"
        self.record_path = work / "selected-model.json"
        self.dataset.mkdir()
        self.experiment.mkdir()
        self.artifact = self.experiment / "fixture-model.joblib"
        self.test_csv = self.dataset / "test.csv"
        # This locally fitted model predicts a finite negative constant and must be clipped.
        estimator = LinearRegression(n_jobs=1).fit([[1, 8, 1, 1], [2, 9, 2, 2]], [-10, -10])
        joblib.dump(estimator, self.artifact, compress=3)
        self.rows = [[100, 10, 0, 0, target, 36, f"test-{index}"]
                     for index, target in enumerate((120, 135, 300, 315, 600, 615, 1200, 1215))]
        self.write_test_csv(self.rows)
        self.checkpoint = FrozenCheckpoint(self.experiment.name, "fixture-model", sha256_file(self.artifact),
                                           sha256_file(self.test_csv), len(self.rows))
        dataset_manifest = {
            "preprocessing_version": "v1", "dataset": {"sha256": "a" * 64},
            "configuration": {"gps_interval_seconds": 15, "speed_kmh_range_inclusive": [5, 120],
                              "time_zone": "Europe/Lisbon", "earth_radius_metres": EARTH_RADIUS_METRES,
                              "max_trip_seconds": 7200},
            "splits": {split: {"sampled_observations": len(self.rows)} for split in ("train", "validation", "test")},
            "csv_columns": CSV_COLUMNS, "feature_columns": FEATURE_COLUMNS, "metadata_columns": ["trip_id"],
            "target_column": TARGET_COLUMN, "baseline_column": BASELINE_COLUMN,
        }
        evaluation.write_json(self.dataset / "manifest.json", dataset_manifest)
        artifact_metadata = {"file": self.artifact.name, "sha256": self.checkpoint.artifact_sha256,
                             "size_bytes": self.artifact.stat().st_size}
        self.metrics = {"run_mode": "full", "candidates": {"fixture-model": {
            "validation": {"mae_seconds": 12.0, "rmse_seconds": 15.0},
            "estimator": "LinearRegression", "artifact": artifact_metadata,
        }}}
        self.manifest = {
            "status": "complete", "run_mode": "full", "training_version": "v1", "environment": {},
            "candidates": ["fixture-model"], "model_selection": {
                "criterion": ["validation.mae_seconds", "validation.rmse_seconds", "candidate_name"],
                "selected_candidate": "fixture-model", "selected_artifact": artifact_metadata,
                "selected_validation_mae_seconds": 12.0,
            },
            "data": {"processed_directory": str(self.dataset), "preprocessing_version": "v1",
                     "preprocessing_manifest": {"file": "manifest.json", "sha256": sha256_file(self.dataset / "manifest.json")},
                     "source_archive_sha256": "a" * 64, "inputs": {"train": {}, "validation": {}},
                     "held_out_split": {"split": "test", "accessed": False, "expected_rows_from_manifest": len(self.rows)}},
            "feature_columns": FEATURE_COLUMNS, "feature_schema": FEATURE_SCHEMA,
            "feature_dtype": "float32", "local_time_zone": "Europe/Lisbon", "metadata_columns": ["trip_id"],
            "target": {"column": TARGET_COLUMN, "unit": "seconds"},
            "baseline": {"column": BASELINE_COLUMN, "unit": "seconds"}, "prediction_policy": PREDICTION_POLICY,
        }
        self.record = {
            "status": "frozen", "selection_criterion": ["validation_mae_seconds", "validation_rmse_seconds"],
            "experiment": self.checkpoint.experiment, "candidate": self.checkpoint.candidate,
            "artifact": str(self.artifact), "artifact_sha256": self.checkpoint.artifact_sha256,
            "dataset_dir": str(self.dataset), "dataset_manifest_sha256": sha256_file(self.dataset / "manifest.json"),
            "test_csv_sha256": self.checkpoint.test_csv_sha256, "final_test_evaluation_completed": False,
            "validation_mae_seconds": 12.0, "validation_rmse_seconds": 15.0,
        }
        self.write_training_metadata()

    def write_training_metadata(self):
        metrics = self.experiment / "metrics.json"
        manifest = self.experiment / "manifest.json"
        evaluation.write_json(metrics, self.metrics)
        self.record["metrics_sha256"] = sha256_file(metrics)
        self.manifest["metrics"] = {"file": metrics.name, "sha256": self.record["metrics_sha256"]}
        evaluation.write_json(manifest, self.manifest)
        self.record["training_manifest_sha256"] = sha256_file(manifest)
        evaluation.write_json(self.record_path, self.record)

    def write_test_csv(self, rows, header=CSV_COLUMNS):
        with self.test_csv.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.writer(stream)
            writer.writerow(header)
            writer.writerows(rows)

    def refresh_fixture_test_digest(self):
        digest = sha256_file(self.test_csv)
        self.checkpoint = replace(self.checkpoint, test_csv_sha256=digest)
        self.record["test_csv_sha256"] = digest
        evaluation.write_json(self.record_path, self.record)

    def evaluate(self):
        return evaluation.evaluate_model(self.record_path, self.output, checkpoint=self.checkpoint)

    def assert_rejected_without_loading(self, reason):
        with patch("joblib.load") as load:
            with self.assertRaisesRegex(ValueError, reason):
                self.evaluate()
            load.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_success_publishes_reports_and_preserves_frozen_record(self):
        record_before = self.record_path.read_bytes()
        manifest = self.evaluate()
        self.assertEqual(manifest["status"], "complete")
        self.assertEqual(manifest["sample_count"], len(self.rows))
        self.assertEqual(manifest["provenance"]["dataset"]["test_sha256"], self.checkpoint.test_csv_sha256)
        self.assertEqual(manifest["provenance"]["model"]["sha256"], self.checkpoint.artifact_sha256)
        self.assertEqual(self.record_path.read_bytes(), record_before)
        self.assertEqual({path.name for path in self.output.iterdir()},
                         {"metrics.json", "error_breakdown.json", "benchmark.json", "manifest.json"})
        for name, fingerprint in manifest["reports"].items():
            self.assertEqual(fingerprint["sha256"], sha256_file(self.output / name))
        metrics = json.loads((self.output / "metrics.json").read_bytes())
        mean_target = sum(row[4] for row in self.rows) / len(self.rows)
        self.assertEqual(metrics["model"]["mae_seconds"], mean_target)
        self.assertEqual(metrics["baseline"]["mae_seconds"], mean_target - 36)
        self.assertEqual(metrics["model"]["clipped_predictions"], len(self.rows))
        self.assertEqual(metrics["model_artifact_size_bytes"], self.artifact.stat().st_size)
        benchmark = json.loads((self.output / "benchmark.json").read_bytes())
        self.assertEqual(benchmark["single_observation"]["sample_count"], len(self.rows))
        self.assertEqual(set(benchmark["single_observation"]["latency_ms"]), {"p50", "p95", "p99"})
        self.assertEqual(benchmark["batch"]["repetitions"], 5)
        self.assertGreater(benchmark["batch"]["throughput_rows_per_second"], 0)

    def test_artifact_checksum_mismatch_prevents_deserialization(self):
        self.artifact.write_bytes(b"changed artifact")
        self.assert_rejected_without_loading("Model artifact SHA-256 mismatch")

    def test_valid_but_changed_csv_fails_checksum(self):
        rows = [row.copy() for row in self.rows]
        rows[-1][2] += 1
        self.write_test_csv(rows)
        self.assert_rejected_without_loading("Test CSV SHA-256 mismatch")

    def test_all_three_source_manifest_and_metrics_checksums_are_verified(self):
        cases = ((self.experiment / "manifest.json", "Training manifest"),
                 (self.experiment / "metrics.json", "Training metrics"),
                 (self.dataset / "manifest.json", "Preprocessing manifest"))
        for path, label in cases:
            with self.subTest(label=label):
                original = path.read_bytes()
                path.write_bytes(original + b"\n")
                self.assert_rejected_without_loading(f"{label} SHA-256 mismatch")
                path.write_bytes(original)

    def test_invalid_selection_or_training_holdout_manifest_is_rejected(self):
        evaluation.write_json(self.record_path, self.record | {"status": "draft"})
        self.assert_rejected_without_loading("Expected the frozen")
        self.manifest["data"]["held_out_split"]["accessed"] = True
        self.write_training_metadata()
        self.assert_rejected_without_loading("test split was untouched")
        self.manifest["data"]["held_out_split"]["accessed"] = False
        self.manifest["model_selection"]["selected_candidate"] = "other"
        self.write_training_metadata()
        self.assert_rejected_without_loading("selection does not match")
        self.manifest["model_selection"]["selected_candidate"] = "fixture-model"
        self.manifest["feature_columns"] = list(reversed(FEATURE_COLUMNS))
        self.write_training_metadata()
        self.assert_rejected_without_loading("feature schema")

    def test_reject_bad_schema_count_and_numeric_values_even_with_matching_hash(self):
        cases = ((self.rows, tuple(reversed(CSV_COLUMNS)), "invalid CSV header or feature order"),
                 (self.rows[:-1], CSV_COLUMNS, "row count"),
                 ([["NaN", *self.rows[0][1:]], *self.rows[1:]], CSV_COLUMNS, "non-finite numeric"),
                 (([*self.rows[0][:5], -1, self.rows[0][-1]], *self.rows[1:]), CSV_COLUMNS, "baseline_remaining_seconds"))
        for rows, header, error in cases:
            with self.subTest(error=error):
                self.write_test_csv(rows, header)
                self.refresh_fixture_test_digest()
                self.assert_rejected_without_loading(error)

    def test_non_finite_predictions_fail_before_publication(self):
        import numpy as np

        with patch("sklearn.linear_model.LinearRegression.predict", return_value=np.full(len(self.rows), np.inf)):
            with self.assertRaisesRegex(ValueError, "non-finite predictions"):
                self.evaluate()
        self.assertFalse(self.output.exists())

    def test_output_protection_and_staging_cleanup_after_write_failure(self):
        self.output.mkdir()
        marker = self.output / "manifest.json"
        marker.write_text("existing evaluation", encoding="utf-8")
        self.assertRaisesRegex(ValueError, "already exists", self.evaluate)
        self.assertEqual(marker.read_text(encoding="utf-8"), "existing evaluation")
        marker.unlink()
        self.output.rmdir()
        write_json = evaluation.write_json

        def interrupted(path, document):
            if path.name == "benchmark.json":
                raise OSError("fixture write failure")
            write_json(path, document)

        with patch.object(evaluation, "write_json", side_effect=interrupted):
            self.assertRaisesRegex(OSError, "fixture write failure", self.evaluate)
        self.assertFalse(self.output.exists())
        self.assertEqual(list(self.output.parent.glob(".eta-evaluate-*")), [])


if __name__ == "__main__":
    unittest.main()
