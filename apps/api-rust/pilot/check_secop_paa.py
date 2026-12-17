"""Compare the PAA route with FastAPI or verify its items against Datos Abiertos."""

import argparse
import base64
from contextlib import ExitStack
from decimal import Decimal
import os
from pathlib import Path
import sys
import tempfile

import httpx

from compare import HERE, HOST, PATH, free_port, origin, server, service
from serve import PAA_PATH, SECOP_II_PAA, SOURCE_PATH


def assert_items(rows, count, keyword=""):
    assert isinstance(rows, list) and len(rows) == count, rows
    values = [Decimal(row["valor_estimado"]) for row in rows]
    assert values == sorted(values, reverse=True), values
    for row in rows:
        assert row["valor_estimado"] == row["valor_total_esperado"], row
        assert keyword.strip().lower() in row["descripcion"].lower(), row


def check_fixture(binary, client):
    source_port, rust_port, fastapi_port = (free_port() for _ in range(3))
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    rust_url = origin(rust_port) + PAA_PATH
    fastapi_url = origin(fastapi_port) + PAA_PATH
    cases = (
        ({}, 30),
        ({"keyword": "  CÓmPuTo  ", "limit": 2}, 2),
        ([("keyword", "perdido"), ("keyword", "preventivo"), ("limit", 8), ("limit", "2.0")], 2),
        ({"keyword": "Mantenimiento preventivo", "limit": 50}, 37),
        ({"keyword": "   ", "limit": 1}, 1),
        ({"keyword": "", "limit": 1}, 1),
        ({"q": "sin resultados", "limit": 1}, 1),
        ({"keyword": "mantenimiento", "limit": 0}, 0),
        ({"keyword": "mantenimiento", "limit": -1}, 0),
        ({"keyword": "sin coincidencias"}, 0),
        ({"keyword": "fuente-inactiva"}, 0),
        ({"keyword": "mantenimiento", "limit": "inválido"}, None),
        ({"limit": ""}, None),
    )
    with ExitStack() as processes:
        processes.enter_context(server(source, source_port, SOURCE_PATH))
        processes.enter_context(service("Laravel Rust", binary, rust_port, source_port, True))
        processes.enter_context(service("FastAPI", binary, fastapi_port, source_port, True))
        for params, count in cases:
            expected = client.get(fastapi_url, params=params)
            result = client.get(rust_url, params=params)
            status = 422 if count is None else 200
            assert result.status_code == expected.status_code == status, (params, result.text, expected.text)
            assert result.json() == expected.json(), (params, result.json(), expected.json())
            if count is not None:
                assert_items(result.json(), count, dict(params).get("keyword", ""))

        response = client.get(rust_url, params={"keyword": "O'Brien"})
        response.raise_for_status()
        assert_items(response.json(), 1, "O'Brien")

        web_origin = "http://localhost:5173"
        response = client.get(rust_url, headers={"Origin": web_origin, "Accept-Encoding": "gzip"})
        response.raise_for_status()
        assert response.headers["access-control-allow-origin"] == web_origin
        assert response.headers["content-encoding"] == "gzip"

    print(f"{len(cases)} responses matched FastAPI; apostrophe, CORS and gzip verified", flush=True)


def check_live(binary, client, keyword, limit):
    port = free_port()
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    with tempfile.TemporaryDirectory() as cwd, server(
        [str(binary)], port, PATH + "?limit=0", working_dir=cwd,
        SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port), APP_KEY=app_key,
        CACHE_STORE="discard", REDIS_URL="", LICITIA_SECOP_SODA_ORIGIN=None,
    ):
        for attempt in range(1, 4):
            response = client.get(origin(port) + PAA_PATH, params={"keyword": keyword, "limit": limit})
            response.raise_for_status()
            rows = response.json()
            if rows:
                break
            print(f"Attempt {attempt} returned no PAA items", flush=True)
        assert 1 <= len(rows) <= limit, rows
        assert_items(rows, len(rows), keyword)

        ids = {row["id"] for row in rows}
        literals = ",".join("'" + value.replace("'", "''") + "'" for value in sorted(ids))
        official = client.get(f"https://www.datos.gov.co/resource/{SECOP_II_PAA}", params={
            "$where": f"id in ({literals})", "$limit": 1000,
        })
        official.raise_for_status()
        records = official.json()
        for row in rows:
            original = {field: value for field, value in row.items() if field != "valor_estimado"}
            assert original in records, f"Official PAA record did not match {row['id']}"
        items = ", ".join(f"{row['id']} ({row['valor_estimado']} COP)" for row in rows)
        print(f"'{keyword}': HTTP {response.status_code}, {len(rows)} official PAA items verified: {items}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--keyword", help="Description fragment to verify against Datos Abiertos")
    parser.add_argument("--limit", type=int, choices=range(1, 11), default=2)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    with httpx.Client(trust_env=False, timeout=30) as client:
        if args.keyword is None:
            check_fixture(binary, client)
        else:
            check_live(binary, client, args.keyword, args.limit)


if __name__ == "__main__":
    main()
