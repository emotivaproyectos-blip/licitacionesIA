"""Check the legacy health responses with process-local and shared Redis caches."""

import argparse
from contextlib import ExitStack
from pathlib import Path
import re
import sys

import httpx
from redis import Redis

from compare import HERE, PATH, free_port, origin, server, service
from serve import CACHE_HEALTH_PATH, SOURCE_PATH, SOURCE_REVISION_PATH


FEED = PATH + "?platform=SECOP_II&q=capacitaci%C3%B3n&limit=7"
WEB_ORIGIN = "http://localhost:5173"


def get(client, port, path, **kwargs):
    response = client.get(origin(port) + path, **kwargs)
    response.raise_for_status()
    return response


def expect_health(client, port, *, connected, slots=0, hits=0, misses=0):
    response = get(client, port, CACHE_HEALTH_PATH)
    assert re.fullmatch(r"\d+\.\d{2}ms", response.headers["x-response-time"])
    stats = response.json()
    assert stats == {
        "type": "in_memory_l1", "active_keys": slots, "total_slots": slots, "max_items": 2000,
        "hits": hits, "misses": misses, "hit_ratio": round(hits / (hits + misses), 3) if hits + misses else 0.0,
        "redis_connected": connected,
    }, stats
    return stats


def check_root(client, port, legacy_port):
    response = get(client, port, "/", headers={"Origin": WEB_ORIGIN})
    assert response.json() == get(client, legacy_port, "/").json()
    assert re.fullmatch(r"\d+\.\d{2}ms", response.headers["x-response-time"])
    assert response.headers["access-control-allow-origin"] == WEB_ORIGIN
    health = get(client, port, CACHE_HEALTH_PATH, headers={"Origin": WEB_ORIGIN})
    assert health.headers["access-control-allow-origin"] == WEB_ORIGIN


def check_local(client, binary, source_port):
    rust_port, legacy_port = free_port(), free_port()
    with (
        service("Laravel Rust", binary, rust_port, source_port, True, probe="/"),
        service("FastAPI", binary, legacy_port, source_port, True, probe="/"),
    ):
        check_root(client, rust_port, legacy_port)
        assert expect_health(client, rust_port, connected=False) == get(client, legacy_port, CACHE_HEALTH_PATH).json()
        first = get(client, rust_port, FEED).json()
        assert len(first) == 7 and first == get(client, legacy_port, FEED).json()
        cold = expect_health(client, rust_port, connected=False, slots=2, misses=1)
        assert cold == get(client, legacy_port, CACHE_HEALTH_PATH).json()
        assert first == get(client, rust_port, FEED).json() == get(client, legacy_port, FEED).json()
        warm = expect_health(client, rust_port, connected=False, slots=2, hits=1, misses=1)
        assert warm == get(client, legacy_port, CACHE_HEALTH_PATH).json()
        assert expect_health(client, rust_port, connected=False, slots=2, hits=1, misses=1) == warm
    print("Local cache: exact FastAPI root and telemetry, one feed miss and one hit, two local entries", flush=True)


def check_shared(client, binary, source_port, redis_url):
    first_port, second_port, legacy_port = (free_port() for _ in range(3))
    with ExitStack() as stack:
        for name, port in (("Laravel Rust", first_port), ("Laravel Rust", second_port), ("FastAPI", legacy_port)):
            stack.enter_context(service(name, binary, port, source_port, True, redis_url=redis_url, probe="/"))
        check_root(client, first_port, legacy_port)
        expected = get(client, legacy_port, CACHE_HEALTH_PATH).json()
        assert expect_health(client, first_port, connected=True) == expected
        assert expect_health(client, second_port, connected=True) == expected

        first = get(client, first_port, FEED).json()
        assert len(first) == 7
        expect_health(client, first_port, connected=True, slots=2, misses=1)
        expect_health(client, second_port, connected=True)

        revision = client.post(origin(source_port) + SOURCE_REVISION_PATH)
        revision.raise_for_status()
        assert get(client, second_port, FEED).json() == first
        expect_health(client, second_port, connected=True, slots=1, misses=1)
        assert get(client, second_port, FEED).json() == first
        expect_health(client, second_port, connected=True, slots=1, hits=1, misses=1)
        expect_health(client, first_port, connected=True, slots=2, misses=1)
    print("Shared Redis: replica B read through Redis and recorded its own L1 miss, then its own hit", flush=True)


def check_unavailable(client, binary, source_port):
    port = free_port()
    redis_url = f"redis://health-test:fixture-password@127.0.0.1:{free_port()}/0"
    with service("Laravel Rust", binary, port, source_port, True, redis_url=redis_url, probe="/"):
        expect_health(client, port, connected=False)
    print("Unavailable Redis: health returned HTTP 200 with redis_connected=false and no connection details", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("redis_url", help="URL of a dedicated Redis test database")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    with (
        server(source, source_port, SOURCE_PATH),
        Redis.from_url(args.redis_url, socket_timeout=5) as database,
        httpx.Client(trust_env=False, timeout=8) as client,
    ):
        assert database.ping() and database.dbsize() == 0, "Use a dedicated empty Redis test database"
        check_local(client, binary, source_port)
        check_shared(client, binary, source_port, args.redis_url)
        check_unavailable(client, binary, source_port)


if __name__ == "__main__":
    main()
