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
