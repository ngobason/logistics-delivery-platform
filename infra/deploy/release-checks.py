"""Validate the four cloud Compose combinations with synthetic values only."""

import json
import os
import subprocess

from deploy import RELEASE_FILES, PROJECT, check_rendered, compose_files, release_env
from manifest import REPOS, InvalidRelease, require

FIXTURE = {
    "COMPOSE_DISABLE_ENV_FILE": "1",
    "CLOUD_CORE_IMAGE_TAG": "validation-only",
    "POSTGRES_USER": "release_test", "POSTGRES_PASSWORD": "fixture_only", "POSTGRES_DB": "release_test",
    "RABBITMQ_USER": "release_test", "RABBITMQ_PASSWORD": "fixture_only", "RABBITMQ_VHOST": "/",
    "MAPS_PROVIDER": "disabled", "AZURE_MAPS_SUBSCRIPTION_KEY": "",
    "AZURE_MAPS_TILE_MONTHLY_LIMIT": "60000", "AZURE_MAPS_ROUTE_MONTHLY_LIMIT": "800",
    "AZURE_MAPS_TILE_PER_MINUTE": "120",
    "JWT_SECRET": "release-check-only-synthetic-credential",
    "NOTIFICATION_STORE_HMAC_KEY_B64": "CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws=",
    "NOTIFICATION_HANDOFF_HMAC_KEY_B64": "DAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAw=",
    "AI_ETA_MODEL_HOST_PATH": "/tmp/release-validation-only/hgb-b-mae.joblib",
    "CLOUD_HTTPS_SUBNET": "172.30.50.0/24", "CLOUD_HTTPS_GATEWAY": "172.30.50.1",
    "CLOUD_HTTPS_CORE_IP": "172.30.50.2", "CLOUD_HTTPS_GATEWAY_VERIFIED": "1",
}


def check_matrix(env):
    for mode in ("rule", "shadow"):
        images = {name: f"{repo}@sha256:{str(index) * 64}" for index, (name, repo) in enumerate(REPOS.items(), 1)
                  if name != "ai-eta" or mode == "shadow"}
        for https in (False, True):
            args = ["docker", "compose", "-p", PROJECT]
            for path in compose_files(mode, https):
                args.extend(["-f", path])
            source = subprocess.run([*args, "config", "--format", "json"], env=env,
                                    text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            require(source.returncode == 0, "Cloud source Compose validation failed.")
            frontend = json.loads(source.stdout)["services"]["frontend"]
            require(frontend["build"]["args"]["VITE_EXTERNAL_PROVIDERS"] == "azure",
                    "Cloud source build must select Azure Maps.")
            for path in (RELEASE_FILES if mode == "shadow" else RELEASE_FILES[:1]):
                args.extend(["-f", path])
            result = subprocess.run([*args, "config", "--format", "json"], env=env | release_env(images),
                                    text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            require(result.returncode == 0, f"Compose validation failed for {mode}, HTTPS={https}.")
            config = json.loads(result.stdout)
            check_rendered(config, mode, https, images)
            require(config["services"]["core-api"]["environment"]["MAPS_PROVIDER"] == env["MAPS_PROVIDER"],
                    "Cloud Maps runtime mode differs.")
            require("VITE_EXTERNAL_PROVIDERS" not in config["services"]["frontend"].get("environment", {}),
                    "Cloud provider mode must be a build input.")
            if https:
                api = config["services"]["core-api"]
                require(api["networks"]["https-edge"]["ipv4_address"] == FIXTURE["CLOUD_HTTPS_CORE_IP"]
                        and api["environment"]["CLOUD_HTTPS_GATEWAY"] == FIXTURE["CLOUD_HTTPS_GATEWAY"]
                        and api["environment"]["LOGIN_TRUSTED_PROXY_IP"] == ""
                        and api["networks"]["default"]["gw_priority"] == 1,
                        "Restricted HTTPS bridge configuration differs.")
            print(f"Cloud Compose passed for {mode}, HTTPS={https}, Maps={env['MAPS_PROVIDER']}.")


def main():
    env = {name: os.environ[name] for name in ("PATH", "SystemRoot", "USERPROFILE", "HOME", "DOCKER_CONFIG")
           if name in os.environ} | FIXTURE
    check_matrix(env)
    check_matrix(env | {"MAPS_PROVIDER": "azure", "AZURE_MAPS_SUBSCRIPTION_KEY": "maps-fixture-only"})


if __name__ == "__main__":
    try:
        main()
    except InvalidRelease as error:
        raise SystemExit(str(error)) from None
