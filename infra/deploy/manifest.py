"""Release manifest shared by the publisher and the VM controller."""

import json
import re
import runpy
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "https://github.com/ngobason/logistics-delivery-platform"
REPOS = {
    name: f"ghcr.io/ngobason/logistics-delivery-platform-{name}"
    for name in ("core", "frontend", "ai-eta")
}
SHA = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"
identity = runpy.run_path(str(ROOT / "apps/ai-eta/inference/config.py"))
MODEL = {
    "version": identity["MODEL_VERSION"],
    "sha256": identity["ARTIFACT_SHA256"],
    "size_bytes": identity["ARTIFACT_SIZE_BYTES"],
}


class InvalidRelease(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise InvalidRelease(message)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Duplicate JSON key.")
        result[key] = value
    return result


def read_json(path, limit=16384):
    with path.open("rb") as source:
        data = source.read(limit + 1)
    return parse_json(data, limit)


def parse_json(data, limit=16384):
    require(len(data) <= limit, "JSON file exceeds size limit.")
    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique_keys)
    except (ValueError, RecursionError) as error:
        raise InvalidRelease("Invalid JSON file.") from error


def keys(value, expected):
    return isinstance(value, dict) and value.keys() == set(expected)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def validate(value, revision):
    require(matches(SHA, revision), "Expected a full lowercase source commit SHA.")
    require(keys(value, ("schema", "source_revision", "images", "model")), "Invalid manifest fields.")
    require(type(value["schema"]) is int and value["schema"] == 1, "Unsupported manifest schema.")
    require(value["source_revision"] == revision, "Manifest revision does not match the release directory.")
    images = value["images"]
    require(keys(images, REPOS), "Expected exactly three application images.")
    for name, repo in REPOS.items():
        require(matches(rf"{re.escape(repo)}@{DIGEST}", images[name]), f"Invalid {name} image reference.")
    model = value["model"]
    require(model == MODEL and type(model["size_bytes"]) is int, "Frozen model identity differs.")
    return value


def generate(revision, digests):
    require(len(digests) == len(REPOS), "Expected three image digests.")
    return validate({
        "schema": 1,
        "source_revision": revision,
        "images": {name: f"{repo}@{digest}" for (name, repo), digest in zip(REPOS.items(), digests)},
        "model": MODEL,
    }, revision)


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 5, "Usage: manifest.py REVISION CORE_DIGEST FRONTEND_DIGEST AI_DIGEST")
        print(json.dumps(generate(sys.argv[1], sys.argv[2:]), indent=2))
    except InvalidRelease as error:
        sys.exit(str(error))
