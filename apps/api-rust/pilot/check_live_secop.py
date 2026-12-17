"""Verify that the native Rust endpoint returns real SECOP I and II records."""

import argparse
import base64
from datetime import datetime
import json
import os
from pathlib import Path
import tempfile

import httpx

from compare import HERE, HOST, LIVE_PATH, MINIMA_PATH, PATH, free_port, origin, server


DATASETS = {
    "SECOP_I": ("f789-7hwg", "numero_de_constancia"),
    "SECOP_II": ("p6dx-8zbt", "id_del_proceso"),
}
MINIMA_MODALITIES = {"Mínima cuantía", "Minima cuantia", "Mínima Cuantía"}


def live_rows(client, url, params, catalog_ids, minima):
    for _ in range(3 if minima else 1):
        response = client.get(url, params=params)
        response.raise_for_status()
        rows = response.json()
        if rows and not any(row["secop_id"] in catalog_ids for row in rows):
            break
    return response, rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--path", choices=(PATH, LIVE_PATH, MINIMA_PATH), default=PATH)
    parser.add_argument("--department")
    parser.add_argument("--search", help="Full-text search to send to SECOP")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    catalog = HERE.parent / "src/modules/secop/fallback_tenders.json"
    catalog_ids = {row["secop_id"] for row in json.loads(catalog.read_text(encoding="utf-8"))}
    port = free_port()
    app_key = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    minima = args.path == MINIMA_PATH

    with tempfile.TemporaryDirectory() as working_dir, server(
        [str(binary)], port, f"{PATH}?limit=0", working_dir=working_dir,
        SERVER_HOST=HOST, SERVER_PORT=str(port), APP_URL=origin(port), APP_KEY=app_key,
        CACHE_STORE="discard", REDIS_URL="", LICITIA_SECOP_SODA_ORIGIN=None,
    ), httpx.Client(trust_env=False, timeout=20) as client:
        for platform, (dataset, id_field) in DATASETS.items():
            if minima and platform != "SECOP_II":
                continue
            params = {"limit": 2}
            if not minima:
                params["platform"] = platform
            if args.department:
                params["department"] = args.department
            if args.search:
                params["q"] = args.search
            response, result = live_rows(client, origin(port) + args.path, params, catalog_ids, minima)
            ids = {row["secop_id"] for row in result}
            assert 1 <= len(result) <= 2 and all(row["source_platform"] == platform for row in result), result
            assert ids.isdisjoint(catalog_ids), f"{platform}: received the bundled catalog instead of live data"
            if args.path in (LIVE_PATH, MINIMA_PATH):
                for row in result:
                    assert row["id"] == row["secop_id"]
                    assert {"entity_nit", "estado_resumen", "verification_notes"} <= row.keys()

            prefixes = "SECOP1." if platform == "SECOP_I" else ""
            source_ids = {value.removeprefix(prefixes) for value in ids}
            literals = ",".join("'" + value.replace("'", "''") + "'" for value in sorted(source_ids))
            official_params = {
                "$select": id_field, "$where": f"{id_field} in ({literals})", "$limit": 50,
            }
            if minima:
                official_params["$select"] += ",modalidad_de_contratacion,departamento_entidad,fecha_de_recepcion_de"
                if args.search:
                    official_params["$q"] = args.search
            official = client.get(f"https://www.datos.gov.co/resource/{dataset}.json", params=official_params)
            official.raise_for_status()
            records = {row[id_field]: row for row in official.json()}
            assert source_ids <= records.keys(), f"{platform}: IDs not found upstream"
            if minima:
                for row in result:
                    record = records[row["secop_id"]]
                    assert row["is_minima_cuantia"] and row["modalidad_de_contratacion"] in MINIMA_MODALITIES, row
                    assert row["modalidad_de_contratacion"] == record["modalidad_de_contratacion"], row
                    assert row["closing_date"] == record["fecha_de_recepcion_de"], row
                    assert datetime.fromisoformat(row["closing_date"]) > datetime.now(), row
                    if args.department:
                        assert row["department"] == record["departamento_entidad"] == args.department, row
                print(f"IDs: {', '.join(sorted(source_ids))}", flush=True)
            print(f"{platform}: HTTP {response.status_code}, {len(result)} records confirmed in {dataset}", flush=True)


if __name__ == "__main__":
    main()
