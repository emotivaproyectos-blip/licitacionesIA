"""Compare the original FastAPI document audit with Laravel Rust over HTTP."""

import argparse
from contextlib import ExitStack
from datetime import datetime
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

import httpx
from redis import Redis

from check_tender_evaluation import CONTRACT_HEADERS, assert_limited, headers
from compare import HERE, SOURCE, free_port, origin, server, service
from dossier_fixture import SECOP_I_PATH, SECOP_II_PATH
from evaluation_fixture import ACCOUNTS, ANON_KEY, GEMINI_KEY, GEMINI_MODEL, SERVICE_KEY


AUDIT_PATH = "/api/v1/secop/audit-documents"
EVALUATE_PATH = "/api/v1/tenders/evaluate"
CHAT_PATH = "/api/v1/chat/tender-query"
SECOP_II_URL = f"https://community.secop.gov.co{SECOP_II_PATH}"
BASE_TENDER = {"id": "fixture-tender", "process_number": "LIC-001", "entity_name": "Entidad de prueba", "budget_cop": "1_234_567.55"}


def status_and_body(client, urls, index, status, token, **kwargs):
    request_headers = {**headers(token, f"198.18.6.{index}"), **kwargs.pop("headers", {})}
    baseline, rust = (client.post(url, headers=request_headers, **kwargs) for url in urls)
    assert baseline.status_code == rust.status_code == status, [(item.status_code, item.text) for item in (baseline, rust)]
    for header in CONTRACT_HEADERS:
        assert rust.headers.get(header) == baseline.headers.get(header), (header, baseline.headers, rust.headers)
    if status == 500:
        assert rust.text == baseline.text == "Internal Server Error"
        return None
    bodies = [response.json() for response in (baseline, rust)]
    if status == 200:
        for response, body in zip((baseline, rust), bodies, strict=True):
            assert response.headers["x-ratelimit-limit"] == "15"
            assert response.headers["x-ratelimit-reset"] == "60"
            timestamp = datetime.fromisoformat(body.pop("audited_at"))
            assert timestamp.tzinfo is None and abs((datetime.now() - timestamp).total_seconds()) < 30
            assert body["total_documents"] == len(body["documents"])
            for source, field in (("agent_generated", "agent_generated_count"), ("user_attached", "user_attached_count"),
                                  ("pliego_reference", "pliego_reference_count")):
                assert body[field] == sum(document["source"] == source for document in body["documents"])
    assert bodies[0] == bodies[1], bodies
    return bodies[1]


def compare_contract(client, bases, fixture_origin):
    urls = [base + AUDIT_PATH for base in bases]
    cases = 0

    def check(status, token, **kwargs):
        nonlocal cases
        cases += 1
        return status_and_body(client, urls, cases, status, token, **kwargs)

    for token, status in ((None, 401), ("expired", 401), ("anonymous", 403), ("wrong-role", 403),
                          ("auth-unavailable", 503), ("invalid-id", 503)):
        check(status, token, json=BASE_TENDER)
    check(422, "free", json=[])
    check(422, "free", content=b"null", headers={"Content-Type": "application/json"})
    check(422, "free", content=b"")
    check(422, None, content=b"{invalid", headers={"Content-Type": "application/json"})
    check(500, "paid", json={"tender_data": [1]})
    check(500, "paid", json={"budget_cop": "pendiente"})
    check(500, "paid", json={"description": 347})

    default = check(200, "free", json={})
    assert default["process_number"] == "PROCESO" and default["tender_id"] is None and default["total_documents"] == 6
    works = check(200, "free", json={"tender_data": {**BASE_TENDER, "title": "Mantenimiento de la vía"},
                                      "company_profile": {"name": "Proponente del piloto"}})
    assert works["tender_id"] == BASE_TENDER["id"]
    assert works["documents"][-1]["id"] == "matriz_riesgos_obra"
    assert "$123,457 COP" in next(doc["title"] for doc in works["documents"] if doc["id"] == "guarantee_policy")
    consulting = check(200, "free", json={**BASE_TENDER, "tender_data": {}, "contract_type": "Interventoría"})
    assert consulting["documents"][-1]["id"] == "team_resumes"
    minimum = check(200, "plan-unavailable", json={**BASE_TENDER, "modalidad_de_contratacion": "Mi\u0301nima Cuanti\u0301a"})
    assert minimum["total_documents"] == 4 and minimum["documents"][0]["id"] == "carta_oferta"
    minimum_flag = check(200, "free", json={**BASE_TENDER, "is_minima_cuantia": True})
    assert minimum_flag == minimum
    direct = check(200, "free", json={**BASE_TENDER, "modalidad_de_contratacion": "Contratación directa"})
    assert all(document["id"] != "rup_cert" for document in direct["documents"])
    matrix = next(document for document in direct["documents"] if document["id"] == "matrix")
    assert matrix["title"] == "Matriz de capacidad financiera y técnica" and "_RUP_" not in matrix["filename"]
    precedence = check(200, "unsubscribed", json={**BASE_TENDER, "modalidad_de_contratacion": "Licitación Pública",
                                                  "contract_type": "Mínima cuantía", "is_minima_cuantia": True})
    assert any(document["id"] == "rup_cert" for document in precedence["documents"])

    for advertised_url in ("https://example.invalid/expediente", f"{SECOP_II_URL}?noticeUID=CO1.NTC.123&noticeUID=CO1.NTC.124",
                           "https://community.secop.gov.co/otro?noticeUID=CO1.NTC.123"):
        result = check(200, "pyme", json={**BASE_TENDER, "process_url": advertised_url})
        assert result["notice_uid"] == "" and result["total_documents"] == 6
    assert client.get(fixture_origin + "/calls/dossier").json() == []

    live = check(200, "free", json={**BASE_TENDER, "modalidad_de_contratacion": "Contratación directa",
                                    "process_url": SECOP_II_URL + "?noticeUID=CO1%2ENTC%2E123&language=es"})
    assert live["notice_uid"] == "CO1.NTC.123" and live["total_documents"] == 12
    assert live["documents"][1]["id"] == "formatos_firmados"
    assert sum(doc["filename"] == "FORMATOS.docx" for doc in live["documents"]) == 1
    assert {doc["template_type"] for doc in live["documents"] if doc["source"] == "agent_generated"} == {"economy", "letter", "mipyme", "risk_matrix"}
    assert any(doc["filename"] == "RUP Certificado.pdf" and doc["source"] == "pliego_reference" and doc["template_type"] is None
               for doc in live["documents"])
    secop_i = check(200, "free", json={**BASE_TENDER, "source_platform": "SECOP_I", "secop_id": "SECOP1.26-13-123456"})
    assert secop_i["notice_uid"] == "" and secop_i["total_documents"] == 3
    known = check(200, "free", json={**BASE_TENDER, "secop_id": "CO1.NTC.10667693"})
    assert known["total_documents"] == 10 and known["documents"][0]["id"] == "formatos_docx"
    for notice in ("CO1.NTC.124", "CO1.NTC.125", "CO1.NTC.126"):
        result = check(200, "free", json={**BASE_TENDER, "secop_id": notice})
        assert result["notice_uid"] == notice and result["total_documents"] == 6
    expected_calls = [[SECOP_II_PATH, "noticeUID", "CO1.NTC.123"], [SECOP_I_PATH, "numConstancia", "26-13-123456"],
                      *[[SECOP_II_PATH, "noticeUID", notice] for notice in ("CO1.NTC.10667693", "CO1.NTC.124", "CO1.NTC.125", "CO1.NTC.126")]]
    assert client.get(fixture_origin + "/calls/dossier").json() == [call for expected in expected_calls for call in (expected, expected)]
    assert client.get(fixture_origin + "/calls/gemini").json() == []

    body = json.dumps(BASE_TENDER).encode()
    body += b" " * (65536 - len(body))
    check(200, "pyme", content=body, headers={"Content-Type": "application/json"})
    too_large = check(413, None, content=body + b" ")
    for url in urls:
        streamed = client.post(url, content=iter([body, b" "]))
        assert streamed.status_code == 413 and streamed.json() == too_large

    web = "https://emotiva-licitia-web.onrender.com"
    preflight = client.options(urls[-1], headers={"Origin": web, "Access-Control-Request-Method": "POST",
                                                  "Access-Control-Request-Headers": "authorization,content-type"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web
    compressed = client.post(urls[-1], headers={**headers("pyme", "198.18.6.250"), "Origin": web, "Accept-Encoding": "gzip"}, json=BASE_TENDER)
    assert compressed.status_code == 200 and compressed.headers["content-encoding"] == "gzip"
    print(f"{cases + 1} audit cases match FastAPI, including both SECOP platforms, known documents, RUP, fallback and body limits", flush=True)


def quotas(client, bases, *, shared):
    ip = "198.18.7.1"
    for base in bases:
        assert client.post(base + AUDIT_PATH, headers=headers(None, "198.18.7.2"), json=BASE_TENDER).status_code == 401
    for index in range(33):
        response = client.post(bases[index % len(bases)] + AUDIT_PATH, headers=headers(None, ip), json=BASE_TENDER)
        if index < 30:
            assert response.status_code == 401
        else:
            assert_limited(response, 30, shared=shared)
    analysis_requests = [(AUDIT_PATH, BASE_TENDER), (EVALUATE_PATH, {"organization_id": "org", "tender_id": "fixture"}),
                         (CHAT_PATH, {"query": "¿Qué debo revisar?"})]
    assert client.post(bases[0] + EVALUATE_PATH, headers=headers(None, ip), json=analysis_requests[1][1]).status_code == 401
    for index in range(18):
        base = bases[(index + index // 3) % len(bases)]
        path, payload = analysis_requests[index % 3]
        token = "chat-quota" if index % 2 == 0 else "chat-quota-refreshed"
        result = client.post(base + path, headers=headers(token, f"198.18.8.{index + 1}"), json=payload)
        if index < 15:
            assert result.status_code == 200, (index, path, result.status_code, result.text)
            assert result.headers["x-ratelimit-remaining"] == str(14 - index)
        else:
            assert_limited(result, 15, shared=shared)
    print(f"{'Redis' if shared else 'Local'} quotas: audit 30/33 by IP; audit, chat and evaluation jointly 15/18 by account", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--redis-url", help="Dedicated, empty local Redis database")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    fixture_origin = origin(source_port)
    fixture = [sys.executable, "-m", "uvicorn", "dossier_fixture:app", "--host", "127.0.0.1",
               "--port", str(source_port), "--log-level", "warning"]
    env = {"SUPABASE_URL": fixture_origin, "SUPABASE_ANON_KEY": ANON_KEY, "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY,
           "LICITIA_GEMINI_ORIGIN": fixture_origin, "GEMINI_API_KEY2": GEMINI_KEY, "GEMINI_MODEL": GEMINI_MODEL,
           "LICITIA_SECOP_DOSSIER_ORIGIN": fixture_origin}
    with patch.dict(os.environ, env), server(fixture, source_port, SOURCE, working_dir=HERE), \
         httpx.Client(trust_env=False, timeout=20) as client:
        names = ("FastAPI", "Laravel Rust")
        with ExitStack() as stack:
            bases = []
            for name in names:
                port = free_port()
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
                bases.append(origin(port))
            compare_contract(client, bases, fixture_origin)
            quotas(client, [bases[-1]], shared=False)

        if args.redis_url:
            with ExitStack() as stack, Redis.from_url(args.redis_url, socket_timeout=5) as database:
                assert database.ping() and database.dbsize() == 0, "Use an empty test Redis database"
                bases = []
                for name in (*names, "Laravel Rust"):
                    port = free_port()
                    stack.enter_context(service(name, binary, port, source_port, False, redis_url=args.redis_url, probe="/"))
                    bases.append(origin(port))
                quotas(client, bases, shared=True)
                assert database.zcard("ratelimit:audit:ip:198.18.7.1") == 30
                assert database.zcard(f"ratelimit:account_analysis:account:{ACCOUNTS['chat-quota']}") == 15


if __name__ == "__main__":
    main()
