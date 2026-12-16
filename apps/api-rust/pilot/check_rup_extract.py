"""Compare the original FastAPI RUP text extractor with Laravel Rust over HTTP."""

import argparse
from contextlib import ExitStack
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch
from urllib.parse import urlsplit

import httpx
from redis import Redis

from check_tender_evaluation import assert_limited, compare_status, headers
from compare import HERE, SOURCE, free_port, origin, server, service
from evaluation_fixture import ACCOUNTS, ANON_KEY, GEMINI_KEY, GEMINI_MODEL, SERVICE_KEY
from rup_fixture import LEGACY_MODEL, RUP_MODEL_OVERRIDE


PATH = "/api/v1/rup/extract"
UPLOAD = "/api/v1/rup/upload-extract"
EVALUATE = "/api/v1/tenders/evaluate"
SHORT = {"text": "Certificado de prueba RUP", "filename": "rup_NORTE_SAS.pdf"}
SAMPLE = """Certificado sintético para el piloto de extracción
Cámara de Comercio de Bogotá
Razón Social: Servicios del Valle S.A.S.
NIT: 900.123.456-7
Activo Corriente: $ 1.250.000,50
Pasivo Corriente: $ 500.000,00
Activo Total: $ 2.500.000,00
Pasivo Total: $ 1.000.000,00
Patrimonio Total: $ 1.500.000,00
Utilidad Operacional: $ 240.000,00
Gastos de Intereses: $ 60.000,00
Radicado 72101234
CÓDIGOS UNSPSC: 80101500 81111500 80101500 99000000 20201111
---
Valor: 100,4 SMMLV
Cuantía: 50,2 SMMLV
"""


def confirm_heuristics(response):
    data = response.json()
    assert data["extracted_with_ai"] is False and data["notes"] is None
    assert data["company_name"] == "Servicios del Valle S.A.S." and data["nit"] == "900.123.456-7"
    assert data["chamber_of_commerce"] == "Cámara de Comercio de Bogotá" and data["contracts_count"] == 0
    assert (data["current_assets"], data["liquidity"], data["debt_ratio"], data["coverage_ratio"], data["smmlv_experience"]) == (
        1250000.50, 2.5, 40.0, 4.0, 150.6,
    )
    assert data["unspsc_codes"] == ["80101500", "81111500"]
    return data


def confirm_ai(response):
    data = response.json()
    assert data["extracted_with_ai"] is True
    assert data["company_name"] == "Construcciones del piloto S.A.S." and data["matricula_rup"] == "RUP-1020"
    assert data["expedition_date"] == "16/12/2026" and data["patrimony"] == 9840000.0
    assert (data["liquidity"], data["debt_ratio"], data["coverage_ratio"], data["smmlv_experience"], data["contracts_count"]) == (2.5, 34.4, 4, 230.25, 3)
    assert data["unspsc_codes"] == ["80101500", "81111500", "20201111"]
    assert data["roe"] is None and data["roa"] is None
    return data


def check_body_rejection(url, *, chunked):
    parsed = urlsplit(url)
    connection = HTTPConnection(parsed.hostname, parsed.port, timeout=10)
    try:
        connection.putrequest("POST", parsed.path)
        if chunked:
            connection.putheader("Transfer-Encoding", "chunked")
        else:
            # Both servers can reject this length before the client sends the body.
            connection.putheader("Content-Length", str(1024 * 1024 + 1))
            connection.putheader("Expect", "100-continue")
        connection.endheaders()
        if chunked:
            connection.send(b"100000\r\n" + b" " * (1024 * 1024) + b"\r\n1\r\n \r\n0\r\n\r\n")
        response = connection.getresponse()
        assert response.status == 413 and json.loads(response.read()) == {"detail": "La solicitud supera el tamaño permitido."}
    finally:
        connection.close()


def check_contract(client, urls, fixture_origin):
    cases = 0

    def check(status, token, **kwargs):
        nonlocal cases
        cases += 1
        return compare_status(client, urls, status, token, cases, **kwargs)

    for token, status in ((None, 401), ("expired", 401), ("anonymous", 403), ("wrong-role", 403),
                          ("auth-unavailable", 503), ("invalid-id", 503)):
        check(status, token, json=SHORT)
    check(401, None, json={})
    check(422, "free", json={"filename": "a.pdf"})
    check(422, "free", json={"text": None, "filename": 2})
    check(422, "free", json={**SHORT, "filename": "ñ" * 256})
    check(422, "free", json={"text": "á" * 250001})
    check(422, "free", json=[])
    check(422, "free", content=b"null", headers={"Content-Type": "application/json"})
    check(422, None, content=b"{invalid", headers={"Content-Type": "application/json"})
    check(400, "free", json={"text": "  123456789  "})
    check(400, "free", json={"text": " \t\n "})
    short = check(200, "free", json=SHORT)
    assert short.headers["x-ratelimit-limit"] == "8" and short.headers["x-ratelimit-remaining"] == "7"
    assert short.json()["company_name"] == "NORTE S.A.S." and short.json()["extracted_with_ai"] is False
    defaults = check(200, "free", json={"text": "1234567890"})
    assert defaults.json()["company_name"] == "CERTIFICADO RUP"
    null_filename = check(200, "free", json={"text": "1234567890", "filename": None})
    assert null_filename.json()["company_name"] is None
    max_text = SHORT["text"].ljust(250000, "\u3000")
    exact_chars = check(200, "free", json={"text": max_text, "filename": "ñ" * 255})
    assert exact_chars.json()["raw_text_length"] == 250000 and exact_chars.json()["extracted_with_ai"] is False
    exact_bytes = json.dumps(SHORT).encode().ljust(1024 * 1024, b" ")
    check(200, "free", content=exact_bytes, headers={"Content-Type": "application/json"})
    for url in urls:
        check_body_rejection(url, chunked=False)
        check_body_rejection(url, chunked=True)
    assert client.get(fixture_origin + "/calls/rup").json() == []

    windows_text = SAMPLE.replace("\n", "\r\n")
    ai = check(200, "free", json={"text": windows_text, "filename": "piloto Ñ.pdf"})
    assert confirm_ai(ai)["raw_text_length"] == len(windows_text)
    calculated = check(200, "free", json={"text": SAMPLE + "MODO_RATIOS"})
    assert confirm_ai(calculated)["debt_ratio"] == 34.4
    max_prompt = "á" * 25000 + "NO DEBE SALIR EN EL PROMPT"
    truncated = check(200, "free", json={"text": max_prompt, "filename": None})
    assert confirm_ai(truncated)["raw_text_length"] == len(max_prompt)
    for mode in ("MODO_SIN_MODELO", "MODO_AGOTADO", "MODO_SIN_CANDIDATOS", "MODO_JSON_INVALIDO", "MODO_TIPO_INVALIDO"):
        confirm_heuristics(check(200, "paid", json={"text": SAMPLE + mode}))
    explicit = SAMPLE + "\nÍndice de Liquidez: 1,55\nEndeudamiento: 0,42\nTotal SMMLV: 224,5\nMODO_AGOTADO"
    indicators = check(200, "paid", json={"text": explicit}).json()
    assert (indicators["liquidity"], indicators["debt_ratio"], indicators["smmlv_experience"]) == (1.55, 0.42, 224.5)
    empty_object = check(200, "unsubscribed", json={"text": SAMPLE + "MODO_OBJETO_VACIO"}).json()
    assert empty_object["extracted_with_ai"] and empty_object["chamber_of_commerce"] == "Cámara de Comercio"

    calls = client.get(fixture_origin + "/calls/rup").json()
    assert len(calls) == 20 and all(call["model"] == LEGACY_MODEL for call in calls)
    for baseline, rust in zip(calls[::2], calls[1::2], strict=True):
        expected = baseline["payload"]["contents"][0]["parts"][0]["text"]
        actual = rust["payload"]["contents"][0]["parts"][0]["text"]
        mismatch = next((index for index, (left, right) in enumerate(zip(expected, actual)) if left != right), min(len(actual), len(expected)))
        assert baseline == rust, (len(expected), len(actual), mismatch, repr(expected[mismatch:mismatch + 55]), repr(actual[mismatch:mismatch + 55]))
    prompt = calls[0]["payload"]["contents"][0]["parts"][0]["text"]
    assert windows_text in prompt and "NOMBRE DEL ARCHIVO: piloto Ñ.pdf" in prompt
    limited_prompt = calls[4]["payload"]["contents"][0]["parts"][0]["text"]
    assert "á" * 25000 in limited_prompt and "NO DEBE SALIR EN EL PROMPT" not in limited_prompt
    assert "NOMBRE DEL ARCHIVO: Certificado_RUP.pdf" in limited_prompt

    web = "https://emotiva-licitia-web.onrender.com"
    preflight = client.options(urls[-1], headers={"Origin": web, "Access-Control-Request-Method": "POST",
                                                  "Access-Control-Request-Headers": "authorization,content-type"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web
    print(f"{cases + 2} RUP extraction cases match FastAPI, including complete Gemini payloads and local fallback", flush=True)


def quotas(client, bases, *, shared):
    ip = "198.18.9.1"
    for base in bases:
        assert client.post(base + PATH, headers=headers(None, "198.18.9.2"), json=SHORT).status_code == 401
    for index in range(23):
        response = client.post(bases[index % len(bases)] + PATH, headers=headers(None, ip), json=SHORT)
        if index < 20:
            assert response.status_code == 401
        else:
            assert_limited(response, 20, shared=shared)

    for index in range(11):
        token = "rup-quota" if index % 2 == 0 else "rup-quota-refreshed"
        base = bases[index % len(bases)]
        response = client.post(base + PATH, headers=headers(token, f"198.18.10.{index + 1}"), json=SHORT)
        if index < 8:
            assert response.status_code == 200 and response.headers["x-ratelimit-remaining"] == str(7 - index)
        else:
            assert_limited(response, 8, shared=shared)
    independent = client.post(bases[-1] + EVALUATE, headers=headers("rup-quota", ip),
                              json={"organization_id": "fixture", "tender_id": "fixture"})
    assert independent.status_code == 200 and independent.headers["x-ratelimit-limit"] == "15"
    if shared:
        upload = client.post(bases[0] + UPLOAD, headers=headers("rup-quota", "198.18.10.50"))
        assert_limited(upload, 8, shared=True)
    print(f"{'Redis' if shared else 'Local'} quotas: 20/23 by IP and 8/11 by account; analysis budget remains separate", flush=True)


def configured_model(client, binary, source_port, fixture_origin):
    port = free_port()
    with patch.dict(os.environ, {"GEMINI_RUP_MODEL": RUP_MODEL_OVERRIDE}), \
         service("Laravel Rust", binary, port, source_port, False, probe="/"):
        result = client.post(origin(port) + PATH, headers=headers("free", "198.18.11.1"), json={"text": SAMPLE})
        result.raise_for_status()
        confirm_ai(result)
        assert client.get(fixture_origin + "/calls/rup").json()[-1]["model"] == RUP_MODEL_OVERRIDE
    print("RUP-specific Gemini model configuration verified", flush=True)


def no_key(client, binary, names, source_port, fixture_origin):
    count = len(client.get(fixture_origin + "/calls/rup").json())
    with patch.dict(os.environ, {"GEMINI_API_KEY2": "", "GEMINI_API_KEY": ""}), ExitStack() as stack:
        urls = []
        for name in names:
            port = free_port()
            stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
            urls.append(origin(port) + PATH)
        confirm_heuristics(compare_status(client, urls, 200, "free", 99, json={"text": SAMPLE}))
    assert len(client.get(fixture_origin + "/calls/rup").json()) == count
    print("Full local extraction without Gemini credentials matches FastAPI", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--redis-url", help="Dedicated, empty local Redis database")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    fixture_origin = origin(source_port)
    fixture = [sys.executable, "-m", "uvicorn", "rup_fixture:app", "--host", "127.0.0.1", "--port", str(source_port), "--log-level", "warning"]
    env = {"SUPABASE_URL": fixture_origin, "SUPABASE_ANON_KEY": ANON_KEY, "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY,
           "LICITIA_GEMINI_ORIGIN": fixture_origin, "GEMINI_API_KEY2": GEMINI_KEY, "GEMINI_MODEL": GEMINI_MODEL, "GEMINI_RUP_MODEL": ""}
    names = ("FastAPI", "Laravel Rust")
    with patch.dict(os.environ, env), server(fixture, source_port, SOURCE, working_dir=HERE), \
         httpx.Client(trust_env=False, timeout=20) as client:
        with ExitStack() as stack:
            bases = []
            for name in names:
                port = free_port()
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
                bases.append(origin(port))
            check_contract(client, [base + PATH for base in bases], fixture_origin)
            quotas(client, [bases[-1]], shared=False)
        configured_model(client, binary, source_port, fixture_origin)
        no_key(client, binary, names, source_port, fixture_origin)

        if args.redis_url:
            with ExitStack() as stack, Redis.from_url(args.redis_url, socket_timeout=5) as database:
                assert database.ping() and database.dbsize() == 0, "Use an empty test Redis database"
                bases = []
                for name in (*names, "Laravel Rust"):
                    port = free_port()
                    stack.enter_context(service(name, binary, port, source_port, False, redis_url=args.redis_url, probe="/"))
                    bases.append(origin(port))
                quotas(client, bases, shared=True)
                assert database.zcard("ratelimit:rup_text:ip:198.18.9.1") == 20
                assert database.zcard(f"ratelimit:account_document:account:{ACCOUNTS['rup-quota']}") == 8


if __name__ == "__main__":
    main()
