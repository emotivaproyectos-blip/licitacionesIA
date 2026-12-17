"""Compare the original FastAPI tender chat with Laravel Rust over HTTP."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

import httpx
from redis import Redis

from check_tender_evaluation import assert_limited, compare_status, headers
from compare import HERE, SOURCE, free_port, origin, server, service
from evaluation_fixture import ACCOUNTS, ANON_KEY, GEMINI_KEY, GEMINI_MODEL, GEMINI_SUMMARY, SERVICE_KEY


CHAT_PATH = "/api/v1/chat/tender-query"
EVALUATE_PATH = "/api/v1/tenders/evaluate"
QUERY = {"query": "¿Qué debo revisar?"}
CONTEXT = {
    "tender_id": "id-ignorado",
    "query": "  ¿Qué debo revisar?  ",
    "tender_data": {"secop_id": "CO1.REQ.987654", "entity_name": "Entidad del piloto", "title": "Pliego de prueba",
                    "source_platform": "SECOP_II", "budget_cop": 987654321.5, "budget_smmlv": 800.5,
                    "closing_date": "2026-12-30", "min_liquidity_required": 1.25, "max_debt_allowed": 0.61,
                    "min_smmlv_required": 350, "required_unspsc": ["81111500", 80101500]},
    "company_profile": {"name": "Compañía del piloto", "nit": "123-4", "current_assets": 200,
                        "current_liabilities": 100, "total_assets": 400, "total_liabilities": 121,
                        "smmlv_experience": 777, "unspsc_codes": ["80101500"]},
    "provider": "openai",
    "model": "ignorar-modelo-del-cliente",
}


def compare_contract(client, bases, fixture_origin):
    urls = [base + CHAT_PATH for base in bases]
    for index, (token, status) in enumerate((
        (None, 401), ("expired", 401), ("anonymous", 403), ("wrong-role", 403), ("free", 403),
        ("unsubscribed", 403), ("plan-unavailable", 503), ("auth-unavailable", 503), ("invalid-id", 503),
    ), 1):
        rejected = compare_status(client, urls, status, token, index, json=QUERY)
        assert "x-ratelimit-limit" not in rejected.headers
    compare_status(client, urls, 403, "free", 10, json={})
    assert client.get(fixture_origin + "/calls/gemini").json() == []

    ok = {"answer": GEMINI_SUMMARY, "model_used": GEMINI_MODEL, "provider": "google", "success": True, "error_detail": None}
    enterprise = compare_status(client, urls, 200, "paid", 11, json=CONTEXT)
    assert enterprise.json() == ok and enterprise.headers["x-ratelimit-limit"] == "15"
    assert enterprise.headers["x-ratelimit-remaining"] == "14" and enterprise.headers["x-ratelimit-reset"] == "60"
    pyme = compare_status(client, urls, 200, "pyme", 12, json=QUERY)
    assert pyme.json() == ok
    calls = client.get(fixture_origin + "/calls/gemini").json()
    assert len(calls) == 4
    for original, migrated in zip(calls[::2], calls[1::2], strict=True):
        assert original["generationConfig"] == migrated["generationConfig"]
        expected = original["contents"][0]["parts"][0]["text"]
        actual = migrated["contents"][0]["parts"][0]["text"]
        assert (expected.partition("DATOS DEL PROCESO")[2]
                == actual.partition("DATOS DEL PROCESO")[2])
    text = calls[0]["contents"][0]["parts"][0]["text"]
    assert all(part in text for part in ("- Proceso: CO1.REQ.987654", "$987,654,322 COP (800.5 SMMLV)",
                                         "- Liquidez Actual: 2.00", "- Endeudamiento Actual: 30.2%",
                                         "- Códigos UNSPSC Exigidos: 81111500, 80101500", '\n"¿Qué debo revisar?"\n'))

    compare_status(client, urls, 400, "paid", 13, json={"query": "\t \n"})
    compare_status(client, urls, 422, "paid", 14, json={})
    compare_status(client, urls, 422, "paid", 15, json={"query": 17, "tender_id": False, "tender_data": [],
                                                         "company_profile": 3, "provider": 5, "model": {}})
    compare_status(client, urls, 422, "paid", 16, json={"query": "á" * 4001})
    compare_status(client, urls, 422, "paid", 17, content=b"null", headers={"Content-Type": "application/json"})
    compare_status(client, urls, 422, None, 18, content=b"{invalid", headers={"Content-Type": "application/json"})
    accepted = compare_status(client, urls, 200, "paid", 19, json={"query": "á" * 4000, "tender_id": None,
                                                                   "tender_data": None, "company_profile": None,
                                                                   "model": None, "provider": None})
    assert accepted.headers["x-ratelimit-remaining"] == "13"

    body = json.dumps(QUERY).encode()
    body += b" " * (65536 - len(body))
    compare_status(client, urls, 200, "paid", 20, content=body, headers={"Content-Type": "application/json"})
    too_large = compare_status(client, urls, 413, None, 21, content=body + b" ")
    for url in urls:
        streamed = client.post(url, content=iter([body, b" "]))
        assert streamed.status_code == 413 and streamed.json() == too_large.json()

    for index, (query, message) in enumerate((
        ("simular error de cuota", "Error de Gemini (429). Verifica la clave GEMINI_API_KEY2, el modelo y la cuota."),
        ("simular respuesta vacía", "Gemini no devolvió contenido utilizable."),
    ), 22):
        fallback = compare_status(client, urls, 200, "paid", index, json={**CONTEXT, "query": query}).json()
        assert fallback == {**fallback, "success": True, "provider": "licitia-legal-engine",
                            "model_used": "expert-legal-fallback-rules", "error_detail": message}
        assert "CO1.REQ.987654" in fallback["answer"] and "Compañía del piloto" in fallback["answer"]

    for url in urls:
        malformed_context = client.post(url, headers=headers("pyme", "198.18.1.24"),
                                        json={**QUERY, "tender_data": {"budget_cop": "indefinido"}})
        assert malformed_context.status_code == 500 and malformed_context.text == "Internal Server Error"

    web = "https://emotiva-licitia-web.onrender.com"
    preflight = client.options(urls[-1], headers={"Origin": web, "Access-Control-Request-Method": "POST",
                                                  "Access-Control-Request-Headers": "authorization,content-type"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web
    compressed = client.post(urls[-1], headers={**headers("paid", "198.18.1.25"), "Origin": web, "Accept-Encoding": "gzip"},
                             json={**CONTEXT, "query": "simular error de cuota"})
    assert compressed.headers["access-control-allow-origin"] == web
    assert compressed.headers["content-encoding"] == "gzip" and compressed.json()["success"]
    print("Original chat contract, authorization, quotas and fallback verified against FastAPI", flush=True)


def check_tender_facts(client, rust_url, fixture_origin):
    calls_before = len(client.get(fixture_origin + "/calls/gemini").json())
    data = {**CONTEXT, "tender_data": {
        **CONTEXT["tender_data"], "closing_date": "2026-12-24T01:00:00Z",
        "budget_cop": 1185158659.47, "requires_secop_verification": True,
    }}
    for index, question in enumerate((
        "¿Qué fecha de cierre y presupuesto ves? ¿La experiencia se confirma en el pliego?",
        "Responde solo: fecha de cierre y presupuesto oficial. No analices experiencia ni RUP.",
    ), 1):
        resp = client.post(rust_url + CHAT_PATH, headers=headers("pyme", f"198.18.3.{index}"),
                           json={**data, "query": question})
        assert resp.status_code == 200 and resp.headers["x-ratelimit-limit"] == "15"
        result = resp.json()
        assert result["model_used"] == "licitia-tender-data" and result["error_detail"] is None
        assert "23/12/2026 a las 20:00" in result["answer"]
        assert "$1.185.158.659,47 COP" in result["answer"] and "592.5 SMMLV" not in result["answer"]
    absent = client.post(rust_url + CHAT_PATH, headers=headers("pyme", "198.18.3.3"),
                         json={"query": "¿Cuál es el presupuesto oficial y la fecha de cierre?",
                               "tender_data": {"budget_cop": 0, "closing_date": "sin fecha"}})
    assert absent.status_code == 200 and absent.json()["answer"].count("No consta en la ficha.") == 2
    assert len(client.get(fixture_origin + "/calls/gemini").json()) == calls_before
    legal = client.post(rust_url + CHAT_PATH, headers=headers("pyme", "198.18.3.4"),
                        json={**data, "query": "¿Pueden ampliar la fecha de cierre por adenda?"})
    assert legal.status_code == 200 and legal.json()["provider"] == "google"
    print("Rust returns the exact tender facts without Gemini and keeps legal questions on the analysis path", flush=True)


def check_quotas(client, bases, *, shared):
    ip = "198.18.4.1"
    if shared:
        for base in bases:
            assert client.post(base + CHAT_PATH, headers=headers(None, "198.18.4.2"), json=QUERY).status_code == 401
    ip_results = [client.post(bases[index % len(bases)] + CHAT_PATH, headers=headers(None, ip), json=QUERY) for index in range(33)]
    assert [response.status_code for response in ip_results[:30]] == [401] * 30
    for response in ip_results[30:]:
        assert_limited(response, 30, shared=shared)
    # The IP limits are separate, even though the account quota is shared.
    evaluation_body = {"organization_id": "fixture", "tender_id": "fixture"}
    assert client.post(bases[0] + EVALUATE_PATH, headers=headers(None, ip), json=evaluation_body).status_code == 401

    for index in range(19):
        base = bases[index % len(bases)]
        path, payload = (CHAT_PATH, QUERY) if index % 2 == 0 else (EVALUATE_PATH, evaluation_body)
        token = "chat-quota" if index % 3 else "chat-quota-refreshed"
        response = client.post(base + path, headers=headers(token, f"198.18.5.{index + 1}"), json=payload)
        if index < 15:
            assert response.status_code == 200, (index, response.status_code, response.text)
            assert response.headers["x-ratelimit-remaining"] == str(14 - index)
        else:
            assert_limited(response, 15, shared=shared)
    print(f"{'Redis' if shared else 'Local'} quotas: chat 30/33 by IP; chat and evaluation jointly 15/19 by account", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--redis-url", help="Dedicated, empty local Redis database")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    fixture_origin = origin(source_port)
    fixture = [sys.executable, "-m", "uvicorn", "evaluation_fixture:app", "--host", "127.0.0.1",
               "--port", str(source_port), "--log-level", "warning"]
    env = {"SUPABASE_URL": fixture_origin + "/rest/v1/", "SUPABASE_ANON_KEY": ANON_KEY,
           "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY, "LICITIA_GEMINI_ORIGIN": fixture_origin,
           "GEMINI_API_KEY2": GEMINI_KEY, "GEMINI_MODEL": GEMINI_MODEL}
    with patch.dict(os.environ, env), server(fixture, source_port, SOURCE, working_dir=HERE), \
         httpx.Client(trust_env=False, timeout=15) as client:
        names = ("FastAPI", "Laravel Rust")
        with ExitStack() as stack:
            bases = []
            for name in names:
                port = free_port()
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
                bases.append(origin(port))
            compare_contract(client, bases, fixture_origin)
            check_tender_facts(client, bases[-1], fixture_origin)
            check_quotas(client, [bases[-1]], shared=False)

        if args.redis_url:
            with ExitStack() as stack, Redis.from_url(args.redis_url, socket_timeout=5) as database:
                assert database.ping() and database.dbsize() == 0, "Use an empty test Redis database"
                bases = []
                for name in (*names, "Laravel Rust"):
                    port = free_port()
                    stack.enter_context(service(name, binary, port, source_port, False, redis_url=args.redis_url, probe="/"))
                    bases.append(origin(port))
                check_quotas(client, bases, shared=True)
                assert database.zcard("ratelimit:chat:ip:198.18.4.1") == 30
                assert database.zcard(f"ratelimit:account_analysis:account:{ACCOUNTS['chat-quota']}") == 15


if __name__ == "__main__":
    main()
