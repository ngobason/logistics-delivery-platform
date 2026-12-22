FROM python:3.14.4-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ETA_MODEL_PATH=/models/hgb-b-mae.joblib

WORKDIR /app

COPY requirements-inference.txt ./requirements-inference.txt
RUN python -m pip install --no-cache-dir --no-deps 'pip==26.3.1' \
    && python -m pip install --no-cache-dir --requirement requirements-inference.txt \
    && adduser --system --uid 10001 --group app

COPY inference/ ./inference/
COPY training/observations.py ./training/observations.py

USER app
EXPOSE 8000

CMD ["python", "-m", "uvicorn", "inference.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-access-log"]
