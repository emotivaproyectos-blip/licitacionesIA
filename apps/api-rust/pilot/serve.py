"""Serve SODA fixtures or the isolated baseline of the original FastAPI route."""

import argparse
from datetime import datetime, timedelta
import os
from pathlib import Path
import re
import sys

import uvicorn
from fastapi import FastAPI, HTTPException, Request

PATH = "/api/v1/tenders"
EVALUATE_PATH = f"{PATH}/evaluate"
CHAT_PATH = "/api/v1/chat/tender-query"
AUDIT_PATH = "/api/v1/secop/audit-documents"
RUP_PATH = "/api/v1/rup/extract"
RUP_UPLOAD_PATH = "/api/v1/rup/upload-extract"
LIVE_PATH = "/api/v1/secop/live"
MINIMA_PATH = "/api/v1/secop/minima-cuantia"
COMPETITORS_PATH = "/api/v1/intelligence/competitors"
ENTITIES_PATH = "/api/v1/intelligence/entities"
PAA_PATH = "/api/v1/intelligence/paa"
SYNC_PATH = "/api/v1/secop/sync"
TRACKING_PATH = "/api/v1/secop/tracking/{process_number}"
CACHE_HEALTH_PATH = "/api/v1/health/cache"
CACHE_CLEAR_PATH = "/api/v1/cache/clear"
CIRCUIT_HEALTH_PATH = "/api/v1/health/circuit-breaker"
CIRCUIT_RESET_PATH = "/api/v1/health/circuit-breaker/reset"
SOURCE_PATH = "/health"
SOURCE_REVISION_PATH = "/fixture/revision"
SOURCE_AVAILABILITY_PATH = "/fixture/availability"
HOST = "127.0.0.1"
SECOP_I = "f789-7hwg.json"
SECOP_II = "p6dx-8zbt.json"
SECOP_II_CONTRACTS = "jbjy-vk9h.json"
SECOP_II_PAA = "9sue-ezhx.json"
LEGACY_PAA = "7r4z-uua6.json"


def fixture_rows():
    rows = {SECOP_I: [], SECOP_II: []}
    departments = ["Bogotá D.C.", "Antioquia", "Valle del Cauca"]
    subjects = ["mantenimiento eléctrico", "suministro de equipos", "servicios de capacitación"]
    publication = (datetime.now() - timedelta(days=2)).replace(hour=9, minute=30, second=0, microsecond=0)
    closing = (publication + timedelta(days=32)).replace(hour=16, minute=0)
    for index in range(160):
        subject = subjects[(index // 3) % 3]
        minima = index % 3 == 0
        budget = 25_000_000 + index * 310_000.5
        common = {
            "departamento_entidad": departments[index % len(departments)],
            "modalidad_de_contratacion": "Mínima cuantía" if minima else "Licitación Pública",
        }
        name = f"Entidad de prueba {index % 11 + 1}"
        title = f"Contratación de {subject}"
        if index % 4 == 0:
            rows[SECOP_I].append({
                **common, "numero_de_constancia": f"26-13-{index:08}",
                "numero_de_proceso": f"PILOTO-{index:03}", "nombre_entidad": name,
                "nit_de_la_entidad": str(900000000 + index),
                "detalle_del_objeto_a_contratar": title,
                "cuantia_proceso": f"${budget:,.2f}", "municipio_entidad": "Municipio de prueba",
                "fecha_de_cargue_en_el_secop": publication.isoformat(), "fecha_de_cierre": closing.isoformat(),
                "estado_del_proceso": "Convocado", "id_clase": "72-10-22-00",
            })
        else:
            rows[SECOP_II].append({
                **common, "id_del_proceso": f"CO1.REQ.PILOTO.{index:03}",
                "referencia_del_proceso": "PILOTO + Ñ'005" if index == 5 else f"PILOTO-{index:03}",
                "nombre_de_la_entidad": name,
                ("nit_entidad" if index % 2 else "nit_de_la_entidad"): str(900000000 + index),
                "nombre_del_procedimiento": title,
                "descripci_n_del_procedimiento": f"Proceso de prueba para {subject}. " * (index % 5 + 1) if index % 7 else None,
                "precio_base": str(budget), "ciudad_entidad": "Municipio de prueba",
                "fecha_de_publicacion_del": publication.isoformat(),
                "fecha_de_recepcion_de": (closing if index % 7 else closing.replace(hour=0)).isoformat(),
                "fase": "Presentación de oferta", "estado_del_procedimiento": "Publicado",
                "estado_resumen": "No Definido" if index % 9 == 0 else "En ejecución",
                "codigo_principal_de_categoria": "V1.72102200" if index % 3 else "V1",
                "urlproceso": {"url": f"https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.PILOTO.{index:03}"},
            })
    # Exercise defensive normalization when a source returns invalid rows despite its filters.
    example = rows[SECOP_II][0]
    rows[SECOP_II][0:0] = [
        {**example, "id_del_proceso": "expired-fixture", "fecha_de_recepcion_de": publication.isoformat()},
        {**example, "id_del_proceso": "unpublished-fixture", "fecha_de_publicacion_del": None},
    ]
    rows[SECOP_I].insert(1, rows[SECOP_I][0].copy())
    rows[SECOP_II][3]["descripci_n_del_procedimiento"] += " Referencias relacionadas: PILOTO-004 y PILOTO-998."
    return rows


def fixture_contracts():
    contracts = [
        {
            "id_contrato": f"CO1.PCCNTR.PILOTO.{index:02}",
            "nombre_entidad": "ALCALDÍA DE PRUEBA",
            "documento_proveedor": "900100200-3",
            "proveedor_adjudicado": "Servicios Águila S.A.S.",
            "fecha_de_firma": (datetime(2026, 6, 30) - timedelta(days=index)).isoformat(),
            "valor_del_contrato": None if index == 1 else str(1000.25 + index),
            "urlproceso": {"url": f"https://example.test/contrato/{index}"},
        }
        for index in range(55)
    ]
    return contracts + [
        {"id_contrato": "decoy", "documento_proveedor": "900100201", "proveedor_adjudicado": "Distribuciones 900100200",
         "nombre_entidad": "OTRO MUNICIPIO", "fecha_de_firma": "2026-07-01T10:00:00", "valor_del_contrato": "2000"},
        {"id_contrato": "apostrophe", "documento_proveedor": "900100202", "proveedor_adjudicado": "O'Brien S.A.S.",
         "nombre_entidad": "INSTITUTO O'BRIEN", "fecha_de_firma": "2026-06-15T10:00:00", "valor_del_contrato": 1250.5},
        {"id_contrato": "invalid-amount", "documento_proveedor": "900100203", "proveedor_adjudicado": "Cooperativa de prueba",
         "nombre_entidad": "INSTITUTO PENDIENTE", "fecha_de_firma": "2026-05-15T10:00:00", "valor_del_contrato": "pendiente"},
        *({"id_contrato": f"fractional-{index}", "documento_proveedor": "900100204", "proveedor_adjudicado": "Importadora decimal",
           "nombre_entidad": "MUNICIPIO DECIMAL", "fecha_de_firma": f"2026-05-1{9 - index}T10:00:00", "valor_del_contrato": amount}
          for index, amount in enumerate(("100.1", "200.2", "300.3"))),
    ]


def fixture_paa():
    return [
        {"id": f"paa-{index}", "id_plan_anual_de_adquisiciones": "plan-uno", "nombre_entidad": "ALCALDÍA DE PRUEBA",
         "descripcion": "Mantenimiento preventivo de equipos de cómputo", "valor_total_esperado": str(250_000 * (index + 1)),
         "categorias_unspsc": "81112300"}
        for index in range(36)
    ] + [
        {"id": "apostrophe", "descripcion": "Licencias O'Brien", "valor_total_esperado": "210000"},
        {"id": "floor", "descripcion": "Mantenimiento preventivo", "valor_total_esperado": "0"},
        {"id": "missing-price", "descripcion": "Mantenimiento preventivo", "valor_total_esperado": None},
        {"id": "unrelated", "descripcion": "Compra de mobiliario", "nombre_entidad": "Mantenimiento preventivo",
         "valor_total_esperado": "10000000"},
    ]


def source_app():
    app = FastAPI()
    fixtures = fixture_rows()
    contracts = sorted(fixture_contracts(), key=lambda row: row["fecha_de_firma"], reverse=True)
    paa = sorted((row for row in fixture_paa() if row["valor_total_esperado"] is not None),
                 key=lambda row: int(row["valor_total_esperado"]), reverse=True)
    revision = 0
    available = True

    @app.get(SOURCE_PATH)
    async def health():
        return {"status": "ok"}

    @app.post(SOURCE_REVISION_PATH)
    async def new_revision():
        nonlocal revision
        revision += 1
        return revision

    @app.put(SOURCE_AVAILABILITY_PATH + "/{enabled}")
    async def availability(enabled: bool):
        nonlocal available
        available = enabled
        return {"available": available}

    @app.get("/resource/{dataset}")
    async def source(dataset: str, request: Request):
        if not available:
            raise HTTPException(503, "Source unavailable")
        params = request.query_params
        limit = int(params["$limit"])
        if limit < 0:
            raise HTTPException(400, "Invalid SoQL limit")
        conditions = params["$where"]
        if dataset in (SECOP_II_PAA, LEGACY_PAA):
            value = "valor_total_esperado" if dataset == SECOP_II_PAA else "valor_estimado"
            assert params["$order"] == f"{value} DESC"
            if dataset == SECOP_II_PAA:
                assert params["$select"] == "*,valor_total_esperado AS valor_estimado"
            pattern = re.fullmatch(rf"{value} is not null(?: AND lower\(descripcion\) like '%((?:''|[^'])*)%')?", conditions)
            if not pattern:
                raise HTTPException(400, "Invalid PAA filter")
            search = (pattern[1] or "").replace("''", "'")
            if search == "fuente-inactiva":
                raise HTTPException(503, "Source unavailable")
            selected = [row for row in paa if search in row["descripcion"].lower()][:limit]
            return [{**row, "valor_estimado": row["valor_total_esperado"]} for row in selected]
        if dataset == SECOP_II_CONTRACTS:
            assert params["$order"] == "fecha_de_firma DESC"
            pattern = re.fullmatch(r"(documento_proveedor|lower\((?:proveedor_adjudicado|nombre_entidad)\)) like '%((?:''|[^'])*)%'", conditions)
            if not pattern:
                raise HTTPException(400, "Invalid contract filter")
            column, search = pattern.groups()
            search = search.replace("''", "'")
            if search == "fuente-inactiva":
                raise HTTPException(503, "Source unavailable")
            field = column.removeprefix("lower(").removesuffix(")")
            return [row for row in contracts if search in row[field].lower()][:limit]
        if dataset not in fixtures:
            raise HTTPException(404)
        if dataset == SECOP_I:
            assert "estado_del_proceso in (" in conditions
            assert params["$order"] == "fecha_de_cargue_en_el_secop DESC"
        else:
            assert all(clause in conditions for clause in (
                "fecha_de_recepcion_de >", "fase in (", "estado_del_procedimiento in (", "fecha_de_publicacion_del is not null",
            ))
            assert params["$order"] == "fecha_de_publicacion_del DESC, id_del_proceso DESC"
        department = re.search(r"departamento_entidad='((?:''|[^'])*)'", conditions)
        department = department[1].replace("''", "'") if department else None
        minima = "modalidad_de_contratacion in (" in conditions
        search = params.get("$q", "").casefold()
        matches = [row for row in fixtures[dataset]
                   if (department is None or row["departamento_entidad"] == department)
                   and (not minima or row["modalidad_de_contratacion"] == "Mínima cuantía")
                   and any(search in value.casefold() for value in row.values() if isinstance(value, str))]
        matches = matches[:limit]
        if revision:
            title = "detalle_del_objeto_a_contratar" if dataset == SECOP_I else "nombre_del_procedimiento"
            return [{**row, title: f"{row[title]} [revision {revision}]"} for row in matches]
        return matches

    return app


def baseline_app(source_port, no_cache, shared_redis):
    legacy_app = os.environ.get("LICITIA_LEGACY_API_ROOT")
    if not legacy_app or not (Path(legacy_app) / "app" / "main.py").is_file():
        raise SystemExit("Set LICITIA_LEGACY_API_ROOT to apps/api in the historical checkout (792d7f6).")
    sys.path.insert(0, str(Path(legacy_app).resolve()))
    from app.main import app
    from app.core.cache import cache_manager
    from app.modules.secop.soda_client import SECOPDatosAbiertosClient

    SECOPDatosAbiertosClient.BASE_URL_SECOP_I = f"http://{HOST}:{source_port}/resource/{SECOP_I}"
    SECOPDatosAbiertosClient.BASE_URL_SECOP_II = f"http://{HOST}:{source_port}/resource/{SECOP_II}"
    SECOPDatosAbiertosClient.BASE_URL_CONTRATOS = f"http://{HOST}:{source_port}/resource/{SECOP_II_CONTRACTS}"
    SECOPDatosAbiertosClient.BASE_URL_PAA = f"http://{HOST}:{source_port}/resource/{LEGACY_PAA}"

    async def discard_cache(*args, **kwargs):
        return None

    if fixture_origin := os.getenv("LICITIA_GEMINI_ORIGIN"):
        from evaluation_fixture import redirect_baseline_gemini

        redirect_baseline_gemini(fixture_origin)
    if fixture_origin := os.getenv("LICITIA_SECOP_DOSSIER_ORIGIN"):
        from dossier_fixture import redirect_baseline_dossier

        redirect_baseline_dossier(fixture_origin)
    if fixture_origin := os.getenv("LICITIA_ALERTS_PROVIDER_ORIGIN"):
        from remaining_fixture import redirect_baseline_alerts

        redirect_baseline_alerts(fixture_origin)
    if not shared_redis:
        cache_manager._get_redis = discard_cache
    if no_cache:
        cache_manager.get = discard_cache
        cache_manager.set = discard_cache
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("source", "baseline"))
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--source-port", type=int, default=8200)
    parser.add_argument("--no-cache", action="store_true")
    parser.add_argument("--shared-redis", action="store_true")
    args = parser.parse_args()
    app = source_app() if args.role == "source" else baseline_app(
        args.source_port, args.no_cache, args.shared_redis,
    )
    uvicorn.run(app, host=HOST, port=args.port, access_log=False, log_level="warning")


if __name__ == "__main__":
    main()
