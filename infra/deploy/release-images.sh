#!/usr/bin/env bash
set -euo pipefail

revision=${GITHUB_SHA:?}
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$revision" ]]
namespace=ghcr.io/ngobason/logistics-delivery-platform
source_url=https://github.com/ngobason/logistics-delivery-platform
export RELEASE_CORE_IMAGE="$namespace-core:$revision"
export RELEASE_FRONTEND_IMAGE="$namespace-frontend:$revision"
export RELEASE_AI_ETA_IMAGE="$namespace-ai-eta:$revision"

case "${1:-}" in
  build)
    context=$(mktemp -d)
    trap 'rm -rf -- "$context"' EXIT
    git archive --format=tar "$revision" .dockerignore apps/core-api apps/frontend apps/ai-eta |
      tar -x -C "$context"
    options=(--platform linux/amd64 --label "org.opencontainers.image.source=$source_url"
      --label "org.opencontainers.image.revision=$revision")
    docker build "${options[@]}" -f "$context/apps/core-api/Dockerfile" -t "$RELEASE_CORE_IMAGE" "$context"
    docker build "${options[@]}" --build-arg VITE_EXTERNAL_PROVIDERS=azure -f "$context/apps/frontend/Dockerfile" -t "$RELEASE_FRONTEND_IMAGE" "$context"
    docker build "${options[@]}" -f "$context/apps/ai-eta/Dockerfile" -t "$RELEASE_AI_ETA_IMAGE" "$context/apps/ai-eta"
    ;;
  smoke)
    [[ "$(docker image inspect --format '{{index .Config.Labels "org.logistics-delivery.external-providers"}}' "$RELEASE_FRONTEND_IMAGE")" == azure ]]
    export COMPOSE_DISABLE_ENV_FILE=1 CLOUD_CORE_IMAGE_TAG=release-candidate
    export POSTGRES_USER=release_test POSTGRES_PASSWORD=fixture_only POSTGRES_DB=release_test
    export RABBITMQ_USER=release_test RABBITMQ_PASSWORD=fixture_only RABBITMQ_VHOST=/
    export JWT_SECRET=release-candidate-only-synthetic-credential
    export MAPS_PROVIDER=disabled AZURE_MAPS_SUBSCRIPTION_KEY=
    export AZURE_MAPS_TILE_MONTHLY_LIMIT=60000 AZURE_MAPS_ROUTE_MONTHLY_LIMIT=800 AZURE_MAPS_TILE_PER_MINUTE=120
    export NOTIFICATION_STORE_HMAC_KEY_B64=CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws=
    export NOTIFICATION_HANDOFF_HMAC_KEY_B64=DAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAw=
    stack=(docker compose -p release-candidate -f compose.yaml -f compose.gps.yaml
      -f compose.notification.yaml -f compose.cloud.yaml -f compose.cloud.release.yaml)
    trap '"${stack[@]}" down --volumes' EXIT
    "${stack[@]}" up -d --wait --wait-timeout 120 postgres redis rabbitmq
    postgres=("${stack[@]}" exec -T postgres psql -X -w -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB")
    for migration in database/migrations/*.sql; do
      if [[ "$migration" == database/migrations/006_customer_notification_inbox.sql ]]; then
        bash infra/deploy/test-inbox-schema.sh 005 "${postgres[@]}"
      fi
      "${postgres[@]}" < "$migration" >/dev/null
    done
    bash infra/deploy/test-inbox-schema.sh 006 "${postgres[@]}"
    "${stack[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 120 \
      core-api gps-worker outbox-publisher notification-runner frontend
    "${stack[@]}" exec -T frontend wget -q -O /dev/null http://127.0.0.1/
    "${stack[@]}" exec -T frontend wget -q -O /dev/null http://127.0.0.1/api/v1/health
    "${stack[@]}" exec -T core-api node -e \
      "fetch('http://127.0.0.1:3000/health/db',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
    "${stack[@]}" exec -T core-api node -e \
      "fetch('http://127.0.0.1:3000/api/v1/maps/tiles/0/0/0',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))"
    "${stack[@]}" exec -T core-api node - < infra/deploy/smoke-customer-inbox.cjs
    for service in outbox-publisher notification-runner; do
      container=$("${stack[@]}" ps -q "$service")
      [[ "$(docker inspect --format '{{.State.Status}} {{.RestartCount}}' "$container")" == 'running 0' ]]
    done
    docker run --rm --network none "$RELEASE_AI_ETA_IMAGE" python -m pip check
    docker run --rm --network none "$RELEASE_AI_ETA_IMAGE" python -c '
import os
from inference.app import app
from inference.config import configured_artifact_path
from inference.predictor import load_predictor

assert os.geteuid() == 10001
assert "/readyz" in app.openapi()["paths"]
try:
    load_predictor(configured_artifact_path())
except RuntimeError as error:
    assert str(error) == "The configured model artifact is missing or is not a regular file."
else:
    raise AssertionError("Candidate unexpectedly loaded a model without a host mount")
'
    ;;
  publish)
    # The caller grants registry credentials only after the same local images pass smoke.
    manifest_path=${2:?}
    digests=()
    for image in "$RELEASE_CORE_IMAGE" "$RELEASE_FRONTEND_IMAGE" "$RELEASE_AI_ETA_IMAGE"; do
      result=$(docker push "$image")
      digest=$(sed -nE "s/^${revision}: digest: (sha256:[0-9a-f]{64}) size: [0-9]+$/\1/p" <<< "$result")
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
      digests+=("$digest")
    done
    python3 infra/deploy/manifest.py "$revision" "${digests[@]}" > "$manifest_path.tmp"
    mv -- "$manifest_path.tmp" "$manifest_path"
    ;;
  *)
    echo "Usage: release-images.sh build|smoke|publish" >&2
    exit 2
    ;;
esac
