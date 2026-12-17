"""Verify the competitor endpoint against FastAPI fixtures or public SECOP II contracts."""

import argparse
import base64
from contextlib import ExitStack
import os
from pathlib import Path
import sys
import tempfile

import httpx

from compare import HERE, HOST, PATH, free_port, origin, server, service
from serve import COMPETITORS_PATH, SECOP_II_CONTRACTS, SOURCE_PATH


def check_fixture(binary, client):
    source_port, rust_port, fastapi_port = (free_port() for _ in range(3))
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    rust_url = origin(rust_port) + COMPETITORS_PATH
    baseline_url = origin(fastapi_port) + COMPETITORS_PATH
    cases = (
        ({"q": "900100200"}, 50),
        ({"q": "900100200-3", "limit": 2}, 2),
        ({"q": "  ÁGUILA  ", "limit": 2}, 2),
        ([("q", "irrelevante"), ("q", "Águila"), ("limit", "5"), ("limit", "2.0")], 2),
        ({"q": "", "limit": 1}, 1),
        ({"q": "Águila", "limit": 0}, 0),
        ({"q": "Águila", "limit": -1}, 0),
        ({"q": "sin resultados"}, 0),
        ({"q": "fuente-inactiva"}, 0),
        ({"q": "Cooperativa de prueba"}, 0),
        ({"q": "Importadora decimal"}, 3),
        ({"q": "Águila", "limit": "inválido"}, None),
        ({}, None),
        ({"limit": "inválido"}, None),
    )
    with ExitStack() as processes:
        processes.enter_context(server(source, source_port, SOURCE_PATH))
        processes.enter_context(service("Laravel Rust", binary, rust_port, source_port, True))
        processes.enter_context(service("FastAPI", binary, fastapi_port, source_port, True))
        for params, count in cases:
            expected = client.get(baseline_url, params=params)
            result = client.get(rust_url, params=params)
            status = 422 if count is None else 200
            assert result.status_code == expected.status_code == status
            assert result.json() == expected.json(), (params, result.json(), expected.json())
            if count is not None:
                assert_summary(result.json(), count)

        response = client.get(rust_url, params={"q": "O'Brien"})
        response.raise_for_status()
        assert_summary(response.json(), 1)
        assert response.json()["contracts"][0]["id_contrato"] == "apostrophe"

        web_origin = "http://localhost:5173"
        response = client.get(rust_url, params={"q": "Águila"}, headers={"Origin": web_origin, "Accept-Encoding": "gzip"})
        response.raise_for_status()
        assert response.headers["access-control-allow-origin"] == web_origin
        assert response.headers["content-encoding"] == "gzip"

    print(f"{len(cases)} responses matched FastAPI; company name with apostrophe, CORS and gzip verified", flush=True)


def assert_summary(payload, count, search_field="query"):
    assert payload.keys() == {search_field, "contracts_count", "total_awarded_cop", "contracts"}, payload.keys()
    assert payload["contracts_count"] == len(payload["contracts"]) == count
    total = sum(float(row.get("valor_del_contrato") or 0) for row in payload["contracts"])
    assert payload["total_awarded_cop"] == total, payload


def verify_official_contracts(client, contracts, field, search):
    ids = {row["id_contrato"] for row in contracts}
    literals = ",".join("'" + value.replace("'", "''") + "'" for value in sorted(ids))
    official = client.get(f"https://www.datos.gov.co/resource/{SECOP_II_CONTRACTS}", params={
        "$select": f"id_contrato,{field},valor_del_contrato",
        "$where": f"id_contrato in ({literals})", "$limit": 50,
    })
    official.raise_for_status()
    records = {row["id_contrato"]: row for row in official.json()}
    assert ids <= records.keys(), f"IDs not found in SECOP II: {ids - records.keys()}"
    for row in contracts:
        record = records[row["id_contrato"]]
        assert search.strip().lower() in record[field].lower() and row[field] == record[field], record
        assert row.get("valor_del_contrato") == record.get("valor_del_contrato"), record
    return ids


def check_live(binary, client, nit, name, limit):
    port = free_port()
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    cases = [("NIT", nit)]
    if name:
        cases.append(("name", name))
    with tempfile.TemporaryDirectory() as cwd, server(
        [str(binary)], port, PATH + "?limit=0", working_dir=cwd,
        SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port), APP_KEY=app_key,
        CACHE_STORE="discard", REDIS_URL="", LICITIA_SECOP_SODA_ORIGIN=None,
    ):
        for label, query in cases:
            for attempt in range(1, 4):
                response = client.get(origin(port) + COMPETITORS_PATH, params={"q": query, "limit": limit})
                response.raise_for_status()
                payload = response.json()
                if payload["contracts"]:
                    break
                print(f"{label}: attempt {attempt} returned no contracts", flush=True)
            assert payload["query"] == query and 1 <= len(payload["contracts"]) <= limit, payload
            assert_summary(payload, len(payload["contracts"]))

            vendor = "documento_proveedor" if label == "NIT" else "proveedor_adjudicado"
            ids = verify_official_contracts(client, payload["contracts"], vendor, query)
            print(f"{label}: HTTP {response.status_code}, {len(ids)} verified: {', '.join(sorted(ids))}; "
                  f"total_awarded_cop={payload['total_awarded_cop']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--nit", help="Public company NIT for the live test")
    parser.add_argument("--name", help="Public company name or fragment for the live test")
    parser.add_argument("--limit", type=int, choices=range(1, 11), default=2)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    if args.name and not args.nit:
        parser.error("--name requires --nit")
    with httpx.Client(trust_env=False, timeout=30) as client:
        if args.nit:
            check_live(binary, client, args.nit, args.name, args.limit)
        else:
            check_fixture(binary, client)


if __name__ == "__main__":
    main()
