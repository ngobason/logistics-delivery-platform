import hashlib
import os
import sys
import tempfile
import unittest
import warnings
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

if sys.platform != "win32":
    import joblib
    import numpy as np
    from fastapi.testclient import TestClient
    from sklearn.ensemble import HistGradientBoostingRegressor
    from sklearn.exceptions import InconsistentVersionWarning
    from sklearn.linear_model import LinearRegression
    from threadpoolctl import threadpool_limits

    from inference import predictor
    from inference.app import create_app
    from inference.schemas import MAX_DISTANCE_METRES


OBSERVATION = {"distance_metres": 2500, "speed_kmh": 30, "hour_of_day": 14, "day_of_week": 3}
REQUEST = {"observations": [OBSERVATION]}


@unittest.skipIf(sys.platform == "win32", "Inference tests use the Ubuntu service and model dependencies")
class StartupTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="eta-inference-test-")
        self.addCleanup(temporary.cleanup)
        self.artifact = Path(temporary.name) / "fixture.joblib"
        self.enterContext(patch.dict(os.environ, {"ETA_MODEL_PATH": str(self.artifact)}))

    def fitted_estimator(self, feature_count=4):
        features = np.arange(24 * feature_count, dtype=np.float32).reshape(24, feature_count)
        with threadpool_limits(limits=1):
            return HistGradientBoostingRegressor(max_iter=2, min_samples_leaf=2, random_state=42).fit(
                features, np.arange(24) + 15,
            )

    def pin_artifact(self, model):
        joblib.dump(model, self.artifact, compress=3)
        fixture = self.artifact.read_bytes()
        self.enterContext(patch.multiple(predictor, ARTIFACT_SHA256=hashlib.sha256(fixture).hexdigest(),
                                         ARTIFACT_SIZE_BYTES=len(fixture)))

    def assert_startup_fails(self, message):
        application = create_app()
        with self.assertRaisesRegex(RuntimeError, message):
            with TestClient(application):
                self.fail("Startup succeeded with an invalid artifact or runtime")
        self.assertIsNone(application.state.predictor)

    def test_real_synthetic_startup_and_repeated_requests_load_once(self):
        self.pin_artifact(self.fitted_estimator())
        application = create_app()
        with patch.object(joblib, "load", wraps=joblib.load) as load:
            with TestClient(application) as client:
                self.assertEqual(client.get("/healthz").json(), {"status": "ok"})
                ready = client.get("/readyz")
                self.assertEqual(ready.status_code, 200)
                self.assertEqual(ready.json(), {"status": "ready"})
                for _ in range(3):
                    response = client.post("/predict", json=REQUEST)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.json()["model_version"], "v2-mae/hgb-b-mae")
                    predictions = response.json()["predictions"]
                    self.assertEqual(len(predictions), 1)
                    self.assertGreaterEqual(predictions[0]["remaining_seconds"], 0)
            load.assert_called_once()
        self.assertIsNone(application.state.predictor)

    def test_missing_or_nonlocal_artifact_configuration_prevents_startup(self):
        for invalid in ("", "relative.joblib", "https://example.invalid/model.joblib"):
            with self.subTest(invalid=invalid), patch.dict(os.environ, {"ETA_MODEL_PATH": invalid}):
                self.assert_startup_fails("ETA_MODEL_PATH.*absolute path")
        self.assert_startup_fails("artifact is missing")

    def test_checksum_is_verified_before_deserialization(self):
        self.pin_artifact(self.fitted_estimator())
        changed = bytearray(self.artifact.read_bytes())
        changed[-1] ^= 1
        self.artifact.write_bytes(changed)
        with patch.object(joblib, "load") as load:
            self.assert_startup_fails("integrity check failed")
            load.assert_not_called()

    def test_model_load_error_and_version_warning_fail_startup(self):
        self.pin_artifact(self.fitted_estimator())
        with patch.object(joblib, "load", side_effect=ValueError("private artifact details")):
            self.assert_startup_fails("verified artifact could not be loaded")
        def warn_about_version(_artifact):
            warnings.warn(InconsistentVersionWarning(
                estimator_name="HistGradientBoostingRegressor", current_sklearn_version="1.10.0",
                original_sklearn_version="1.9.0",
            ))

        with patch.object(joblib, "load", side_effect=warn_about_version):
            self.assert_startup_fails("verified artifact could not be loaded")

    def test_incompatible_runtime_fails_before_deserialization(self):
        with patch.object(predictor, "version", return_value="0.0"), patch.object(joblib, "load") as load:
            self.assert_startup_fails("Incompatible model dependency")
            load.assert_not_called()

    def test_incompatible_estimator_type_or_feature_count_fails_startup(self):
        for estimator in (LinearRegression(), self.fitted_estimator(feature_count=3)):
            with self.subTest(estimator=type(estimator).__name__):
                self.pin_artifact(estimator)
                self.assert_startup_fails("estimator type or feature schema is incompatible")

    def test_invalid_startup_prediction_prevents_readiness(self):
        self.pin_artifact(self.fitted_estimator())
        with patch.object(HistGradientBoostingRegressor, "predict", return_value=np.array([np.nan])):
            self.assert_startup_fails("failed its startup prediction")


@unittest.skipIf(sys.platform == "win32", "Inference tests use Ubuntu API dependencies")
class ApiTests(unittest.TestCase):
    def controlled_model(self, predict):
        model = Mock()
        model.predict.side_effect = predict
        self.enterContext(patch.dict(os.environ, {"ETA_MODEL_PATH": "/fixture/not-opened.joblib"}))
        self.enterContext(patch("inference.app.load_predictor", return_value=predictor.Predictor(model)))
        return self.enterContext(TestClient(create_app()))

    def test_health_alone_does_not_imply_model_readiness(self):
        # Requests without the lifespan exercise the before-initialization handlers.
        client = TestClient(create_app())
        self.addCleanup(client.close)
        self.assertEqual(client.get("/healthz").status_code, 200)
        for response in (client.get("/readyz"), client.post("/predict", json=REQUEST)):
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.json(), {"code": "MODEL_NOT_READY", "message": "The model is not ready."})

    def test_feature_order_dtype_batch_order_boundaries_and_clipping(self):
        def predict(features):
            self.assertEqual(features.dtype, np.float32)
            np.testing.assert_array_equal(features, np.array([
                [MAX_DISTANCE_METRES, 120, 23, 6], [0, 5, 0, 0], [2500, 30, 14, 3],
            ], dtype=np.float32))
            return np.array([19.5, -5.0, 7.0])

        client = self.controlled_model(predict)
        response = client.post("/predict", json={"observations": [
            {"day_of_week": 6, "hour_of_day": 23, "speed_kmh": 120, "distance_metres": MAX_DISTANCE_METRES},
            {"distance_metres": 0, "speed_kmh": 5, "hour_of_day": 0, "day_of_week": 0}, OBSERVATION,
        ]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"model_version": "v2-mae/hgb-b-mae", "predictions": [
            {"remaining_seconds": 19.5}, {"remaining_seconds": 0.0}, {"remaining_seconds": 7.0},
        ]})

    def test_batch_cap_matches_shipment_page_size(self):
        client = self.controlled_model(lambda features: np.arange(len(features)))
        response = client.post("/predict", json={"observations": [OBSERVATION] * 100})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([p["remaining_seconds"] for p in response.json()["predictions"]], list(range(100)))
        self.assertEqual(client.post("/predict", json={"observations": [OBSERVATION] * 101}).status_code, 422)

    def test_invalid_requests_are_rejected_without_input_echo_or_model_call(self):
        predict = Mock()
        client = self.controlled_model(predict)
        invalid = [None, [], {}, {"observations": []}, {"observations": "not-an-array"},
                   dict(REQUEST, extra="private-outer-value"),
                   {"observations": [{key: value for key, value in OBSERVATION.items() if key != "day_of_week"}]},
                   {"observations": [dict(OBSERVATION, customer_id="private-inner-value")]}]
        substitutions = {
            "distance_metres": ("2500", True, None, -1, MAX_DISTANCE_METRES + 1),
            "speed_kmh": ("30", True, 4.999, 120.001),
            "hour_of_day": ("14", True, 14.0, -1, 24), "day_of_week": ("3", False, 3.0, -1, 7),
        }
        for field, values in substitutions.items():
            invalid.extend({"observations": [OBSERVATION | {field: value}]} for value in values)
        expected = {"code": "INVALID_REQUEST", "message": "Invalid prediction request."}
        for payload in invalid:
            with self.subTest(payload=payload):
                response = client.post("/predict", json=payload)
                self.assertEqual(response.status_code, 422, response.text)
                self.assertEqual(response.json(), expected)
        raw_requests = (
            '{"private-unclosed":',
            b'{"private-invalid-utf8":"\xff"}',
            '{"observations":[{"distance_metres":1e400,"speed_kmh":30,"hour_of_day":14,"day_of_week":3}]}',
            '{"observations":[{"distance_metres":NaN,"speed_kmh":30,"hour_of_day":14,"day_of_week":3}]}',
        )
        for raw in raw_requests:
            with self.subTest(raw=raw):
                response = client.post("/predict", content=raw, headers={"Content-Type": "application/json"})
                self.assertEqual(response.status_code, 422, response.text)
                self.assertEqual(response.json(), expected)
        predict.assert_not_called()

    def test_malformed_nonfinite_and_failing_outputs_return_sanitized_errors(self):
        outputs = iter((np.array([np.nan]), np.array([np.inf]), np.array([[15.0]]), np.array([1.0, 2.0]),
                        np.array(["15"]), np.array([True]), np.array(10.0)))

        def predict(_features):
            try:
                return next(outputs)
            except StopIteration:
                raise ValueError("private estimator exception and model path") from None

        client = self.controlled_model(predict)
        with self.assertLogs("inference.app", level="ERROR"):
            for _ in range(8):
                response = client.post("/predict", json=REQUEST)
                self.assertEqual(response.status_code, 500)
                self.assertEqual(response.json(), {"code": "PREDICTION_FAILED",
                                                   "message": "The model could not produce valid predictions."})

    def test_busy_slot_rejects_concurrent_work_and_recovers(self):
        entered, release = Event(), Event()

        def predict(_features):
            entered.set()
            if not release.wait(timeout=10):
                raise RuntimeError("Fixture did not release prediction")
            return np.array([15.0])

        client = self.controlled_model(predict)
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(client.post, "/predict", json=REQUEST)
            try:
                self.assertTrue(entered.wait(timeout=5))
                self.assertEqual(client.get("/healthz").status_code, 200)
                busy = client.post("/predict", json=REQUEST)
                self.assertEqual(busy.status_code, 503)
                self.assertEqual(busy.json(), {"code": "INFERENCE_BUSY", "message": "The inference worker is busy."})
            finally:
                release.set()
            self.assertEqual(first.result(timeout=5).status_code, 200)
        self.assertEqual(client.post("/predict", json=REQUEST).status_code, 200)


if __name__ == "__main__":
    unittest.main()
