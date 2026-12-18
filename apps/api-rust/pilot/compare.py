"""Verify and benchmark Laravel Rust over local HTTP."""

import argparse
import base64
from contextlib import ExitStack, contextmanager
from importlib.metadata import version
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import sys
import tempfile
import time

import httpx
import psutil

HERE = Path(__file__).resolve().parent
PATH = "/api/v1/tenders"
LIVE_PATH = "/api/v1/secop/live"
MINIMA_PATH = "/api/v1/secop/minima-cuantia"
SOURCE = "/health"
HOST = "127.0.0.1"
CASES = [
    PATH,
    f"{PATH}?platform=SECOP_I&limit=20",
    f"{PATH}?platform=SECOP_II&limit=25&min_budget=31500000",
    f"{PATH}?q=mantenimiento&department=Antioquia&limit=15",
    f"{PATH}?modality=minima_cuantia&limit=20",
]
VALIDATION_CASES = CASES + [
    f"{PATH}?q=resultado-inexistente", f"{PATH}?limit=-2", f"{PATH}?limit=2.0",
    f"{PATH}?status=active&limit=4&limit=12&min_budget=0",
    LIVE_PATH,
    f"{LIVE_PATH}?platform=SECOP_I&limit=6",
    f"{LIVE_PATH}?platform=SECOP_II&limit=8",
    f"{LIVE_PATH}?q=mantenimiento&department=Antioquia&limit=6",
    f"{LIVE_PATH}?platform=SECOP_I&min_budget=999999999&modality=minima_cuantia&limit=2&limit=3",
    f"{LIVE_PATH}?q=resultado-inexistente&limit=2",
    MINIMA_PATH,
    f"{MINIMA_PATH}?limit=4",
    f"{MINIMA_PATH}?department=Bogot%C3%A1%20D.C.&limit=6",
    f"{MINIMA_PATH}?q=capacitaci%C3%B3n&limit=6",
    f"{MINIMA_PATH}?department=%20Bogot%C3%A1%20D.C.%20&q=mantenimiento&limit=3",
    f"{MINIMA_PATH}?platform=SECOP_I&modality=licitacion&limit=2&limit=4.0",
    f"{MINIMA_PATH}?limit=0", f"{MINIMA_PATH}?limit=-1",
    f"{MINIMA_PATH}?q=resultado-inexistente&limit=2",
]
INVALID_CASES = [
    f"{PATH}?limit=invalido", f"{PATH}?min_budget=invalido", f"{LIVE_PATH}?limit=invalido",
    f"{MINIMA_PATH}?limit=invalido", f"{MINIMA_PATH}?limit=",
]


def free_port():
    with socket.socket() as listener:
        listener.bind((HOST, 0))
        return listener.getsockname()[1]


def origin(port):
    return f"http://{HOST}:{port}"


@contextmanager
def server(command, port, probe, *, working_dir=HERE.parent, **settings):
    env = dict(os.environ, PYTHON_DOTENV_DISABLED="1", **settings)
    env = {key: value for key, value in env.items() if value is not None}
    with tempfile.TemporaryFile(mode="w+t", encoding="utf-8") as log:
        process = subprocess.Popen(command, env=env, cwd=working_dir, stdout=log, stderr=log)
        try:
            with httpx.Client(trust_env=False, timeout=1) as client:
                deadline = time.monotonic() + 180
                last_probe = "process has not answered"
                while time.monotonic() < deadline and process.poll() is None:
                    try:
                        response = client.get(origin(port) + probe)
                        if response.status_code == 200:
                            break
                        last_probe = f"HTTP {response.status_code}: {response.text[:500]}"
                    except httpx.TransportError as error:
                        last_probe = str(error)
                    time.sleep(0.15)
                else:
                    log.seek(0)
                    raise RuntimeError(f"{command[0]} on port {port}, exit {process.poll()}: {last_probe}\n{log.read()}")
            launcher = psutil.Process(process.pid)
            children = launcher.children()
            # A Windows virtualenv can spawn the actual Python server from a redirector.
            yield children[0] if os.name == "nt" and command[0] == sys.executable and len(children) == 1 else launcher
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def service(name, binary, port, source_port, cached, *, redis_url="", trusted_proxies=HOST, redis_dotenv=None,
            operator_token="", probe=None):
    if name == "FastAPI":
        command = [sys.executable, str(HERE / "serve.py"), "baseline", "--port", str(port),
                   "--source-port", str(source_port)]
        if not cached:
            command.append("--no-cache")
        if redis_url:
            command.append("--shared-redis")
        return server(command, port, probe or PATH, REDIS_URL=redis_url, FORWARDED_ALLOW_IPS=trusted_proxies,
                      LICITIA_ADMIN_TOKEN=operator_token)
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    cache_store = ("redis" if redis_url else "memory") if cached else "discard"
    if redis_dotenv is not None:
        (redis_dotenv / ".env").write_text(f"REDIS_URL={json.dumps(redis_url)}\n", encoding="utf-8")
    return server([str(binary)], port, probe or f"{PATH}?limit=0", working_dir=redis_dotenv or HERE.parent,
                  SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port),
                  APP_KEY=app_key, LICITIA_SECOP_SODA_ORIGIN=origin(source_port),
                  CACHE_STORE=cache_store, REDIS_URL=None if redis_dotenv is not None else redis_url,
                  FORWARDED_ALLOW_IPS=trusted_proxies, LICITIA_ADMIN_TOKEN=operator_token,
                  TOKIO_WORKER_THREADS="1", LOG_LEVEL="error")


def validate(implementations, binary, source_port):
    snapshots = []
    paths = VALIDATION_CASES + INVALID_CASES
    expected = [200] * len(VALIDATION_CASES) + [422] * len(INVALID_CASES)
    for name in implementations:
        port = free_port()
        with service(name, binary, port, source_port, True), httpx.Client(trust_env=False) as client:
            responses = [client.get(origin(port) + path) for path in paths]
            statuses = [response.status_code for response in responses]
            if statuses != expected:
                raise AssertionError(f"{name}: unexpected statuses {statuses}")
            snapshots.append([response.json() for response in responses])
    for path, body in zip(paths, snapshots[-1], strict=True):
        if path in INVALID_CASES:
            assert isinstance(body.get("detail"), list) and body["detail"], (path, body)
        else:
            assert isinstance(body, list), (path, body)
            assert all({"id", "secop_id", "source_platform", "closing_date"} <= row.keys() for row in body), path

    if len(snapshots) == 2:
        for path, left, right in zip(paths, *snapshots, strict=True):
            if left != right:
                if isinstance(left, list) and isinstance(right, list):
                    if len(left) != len(right):
                        raise AssertionError(f"{path}: FastAPI returned {len(left)} rows, Rust returned {len(right)}")
                    for index, (fastapi, rust) in enumerate(zip(left, right, strict=True)):
                        if fastapi != rust:
                            changed = {key: (fastapi.get(key), rust.get(key)) for key in fastapi.keys() | rust.keys()
                                       if fastapi.get(key) != rust.get(key) or (key in fastapi) != (key in rust)}
                            raise AssertionError(f"{path}, row {index}, FastAPI and Rust values: {changed!r}")
                raise AssertionError(f"Response mismatch for {path}\nFastAPI: {left!r}\nLaravel Rust: {right!r}")
    return [{"path": path, "items": len(body) if isinstance(body, list) else None}
            for path, body in zip(paths, snapshots[0], strict=True)]


def measure(port, process, source_process, concurrency, seconds):
    def cpu_seconds(process):
        sample = process.cpu_times()
        return sample.user + sample.system

    command = ["node", str(HERE / "load.mjs"), origin(port), json.dumps(CASES), str(concurrency), str(seconds)]
    peak_rss = process.memory_info().rss
    start_cpu = cpu_seconds(process)
    start_source_cpu = cpu_seconds(source_process)
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as load:
        while load.poll() is None:
            peak_rss = max(peak_rss, process.memory_info().rss)
            time.sleep(0.15)
        output = load.communicate()[0]
        if load.returncode:
            raise RuntimeError(f"The load generator exited with status {load.returncode}")
    result = json.loads(output)
    result["server_cpu_cores"] = (cpu_seconds(process) - start_cpu) / result["seconds"]
    result["source_cpu_cores"] = (cpu_seconds(source_process) - start_source_cpu) / result["seconds"]
    result["peak_rss_mib"] = max(peak_rss, process.memory_info().rss) / 1024**2
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Cargo release binary")
    parser.add_argument("--seconds", type=int, default=5)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--compare-legacy", action="store_true", help="Include FastAPI from LICITIA_LEGACY_API_ROOT")
    args = parser.parse_args()
    if args.seconds < 1 or args.rounds < 1:
        parser.error("seconds and rounds must be positive")
    binary = args.binary.resolve(strict=True)
    names = ["FastAPI", "Laravel Rust"] if args.compare_legacy else ["Laravel Rust"]
    source_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    report = {
        "platform": platform.platform(), "logical_cores": psutil.cpu_count(),
        "python": platform.python_version(), "uvicorn": version("uvicorn"),
        "seconds_per_round": args.seconds, "measurements": [],
    }
    if args.compare_legacy:
        report["fastapi"] = version("fastapi")
    with server(source, source_port, SOURCE) as source_process:
        report["verified_cases"] = validate(names, binary, source_port)
        print(f"{len(report['verified_cases'])} HTTP contracts verified", flush=True)
        if not args.verify_only:
            for cached in (True, False):
                with ExitStack() as stack:
                    instances = {}
                    for name in names:
                        port = free_port()
                        process = stack.enter_context(service(name, binary, port, source_port, cached))
                        instances[name] = port, process
                    for concurrency in (1, 32):
                        for round_number in range(1, args.rounds + 1):
                            for name in names if round_number % 2 else reversed(names):
                                port, process = instances[name]
                                measure(port, process, source_process, concurrency, 1)
                                result = measure(port, process, source_process, concurrency, args.seconds)
                                result.update(implementation=name, cached=cached, concurrency=concurrency, round=round_number)
                                report["measurements"].append(result)
                                print(json.dumps(result), flush=True)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
