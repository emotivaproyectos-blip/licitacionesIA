"""Check the operator contract and SECOP cache invalidation against a local SODA fixture."""

import argparse
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path
from secrets import token_urlsafe
import sys

import httpx
from redis import Redis

from compare import HERE, free_port, origin, server, service
from serve import LIVE_PATH, PATH, SOURCE_PATH, SOURCE_REVISION_PATH, SYNC_PATH


FEEDS = (PATH + "?platform=SECOP_I&limit=3", LIVE_PATH + "?platform=SECOP_II&limit=4")
REVISION_KEYS = ("secop:cache-revision:tenders_list", "secop:cache-revision:secop_live")
FORBIDDEN = {"detail": "Operación de mantenimiento reservada."}


def feed_titles(client, ports):
    titles = []
    for port in ports:
        for path in FEEDS:
            response = client.get(origin(port) + path)
            response.raise_for_status()
            rows = response.json()
            assert len(rows) == 2 and not any(row["requires_secop_verification"] for row in rows), rows
            titles.extend(row["title"] for row in rows)
    return titles


def fixture_revision(client, port):
    response = client.post(origin(port) + SOURCE_REVISION_PATH)
    response.raise_for_status()
    return f"[revision {response.json()}]"


def sync(client, port, headers=None, query="", *, count):
    response = client.post(origin(port) + SYNC_PATH + query, headers=headers)
    response.raise_for_status()
    payload = response.json()
    timestamp = datetime.fromisoformat(payload.pop("timestamp"))
    assert timestamp.tzinfo is None and abs((datetime.now() - timestamp).total_seconds()) < 30
    assert payload == {"status": "success", "synced_count": count, "platform": "SECOP_II"}, payload


def check_shared(client, database, binary, source_port, redis_url, token):
    rust_a, rust_b, legacy = [free_port() for _ in range(3)]
    ports = (rust_a, rust_b, legacy)
    valid = {"Authorization": f"bEaReR  {token}"}
    with ExitStack() as replicas:
        for name, port in zip(("Laravel Rust", "Laravel Rust", "FastAPI"), ports, strict=True):
            replicas.enter_context(service(name, binary, port, source_port, True, redis_url=redis_url,
                                           operator_token=token))

        web_origin = "http://localhost:3000"
        preflight = client.options(origin(rust_b) + SYNC_PATH, headers={
            "Origin": web_origin, "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization",
        })
        assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web_origin
        assert "POST" in preflight.headers["access-control-allow-methods"]
        assert "authorization" in preflight.headers["access-control-allow-headers"]

        initial = feed_titles(client, ports)
        revision = fixture_revision(client, source_port)
        marker = "pilot:sync:unrelated-cache"
        snapshot = "secop:latest_snapshot"
        assert database.set(marker, "preserve", ex=120, nx=True), "Use a dedicated Redis test instance"
        original_snapshot = database.get(snapshot)
        assert original_snapshot, "FastAPI should have primed its snapshot"
        before = database.mget(REVISION_KEYS)
        cases = [(f"?limit={value}", valid, 422) for value in ("0", "101", "texto", "")]
        cases.extend(("?limit=0", headers, 403) for headers in (
            None, {"Authorization": f"Basic {token}"}, {"Authorization": f"Bearer {'x' * len(token)}"},
        ))
        for query, headers, status in cases:
            old = client.post(origin(legacy) + SYNC_PATH + query, headers=headers)
            new = client.post(origin(rust_b) + SYNC_PATH + query, headers=headers)
            assert old.status_code == new.status_code == status, (old.text, new.text)
            assert old.json() == new.json(), (old.json(), new.json())
            if status == 403:
                assert new.json() == FORBIDDEN and "www-authenticate" not in new.headers
        assert database.mget(REVISION_KEYS) == before
        assert feed_titles(client, ports) == initial

        sync(client, rust_b, valid, "?limit=0&limit=6", count=6)
        revisions = database.mget(REVISION_KEYS)
        assert revisions[0] and revisions[0] == revisions[1] and revisions != before
        assert database.get(marker) == b"preserve" and database.get(snapshot) == original_snapshot
        assert revision.encode() in database.get("secop:rust_snapshot")
        assert all(title.endswith(revision) for title in feed_titles(client, ports))

        revision = fixture_revision(client, source_port)
        sync(client, legacy, valid, "?limit=1", count=1)
        assert all(title.endswith(revision) for title in feed_titles(client, ports))
        print("Shared Redis: 7 exact FastAPI error cases, both feeds refreshed across three instances, snapshots preserved",
              flush=True)


def check_local(client, binary, source_port, token):
    headers = {"Authorization": f"Bearer {token}"}
    port = free_port()
    with service("Laravel Rust", binary, port, source_port, True, operator_token=token):
        initial = feed_titles(client, [port])
        revision = fixture_revision(client, source_port)
        assert feed_titles(client, [port]) == initial
        sync(client, port, headers, count=50)
        assert all(title.endswith(revision) for title in feed_titles(client, [port]))
        sync(client, port, headers, "?limit=100", count=100)

    for unusable_token in ("", "short"):
        port = free_port()
        with service("Laravel Rust", binary, port, source_port, True, operator_token=unusable_token):
            attempted_token = unusable_token or token
            response = client.post(origin(port) + SYNC_PATH, headers={"Authorization": f"Bearer {attempted_token}"})
            assert response.status_code == 403 and response.json() == FORBIDDEN

    port = free_port()
    offline_redis = f"redis://127.0.0.1:{free_port()}/0"
    with service("Laravel Rust", binary, port, source_port, True, redis_url=offline_redis, operator_token=token):
        response = client.post(origin(port) + SYNC_PATH, headers=headers)
        assert response.status_code == 503, response.text
    print("Local cache: default and maximum limits, invalidation, disabled tokens and Redis outage checked", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("redis_url", help="URL of the dedicated local Redis test instance")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    token = token_urlsafe(32)
    with (
        server(source, source_port, SOURCE_PATH),
        Redis.from_url(args.redis_url, socket_timeout=5) as database,
        httpx.Client(trust_env=False, timeout=8) as client,
    ):
        assert database.ping()
        check_shared(client, database, binary, source_port, args.redis_url, token)
        check_local(client, binary, source_port, token)


if __name__ == "__main__":
    main()
