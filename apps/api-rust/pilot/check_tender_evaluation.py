"""Compare the actual FastAPI tender evaluator with Laravel Rust over HTTP."""

import argparse
import asyncio
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

import httpx
from redis import Redis

from compare import HERE, SOURCE, free_port, origin, server, service
from evaluation_fixture import ACCOUNTS, ANON_KEY, GEMINI_KEY, GEMINI_MODEL, GEMINI_SUMMARY, ORGANIZATION, SERVICE_KEY


PATH = "/api/v1/tenders/evaluate"
BODY = {"organization_id": ORGANIZATION, "tender_id": "tender-fixture"}
DEFAULT_SUMMARY = "La empresa cumple con solvencia los índices financieros y la experiencia RUP requerida en los pliegos de condiciones."
CONTRACT_HEADERS = ("content-type", "www-authenticate", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after")


def headers(token, ip):
    result = {"X-Forwarded-For": ip, "Accept-Encoding": "identity"}
    if token is not None:
        result["Authorization"] = f"Bearer {token}"
    return result


def compare_status(client, urls, status, token, index, **kwargs):
    request_headers = {**headers(token, f"198.18.1.{index}"), **kwargs.pop("headers", {})}
    responses = [client.post(url, headers=request_headers, **kwargs) for url in urls]
    baseline, rust = responses
    assert baseline.status_code == rust.status_code == status, [(item.status_code, item.text) for item in responses]
    assert rust.json() == baseline.json(), (baseline.json(), rust.json())
    for header in CONTRACT_HEADERS:
        assert rust.headers.get(header) == baseline.headers.get(header), (header, baseline.headers, rust.headers)
    return rust


def check_contract(client, urls, fixture_origin):
    free = compare_status(client, urls, 200, "free", 1, json=BODY)
    assert free.headers["x-ratelimit-limit"] == "15"
    assert free.headers["x-ratelimit-reset"] == "60"
    expected = free.json()
    assert expected["summary_reason"] == DEFAULT_SUMMARY and expected["verdict"] == "RECOMMENDED"
    assert all(expected[field] == 100.0 for field in ("overall_score", "financial_score", "experience_score", "legal_score"))
    assert expected["confidence_level"] == 98.5 and len(expected["detailed_reasons"]) == 5
    assert expected["identified_risks"] == expected["missing_documents"] == []

    changed_ids = {"organization_id": "another-org", "tender_id": "another-tender", "model_provider": None, "model_name": None}
    assert compare_status(client, urls, 200, "free", 2, json=changed_ids).json() == expected
    assert compare_status(client, urls, 200, "plan-unavailable", 3, json=BODY).json() == expected
    assert compare_status(client, urls, 200, "unsubscribed", 4, json=BODY).json() == expected
    paid = compare_status(client, urls, 200, "paid", 5, json={**changed_ids, "model_provider": "openai", "model_name": "other-model"})
    assert paid.json() == {**expected, "summary_reason": GEMINI_SUMMARY}
    calls = client.get(fixture_origin + "/calls/gemini").json()
    assert len(calls) == 2 and calls[0] == calls[1], calls
    assert calls[0]["generationConfig"] == {"temperature": 0.2, "maxOutputTokens": 2048}
    prompt = calls[0]["contents"][0]["parts"][0]["text"]
    assert "Veredicto: RECOMMENDED\nPuntaje: 100.0/100" in prompt
    assert "Razones: " + " ".join(expected["detailed_reasons"]) in prompt

    for index, (token, status) in enumerate(((None, 401), ("expired", 401), ("anonymous", 403),
                                             ("wrong-role", 403), ("auth-unavailable", 503), ("invalid-id", 503)), 6):
        rejected = compare_status(client, urls, status, token, index, json=BODY)
        assert "x-ratelimit-limit" not in rejected.headers
    compare_status(client, urls, 401, None, 12, json={})
    compare_status(client, urls, 422, "free", 13, json={"tender_id": 42, "model_provider": False})
    compare_status(client, urls, 422, "free", 14, content=b"null", headers={"Content-Type": "application/json"})
    compare_status(client, urls, 422, "free", 15, json=["unexpected"])
    compare_status(client, urls, 422, "free", 16, content=b"")
    compare_status(client, urls, 422, "free", 17, content=b"text", headers={"Content-Type": "text/plain"})
    compare_status(client, urls, 422, None, 18, content=b"{invalid", headers={"Content-Type": "application/json"})
    compare_status(client, urls, 422, "free", 19, content=b"{", headers={"Content-Type": "application/json"})

    body = json.dumps(BODY).encode()
    exact = body + b" " * (8192 - len(body))
    compare_status(client, urls, 200, "free", 20, content=exact, headers={"Content-Type": "application/vnd.licitia+json"})
    compare_status(client, urls, 413, None, 21, content=exact + b" ")

    for url in urls:
        streamed = client.post(url, content=iter([exact, b" "]))
        assert streamed.status_code == 413 and streamed.json() == {"detail": "La solicitud supera el tamaño permitido."}

    web = "https://emotiva-licitia-web.onrender.com"
    preflight = client.options(urls[-1], headers={"Origin": web, "Access-Control-Request-Method": "POST",
                                                  "Access-Control-Request-Headers": "authorization,content-type"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web
    print("22 evaluation cases match FastAPI, plus Rust CORS preflight (local provider fixtures)", flush=True)


def assert_limited(response, limit, *, shared):
    assert response.status_code == 429, response.text
    seconds = int(response.headers["retry-after"])
    assert seconds == 60 if shared else 1 <= seconds <= 60
    assert response.json() == {"detail": {
        "error": "Demasiadas peticiones (Rate Limit Exceeded)",
        "message": f"Has alcanzado el límite de {limit} peticiones por minuto. Por favor espera {seconds} segundos antes de reintentar.",
        "retry_after_seconds": seconds,
    }}
    assert all(response.headers.get(name) is None for name in CONTRACT_HEADERS if name.startswith("x-ratelimit"))


async def check_quotas(urls, *, shared):
    async with httpx.AsyncClient(trust_env=False, timeout=30) as client:
        ip = "198.18.2.1"
        ip_results = []
        for start in range(0, 34, 9):
            ip_results.extend(await asyncio.gather(*(
                client.post(urls[index % len(urls)], headers=headers(None, ip), json=BODY)
                for index in range(start, min(start + 9, 34))
            )))
        ip_statuses = [response.status_code for response in ip_results]
        assert ip_statuses.count(401) == 30 and ip_statuses.count(429) == 4, ip_statuses
        for response in ip_results:
            if response.status_code == 429:
                assert_limited(response, 30, shared=shared)

        account_results = []
        for start in range(0, 19, 3):
            account_results.extend(await asyncio.gather(*(
                client.post(urls[index % len(urls)], headers=headers("quota" if index % 2 else "quota-refreshed", f"198.18.3.{index + 1}"),
                            json={**BODY, "organization_id": f"org-{index}"})
                for index in range(start, min(start + 3, 19))
            )))
        granted = [response for response in account_results if response.status_code == 200]
        limited = [response for response in account_results if response.status_code == 429]
        assert len(granted) == 15 and len(limited) == 4, [
            (response.status_code, response.headers.get("x-ratelimit-remaining"), response.url.port)
            for response in account_results
        ]
        assert {response.headers["x-ratelimit-remaining"] for response in granted} == {str(i) for i in range(15)}
        for response in limited:
            assert_limited(response, 15, shared=shared)
    print(f"{'Shared Redis' if shared else 'Local process'} quotas: 30/34 by IP and 15/19 by verified account", flush=True)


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
    with patch.dict(os.environ, env), server(fixture, source_port, SOURCE, working_dir=HERE):
        names = ("FastAPI", "Laravel Rust")
        with ExitStack() as stack, httpx.Client(trust_env=False, timeout=15) as client:
            urls = []
            for name in names:
                port = free_port()
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
                urls.append(origin(port) + PATH)
            check_contract(client, urls, fixture_origin)
            asyncio.run(check_quotas([urls[-1]], shared=False))

        if args.redis_url:
            with ExitStack() as stack, Redis.from_url(args.redis_url, socket_timeout=5) as database, \
                 httpx.Client(trust_env=False, timeout=15) as client:
                assert database.ping() and database.dbsize() == 0, "Use an empty test Redis database"
                urls = []
                for name in (*names, "Laravel Rust"):
                    port = free_port()
                    stack.enter_context(service(name, binary, port, source_port, False, redis_url=args.redis_url, probe="/"))
                    urls.append(origin(port) + PATH)
                # Initialize each Redis connection and check the same key before concurrent requests.
                for index, url in enumerate(urls, 1):
                    warmup = client.post(url, headers=headers(None, "198.18.2.2"), json=BODY)
                    assert warmup.status_code == 401, (index, warmup.status_code, warmup.text)
                    count = database.zcard("ratelimit:evaluate:ip:198.18.2.2")
                    assert count == index, (index, count, url)
                asyncio.run(check_quotas(urls, shared=True))
                assert database.zcard("ratelimit:evaluate:ip:198.18.2.1") == 30
                assert database.zcard(f"ratelimit:account_analysis:account:{ACCOUNTS['quota']}") == 15


if __name__ == "__main__":
    main()
