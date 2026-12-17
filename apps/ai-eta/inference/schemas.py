"""HTTP payloads for the accepted ETA feature contract."""

import math
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from inference.config import MAX_BATCH_SIZE, ModelVersion
from training.observations import EARTH_RADIUS_METRES, MAX_SPEED_KMH, MIN_SPEED_KMH

MAX_DISTANCE_METRES = math.pi * EARTH_RADIUS_METRES


class Observation(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    distance_metres: Annotated[float, Field(ge=0, le=MAX_DISTANCE_METRES, allow_inf_nan=False)]
    speed_kmh: Annotated[float, Field(ge=MIN_SPEED_KMH, le=MAX_SPEED_KMH, allow_inf_nan=False)]
    hour_of_day: Annotated[int, Field(ge=0, le=23)]
    day_of_week: Annotated[int, Field(ge=0, le=6, description="Monday is 0")]


class PredictionRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    observations: Annotated[list[Observation], Field(min_length=1, max_length=MAX_BATCH_SIZE)]


class Prediction(BaseModel):
    remaining_seconds: Annotated[float, Field(ge=0, allow_inf_nan=False)]


class PredictionResponse(BaseModel):
    model_version: ModelVersion
    predictions: list[Prediction]


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"


class ReadinessResponse(BaseModel):
    status: Literal["ready"] = "ready"


class ErrorResponse(BaseModel):
    code: Literal["INVALID_REQUEST", "MODEL_NOT_READY", "INFERENCE_BUSY", "PREDICTION_FAILED"]
    message: str
