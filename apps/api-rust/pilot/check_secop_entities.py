"""Compare the entity endpoint with FastAPI or verify its contracts in SECOP II."""

import argparse
import base64
from contextlib import ExitStack
import os
from pathlib import Path
import sys
import tempfile

import httpx

from check_secop_competitors import assert_summary, verify_official_contracts
from compare import HERE, HOST, PATH, free_port, origin, server, service
from serve import ENTITIES_PATH, SOURCE_PATH


def check_fixture(binary, client):
    source_port, rust_port, fastapi_port = (free_port() for _ in range(3))
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    rust_url = origin(rust_port) + ENTITIES_PATH
    fastapi_url = origin(fastapi_port) + ENTITIES_PATH
    cases = (
        ({"name": "alcaldía de prueba"}, 50),
        ({"name": "  AlCaLdÍa  ", "limit": 2}, 2),
        ([("name", "irrelevante"), ("name", "de prueba"), ("limit", "5"), ("limit", "2.0")], 2),
        ({"name": "MUNICIPIO DECIMAL"}, 3),
        ({"name": "Servicios Águila"}, 0),
        ({"name": "", "limit": 1}, 1),
        ({"name": "alcaldía", "limit": 0}, 0),
        ({"name": "alcaldía", "limit": -1}, 0),
        ({"name": "fuente-inactiva"}, 0),
        ({"name": "instituto pendiente"}, 0),
        ({"name": "alcaldía", "limit": "inválido"}, None),
        ({"q": "alcaldía"}, None),
        ({"limit": "inválido"}, None),
    )
    with ExitStack() as processes:
        processes.enter_context(server(source, source_port, SOURCE_PATH))
        processes.enter_context(service("Laravel Rust", binary, rust_port, source_port, True))
        processes.enter_context(service("FastAPI", binary, fastapi_port, source_port, True))
        for params, count in cases:
            expected = client.get(fastapi_url, params=params)
            result = client.get(rust_url, params=params)
            status = 422 if count is None else 200
            assert result.status_code == expected.status_code == status, (params, result.status_code, expected.status_code)
            assert result.json() == expected.json(), (params, result.json(), expected.json())
            if count is not None:
                payload = result.json()
                assert_summary(payload, count, "entity_name")
                assert payload["entity_name"] == dict(params)["name"]
                dates = [row["fecha_de_firma"] for row in payload["contracts"]]
                assert dates == sorted(dates, reverse=True), dates

        response = client.get(rust_url, params={"name": "Instituto O'Brien"})
        response.raise_for_status()
        assert_summary(response.json(), 1, "entity_name")
        assert response.json()["contracts"][0]["id_contrato"] == "apostrophe"

        web_origin = "http://localhost:5173"
        response = client.get(rust_url, params={"name": "Alcaldía"},
                              headers={"Origin": web_origin, "Accept-Encoding": "gzip"})
        response.raise_for_status()
        assert response.headers["access-control-allow-origin"] == web_origin
        assert response.headers["content-encoding"] == "gzip"

    print(f"{len(cases)} responses matched FastAPI; entity name with apostrophe, CORS and gzip verified", flush=True)


def check_live(binary, client, name, limit):
    port = free_port()
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    with tempfile.TemporaryDirectory() as cwd, server(
        [str(binary)], port, PATH + "?limit=0", working_dir=cwd,
        SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port), APP_KEY=app_key,
        CACHE_STORE="discard", REDIS_URL="", LICITIA_SECOP_SODA_ORIGIN=None,
    ):
        for attempt in range(1, 4):
            response = client.get(origin(port) + ENTITIES_PATH, params={"name": name, "limit": limit})
            response.raise_for_status()
            payload = response.json()
            if payload["contracts"]:
                break
            print(f"Attempt {attempt} returned no contracts", flush=True)
        assert payload["entity_name"] == name and 1 <= len(payload["contracts"]) <= limit, payload
        assert_summary(payload, len(payload["contracts"]), "entity_name")
        ids = verify_official_contracts(client, payload["contracts"], "nombre_entidad", name)
        print(f"{name.strip()}: HTTP {response.status_code}, {len(ids)} verified: {', '.join(sorted(ids))}; "
              f"total_awarded_cop={payload['total_awarded_cop']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--name", help="Public entity name or fragment for the live test")
    parser.add_argument("--limit", type=int, choices=range(1, 11), default=2)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    with httpx.Client(trust_env=False, timeout=30) as client:
        if args.name:
            check_live(binary, client, args.name, args.limit)
        else:
            check_fixture(binary, client)


if __name__ == "__main__":
    main()
