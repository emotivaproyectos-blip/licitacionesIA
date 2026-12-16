"""Verify circuit telemetry and authorized reset against an isolated SECOP source."""

import argparse
from contextlib import ExitStack
from pathlib import Path
import re
from secrets import token_urlsafe
import sys

import httpx

from check_secop_sync import FORBIDDEN
from compare import HERE, free_port, origin, server, service
from serve import CIRCUIT_HEALTH_PATH, CIRCUIT_RESET_PATH, LIVE_PATH, SOURCE_AVAILABILITY_PATH, SOURCE_PATH


def telemetry(client, port):
    response = client.get(origin(port) + CIRCUIT_HEALTH_PATH)
    response.raise_for_status()
    return response.json()


def live_rows(client, port, *, fallback):
    response = client.get(origin(port) + LIVE_PATH, params={"platform": "SECOP_I", "limit": 3})
    response.raise_for_status()
    rows = response.json()
    assert len(rows) == 2 and all(row["requires_secop_verification"] == fallback for row in rows), rows
    return rows


def set_available(client, port, available):
    response = client.put(f"{origin(port)}{SOURCE_AVAILABILITY_PATH}/{str(available).lower()}")
    response.raise_for_status()
    assert response.json() == {"available": available}


def verify_failure(stats, failures):
    opened = failures == 3
    assert stats["state"] == ("OPEN" if opened else "CLOSED"), stats
    assert stats["is_operational"] is (not opened)
    assert stats["failure_count"] == failures
    assert stats["tripped_count"] == int(opened)
    assert stats["mode"] == ("High Availability Fallback" if opened else "Live Government API")
    assert isinstance(stats["last_failure_seconds_ago"], (int, float)) and stats["last_failure_seconds_ago"] >= 0
    if opened:
        assert 0 < stats["seconds_until_probe"] <= stats["recovery_timeout_seconds"] == 45.0
    else:
        assert stats["seconds_until_probe"] == 0


def check_endpoints(client, binary, source_port):
    rust_port, legacy_port, replica_port = (free_port() for _ in range(3))
    token = token_urlsafe(32)
    headers = {"Authorization": f"bEaReR  {token}"}
    with ExitStack() as services:
        for name, port in (("Laravel Rust", rust_port), ("FastAPI", legacy_port), ("Laravel Rust", replica_port)):
            services.enter_context(service(name, binary, port, source_port, False, operator_token=token, probe="/"))
        web_origin = "http://localhost:5173"
        health = client.get(origin(rust_port) + CIRCUIT_HEALTH_PATH, headers={"Origin": web_origin})
        health.raise_for_status()
        initial = health.json()
        assert initial == telemetry(client, legacy_port) and initial["state"] == "CLOSED", initial
        assert health.headers["access-control-allow-origin"] == web_origin
        assert re.fullmatch(r"\d+\.\d{2}ms", health.headers["x-response-time"])

        live = live_rows(client, rust_port, fallback=False)
        set_available(client, source_port, False)
        for failures in range(1, 4):
            live_rows(client, rust_port, fallback=True)
            verify_failure(telemetry(client, rust_port), failures)

        set_available(client, source_port, True)
        live_rows(client, rust_port, fallback=True)
        for invalid in (None, {"Authorization": f"Basic {token}"}, {"Authorization": f"Bearer {'x' * len(token)}"}):
            old, new = (client.post(origin(port) + CIRCUIT_RESET_PATH, headers=invalid)
                        for port in (legacy_port, rust_port))
            assert old.status_code == new.status_code == 403 and old.json() == new.json() == FORBIDDEN
            assert "www-authenticate" not in new.headers
            verify_failure(telemetry(client, rust_port), 3)
        assert telemetry(client, replica_port) == initial

        preflight = client.options(origin(rust_port) + CIRCUIT_RESET_PATH, headers={
            "Origin": web_origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization",
        })
        assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web_origin
        assert "authorization" in preflight.headers["access-control-allow-headers"]

        old, new = (client.post(origin(port) + CIRCUIT_RESET_PATH, headers=headers) for port in (legacy_port, rust_port))
        assert new.status_code == old.status_code == 200 and new.json() == old.json()
        assert re.fullmatch(r"\d+\.\d{2}ms", new.headers["x-response-time"])
        assert telemetry(client, rust_port) == {**initial, "tripped_count": 1}
        assert live_rows(client, rust_port, fallback=False) == live
        assert telemetry(client, replica_port) == initial

    print("Circuit telemetry and reset match FastAPI; three failures open the circuit, unauthorized resets leave it open, "
          "and an authorized reset resumes live SECOP requests in the receiving process", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    with server(source, source_port, SOURCE_PATH), httpx.Client(trust_env=False, timeout=8) as client:
        check_endpoints(client, binary, source_port)


if __name__ == "__main__":
    main()
