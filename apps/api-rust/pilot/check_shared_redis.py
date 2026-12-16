"""Verify the tenders middleware with two Rust replicas and one FastAPI process."""

import argparse
import asyncio
from contextlib import ExitStack
import gzip
import json
import secrets
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from redis import Redis

from compare import HERE, LIVE_PATH, PATH, SOURCE, free_port, origin, server, service

WEB_ORIGIN = "https://emotiva-licitia-web.onrender.com"


def check_cors_and_gzip(client, tender_url):
    request_headers = {"Origin": WEB_ORIGIN, "Access-Control-Request-Method": "GET",
                       "Access-Control-Request-Headers": "authorization,content-type"}
    response = client.options(tender_url, headers=request_headers)
    assert response.status_code == 200, response.text
    assert response.headers["access-control-allow-origin"] == WEB_ORIGIN
    assert response.headers["access-control-allow-credentials"] == "true"
    assert response.headers["access-control-max-age"] == "600"
    assert "GET" in {method.strip() for method in response.headers["access-control-allow-methods"].split(",")}
    assert "authorization" in response.headers["access-control-allow-headers"]
    assert "x-ratelimit-remaining" not in response.headers

    rejected = client.options(tender_url, headers={**request_headers, "Origin": "http://localhost.example.test:3000"})
    assert "access-control-allow-origin" not in rejected.headers
    invalid_method = client.options(tender_url, headers={**request_headers, "Access-Control-Request-Method": "TRACE"})
    assert "TRACE" not in invalid_method.headers.get("access-control-allow-methods", "")

    for allowed in ("http://localhost:54321", "https://127.0.0.1:54321", WEB_ORIGIN):
        response = client.get(tender_url, headers={"Origin": allowed, "Accept-Encoding": "identity"})
        response.raise_for_status()
        assert response.headers["access-control-allow-origin"] == allowed
        assert response.headers["access-control-allow-credentials"] == "true"
    assert "content-encoding" not in response.headers
    identity = response.content
    assert len(identity) >= 1000

    with client.stream("GET", tender_url, headers={"Accept-Encoding": "gzip", "Origin": WEB_ORIGIN}) as compressed:
        compressed.raise_for_status()
        payload = b"".join(compressed.iter_raw())
        vary = {token.strip() for token in compressed.headers.get("vary", "").lower().split(",")}
        assert {"origin", "accept-encoding"} <= vary
        assert compressed.headers["content-encoding"] == "gzip"
        assert gzip.decompress(payload) == identity
        assert len(payload) < len(identity)

    small = client.get(f"{tender_url}?limit=0", headers={"Accept-Encoding": "gzip"})
    assert small.status_code == 200 and small.json() == []
    assert "content-encoding" not in small.headers
    refused = client.get(tender_url, headers={"Accept-Encoding": "gzip;q=0"})
    assert refused.status_code == 200 and "content-encoding" not in refused.headers
    print(f"CORS and gzip verified ({len(identity)} B -> {len(payload)} B)", flush=True)


async def check_quota(tender_urls, database):
    ip = f"198.19.{secrets.randbelow(256)}.{secrets.randbelow(256)}"
    key = f"ratelimit:tenders:ip:{ip}"
    database.zadd(key, {"expired-fixture": time.time() - 90})
    database.expire(key, 65)
    headers = {"X-Forwarded-For": ip, "Accept-Encoding": "identity", "Origin": WEB_ORIGIN}

    async with httpx.AsyncClient(trust_env=False, timeout=20) as client:
        responses = await asyncio.gather(*(
            client.get(tender_urls[index % len(tender_urls)], headers=headers) for index in range(126)
        ))
        granted = [response for response in responses if response.status_code == 200]
        limited = [response for response in responses if response.status_code == 429]
        assert len(granted) == 120 and len(limited) == 6, [response.status_code for response in responses]
        assert {int(response.headers["x-ratelimit-remaining"]) for response in granted} == set(range(120))
        assert {response.headers["x-ratelimit-limit"] for response in granted} == {"120"}
        for response in limited:
            assert response.headers["retry-after"] == "60"
            assert response.json()["detail"]["retry_after_seconds"] == 60

        for url in tender_urls[:2]:
            preflight = await client.options(url, headers={**headers, "Access-Control-Request-Method": "GET"})
            assert preflight.status_code == 200
            blocked = await client.get(url, headers=headers)
            assert blocked.status_code == 429 and blocked.headers["x-ratelimit-remaining"] == "0"
            assert blocked.headers["access-control-allow-origin"] == WEB_ORIGIN

    assert database.zcard(key) == 120 and database.zscore(key, "expired-fixture") is None
    assert 0 < database.ttl(key) <= 65
    print("Redis shared quota: 120 allowed and 6 rejected across two Rust replicas and FastAPI", flush=True)
    return ip


def check_live_quota(client, urls, ip, database):
    headers = {"X-Forwarded-For": ip, "Origin": WEB_ORIGIN}
    for index, url in enumerate(urls):
        response = client.get(f"{url}?limit=2", headers=headers)
        response.raise_for_status()
        assert int(response.headers["x-ratelimit-remaining"]) == 119 - index
        assert all("entity_nit" in row and "compatibility_score" not in row for row in response.json())
    assert database.zcard(f"ratelimit:secop_live:ip:{ip}") == len(urls)
    print("SECOP live has its own Redis quota shared across both replicas and FastAPI", flush=True)


def check_local_fallback(client, binary, source_port):
    port = free_port()
    redis_url = f"redis://127.0.0.1:{free_port()}/0"
    with service("Laravel Rust", binary, port, source_port, False, redis_url=redis_url, trusted_proxies=""):
        url = origin(port) + PATH
        first = client.get(url, headers={"X-Forwarded-For": "198.18.0.10"})
        second = client.get(url, headers={"X-Forwarded-For": "198.18.0.11"})
        assert first.status_code == second.status_code == 200
        assert int(first.headers["x-ratelimit-remaining"]) - 1 == int(second.headers["x-ratelimit-remaining"])
    print("Local quota works during a Redis outage and ignores untrusted forwarded IPs", flush=True)


def check_legacy_snapshot(client, binary, source_port, redis_url, database):
    current_db = database.connection_pool.connection_kwargs["db"]
    alternate_db = 1 if current_db == 0 else 0
    url = urlsplit(redis_url)
    parameters = urlencode([(key, value) for key, value in parse_qsl(url.query) if key != "db"])
    legacy_url = urlunsplit(url._replace(path=f"/{alternate_db}", query=parameters))
    snapshot_key = "secop:latest_snapshot"
    legacy_value = database.get(snapshot_key)
    assert legacy_value, "FastAPI did not save its SECOP snapshot"
    expected = json.loads(legacy_value)[:2]
    with Redis.from_url(legacy_url, socket_timeout=5) as alternate:
        assert alternate.set(snapshot_key, legacy_value, ex=60, nx=True), "Use an empty Redis test instance"
        try:
            port = free_port()
            with service("Laravel Rust", binary, port, source_port, False, redis_url=legacy_url):
                response = client.get(origin(port) + PATH + "?limit=2")
                response.raise_for_status()
                rows = response.json()
                assert [row["id"] for row in rows] == [row["secop_id"] for row in expected]
                assert len(rows) == 2 and all(row["requires_secop_verification"] for row in rows)

                live = client.get(origin(port) + LIVE_PATH + "?limit=2")
                live.raise_for_status()
                for row, original in zip(live.json(), expected, strict=True):
                    assert row == {
                        **original,
                        "requires_secop_verification": True,
                        "verification_notes": "Servido en Modo Alta Disponibilidad (Snapshot Resguardado)",
                    }
        finally:
            alternate.delete(snapshot_key)
    print("Legacy Redis snapshot: Rust restored two marked records written by FastAPI", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("redis_url", help="URL of the dedicated local Redis test instance")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    rust_ports = [free_port(), free_port()]
    fastapi_port = free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]

    with Redis.from_url(args.redis_url, socket_timeout=5) as database, httpx.Client(trust_env=False, timeout=8) as client:
        assert database.ping()
        print(f"Redis {database.info('server')['redis_version']}", flush=True)
        with ExitStack() as replicas:
            dotenv_dir = Path(replicas.enter_context(tempfile.TemporaryDirectory()))
            with server(source, source_port, SOURCE):
                replicas.enter_context(service("Laravel Rust", binary, rust_ports[0], source_port, True,
                                               redis_url=args.redis_url))
                replicas.enter_context(service("Laravel Rust", binary, rust_ports[1], source_port, True,
                                               redis_url=args.redis_url, redis_dotenv=dotenv_dir))
                replicas.enter_context(service("FastAPI", binary, fastapi_port, source_port, True,
                                               redis_url=args.redis_url))
                urls = [origin(port) + PATH for port in (*rust_ports, fastapi_port)]
                live_urls = [origin(port) + LIVE_PATH for port in (*rust_ports, fastapi_port)]
                check_cors_and_gzip(client, urls[0])
                check_cors_and_gzip(client, live_urls[0])
                ip = asyncio.run(check_quota(urls, database))
                check_live_quota(client, live_urls, ip, database)
                check_local_fallback(client, binary, source_port)

                query = "?platform=SECOP_II&q=capacitaci%C3%B3n&limit=7"
                primed = client.get(urls[0] + query)
                assert primed.status_code == 200 and len(primed.json()) == 7
                live_primed = client.get(live_urls[0] + query)
                assert live_primed.status_code == 200 and len(live_primed.json()) == 7

            cache_hit = client.get(urls[1] + query)
            assert cache_hit.status_code == 200 and cache_hit.json() == primed.json()
            live_cache_hit = client.get(live_urls[1] + query)
            assert live_cache_hit.status_code == 200 and live_cache_hit.json() == live_primed.json()
            cache_miss = client.get(urls[1] + "?q=uncached-after-shutdown&limit=6")
            assert cache_miss.status_code == 200
            snapshot = cache_miss.json()
            assert [row["id"] for row in snapshot] == [row["id"] for row in primed.json()[:6]]
            assert all(row["requires_secop_verification"] for row in snapshot)
            assert 0 < database.ttl("secop:rust_snapshot") <= 86_400
            print("Redis shared response and snapshot: replica B served A's cached rows and its marked snapshot", flush=True)
            check_legacy_snapshot(client, binary, source_port, args.redis_url, database)

            new_port = free_port()
            with service("Laravel Rust", binary, new_port, source_port, True):
                catalog = client.get(origin(new_port) + PATH + "?platform=SECOP_I&q=seguro")
                assert catalog.status_code == 200
                rows = catalog.json()
                assert [row["id"] for row in rows] == ["SECOP1.26-13-14788089"]
                assert rows[0]["requires_secop_verification"]
            print("Bundled catalog: SECOP I and keyword filters work on a cold start without the source", flush=True)


if __name__ == "__main__":
    main()
