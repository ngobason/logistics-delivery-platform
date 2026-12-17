"""Trip validation, version 1 observation definitions, and bounded sampling."""

import json
import math
import random
from array import array
from bisect import bisect_right
from datetime import UTC, datetime
from typing import NamedTuple
from zoneinfo import ZoneInfo

INTERVAL_SECONDS = 15
EARTH_RADIUS_METRES = 6_371_008.8
MIN_SPEED_KMH = 5
MAX_SPEED_KMH = 120
TIME_ZONE = "Europe/Lisbon"
TRAIN_END = datetime(2014, 3, 18, tzinfo=UTC)
VALIDATION_END = datetime(2014, 5, 11, tzinfo=UTC)
BOUNDARIES = (int(TRAIN_END.timestamp()), int(VALIDATION_END.timestamp()))
SPLITS = ("train", "validation", "test")
SEED = 42
FEATURE_COLUMNS = ("distance_metres", "speed_kmh", "hour_of_day", "day_of_week")
TARGET_COLUMN = "remaining_seconds"
BASELINE_COLUMN = "baseline_remaining_seconds"
CSV_COLUMNS = FEATURE_COLUMNS + (TARGET_COLUMN, BASELINE_COLUMN, "trip_id")


class TripExcluded(ValueError):
    """A source row with a known trip-level exclusion reason."""


def parse_timestamp(raw_timestamp: str) -> int:
    digits = raw_timestamp.removeprefix("-")
    if not (1 <= len(digits) <= 12 and digits.isascii() and digits.isdecimal()):
        raise TripExcluded("invalid_timestamp")
    return int(raw_timestamp)


def local_datetime(timestamp: int, zone: ZoneInfo) -> datetime:
    try:
        return datetime.fromtimestamp(timestamp, UTC).astimezone(zone)
    except (OverflowError, OSError, ValueError) as exc:
        raise TripExcluded("invalid_timestamp") from exc


def split_for_trip(start: int, end: int) -> str:
    split_index = bisect_right(BOUNDARIES, start)
    if split_index != bisect_right(BOUNDARIES, end):
        raise TripExcluded("cross_split_boundary")
    return SPLITS[split_index]


def parse_points(raw_polyline: str, max_trip_seconds: int) -> list[list[float]]:
    try:
        points = json.loads(raw_polyline)
    except (ValueError, RecursionError) as exc:
        raise TripExcluded("invalid_polyline_json") from exc
    if not isinstance(points, list):
        raise TripExcluded("invalid_polyline_structure")
    if len(points) < 3:
        raise TripExcluded("short_trajectory")
    if (len(points) - 1) * INTERVAL_SECONDS > max_trip_seconds:
        raise TripExcluded("excessive_duration")
    for point in points:
        if not isinstance(point, list) or len(point) != 2:
            raise TripExcluded("invalid_coordinate")
        lon, lat = point
        # Range comparisons also reject NaN and infinities. Bool is a subclass of int.
        if (type(lon) not in (int, float) or not -180 <= lon <= 180
                or type(lat) not in (int, float) or not -90 <= lat <= 90):
            raise TripExcluded("invalid_coordinate")
    return points


def haversine_metres(start, end) -> float:
    lon1, lat1 = start
    lon2, lat2 = end
    longitude_delta = lon2 - lon1
    if lat1 == lat2 and (longitude_delta in (0, -360, 360) or abs(lat1) == 90):
        return 0.0
    dlon = math.radians(longitude_delta)
    dlat = math.radians(lat2 - lat1)
    a = (math.sin(dlat / 2) ** 2
         + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2))
         * math.sin(dlon / 2) ** 2)
    distance = 2 * EARTH_RADIUS_METRES * math.asin(math.sqrt(min(a, 1.0)))
    if not math.isfinite(distance) or distance < 0:
        raise ValueError("Haversine returned an invalid distance for validated coordinates")
    return distance


def segment_speed_kmh(start, end) -> float:
    return haversine_metres(start, end) * 3.6 / INTERVAL_SECONDS


def speed_exclusion(speed: float) -> str | None:
    if speed < MIN_SPEED_KMH:
        return "low_speed"
    if speed > MAX_SPEED_KMH:
        return "high_speed"
    return None


class Observation(NamedTuple):
    distance_metres: float
    speed_kmh: float
    hour_of_day: int
    day_of_week: int
    remaining_seconds: int
    baseline_remaining_seconds: float


def make_observation(points, start, index, speed, zone) -> Observation:
    distance = haversine_metres(points[index], points[-1])
    when = local_datetime(start + index * INTERVAL_SECONDS, zone)
    remaining = (len(points) - 1 - index) * INTERVAL_SECONDS
    return Observation(distance, speed, when.hour, when.weekday(), remaining, distance / speed * 3.6)


class Reservoir:
    """Algorithm R with independent random streams and compact numeric columns."""

    def __init__(self, split: str, cap: int):
        self.cap = cap
        self.seen = 0
        self.random = random.Random(f"{SEED}:{split}")
        self.columns = tuple(array(code) for code in ("d", "d", "B", "B", "I", "d"))
        self.trip_keys = array("Q")

    def offer(self) -> int | None:
        self.seen += 1
        if self.seen <= self.cap:
            return self.seen - 1
        slot = self.random.randrange(self.seen)
        return slot if slot < self.cap else None

    def store(self, slot: int, observation: Observation, trip_key: int) -> None:
        if slot == len(self.trip_keys):
            for column, value in zip(self.columns, observation):
                column.append(value)
            self.trip_keys.append(trip_key)
        else:
            for column, value in zip(self.columns, observation):
                column[slot] = value
            self.trip_keys[slot] = trip_key

    def rows(self):
        return zip(*self.columns, self.trip_keys)
