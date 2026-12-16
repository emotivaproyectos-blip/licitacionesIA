"""Compare tracking with FastAPI or verify it against two public SECOP records."""

import argparse
import base64
from contextlib import ExitStack
from datetime import date
import os
from pathlib import Path
import sys
import tempfile
from urllib.parse import quote, urlsplit

import httpx

from compare import HERE, HOST, LIVE_PATH, free_port, origin, server, service
from serve import SECOP_I, SECOP_II, SOURCE_PATH, TRACKING_PATH


def track(client, port, reference, *, headers=None):
    path = TRACKING_PATH.format(process_number=quote(reference, safe=""))
    response = client.get(origin(port) + path, headers=headers)
    response.raise_for_status()
    return response


def pending(reference):
    return {
        "process_number": reference,
        "status": "EN_EVALUACION",
        "has_response": False,
        "message": "Proceso en evaluación por el comité de la entidad contratante.",
    }


def check_fixture(binary, client):
    source_port, rust_port, fastapi_port = free_port(), free_port(), free_port()
    source = [sys.executable, str(HERE / "serve.py"), "source", "--port", str(source_port)]
    with ExitStack() as apis:
        with server(source, source_port, SOURCE_PATH):
            apis.enter_context(service("Laravel Rust", binary, rust_port, source_port, True))
            apis.enter_context(service("FastAPI", binary, fastapi_port, source_port, True))
            for reference, platform in (
                ("PILOTO-000", "SECOP_I"), ("PILOTO-001", "SECOP_II"), ("  piloto + ñ'005  ", "SECOP_II"),
            ):
                expected = track(client, fastapi_port, reference).json()
                assert expected["process_number"] == reference and expected["source_platform"] == platform
                assert track(client, rust_port, reference).json() == expected

            # SECOP II returns a document that mentions this SECOP I reference before the actual process.
            local_web = "http://localhost:5173"
            response = track(client, rust_port, "PILOTO-004", headers={"Origin": local_web})
            match = response.json()
            assert response.headers["access-control-allow-origin"] == local_web
            assert match["source_platform"] == "SECOP_I", match
            assert "26-13-00000004" in match["process_url"], match
            for unknown in ("PILOTO-998", "PILOTO-999", " "):
                assert track(client, rust_port, unknown).json() == pending(unknown)

        # After the fixture stops, the client's existing snapshot still resolves the same process.
        assert track(client, rust_port, "PILOTO-004").json() == match
        assert track(client, rust_port, "26-13-00000004").json() == {**match, "process_number": "26-13-00000004"}
        assert track(client, rust_port, "PILOTO-999").json() == pending("PILOTO-999")

    cold_port = free_port()
    with service("Laravel Rust", binary, cold_port, source_port, True):
        catalog = track(client, cold_port, "INA-049-2026").json()
        assert catalog["process_url"].startswith("https://community.secop.gov.co/"), catalog
        assert track(client, cold_port, "PILOTO-999").json() == pending("PILOTO-999")
    print("Fixture: FastAPI response parity, URL decoding, exact selection, CORS, snapshot, catalog and unknown process",
          flush=True)


def check_live(binary, client, platform, reference, source_id):
    dataset, id_field, reference_field, entity, title, status, closing = {
        "SECOP_I": (SECOP_I, "numero_de_constancia", "numero_de_proceso", "nombre_entidad",
                    "detalle_del_objeto_a_contratar", "estado_del_proceso", "fecha_de_cierre"),
        "SECOP_II": (SECOP_II, "id_del_proceso", "referencia_del_proceso", "nombre_de_la_entidad",
                     "nombre_del_procedimiento", "fase", "fecha_de_recepcion_de"),
    }[platform]
    official = client.get(f"https://www.datos.gov.co/resource/{dataset}", params={id_field: source_id, "$limit": 5})
    official.raise_for_status()
    expected = [row for row in official.json() if row[reference_field].strip() == reference]
    assert expected, f"{reference} was not found under official ID {source_id} in {dataset}"

    port = free_port()
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    with tempfile.TemporaryDirectory() as cwd, server(
        [str(binary)], port, LIVE_PATH + "?limit=0", working_dir=cwd,
        SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port), APP_KEY=app_key,
        CACHE_STORE="discard", REDIS_URL="", LICITIA_SECOP_SODA_ORIGIN=None,
    ):
        for attempt in range(1, 4):
            response = track(client, port, reference)
            result = response.json()
            if result != pending(reference):
                break
            print(f"{platform}: attempt {attempt} had no verified match", flush=True)
        assert result["process_number"] == reference and result.get("source_platform") == platform, result
        assert set(result) == {"process_number", "source_platform", "entity_name", "title", "official_status",
                               "closing_date", "process_url"}, result
        assert any(
            result["entity_name"].strip() == (row.get(entity) or row.get("entidad") or "").strip()
            and result["title"].strip() == row[title].strip()
            and result["official_status"] == row[status]
            and result["closing_date"] == (row.get(closing) or f"{date.today()}T23:59:59.000")
            for row in expected
        ), result
        assert urlsplit(result["process_url"]).scheme == "https", result
        print(f"{platform}: HTTP {response.status_code}, {reference} verified against {source_id} in {dataset}",
              flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--secop-i", nargs=2, metavar=("REFERENCE", "CONSTANCIA"))
    parser.add_argument("--secop-ii", nargs=2, metavar=("REFERENCE", "PROCESS_ID"))
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    with httpx.Client(trust_env=False, timeout=20) as client:
        cases = (("SECOP_I", args.secop_i), ("SECOP_II", args.secop_ii))
        if not any(record for _, record in cases):
            check_fixture(binary, client)
        for platform, record in cases:
            if record:
                check_live(binary, client, platform, *record)


if __name__ == "__main__":
    main()
