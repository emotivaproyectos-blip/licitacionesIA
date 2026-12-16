"""Verify scoped cache clearing in memory and shared Redis with the original FastAPI contract."""

import argparse
from contextlib import ExitStack
from pathlib import Path
from secrets import token_urlsafe
import sys
from unittest.mock import patch
from urllib.parse import urlsplit, urlunsplit

import httpx
from redis import Redis

from check_secop_sync import FEEDS, FORBIDDEN, REVISION_KEYS, fixture_revision
from compare import HERE, free_port, origin, server, service
from serve import CACHE_CLEAR_PATH, CACHE_HEALTH_PATH, SOURCE_PATH


FRAMEWORK_PREFIX = "pilot[*]_cache:"
TENDERS = "tenders_list"
LIVE = "secop_live"


def clear(client, port, headers, params=None, *, count):
    response = client.post(origin(port) + CACHE_CLEAR_PATH, headers=headers, params=params)
    assert response.status_code == 200 and response.json() == {"status": "ok", "cleared_keys": count}, response.text


def feeds(client, port):
    responses = [client.get(origin(port) + path) for path in FEEDS]
    for response in responses:
        response.raise_for_status()
    return tuple(response.json() for response in responses)


def has_revision(rows, revision):
    return len(rows) == 2 and all(row["title"].endswith(revision) for row in rows)


def check_rejected(client, rust, legacy, headers, token):
    cases = ((None, None, 403), (None, {"Authorization": f"Basic {token}"}, 403),
             ({"prefix": "ratelimit"}, {"Authorization": f"Bearer {'x' * len(token)}"}, 403),
             ({"prefix": "ratelimit"}, headers, 422), ({"prefix": ""}, headers, 422))
    for params, authorization, status in cases:
        old, new = (client.post(origin(port) + CACHE_CLEAR_PATH, params=params, headers=authorization)
                    for port in (legacy, rust))
        assert new.status_code == old.status_code == status, (new.text, old.text)
        assert new.json() == old.json(), (new.json(), old.json())
        if status == 403:
            assert new.json() == FORBIDDEN and "www-authenticate" not in new.headers

    web_origin = "http://localhost:3000"
    response = client.options(origin(rust) + CACHE_CLEAR_PATH, headers={
        "Origin": web_origin, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
    })
    assert response.status_code == 200 and response.headers["access-control-allow-origin"] == web_origin
    assert "POST" in response.headers["access-control-allow-methods"]
    assert "authorization" in response.headers["access-control-allow-headers"]


def local_slots(client, port):
    response = client.get(origin(port) + CACHE_HEALTH_PATH)
    response.raise_for_status()
    return response.json()["active_keys"]


def check_local(client, binary, source_port, headers, token):
    rust, legacy = free_port(), free_port()
    with (
        service("Laravel Rust", binary, rust, source_port, True, operator_token=token, probe="/"),
        service("FastAPI", binary, legacy, source_port, True, operator_token=token, probe="/"),
    ):
        initial = feeds(client, rust)
        assert feeds(client, legacy) == initial and local_slots(client, rust) == 3
        revision = fixture_revision(client, source_port)
        check_rejected(client, rust, legacy, headers, token)
        assert feeds(client, rust) == initial and local_slots(client, rust) == 3

        for port in (rust, legacy):
            clear(client, port, headers, [("prefix", LIVE), ("prefix", TENDERS)], count=1)
            assert local_slots(client, port) == 2
            clear(client, port, headers, {"prefix": TENDERS}, count=0)
            tenders, live = feeds(client, port)
            assert has_revision(tenders, revision) and live == initial[1]

        revision = fixture_revision(client, source_port)
        for port in (rust, legacy):
            clear(client, port, headers, count=2)
            assert local_slots(client, port) == 1
            assert all(has_revision(rows, revision) for rows in feeds(client, port))

    offline_port = free_port()
    offline_url = f"redis://127.0.0.1:{free_port()}/0"
    with service("Laravel Rust", binary, offline_port, source_port, True, redis_url=offline_url,
                 operator_token=token, probe="/"):
        clear(client, offline_port, headers, {"prefix": LIVE}, count=0)
    print("Local cache: FastAPI error/count parity, scope and snapshot verified; HTTP 200 when Redis is unavailable",
          flush=True)


def check_shared(client, binary, source_port, redis_url, raw, framework, headers, token):
    assert raw.dbsize() == framework.dbsize() == 0, "Use empty Redis test databases"
    first, second, legacy = (free_port() for _ in range(3))
    ports = (first, second, legacy)
    with patch.dict("os.environ", {"CACHE_PREFIX": FRAMEWORK_PREFIX}), ExitStack() as stack:
        for name, port in zip(("Laravel Rust", "Laravel Rust", "FastAPI"), ports, strict=True):
            stack.enter_context(service(name, binary, port, source_port, True, redis_url=redis_url,
                                        operator_token=token, probe="/"))
        initial = feeds(client, first)
        assert all(feeds(client, port) == initial for port in ports[1:])
        snapshots = {key: raw.get(key) for key in ("secop:rust_snapshot", "secop:latest_snapshot")}
        assert all(snapshots.values())
        preserved = {
            "ratelimit:clear-test": "keep",
            "tenders_list_unrelated": "keep",
            "pilotx_cache:tenders_list:marker": "keep",
        }
        for key, value in preserved.items():
            raw.set(key, value, ex=60)
            framework.set(key, value, ex=60)
        assert framework.set(FRAMEWORK_PREFIX + "tenders_list:retired-fixture", "remove", ex=60)

        revision = fixture_revision(client, source_port)
        before = raw.mget(REVISION_KEYS)
        clear(client, first, headers, {"prefix": TENDERS}, count=3)
        after = raw.mget(REVISION_KEYS)
        assert after[0] and after[0] != before[0] and after[1] == before[1]
        assert not any(raw.scan_iter(match="tenders_list:*"))
        assert not any(key.startswith((FRAMEWORK_PREFIX + "tenders_list:").encode()) for key in framework.scan_iter())
        assert any(raw.scan_iter(match="secop_live:*"))
        assert any(key.startswith((FRAMEWORK_PREFIX + "secop_live:").encode()) for key in framework.scan_iter())
        assert local_slots(client, first) == 2 and local_slots(client, second) == 2
        assert all(raw.get(key) == value for key, value in snapshots.items())
        assert all(db.get(key) == value.encode() for db in (raw, framework) for key, value in preserved.items())
        for port in ports:
            tenders, live = feeds(client, port)
            assert has_revision(tenders, revision) and live == initial[1]

        revision = fixture_revision(client, source_port)
        clear(client, second, headers, count=4)
        assert all(has_revision(rows, revision) for port in ports for rows in feeds(client, port))
    print("Shared Redis: Rust and FastAPI keys removed by scope, three instances refreshed, snapshots and other keys kept",
          flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("redis_url", help="URL of a dedicated Redis test instance")
    parser.add_argument("--split-cache-db", type=int, help="Also exercise Laravel's separate Redis cache DB configuration")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    token = token_urlsafe(32)
    headers = {"Authorization": f"Bearer {token}"}
    with ExitStack() as processes:
        source_url = args.redis_url
        if args.split_cache_db is not None:
            source_url = urlunsplit(urlsplit(source_url)._replace(path=""))
            processes.enter_context(patch.dict("os.environ", {"REDIS_DB": "0", "REDIS_CACHE_DB": str(args.split_cache_db)}))
        processes.enter_context(server(source, source_port, SOURCE_PATH))
        raw = processes.enter_context(Redis.from_url(source_url, socket_timeout=5))
        framework = raw if args.split_cache_db is None else processes.enter_context(
            Redis.from_url(source_url, db=args.split_cache_db, socket_timeout=5))
        client = processes.enter_context(httpx.Client(trust_env=False, timeout=8))
        assert raw.ping() and framework.ping()
        if args.split_cache_db is None:
            check_local(client, binary, source_port, headers, token)
        check_shared(client, binary, source_port, source_url, raw, framework, headers, token)


if __name__ == "__main__":
    main()
