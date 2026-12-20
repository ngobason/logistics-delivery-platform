"""Standalone FastAPI application for the frozen ETA model."""

import logging
from contextlib import asynccontextmanager

from fastapi import APIRouter, FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from inference.config import MODEL_VERSION, configured_artifact_path
from inference.predictor import InferenceBusy, PredictionError, load_predictor
from inference.schemas import (
    ErrorResponse, HealthResponse, Prediction, PredictionRequest, PredictionResponse, ReadinessResponse,
)

logger = logging.getLogger(__name__)
router = APIRouter()
INVALID_REQUEST = ErrorResponse(code="INVALID_REQUEST", message="Invalid prediction request.")
MODEL_NOT_READY = ErrorResponse(code="MODEL_NOT_READY", message="The model is not ready.")
INFERENCE_BUSY = ErrorResponse(code="INFERENCE_BUSY", message="The inference worker is busy.")
PREDICTION_FAILED = ErrorResponse(code="PREDICTION_FAILED", message="The model could not produce valid predictions.")


@asynccontextmanager
async def lifespan(application: FastAPI):
    application.state.predictor = await run_in_threadpool(load_predictor, configured_artifact_path())
    try:
        yield
    finally:
        application.state.predictor = None


async def invalid_request(_request: Request, _exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=422, content=INVALID_REQUEST.model_dump())


@router.get("/healthz")
async def health() -> HealthResponse:
    return HealthResponse()


@router.get("/readyz", response_model=ReadinessResponse, responses={503: {"model": ErrorResponse}})
async def readiness(request: Request) -> ReadinessResponse | JSONResponse:
    if request.app.state.predictor is None:
        return JSONResponse(status_code=503, content=MODEL_NOT_READY.model_dump())
    return ReadinessResponse()


@router.post("/predict", response_model=PredictionResponse,
             responses={422: {"model": ErrorResponse}, 503: {"model": ErrorResponse}, 500: {"model": ErrorResponse}})
def predict(payload: PredictionRequest, request: Request) -> PredictionResponse | JSONResponse:
    predictor = request.app.state.predictor
    if predictor is None:
        return JSONResponse(status_code=503, content=MODEL_NOT_READY.model_dump())
    try:
        remaining_seconds = predictor.predict(payload.observations)
    except InferenceBusy:
        return JSONResponse(status_code=503, content=INFERENCE_BUSY.model_dump())
    except PredictionError:
        logger.error("ETA estimator prediction failed.")
        return JSONResponse(status_code=500, content=PREDICTION_FAILED.model_dump())
    return PredictionResponse(model_version=MODEL_VERSION,
                              predictions=[Prediction(remaining_seconds=value) for value in remaining_seconds])


def create_app() -> FastAPI:
    application = FastAPI(title="AI ETA inference", lifespan=lifespan)
    application.state.predictor = None
    application.add_exception_handler(RequestValidationError, invalid_request)
    application.add_exception_handler(400, invalid_request)  # Includes non-UTF-8 request bodies.
    application.include_router(router)
    return application


app = create_app()
