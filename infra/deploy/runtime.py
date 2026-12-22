"""Compare the existing cloud containers with the approved Docker configuration."""

import math
import re
from decimal import Decimal

from manifest import InvalidRelease, require


def without_extensions(mapping):
    return {key: value for key, value in mapping.items() if not key.startswith("x-")}


def effective_project(config):
    effective = without_extensions(config)
    for section in ("services", "networks", "volumes"):
        if section in effective:
            effective[section] = {name: without_extensions(value) for name, value in effective[section].items()}
    return effective


def compare_projects(current, target, apps):
    current = effective_project(current)
    target = effective_project(target)
    require({k: v for k, v in current.items() if k != "services"} ==
            {k: v for k, v in target.items() if k != "services"}, "Release changes project resources.")
    require(set(current["services"]) == set(target["services"]), "Release changes the service set.")
    for name, spec in target["services"].items():
        ignore = {"image", "build", "pull_policy"} if name in apps else set()
        baseline = current["services"][name]
        require({k: v for k, v in spec.items() if k not in ignore} ==
                {k: v for k, v in baseline.items() if k not in ignore},
                f"Release changes {name} runtime configuration.")


def environment(entries):
    values = {}
    for entry in entries or ():
        key, separator, value = entry.partition("=")
        require(key and key not in values, "Unexpected duplicate or empty Docker environment key.")
        if separator:
            values[key] = value
    return values


DURATION = re.compile(r"(\d+(?:\.\d+)?)(ns|µs|us|ms|s|m|h)")
UNITS = {"ns": 1, "µs": 1_000, "us": 1_000, "ms": 1_000_000, "s": 10**9, "m": 60 * 10**9, "h": 3600 * 10**9}


def duration_ns(value):
    parts = DURATION.findall(value)
    require(parts and "".join(number + unit for number, unit in parts) == value, "Unexpected Compose duration.")
    return sum(int(Decimal(number) * UNITS[unit]) for number, unit in parts)


def healthcheck(spec, image):
    expected = dict(image.get("Healthcheck") or {})
    overrides = spec.get("healthcheck", {})
    if overrides.get("disable"):
        expected["Test"] = ["NONE"]
    elif "test" in overrides:
        expected["Test"] = overrides["test"]
    for source, destination in (
        ("interval", "Interval"), ("timeout", "Timeout"), ("start_period", "StartPeriod"),
        ("start_interval", "StartInterval"), ("retries", "Retries"),
    ):
        if source in overrides:
            value = overrides[source]
            expected[destination] = duration_ns(value) if isinstance(value, str) else value
    return normalized_healthcheck(expected)


def normalized_healthcheck(check):
    check = check or {}
    if check.get("Test") == ["NONE"]:
        return {"Test": ["NONE"]}
    return {name: value for name, value in check.items() if value}


def image_runtime(spec, image):
    env = environment(image.get("Env"))
    for key, value in (spec.get("environment") or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    entrypoint = spec.get("entrypoint")
    command = spec.get("command")
    if not command and not entrypoint:
        command = image.get("Cmd")
    return {
        "Env": env,
        "Entrypoint": (image.get("Entrypoint") if entrypoint is None else entrypoint) or [],
        "Cmd": command or [],
        "User": spec.get("user") or image.get("User") or "",
        "WorkingDir": spec.get("working_dir") or image.get("WorkingDir") or "",
        "StopSignal": spec.get("stop_signal") or image.get("StopSignal") or "SIGTERM",
        "Healthcheck": healthcheck(spec, image),
        "ExposedPorts": set(image.get("ExposedPorts") or {}) | set(spec.get("expose", ())) |
                        {f"{port['target']}/{port.get('protocol', 'tcp')}" for port in spec.get("ports", ())},
        "Volumes": set(image.get("Volumes") or {}),
    }


def port_bindings(bindings):
    return {(port, bind["HostIp"], str(bind["HostPort"]))
            for port, values in (bindings or {}).items() for bind in (values or [])}


def resource_int(value):
    # Compose config emits byte counts as decimal strings; Engine emits integers.
    if value is None:
        return 0
    require(type(value) is int or (isinstance(value, str) and re.fullmatch(r"-?[0-9]+", value)),
            "Invalid container resource integer.")
    return int(value)


def nano_cpus(value):
    require(value is None or type(value) in (str, int, float), "Invalid Compose CPU count.")
    try:
        scaled = float(value if value is not None else 0) * 10**9
    except (ValueError, OverflowError):
        raise InvalidRelease("Invalid Compose CPU count.") from None
    require(math.isfinite(scaled) and (scaled == 0 or 1 <= scaled < 2**63), "Invalid Compose CPU count.")
    return int(scaled)


def cpu_affinity(value):
    if value in (None, ""):
        return []
    require(isinstance(value, str) and re.fullmatch(r"[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*", value),
            "Invalid container CPU affinity.")
    ranges = []
    for item in value.split(","):
        first, separator, last = item.partition("-")
        ranges.append((int(first), int(last if separator else first)))
    merged = []
    for first, last in sorted(ranges):
        require(first <= last, "Invalid container CPU affinity range.")
        if merged and first <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(last, merged[-1][1]))
        else:
            merged.append((first, last))
    return merged


def verify_resources(name, spec, host):
    deploy = (spec.get("deploy") or {}).get("resources") or {}
    limits = deploy.get("limits") or {}
    reservations = deploy.get("reservations") or {}
    blkio = spec.get("blkio_config") or {}
    # These controls lack a portable mapping for this Linux Compose project.
    require(not any(value for key, value in limits.items() if key not in {"cpus", "memory", "pids"})
            and not any(value for key, value in reservations.items() if key != "memory")
            and not any(spec.get(key) for key in ("cpu_count", "cpu_percent", "gpus"))
            and not any(value for key, value in blkio.items() if key != "weight"),
            f"Unsupported Compose resource controls for {name}.")
    for field in (
        "CpusetMems", "CpuCount", "CpuPercent", "IOMaximumIOps", "IOMaximumBandwidth", "KernelMemory", "KernelMemoryTCP",
        "BlkioWeightDevice", "BlkioDeviceReadBps", "BlkioDeviceWriteBps", "BlkioDeviceReadIOps", "BlkioDeviceWriteIOps",
    ):
        require(not host.get(field), f"Running {name} has unsupported resource control {field}.")

    memory = resource_int(limits.get("memory")) or resource_int(spec.get("mem_limit"))
    actual_memory = resource_int(host.get("Memory"))
    require(memory >= 0 and actual_memory == memory, f"Running {name} differs in Memory.")

    # Engine defaults total memory + swap to twice a finite memory cap.
    default_swap = 2 * memory if memory else -1
    require((resource_int(host.get("MemorySwap")) or default_swap) ==
            (resource_int(spec.get("memswap_limit")) or default_swap), f"Running {name} differs in MemorySwap.")

    cpus = nano_cpus(limits.get("cpus")) or nano_cpus(spec.get("cpus"))
    require(resource_int(host.get("NanoCpus")) == cpus, f"Running {name} differs in NanoCpus.")
    require(cpu_affinity(host.get("CpusetCpus")) == cpu_affinity(spec.get("cpuset")),
            f"Running {name} differs in CpusetCpus.")

    pids = resource_int(limits.get("pids"))
    require(pids >= -1, "Invalid Compose PID limit.")
    if pids <= 0:
        pids = resource_int(spec.get("pids_limit"))
    reservation = resource_int(reservations.get("memory")) or resource_int(spec.get("mem_reservation"))
    for field, expected, default in (
        ("MemoryReservation", reservation, 0),
        # An explicit quota overrides the one derived from NanoCpus. In that case -1 is not unset.
        ("CpuQuota", resource_int(spec.get("cpu_quota")), 0 if cpus else -1),
        ("CpuPeriod", resource_int(spec.get("cpu_period")), 100_000),
        ("CpuShares", resource_int(spec.get("cpu_shares")), 0),
        ("PidsLimit", pids, -1),
        ("CpuRealtimePeriod", resource_int(spec.get("cpu_rt_period")), 0),
        ("CpuRealtimeRuntime", resource_int(spec.get("cpu_rt_runtime")), 0),
        ("OomScoreAdj", resource_int(spec.get("oom_score_adj")), 0),
        ("BlkioWeight", resource_int(blkio.get("weight")), 0),
        ("ShmSize", resource_int(spec.get("shm_size")), 64 * 1024**2),
    ):
        require((resource_int(host.get(field)) or default) == (expected or default),
                f"Running {name} differs in {field}.")

    # Unlike an unset value (including the Engine's -1 reset sentinel), 0 disables swappiness.
    observed_swappiness = host.get("MemorySwappiness")
    expected_swappiness = spec.get("mem_swappiness")
    if observed_swappiness == -1:
        observed_swappiness = None
    if expected_swappiness == -1:
        expected_swappiness = None
    require((observed_swappiness is None or type(observed_swappiness) is int)
            and observed_swappiness == expected_swappiness, f"Running {name} differs in MemorySwappiness.")
    observed_oom_kill = host.get("OomKillDisable")
    require((observed_oom_kill is None or type(observed_oom_kill) is bool)
            and bool(observed_oom_kill) == spec.get("oom_kill_disable", False),
            f"Running {name} differs in OomKillDisable.")
    require((host.get("DeviceCgroupRules") or []) == (spec.get("device_cgroup_rules") or []),
            f"Running {name} differs in DeviceCgroupRules.")

    limits_by_name = {}
    for key, limit in (spec.get("ulimits") or {}).items():
        if isinstance(limit, dict):
            single = resource_int(limit.get("single"))
            limits_by_name[key] = (resource_int(limit.get("soft")) or single, resource_int(limit.get("hard")) or single)
        else:
            single = resource_int(limit)
            limits_by_name[key] = (single, single)
    observed_limits = host.get("Ulimits") or []
    require(len(observed_limits) == len(limits_by_name)
            and {limit["Name"]: (limit["Soft"], limit["Hard"]) for limit in observed_limits} == limits_by_name,
            f"Running {name} differs in Ulimits.")


def verify_container(name, container, spec, image, project, *, application, active=True):
    actual = container["Config"]
    host = container["HostConfig"]
    expected = image_runtime(spec, image)
    actual_runtime = {
        "Env": environment(actual.get("Env")),
        "Entrypoint": actual.get("Entrypoint") or [],
        "Cmd": actual.get("Cmd") or [],
        "User": actual.get("User") or "",
        "WorkingDir": actual.get("WorkingDir") or "",
        "StopSignal": actual.get("StopSignal") or "SIGTERM",
        "Healthcheck": normalized_healthcheck(actual.get("Healthcheck")),
        "ExposedPorts": set(actual.get("ExposedPorts") or {}),
        "Volumes": set(actual.get("Volumes") or {}),
    }
    if application:
        verify_resources(name, spec, host)
        for field, value in expected.items():
            require(actual_runtime[field] == value, f"Running {name} differs in {field}.")
        require(actual.get("Hostname") == (spec.get("hostname") or container["Id"][:12])
                and (actual.get("Domainname") or "") == spec.get("domainname", ""),
                f"Running {name} hostname differs.")
        stop = spec.get("stop_grace_period")
        stop_timeout = actual.get("StopTimeout")
        require((10 if stop_timeout is None else stop_timeout) * 10**9 == (duration_ns(stop) if stop else 10**10),
                f"Running {name} shutdown grace period differs.")
        for field, key in (("Tty", "tty"), ("OpenStdin", "stdin_open")):
            require(bool(actual.get(field)) == spec.get(key, False), f"Running {name} differs in {field}.")

    declared_mounts = {}
    for mount in spec.get("volumes", ()):
        source = mount["source"]
        if mount["type"] == "volume":
            source = project["volumes"][source]["name"]
        declared_mounts[mount["target"]] = (
            mount["type"], source, not mount.get("read_only", False), mount.get("bind", {}).get("propagation", "rprivate"),
        )
    require(not expected["Volumes"] - declared_mounts.keys(),
            f"Running {name} uses undeclared image volumes.")
    observed_mounts = {}
    for mount in container["Mounts"]:
        mount_type = mount["Type"]
        observed_mounts[mount["Destination"]] = (
            mount_type, mount.get("Name") if mount_type == "volume" else mount["Source"], mount["RW"],
            mount.get("Propagation") or "rprivate",
        )
    require(len(container["Mounts"]) == len(observed_mounts) and observed_mounts == declared_mounts,
            f"Running {name} mounts differ.")

    expected_ports = {(f"{port['target']}/{port.get('protocol', 'tcp')}", port["host_ip"], str(port["published"]))
                      for port in spec.get("ports", ())}
    require(port_bindings(host.get("PortBindings")) == expected_ports
            and (not active or port_bindings(container["NetworkSettings"].get("Ports")) == expected_ports)
            and not host.get("PublishAllPorts"), f"Running {name} port bindings differ.")

    if application:
        restart = host.get("RestartPolicy") or {}
        require((restart.get("Name") or "no") == spec.get("restart", "no")
                and not restart.get("MaximumRetryCount"), f"Running {name} restart policy differs.")
        for field, key, default in (
            ("Init", "init", False), ("Privileged", "privileged", False), ("ReadonlyRootfs", "read_only", False),
            ("CapAdd", "cap_add", []), ("CapDrop", "cap_drop", []), ("SecurityOpt", "security_opt", []),
            ("GroupAdd", "group_add", []), ("Devices", "devices", []), ("DeviceRequests", "device_requests", []),
            ("ExtraHosts", "extra_hosts", []), ("Dns", "dns", []), ("DnsOptions", "dns_opt", []),
            ("DnsSearch", "dns_search", []), ("Sysctls", "sysctls", {}), ("Tmpfs", "tmpfs", {}),
            ("Links", "links", []), ("VolumesFrom", "volumes_from", []),
            ("CgroupParent", "cgroup_parent", ""), ("AutoRemove", "auto_remove", False),
            ("UsernsMode", "userns_mode", ""), ("PidMode", "pid", ""), ("UTSMode", "uts", ""),
        ):
            require((host.get(field) or default) == spec.get(key, default), f"Running {name} differs in {field}.")
        require((host.get("IpcMode") or "private") == spec.get("ipc", "private"),
                f"Running {name} IPC mode differs.")
        logging = host.get("LogConfig") or {}
        expected_logging = spec["logging"]
        require(logging.get("Type") == expected_logging["driver"]
                and (logging.get("Config") or {}) == expected_logging.get("options", {}),
                f"Running {name} logging policy differs.")


def verify_networks(project, runtime_networks):
    for key, spec in project["networks"].items():
        actual = runtime_networks[spec["name"]]
        labels = actual["Labels"] or {}
        require(actual["Driver"] == spec.get("driver", "bridge")
                and actual["Scope"] == "local"
                and actual["Internal"] == spec.get("internal", False)
                and actual["Attachable"] == spec.get("attachable", False)
                and actual.get("EnableIPv6", False) == spec.get("enable_ipv6", False)
                and (actual.get("Options") or {}) == spec.get("driver_opts", {})
                and labels.get("com.docker.compose.project") == project["name"]
                and labels.get("com.docker.compose.network") == key,
                "Running project network policy differs.")
        if "ipam" in spec:
            fields = {"subnet": "Subnet", "gateway": "Gateway", "ip_range": "IPRange"}
            ipam = actual["IPAM"]
            require(ipam["Driver"] == spec["ipam"].get("driver", "default"), "Running project IPAM driver differs.")
            require([{field: item[value] for field, value in fields.items() if value in item}
                     for item in ipam["Config"]] == spec["ipam"].get("config", []),
                    "Running project network addressing differs.")


def verify_volumes(project, runtime_volumes):
    for key, spec in project["volumes"].items():
        actual = runtime_volumes[spec["name"]]
        labels = actual["Labels"] or {}
        require(actual["Driver"] == spec.get("driver", "local") and actual["Scope"] == "local"
                and (actual.get("Options") or {}) == spec.get("driver_opts", {})
                and labels.get("com.docker.compose.project") == project["name"]
                and labels.get("com.docker.compose.volume") == key,
                "Running project volume policy differs.")


def verify_endpoints(name, container, spec, project, runtime_networks, *, active=True):
    endpoints = container["NetworkSettings"]["Networks"]
    names = {project["networks"][key]["name"]: settings or {} for key, settings in spec["networks"].items()}
    require(set(endpoints) == set(names), f"Running {name} network membership differs.")
    require(container["HostConfig"].get("NetworkMode") in names, f"Running {name} network mode differs.")
    for net, endpoint in endpoints.items():
        expected = names[net]
        aliases = {container["Name"].lstrip("/"), name, *expected.get("aliases", [])}
        require((not active or endpoint["NetworkID"] == runtime_networks[net]["Id"])
                and (not active or set(endpoint.get("Aliases") or []) == aliases)
                and (endpoint.get("GwPriority") or 0) == expected.get("gw_priority", 0)
                and ("ipv4_address" not in expected or
                     (endpoint["IPAddress"] if active else (endpoint.get("IPAMConfig") or {}).get("IPv4Address"))
                     == expected["ipv4_address"])
                and ("ipv6_address" not in expected or
                     (endpoint["GlobalIPv6Address"] if active else (endpoint.get("IPAMConfig") or {}).get("IPv6Address"))
                     == expected["ipv6_address"]),
                f"Running {name} network endpoint differs.")
