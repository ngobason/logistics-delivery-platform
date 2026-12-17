import csv
import json
import math
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from training import observations as obs
from training import train_models as train
from training.training_data import load_training_data, sha256_file
from training.training_metrics import score_predictions, select_model

APP_DIR = Path(__file__).resolve().parents[1]


def sample_rows(split: str, count: int, offset: int = 0) -> list[list]:
    rows = []
    for index in range(offset, offset + count):
        distance = 50.0 + (index * 47) % 3_700
        speed = 8.0 + index % 35
        target = (1 + index % 11 + int(distance / 180)) * 15
        rows.append([distance, speed, index % 24, index % 7, target, distance / speed * 3.6,
                     f"{split}-{index // 3:04d}"])
    return rows


class MetricTests(unittest.TestCase):
    def test_baseline_metrics_and_constant_target(self):
        score = score_predictions([10, 20, 30], [10, 10, 20], clip_negative=False)
        self.assertAlmostEqual(score["mae_seconds"], 20 / 3)
        self.assertAlmostEqual(score["rmse_seconds"], math.sqrt(200 / 3))
        self.assertAlmostEqual(score["r2"], 0)
        self.assertEqual(score["prediction_coverage"], 1)
        self.assertEqual(score["prediction_validity"], 1)
        self.assertIsNone(score_predictions([15, 15], [10, 15], clip_negative=False)["r2"])
        self.assertIsNone(score_predictions([15], [15], clip_negative=False)["r2"])

    def test_clip_negative_and_reject_non_finite_or_mismatched_predictions(self):
        score = score_predictions([15, 30], [-10, 30], clip_negative=True)
        self.assertEqual(score["mae_seconds"], 7.5)
        self.assertEqual(score["negative_predictions"], 1)
        self.assertEqual(score["clipped_predictions"], 1)
        self.assertEqual(score["raw_prediction_validity"], 0.5)
        self.assertEqual(score["prediction_validity"], 1)
        self.assertEqual(score["invalid_predictions_after_policy"], 0)
        with self.assertRaisesRegex(ValueError, "2 non-finite and 1 negative"):
            score_predictions([15, 30, 45], [float("nan"), float("inf"), -1], clip_negative=True)
        with self.assertRaisesRegex(ValueError, "1 negative"):
            score_predictions([15], [-1], clip_negative=False)
        with self.assertRaisesRegex(ValueError, "one prediction"):
            score_predictions([15, 30], [15], clip_negative=True)

    def test_selection_uses_validation_mae_then_rmse_then_name(self):
        def result(mae, rmse):
            return {"train": {"mae_seconds": mae * 2}, "validation": {"mae_seconds": mae, "rmse_seconds": rmse},
                    "artifact": {"file": "model.joblib"}}

        candidates = {"b": result(2, 3), "a": result(2, 3), "c": result(2, 4), "d": result(3, 1)}
        selected = select_model(candidates, {"mae_seconds": 2.0})
        self.assertEqual(selected["validation_ranking"], ["a", "b", "c", "d"])
        self.assertEqual(selected["selected_candidate"], "a")
        self.assertFalse(selected["outperforms_baseline_on_validation_mae"])
        improved = select_model(dict(reversed(list(candidates.items()))), {"mae_seconds": 2.5})
        self.assertEqual(improved["validation_ranking"], selected["validation_ranking"])
        self.assertTrue(improved["outperforms_baseline_on_validation_mae"])
        self.assertEqual(improved["mae_improvement_over_baseline_seconds"], 0.5)


class TrainingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="eta-training-test-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.input = self.work / "processed"
        self.input.mkdir()
        self.output = self.work / "models"
        self.train_rows = sample_rows("train", 96)
        self.validation_rows = sample_rows("validation", 48, offset=96)
        self.manifest = {
            "preprocessing_version": "v1",
            "dataset": {"sha256": "a" * 64},
            "configuration": {
                "gps_interval_seconds": 15, "time_zone": "Europe/Lisbon", "speed_kmh_range_inclusive": [5, 120],
                "earth_radius_metres": obs.EARTH_RADIUS_METRES, "max_trip_seconds": 7_200,
            },
            "splits": {"train": {"sampled_observations": len(self.train_rows)},
                       "validation": {"sampled_observations": len(self.validation_rows)},
                       "test": {"sampled_observations": 48}},
            "feature_columns": obs.FEATURE_COLUMNS,
            "target_column": "remaining_seconds",
            "baseline_column": "baseline_remaining_seconds",
            "metadata_columns": ["trip_id"],
            "csv_columns": obs.CSV_COLUMNS,
        }
        self.write_manifest()
        self.write_csv("train", self.train_rows)
        self.write_csv("validation", self.validation_rows)

    def write_manifest(self):
        (self.input / "manifest.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def write_csv(self, split, rows, header=obs.CSV_COLUMNS):
        with (self.input / f"{split}.csv").open("w", newline="", encoding="utf-8") as stream:
            writer = csv.writer(stream)
            writer.writerow(header)
            writer.writerows(rows)

    def test_feature_order_metadata_exclusion_and_input_hashes(self):
        data, provenance = load_training_data(self.input, smoke=False)
        self.assertEqual(list(data["train"].features[:4]), self.train_rows[0][:4])
        self.assertEqual(len(data["train"].features), len(self.train_rows) * 4)
        self.assertEqual(list(data["train"].target), [row[4] for row in self.train_rows])
        self.assertEqual(list(data["train"].baseline), [row[5] for row in self.train_rows])
        self.assertEqual(provenance["preprocessing_manifest"]["sha256"], sha256_file(self.input / "manifest.json"))
        self.assertEqual(provenance["inputs"]["validation"]["sha256"], sha256_file(self.input / "validation.csv"))

    def test_reject_schema_and_source_row_count_mismatches(self):
        self.write_csv("train", self.train_rows, header=tuple(reversed(obs.CSV_COLUMNS)))
        with self.assertRaisesRegex(ValueError, "CSV header or feature order"):
            load_training_data(self.input, smoke=False)
        for rows, error in ((self.train_rows[:-1], "does not match manifest count"),
                            ([*self.train_rows, self.train_rows[0]], "exceeds manifest count")):
            self.write_csv("train", rows)
            with self.assertRaisesRegex(ValueError, error):
                load_training_data(self.input, smoke=False)
        self.manifest["feature_columns"] = ("trip_id", *obs.FEATURE_COLUMNS[1:])
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "manifest schema"):
            load_training_data(self.input, smoke=False)

    def test_reject_invalid_features_target_baseline_or_trip_id(self):
        cases = (
            (0, "", "missing or non-numeric"), (0, "NaN", "non-finite"),
            (0, -1, "distance_metres out of range"), (1, 4.99, "speed_kmh out of range"),
            (1, 120.01, "speed_kmh out of range"), (2, 12.5, "hour_of_day or day_of_week"),
            (3, 7, "hour_of_day or day_of_week"), (4, 0, "positive 15-second multiple"),
            (4, 16, "positive 15-second multiple"), (4, 7_200, "trip duration limit"),
            (5, 42, "baseline_remaining_seconds disagrees"), (5, float("inf"), "non-finite"),
            (6, "", "trip_id is missing"), (6, " invalid ", "surrounding whitespace"),
        )
        for column, value, error in cases:
            with self.subTest(column=column, value=value):
                invalid = self.validation_rows[-1].copy()
                invalid[column] = value
                self.write_csv("validation", [*self.validation_rows[:-1], invalid])
                with self.assertRaisesRegex(ValueError, error):
                    load_training_data(self.input, smoke=False)

    def test_smoke_caps_still_validate_all_trip_ids_and_use_evenly_spaced_rows(self):
        with patch.dict("training.training_data.SMOKE_ROW_CAPS", {"train": 4, "validation": 2}):
            data, provenance = load_training_data(self.input, smoke=True)
            self.assertEqual(list(data["train"].target), [self.train_rows[i][4] for i in (0, 24, 48, 72)])
            self.assertEqual(list(data["validation"].target), [self.validation_rows[i][4] for i in (0, 24)])
            self.assertEqual(provenance["inputs"]["train"]["used_rows"], 4)
            invalid = [*self.validation_rows[-1][:-1], self.train_rows[-1][-1]]
            self.write_csv("validation", [*self.validation_rows[:-1], invalid])
            with self.assertRaisesRegex(ValueError, "trip_id overlaps"):
                load_training_data(self.input, smoke=True)

    def test_existing_or_in_repo_output_and_invalid_candidate_selection_fail_early(self):
        self.output.mkdir()
        sentinel = self.output / "manifest.json"
        sentinel.write_text("previous experiment", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "already exists"):
            train.train_models(self.input, self.output)
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "previous experiment")
        with self.assertRaisesRegex(ValueError, "outside the Git repository"):
            train.train_models(self.input, APP_DIR / "synthetic-output")
        with self.assertRaisesRegex(ValueError, "distinct candidate"):
            train.train_models(self.input, self.output, candidates=("linear", "linear"))
        with self.assertRaisesRegex(ValueError, "positive integer"):
            train.train_models(self.input, self.output, jobs=0)

    def test_failed_candidate_does_not_publish_a_staged_artifact(self):
        def fail(name, smoke, jobs, data, staged):
            self.assertEqual(jobs, 2)
            (staged / "partial.joblib").write_bytes(b"incomplete artifact")
            raise ValueError("simulated non-finite prediction")

        with patch.object(train, "runtime_info", return_value=(2, {})), patch.object(train, "fit_candidate", fail):
            with self.assertRaisesRegex(ValueError, "non-finite prediction"):
                train.train_models(self.input, self.output, jobs=8)
        self.assertFalse(self.output.exists())
        self.assertEqual(list(self.work.glob(".eta-train-*")), [])

    @unittest.skipIf(sys.platform == "win32", "scikit-learn execution requires the Ubuntu environment")
    def test_smoke_cli_all_families_ignores_holdout_and_frozen_models_reload(self):
        import joblib
        import numpy as np
        from sklearn.linear_model import LinearRegression

        # A directory makes any attempt to read or hash the holdout fail.
        (self.input / "test.csv").mkdir()
        run = subprocess.run(
            [sys.executable, "-B", "training/train_models.py", "--dataset-dir", str(self.input),
             "--output-dir", str(self.output), "--smoke", "--jobs", "2"],
            cwd=APP_DIR, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("SMOKE (diagnostic only)", run.stdout)
        manifest = json.loads((self.output / "manifest.json").read_text(encoding="utf-8"))
        metrics = json.loads((self.output / "metrics.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["status"], "complete")
        self.assertEqual(manifest["metrics_scope"], "smoke_diagnostic_only")
        self.assertEqual(manifest["run_mode"], "smoke")
        self.assertEqual(metrics["run_mode"], "smoke")
        self.assertEqual(manifest["feature_columns"], list(obs.FEATURE_COLUMNS))
        self.assertEqual(manifest["data"]["held_out_split"]["accessed"], False)
        self.assertEqual(set(manifest["data"]["inputs"]), {"train", "validation"})
        self.assertEqual(manifest["metrics"]["sha256"], sha256_file(self.output / "metrics.json"))
        self.assertEqual(tuple(metrics["candidates"]), ("linear", "rf-a", "rf-b", "hgb-a", "hgb-b"))
        self.assertEqual(manifest["model_selection"],
                         select_model(metrics["candidates"], metrics["baseline"]["validation"]))
        self.assertGreaterEqual(manifest["elapsed_seconds"], 0)
        self.assertLessEqual(manifest["resources"]["effective_jobs"], 2)
        self.assertEqual(list(self.work.glob(".eta-train-*")), [])

        val_features = np.array([row[:4] for row in self.validation_rows], dtype=np.float32)
        val_target = [row[4] for row in self.validation_rows]
        for name, result in metrics["candidates"].items():
            with self.subTest(candidate=name):
                artifact = self.output / result["artifact"]["file"]
                self.assertEqual(result["artifact"]["sha256"], sha256_file(artifact))
                self.assertEqual(result["artifact"]["size_bytes"], artifact.stat().st_size)
                self.assertGreaterEqual(result["fit_seconds"], 0)
                model = joblib.load(artifact)
                self.assertEqual(type(model).__name__, train.CANDIDATES[name][0])
                self.assertEqual(model.n_features_in_, 4)
                predictions = model.predict(val_features)
                rescored = score_predictions(val_target, predictions, clip_negative=True)
                self.assertEqual(rescored["prediction_validity"], 1)
                self.assertAlmostEqual(rescored["mae_seconds"], result["validation"]["mae_seconds"], places=4)
                self.assertAlmostEqual(rescored["rmse_seconds"], result["validation"]["rmse_seconds"], places=4)
                if name == "linear":
                    train_features = np.array([row[:4] for row in self.train_rows], dtype=np.float32)
                    reference = LinearRegression(n_jobs=1).fit(train_features, [row[4] for row in self.train_rows])
                    np.testing.assert_allclose(model.coef_, reference.coef_, rtol=1e-4, atol=1e-4)

    def test_mae_candidates_change_only_loss_and_reuse_smoke_settings(self):
        for base in ("hgb-a", "hgb-b"):
            with self.subTest(base=base):
                candidate = f"{base}-mae"
                estimator, base_params = train.CANDIDATES[base]
                self.assertEqual(train.CANDIDATES[candidate], (estimator, base_params | {"loss": "absolute_error"}))
                self.assertEqual(train.SMOKE_OVERRIDES[candidate], train.SMOKE_OVERRIDES[base])

    @unittest.skipIf(sys.platform == "win32", "scikit-learn execution requires the Ubuntu environment")
    def test_opt_in_mae_candidates_smoke_cli_serializes_without_reading_holdout(self):
        import joblib
        import numpy as np

        names = ("hgb-a-mae", "hgb-b-mae")
        (self.input / "test.csv").mkdir()
        run = subprocess.run(
            [sys.executable, "-B", "training/train_models.py", "--dataset-dir", str(self.input),
             "--output-dir", str(self.output), "--smoke", "--jobs", "2", "--candidates", *names],
            cwd=APP_DIR, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        manifest = json.loads((self.output / "manifest.json").read_text(encoding="utf-8"))
        metrics = json.loads((self.output / "metrics.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["status"], "complete")
        self.assertEqual(manifest["run_mode"], "smoke")
        self.assertFalse(manifest["data"]["held_out_split"]["accessed"])
        self.assertEqual(set(manifest["data"]["inputs"]), {"train", "validation"})
        self.assertEqual(tuple(metrics["candidates"]), names)

        features = np.array([row[:4] for row in self.validation_rows], dtype=np.float32)
        targets = [row[4] for row in self.validation_rows]
        for name in names:
            with self.subTest(candidate=name):
                result = metrics["candidates"][name]
                artifact = self.output / result["artifact"]["file"]
                model = joblib.load(artifact)
                self.assertEqual(model.get_params(), result["fit_parameters"])
                self.assertEqual(model.loss, "absolute_error")
                self.assertEqual(model.max_iter, train.SMOKE_OVERRIDES[name]["max_iter"])
                predictions = model.predict(features)
                self.assertTrue(np.isfinite(predictions).all())
                rescored = score_predictions(targets, predictions, clip_negative=True)
                self.assertAlmostEqual(rescored["mae_seconds"], result["validation"]["mae_seconds"], places=4)


if __name__ == "__main__":
    unittest.main()
