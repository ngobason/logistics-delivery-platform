# C4.1 Porto ETA preprocessing

Use the existing Python environment in Ubuntu WSL2. The preprocessor uses the Python standard library and the system `Europe/Lisbon` timezone database.

## Run in Ubuntu

```bash
cd /mnt/d/Projects/logistics-delivery-platform/apps/ai-eta
python -B -m unittest discover -s tests -v
```

```bash
cd /mnt/d/Projects/logistics-delivery-platform/apps/ai-eta
python -B training/prepare_dataset.py \
  --dataset /home/sonba/logistics-ai-workspace/data/porto-taxi-hf.zip \
  --output-dir /home/sonba/logistics-ai-workspace/processed/v1
```

The default `--expected-sha256` pins the supplied Porto archive to `a33e2a5e145607ae2bad0db5d21b7548c88b7e0f9db1ce15839f24c4c61f8c76`. Pass a different hash explicitly for a synthetic fixture. `--train-cap`, `--validation-cap`, and `--test-cap` default to `500000`, `100000`, and `100000`. `--max-trip-seconds` defaults to `7200` (two hours), and `--max-jump-kmh` defaults to `200`. Both quality thresholds are offline preprocessing choices. The trip duration limit is inclusive. A segment above the jump threshold, including the last segment, excludes the whole trip.

The destination must be a new directory outside the repository. Use a new path for each rerun. The script stages the inner ZIP, a SQLite trip ID index, and the output files in a temporary sibling directory. It streams the inner CSV twice and publishes the finished directory with one rename after all three splits have eligible observations. Disk usage includes the inner ZIP, the SQLite index and journal, and the output CSVs. An abrupt process kill may leave a `.eta-preprocess-*` staging directory beside the intended output.

## Rows and sampling

The four model inputs, in CSV order, are `distance_metres`, `speed_kmh`, `hour_of_day`, and `day_of_week`. Read `remaining_seconds` as the label, `baseline_remaining_seconds` as the comparator, and `trip_id` as grouping metadata. Each row uses a GPS fix with a previous fix and a later terminal fix. Hour and weekday use observation time in Lisbon, including DST, with Monday as day 0. The label counts 15-second intervals from the current fix to the terminal fix.

The final recorded fix stands in for a destination assumed known before prediction. This is an experimental assumption. The dataset provides no evidence that the true destination was available. Spherical Haversine uses longitude followed by latitude and approximates the production PostGIS `ST_Distance` geography calculation on a spheroid. The offline baseline divides that spherical distance by the estimated speed and multiplies by 3.6. Production uses the GPS-reported speed and rounds the resulting ETA duration to milliseconds. The two offline scores can be compared on the same rows, with eligibility at 5–120 km/h inclusive.

Starts determine splits at `2014-03-18T00:00:00Z` and `2014-05-11T00:00:00Z`. Any trip touching a later split with its final fix is excluded. Every row sharing a repeated trimmed trip ID is excluded, including identical copies and conflicting records. Stationary trajectories are excluded. Speed counters include low and high candidates from stationary and jump-rejected trips that reached segment validation. The manifest records trip exclusions, eligible and sampled observation counts, and distinct sampled trips per split.

Each split uses Algorithm R with its own deterministic random stream derived from seed 42. Every eligible observation in the split has the same inclusion probability. Longer trips with more eligible observations contribute more rows in expectation. Output order follows the reservoir slots. The manifest records the actual counts and elapsed time for each run. Identical inputs and configuration in the same Python and timezone environment reproduce the CSVs.

The pipeline uses one process, one parsed trajectory at a time, and a 1 MiB limit per source CSV record. At the default caps, the sampled numeric columns and trip keys use about 25.4 MiB before array allocation overhead. The SQLite page cache is configured at 32 MiB. Additional memory includes Python, ZIP/CSV buffers, temporary per-record data, and a set of sampled trip keys for one split at a time. Peak memory and runtime for the full archive depend on the actual data and machine.

# C4.2.1 Train ETA models

Run training in the existing Ubuntu WSL2 environment with the packages in `requirements-training.txt`.

```bash
cd /mnt/d/Projects/logistics-delivery-platform/apps/ai-eta
source /home/sonba/logistics-ai-workspace/.venv/bin/activate
python -B -m unittest discover -s tests -v
```

For a reduced smoke run, the command below validates and fingerprints both input CSVs, then uses at most 5,000 evenly spaced training rows and 2,000 validation rows. It also reduces the tree and boosting iterations. Smoke metrics are diagnostic only.

```bash
python -B training/train_models.py \
  --dataset-dir /home/sonba/logistics-ai-workspace/processed/v1 \
  --output-dir /home/sonba/logistics-ai-workspace/models/v1-smoke \
  --smoke --jobs 2 --candidates linear rf-a hgb-a
```

For full training, omit `--smoke` and `--candidates` to fit all five initial candidates on the accepted training split. Use a new output directory for every run.

```bash
python -B training/train_models.py \
  --dataset-dir /home/sonba/logistics-ai-workspace/processed/v1 \
  --output-dir /home/sonba/logistics-ai-workspace/models/v1 \
  --jobs 8
```

| Candidate | Full configuration |
| --- | --- |
| `linear` | `LinearRegression` on dense inputs |
| `rf-a` | 80 trees, maximum depth 14, minimum 20 samples per leaf |
| `rf-b` | 120 trees, maximum depth 18, minimum 10 samples per leaf |
| `hgb-a` | 200 iterations, learning rate 0.10, maximum 31 leaves per tree |
| `hgb-b` | 300 iterations, learning rate 0.05, maximum 63 leaves per tree |

Both forest and boosting variants use seed 42. Both boosting variants disable early stopping. The four features are loaded in the manifest order as `float32`, with labels and rule-based predictions stored as `float64`. The loader validates both CSVs against the manifest and checks train/validation trip IDs for overlap. All fits use train only. Validation MAE determines selection, with validation RMSE and then candidate name breaking ties. Training metrics are in-sample diagnostics. The test split is reserved for C4.3.

`--jobs` defaults to 8 and is capped by available CPUs. Candidates fit sequentially. Forest fitting uses joblib threads with single-threaded native pools, and forest prediction uses one worker for reproducible tree summation. Boosting can use the effective CPU limit through OpenMP, and BLAS is limited to one thread. The packed input arrays occupy about 18.3 MiB for 600,000 rows, before allocation overhead. Input validation also uses a temporary set of train trip IDs. Estimator state, tree growth, fit buffers, and serialization account for additional memory and disk usage. `rf-b` has the largest forest limits. Lowering `--jobs` reduces concurrent forest construction. Full training memory use and runtime depend on the data and the numerical libraries. [scikit-learn parallelism](https://scikit-learn.org/stable/computing/parallelism.html) · [Joblib CPU availability](https://joblib.readthedocs.io/en/stable/generated/joblib.cpu_count.html)

The output directory contains a compressed `<candidate>.joblib` per fit, `metrics.json`, and `manifest.json`. Metrics include train and validation MAE, RMSE, R², coverage, validity, clipping, and per-batch prediction time. R² is `null` when undefined. The baseline column already contains predictions, so its fit and prediction times and artifact are `null`. Model predictions below zero are clipped before scoring. Non-finite predictions fail the entire run. The completion manifest records source and input hashes, feature schema, environment versions, the selection rule and the selected artifact hash. It reports whether the selected model improves on validation baseline MAE.

The output directory is published by rename after all candidate artifacts and reports are written. An abrupt kill can leave a `.eta-train-*` sibling directory. Keep the processed inputs stable throughout a run. Load Joblib artifacts only from trusted local runs and preserve the recorded dependency versions for frozen evaluation.

## C4.2.5c HGB loss experiment

`hgb-a-mae` and `hgb-b-mae` opt into `loss="absolute_error"` and inherit the full and smoke settings of `hgb-a` and `hgb-b`, respectively. Running without `--candidates` still fits the original five models. Compare validation MAE against the corresponding HGB models trained on V2.

```bash
python -B training/train_models.py \
  --dataset-dir /home/sonba/logistics-ai-workspace/processed/v2 \
  --output-dir /home/sonba/logistics-ai-workspace/models/v2-mae \
  --jobs 8 --candidates hgb-a-mae hgb-b-mae
```

## C4.3.1 Evaluate the frozen model

Use the same Ubuntu WSL2 Python environment used for training. Run the synthetic tests before launching the held-out evaluation.

```bash
cd /mnt/d/Projects/logistics-delivery-platform/apps/ai-eta
source /home/sonba/logistics-ai-workspace/.venv/bin/activate
python -B -m unittest discover -s tests -v
```

```bash
python -B evaluation/evaluate_model.py \
  --selection-record /home/sonba/logistics-ai-workspace/models/selected-model.json \
  --output-dir /home/sonba/logistics-ai-workspace/evaluation/v1
```

The CLI is pinned to `v2-mae/hgb-b-mae` and the frozen 100,000-row V2 test CSV. It verifies both fingerprints against the checkpoint, validates the selection and training metadata, checks the training manifest, metrics, and preprocessing manifest hashes, and checks every test row against the V1 feature contract before deserializing the verified local artifact. The evaluator reads the frozen inputs and leaves the selection record intact.

The new output directory receives `metrics.json`, `error_breakdown.json`, `benchmark.json`, and `manifest.json` together. Both models are scored on the same rows. The reports include clipping counts, absolute-error percentiles with linear interpolation, and signed error as prediction minus target after clipping. Percentage improvement is `100 * (baseline - model) / baseline`. A zero baseline error produces `null` improvement. R² is `null` when undefined. Duration buckets use the actual remaining time with exclusive lower bounds and inclusive upper bounds, and empty buckets report zero rows and `null` metrics.

The benchmark times only local `estimator.predict` calls on already prepared features, with one joblib worker and one BLAS/OpenMP thread. After scoring, it warms up with 20 single-row calls, then times one call each on up to 1,000 evenly spaced test rows. It also makes one full-batch warmup call and times five full-batch calls, calculating throughput from median batch latency. Timings depend on the WSL host and its load. They measure offline estimator prediction time only.

## C4.4.1 Run the standalone inference service

Use the existing Ubuntu WSL2 Python 3.14 environment. Install `requirements-inference-test.txt` to run the synthetic suite. `requirements-inference.txt` contains the service dependencies for a runtime-only setup. Both use the accepted ML package versions.

```bash
cd /mnt/d/Projects/logistics-delivery-platform/apps/ai-eta
source /home/sonba/logistics-ai-workspace/.venv/bin/activate
python -m pip install -r requirements-inference-test.txt
python -m pip check
python -B -m unittest discover -s tests -v
```

Start a single local worker from the same directory and virtual environment:

```bash
ETA_MODEL_PATH=/home/sonba/logistics-ai-workspace/models/v2-mae/hgb-b-mae.joblib \
  python -B -m uvicorn inference.app:app --host 127.0.0.1 --port 8000 --workers 1 --no-access-log
```

`ETA_MODEL_PATH` is required and has no default. It must be an absolute path to the trusted local artifact. Startup verifies the accepted runtime, artifact size and SHA-256, estimator type and feature count, and a synthetic prediction before reporting readiness. The artifact is loaded once per process from the verified bytes. The runtime requires neither training data nor the evaluation dataset. Each process allows one active prediction in a worker thread and limits native model threads to one.

| Endpoint | Successful response |
| --- | --- |
| `GET /healthz` | `200` with `{"status":"ok"}` |
| `GET /readyz` | `200` with `{"status":"ready"}` after initialization |
| `POST /predict` | `200` with model version and one remaining-time prediction per input observation |

`POST /predict` accepts a JSON object with an `observations` array of 1–100 objects. The batch limit matches the shipment list page limit in `apps/core-api/src/shipments-list.ts`. Each object must contain exactly these fields:

| Field | Inclusive bounds |
| --- | --- |
| `distance_metres` | Finite number from 0 through 20015114.442035925 |
| `speed_kmh` | Finite number from 5 through 120 |
| `hour_of_day` | Integer from 0 through 23 |
| `day_of_week` | Integer from 0 through 6, with Monday as 0 |

JSON property order is independent of feature order. The service builds `float32` rows in the table order and preserves observation order in the response. The response format is `{"model_version":"v2-mae/hgb-b-mae","predictions":[{"remaining_seconds":300.0}]}`, with the number shown for illustration. Negative predictions are clipped to zero. Predictions are durations in seconds.

Errors on these routes use a JSON `code` and `message` without request values or estimator details.

| HTTP status | Code | Reason |
| --- | --- | --- |
| 422 | `INVALID_REQUEST` | Malformed JSON, invalid feature values or types, missing or extra fields, or invalid batch size |
| 503 | `MODEL_NOT_READY` | The model has not initialized |
| 503 | `INFERENCE_BUSY` | The current worker's prediction slot is occupied |
| 500 | `PREDICTION_FAILED` | The estimator raised an error or returned malformed or non-finite output |

The caller supplies local hour and weekday. Training used `Europe/Lisbon`; the C4.9.1c Core design below retains `Asia/Ho_Chi_Minh`. Vietnam local-time features can shift the relationship between time of day and trip duration, so accepted Porto accuracy does not establish accuracy in Vietnam. The local command above binds loopback; the existing Compose deployment uses its internal inference network. Neither deployment is changed by this documentation task.

## C4.9.1c — Core AI-first design and read contract

This describes the target read extension, not completed production implementation or test results. The frozen `v2-mae/hgb-b-mae`, artifact verification, four-feature inference schema, service and existing bounded Core HTTP client remain in use. Canonical behavior is in [ETA requirements](../../docs/features/eta-estimation/requirements.md#8-c491c--ai-first-read-contract), [design section 8](../../docs/features/eta-estimation/design.md#8-c491c--ai-first-architecture-and-runtime-semantics) and [implementation tasks](../../docs/features/eta-estimation/tasks.md#6-c491c--proposed-ai-first-implementation-and-focused-verification). This section does not authorize training, changing artifacts or running the commands above.

### Modes and time semantics

- `rule`: no inference; public ETA uses the existing distance/speed rule.
- `shadow`: authorized REST inference without public ETA changes or synchronous response waiting; SSE stays rule-based.
- `ai-first`: a valid prediction is authoritative for authorized List/Detail/Tracking REST and initial/scheduled SSE; timeout, saturation, outage, invalid response or unusable prediction automatically falls back to rule. Missing/stale/invalid shared input means null ETA, never stored fallback.

Explicit exact `AI_ETA_MODE=rule|shadow|ai-first` wins over the legacy flag. Without a mode, exact `AI_ETA_ENABLED=true` remains shadow; missing/false is rule. Unknown/empty explicit mode or invalid active AI settings safely selects rule with only sanitized field/reason diagnostics. Active settings retain existing bounded validation, timeout default **50 ms** (allowed 1–1000 ms), max-in-flight default **1** (allowed 1–16) and deployment timezone `Asia/Ho_Chi_Minh`. No raw configuration values are logged.

Time features describe the GPS observation in Vietnam local time, Monday=0. The prediction is a duration measured **from that GPS instant**:

```text
AI arrival = GPS recordedAt + round(predictedSeconds * 1000)
Rule arrival = responseEvaluationTime + round(ruleSeconds * 1000)
```

Do not add HTTP latency/observation age again or re-anchor cache hits. Beyond strict client schema/version/count and <=16 KiB response checks, reject invalid/unsafe final timestamps, past AI arrival and duration rounded to zero for positive distance. Negative model outputs are clipped by the service, so the Core guard must reject inappropriate clipped zero too. No clamping to now. Eligibility remains matching committed PostgreSQL GPS for assigned IN_TRANSIT shipments, age 0–30 seconds inclusive at publication, valid distance/destination and measured speed 5–120 km/h inclusive.

**Approved D-ETA-DURATION (C4.9.2):** authoritative AI duration is **0–7200 seconds inclusive** before rounding. Above 7200 triggers normal rule fallback without clamping. Zero for positive distance and past-arrival guards still apply. This is a model-scope guard informed by preprocessing's default two-hour whole-trip limit, not a delivery SLA, a change to Python inference or a cap on rule ETA. No new environment setting is added. C4.9.2 covers the Core foundation only; cache/dedup/batching and public route integration remain for C4.9.3. Full rationale is in design 8.3.

### Runtime bounds and compatibility

The shared process-owned resolver releases all database connections before inference, then performs a short authorized identity recheck and final freshness check before publish. Rule fallback uses still-valid input and the final response evaluation time. No inference occurs inside GPS transactions, subscriber callbacks, Outbox or Notification Worker.

Success cache <=5 seconds and <=1000 entries, bounded by GPS validity/AI arrival; identity includes shipment/assignment/version/destination, GPS event/time/features, timezone/model/policy. Pending unique observations <=100 and waiter registrations <=1000 per process, batch <=100. Admit immediately or fall back, with no unbounded queue, same-request retry or long-lived failure caching. Shared flights deduplicate even when a single read joins an item in a List batch; cancellation is independent per waiter and global on shutdown. Client slots remain protected until transport cleanup settles. Python computation is not guaranteed to stop on HTTP cancellation. Multiple Core instances can duplicate inference or temporarily choose different sources; no new coordination infrastructure is introduced.

SSE retains prompt GPS push, five-second polls, auth expiry, heartbeat/backpressure and terminal complete/close. Asynchronous results must pass generation/assignment/terminal/disconnect guards. Previous ETA may accompany a newer marker only with its original still-valid observation metadata; expired or ineligible ETA is cleared, including between frames by the UI. No synchronous inference in push/ACK handling.

Reads add optional `etaSource` (`ai`, `rule`, `unavailable`) and nullable `etaObservedAt` (canonical GPS recordedAt). New servers emit both together; null ETA means unavailable/null. Existing `estimatedDeliveryAt` nullable date-time type and requiredness remain unchanged. Old clients may ignore metadata; new clients support old servers without it and display generic ETA. Command responses keep stored semantics; clients refetch reads instead of combining command ETA with old metadata. OSRM remains route reference information.

Public `lateRisk` compares selected ETA to the unchanged promised timestamp; overdue is independent. Terminal/missing-promise risk flags stay false. Existing automatic Notification remains a rule-based GPS transaction decision with current dedup/terminal suppression. Historical rule notification and current AI public risk can differ in either direction; reads do not enqueue/retract notifications or persist estimates.

### Evidence and measurement boundaries

Aggregate inference/resolver outcomes, actual AI usage, fallback reasons, latency histograms/percentiles, model info and cache/dedup/admission counts use bounded labels only. Never log sensitive/high-cardinality IDs, coordinates, recipient data, tokens, request payloads or raw service errors. Inference batch success differs from eligible-item AI usage; cancellations without publication are separate. Paired rule/AI comparison uses a declared common observation anchor and is not accuracy evaluation.

Before changing 50 ms, perform only the separately authorized finite experiment in ETA tasks: batch 1/20/100, hit/miss, REST/SSE concurrency, warm/restart, faults/recovery and candidate 50/100/150 ms budgets. Record end-to-end Tracking plus inference/resolver p50/p95/p99, throughput/errors, usage/fallback and resource/DB occupancy. Respect **NFR03 whole Tracking Read p95 <=150 ms**, including auth, DB and recheck; model-only timing does not establish this. Keep default unchanged until measurements justify a separately reviewed change.

Porto trajectories, Lisbon hour/weekday, segment-derived speed, spherical Haversine and a final recorded fix assumed to be a known destination differ from Vietnam delivery operations, device speed and PostGIS geography. Frozen offline test metrics concern that dataset. Integration evidence concerns request/response/anchor/fallback correctness. Runtime reliability evidence concerns availability/latency/recovery. No one of these establishes unverified Vietnam production accuracy; representative actual delivery outcomes are required for that evaluation.
