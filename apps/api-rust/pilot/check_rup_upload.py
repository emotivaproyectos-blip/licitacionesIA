"""Compare the FastAPI and Laravel Rust PDF upload routes with synthetic certificates."""

import argparse
from contextlib import ExitStack
from http.client import HTTPConnection, HTTPResponse
import json
import os
from pathlib import Path
import socket
import sys
from unittest.mock import patch
from urllib.parse import urlsplit

import fitz
import httpx
from redis import Redis

from check_rup_extract import SAMPLE, SHORT, confirm_ai, confirm_heuristics
from check_tender_evaluation import assert_limited, compare_status, headers
from compare import HERE, HOST, SOURCE, free_port, origin, server, service
from evaluation_fixture import ACCOUNTS, ANON_KEY, GEMINI_KEY, GEMINI_MODEL, SERVICE_KEY


UPLOAD = "/api/v1/rup/upload-extract"
TEXT = "/api/v1/rup/extract"
FILE_LIMIT = 15 * 1024 * 1024
BODY_LIMIT = FILE_LIMIT + 64 * 1024
INVALID = "El documento es inválido o supera los límites de procesamiento."


def make_pdf(pages, *, password=None, width=595, height=842, fontsize=10):
    with fitz.open() as document:
        for text in pages:
            page = document.new_page(width=width, height=height)
            if text:
                page.insert_text((32, 42), text, fontsize=fontsize)
        options = {"encryption": fitz.PDF_ENCRYPT_AES_256, "owner_pw": "piloto-propietario", "user_pw": password} if password else {}
        return document.tobytes(**options)


def pdf_text(data):
    with fitz.open(stream=data, filetype="pdf") as document:
        return "\n".join(page.get_text("text") for page in document)


def check_body_rejection(url, *, chunked, multipart=True):
    parsed = urlsplit(url)
    connection = HTTPConnection(parsed.hostname, parsed.port, timeout=20)
    try:
        connection.putrequest("POST", parsed.path)
        if multipart:
            connection.putheader("Content-Type", "multipart/form-data; boundary=pilot")
        if chunked:
            connection.putheader("Transfer-Encoding", "chunked")
            connection.putheader("Authorization", "Bearer rup-upload-slots")
            connection.putheader("X-Forwarded-For", "198.18.20.250")
        else:
            # Check the declared limit before either server invites the client to send the body.
            connection.putheader("Content-Length", str(BODY_LIMIT + 1))
            connection.putheader("Expect", "100-continue")
        connection.endheaders()
        if chunked:
            # A valid initial field followed by an oversized file, sent without Content-Length.
            prefix = b'--pilot\r\nContent-Disposition: form-data; name="file"; filename="largo.pdf"\r\n\r\n'
            first = prefix + b" " * (BODY_LIMIT - len(prefix))
            connection.send(f"{len(first):x}\r\n".encode() + first + b"\r\n1\r\n \r\n0\r\n\r\n")
        response = connection.getresponse()
        assert (response.status, json.loads(response.read())) == (413, {"detail": "La solicitud supera el tamaño permitido."})
    finally:
        connection.close()


def compare_contract(client, urls, source):
    cases = 0

    def check(status, token, **kwargs):
        nonlocal cases
        cases += 1
        try:
            return compare_status(client, urls, status, token, cases, **kwargs)
        except AssertionError as error:
            raise AssertionError(f"PDF upload case {cases}, expected HTTP {status}: {error}") from error

    simple = make_pdf(["Registro Unico de Proponentes"])
    for token, status in ((None, 401), ("expired", 401), ("anonymous", 403), ("wrong-role", 403),
                          ("auth-unavailable", 503), ("invalid-id", 503)):
        check(status, token, files={"file": ("archivo.pdf", simple)})
    for kwargs, message in (
        ({"json": {"file": "pdf"}}, "Adjunta el documento como archivo."),
        ({"headers": {"Content-Type": "multipart/form-data; charset=utf-8"}}, "Missing boundary in multipart."),
        ({"headers": {"Content-Type": "multipart/form-data; boundary=pilot"}}, "Adjunta un documento válido."),
        ({"files": {"archivo": ("archivo.pdf", simple)}}, "Adjunta un documento válido."),
        ({"files": {"file": ("archivo.docx", simple)}}, "Formato de documento no admitido."),
        ({"files": {"file": ("archivo.pdf", b"")}}, "El documento está vacío."),
        ({"files": [("file", ("a.pdf", simple)), ("file", ("b.pdf", simple))]}, "Too many files. Maximum number of files is 1."),
        ({"files": {"file": ("archivo.pdf", simple)}, "data": {"extra": "campo"}}, "Too many fields. Maximum number of fields is 0."),
    ):
        assert check(400, "free", **kwargs).json() == {"detail": message}

    two_pages = make_pdf([SAMPLE[:SAMPLE.index("Radicado")], SAMPLE[SAMPLE.index("Radicado"):]])
    form_headers = {"Content-Type": "multipart/form-data; boundary=pilot"}
    missing_name = b'--pilot\r\nContent-Disposition: form-data; filename="rup.pdf"\r\n\r\ndata\r\n--pilot--\r\n'
    assert check(400, "paid", content=missing_name, headers=form_headers).json() == {
        "detail": 'The Content-Disposition header field "name" must be provided.',
    }
    incomplete = b'--pilot\r\nContent-Disposition: form-data; name="file"; filename="rup.pdf"\r\n\r\ndata'
    assert check(400, "paid", content=incomplete, headers=form_headers).json() == {"detail": "Adjunta un documento válido."}
    fake = check(422, "paid", files={"file": ("falso.pdf", b"Texto sin firma PDF", "application/pdf")})
    assert fake.json() == {"detail": INVALID}
    assert check(422, "paid", files={"file": ("incompleto.pdf", b"%PDF-1.7\ncontenido incompleto\n%%EOF")}).json() == fake.json()
    encrypted = make_pdf(["Certificado de prueba"], password="clave-de-prueba")
    assert check(422, "paid", files={"file": ("cifrado.pdf", encrypted)}).json() == fake.json()
    assert check(422, "paid", files={"file": ("101-paginas.pdf", make_pdf([""] * 101))}).json() == fake.json()
    lots_of_text = make_pdf([("Resumen de experiencia del proponente. " * 3 + "\n") * 120] * 20,
                            width=900, height=1000, fontsize=6)
    assert len(pdf_text(lots_of_text)) > 250000
    assert check(422, "paid", files={"file": ("texto-largo.pdf", lots_of_text)}).json() == fake.json()
    oversized = check(413, "paid", files={"file": ("largo.pdf", bytes(FILE_LIMIT + 1))})
    assert oversized.json() == {"detail": "El documento supera el límite de 15 MB."}
    for url in urls:
        check_body_rejection(url, chunked=False, multipart=False)
        check_body_rejection(url, chunked=False)
        check_body_rejection(url, chunked=True)

    sample = check(200, "unsubscribed", files={"file": ("carpeta\\RUP del Valle Ñ.PDF", two_pages, "application/octet-stream")})
    assert confirm_ai(sample)["raw_text_length"] == len(pdf_text(two_pages))
    assert sample.headers["x-ratelimit-limit"] == "8" and sample.headers["x-ratelimit-remaining"] == "7"
    fallback_pdf = make_pdf([SAMPLE[:SAMPLE.index("Radicado")], SAMPLE[SAMPLE.index("Radicado"):] + "MODO_AGOTADO"])
    fallback = check(200, "unsubscribed", files={"file": ("RUP sin proveedor.pdf", fallback_pdf)})
    assert confirm_heuristics(fallback)["raw_text_length"] == len(pdf_text(fallback_pdf))
    short = check(200, "unsubscribed", files={"file": ("rup_NORTE_SAS.pdf", simple)})
    assert short.json()["company_name"] == "NORTE S.A.S." and short.json()["raw_text_length"] == len(pdf_text(simple))
    blank = check(200, "unsubscribed", files={"file": ("rup_sin_texto.pdf", make_pdf([""]))})
    assert blank.json()["raw_text_length"] == 0 and blank.json()["extracted_with_ai"] is False
    max_pages = check(200, "unsubscribed", files={"file": ("rup_cien_paginas.pdf", make_pdf([""] * 100))})
    assert max_pages.json()["raw_text_length"] == 99

    calls = client.get(source + "/calls/rup").json()
    assert len(calls) == 4 and calls[::2] == calls[1::2]
    prompt = calls[0]["payload"]["contents"][0]["parts"][0]["text"]
    assert pdf_text(two_pages) in prompt and "NOMBRE DEL ARCHIVO: RUP del Valle Ñ.PDF" in prompt

    web = "https://emotiva-licitia-web.onrender.com"
    preflight = client.options(urls[-1], headers={"Origin": web, "Access-Control-Request-Method": "POST",
                                                  "Access-Control-Request-Headers": "authorization,content-type"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == web
    print(f"{cases + 3} PDF upload cases match FastAPI, including the full extracted text sent to Gemini", flush=True)
    return simple


def check_slots(client, urls, pdf):
    body = b'--pilot\r\nContent-Disposition: form-data; name="file"; filename="rup.pdf"\r\n\r\n' + pdf + b"\r\n--pilot--\r\n"
    for url in urls:
        port = urlsplit(url).port
        upload_headers = (f"POST {UPLOAD} HTTP/1.1\r\nHost: {HOST}:{port}\r\nExpect: 100-continue\r\nConnection: close\r\n"
                          "Authorization: Bearer rup-upload-slots\r\nX-Forwarded-For: 198.18.21.1\r\n"
                          f"Content-Type: multipart/form-data; boundary=pilot\r\nContent-Length: {len(body)}\r\n\r\n").encode()
        with ExitStack() as stack:
            connections = [stack.enter_context(socket.create_connection((HOST, port), timeout=15)) for _ in range(2)]
            for connection in connections:
                connection.sendall(upload_headers)
                with connection.makefile("rb", buffering=0) as reader:
                    status = reader.readline()
                    assert b" 100 " in status, status
                    assert reader.readline() == b"\r\n"
            blocked = client.post(url, headers=headers("rup-upload-slots", "198.18.21.2"), files={"file": ("rup.pdf", pdf)})
            assert blocked.status_code == 429 and blocked.json() == {"detail": "Hay documentos en procesamiento. Vuelve a intentar en unos segundos."}
            for connection in connections:
                connection.sendall(body)
                with HTTPResponse(connection) as response:
                    response.begin()
                    assert response.status == 200 and json.loads(response.read())["raw_text_length"] == len(pdf_text(pdf))
    print("Both backends enforce two simultaneous PDF uploads per process", flush=True)


def check_quotas(client, bases, pdf, *, shared):
    for base in bases:
        assert client.post(base + UPLOAD, headers=headers(None, "198.18.22.2")).status_code == 401
    ip = "198.18.22.1"
    for index in range(18):
        response = client.post(bases[index % len(bases)] + UPLOAD, headers=headers(None, ip))
        if index < 15:
            assert response.status_code == 401
        else:
            assert_limited(response, 15, shared=shared)
    assert client.post(bases[-1] + TEXT, headers=headers(None, ip), json=SHORT).status_code == 401

    # FastAPI reserves the document quota before validating the multipart file.
    first = client.post(bases[0] + UPLOAD, headers=headers("rup-quota", "198.18.23.1"), json={})
    assert first.status_code == 400 and "x-ratelimit-limit" not in first.headers
    for index in range(1, 11):
        base = bases[index % len(bases)]
        path = "/api/v1/proponent-profile/upload-extract" if index == 4 else (UPLOAD if index % 2 == 0 else TEXT)
        token = "rup-quota-refreshed" if index % 2 else "rup-quota"
        payload = {"files": {"file": ("rup.pdf", pdf)}} if path != TEXT else {"json": SHORT}
        result = client.post(base + path, headers=headers(token, f"198.18.23.{index + 1}"), **payload)
        if index < 8:
            assert result.status_code == 200 and result.headers["x-ratelimit-remaining"] == str(7 - index)
        else:
            assert_limited(result, 8, shared=shared)
    print(f"{'Redis' if shared else 'Local'} quotas: upload 15/18 by IP, RUP and profile jointly 8/11 by account", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--redis-url", help="Dedicated, empty local Redis database")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    source_port = free_port()
    fixture_origin = origin(source_port)
    fixture = [sys.executable, "-m", "uvicorn", "rup_fixture:app", "--host", HOST, "--port", str(source_port), "--log-level", "warning"]
    env = {"SUPABASE_URL": fixture_origin, "SUPABASE_ANON_KEY": ANON_KEY, "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY,
           "LICITIA_GEMINI_ORIGIN": fixture_origin, "GEMINI_API_KEY2": GEMINI_KEY, "GEMINI_MODEL": GEMINI_MODEL, "GEMINI_RUP_MODEL": "",
           "PYTHONPATH": str(HERE.parents[1] / "api")}
    names = ("FastAPI", "Laravel Rust")
    with patch.dict(os.environ, env), server(fixture, source_port, SOURCE, working_dir=HERE), httpx.Client(trust_env=False, timeout=25) as client:
        with ExitStack() as stack:
            bases = []
            for name in names:
                port = free_port()
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
                bases.append(origin(port))
            urls = [base + UPLOAD for base in bases]
            pdf = compare_contract(client, urls, fixture_origin)
            check_slots(client, urls, pdf)
            check_quotas(client, [bases[-1]], pdf, shared=False)

        if args.redis_url:
            with ExitStack() as stack, Redis.from_url(args.redis_url, socket_timeout=5) as database:
                assert database.ping() and database.dbsize() == 0, "Use an empty test Redis database"
                bases = []
                for name in (*names, "Laravel Rust"):
                    port = free_port()
                    stack.enter_context(service(name, binary, port, source_port, False, redis_url=args.redis_url, probe="/"))
                    bases.append(origin(port))
                check_quotas(client, bases, pdf, shared=True)
                assert database.zcard("ratelimit:rup_file:ip:198.18.22.1") == 15
                assert database.zcard(f"ratelimit:account_document:account:{ACCOUNTS['rup-quota']}") == 8


if __name__ == "__main__":
    main()
