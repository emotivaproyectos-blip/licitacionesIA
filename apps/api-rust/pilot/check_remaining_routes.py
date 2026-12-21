"""Verify profile, diagnosis, support, payments, and alerts using loopback providers."""

import argparse
from contextlib import ExitStack
from hashlib import sha256
from io import BytesIO
from email import policy
from email.parser import Parser
import os
from pathlib import Path
import sys
from unittest.mock import patch
from zipfile import ZipFile

import httpx

from compare import HERE, HOST, SOURCE, free_port, origin, server, service
from evaluation_fixture import ANON_KEY, GEMINI_KEY, GEMINI_MODEL, SERVICE_KEY
from remaining_fixture import (ALERT_TOKEN, DISCUSSION, NOW, ORG, OTHER, PAYMENT, REFERENCE,
                               WOMPI_INTEGRITY, WOMPI_PRIVATE, WOMPI_PUBLIC, WOMPI_SECRET)


PROFILE = "/api/v1/proponent-profile"
WOMPI = "/api/v1/payments"
DIAGNOSIS = "/api/v1/secop/tender-diagnosis"
ALERTS = "/api/v1/alerts/send-digest"
SUPPORT = "/api/v1/support/send-ticket"
AUTH = {"Authorization":"Bearer free"}
ALERT_AUTH = {"Authorization":f"Bearer {ALERT_TOKEN}"}


def read_docx(response):
    assert response.status_code == 200, (response.status_code, response.text[:300])
    assert response.headers["content-type"] == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    with ZipFile(BytesIO(response.content)) as archive:
        assert archive.testzip() is None
        return archive.read("word/document.xml")


def same(responses, status=200, *, omit=()):
    assert all(response.status_code == status for response in responses), [(r.status_code, r.text[:2500]) for r in responses]
    data = [response.json() for response in responses]
    for body in data:
        for key in omit:
            body.pop(key)
    assert all(body == data[0] for body in data), data
    return data[0]


def frontend_preflights(client, base):
    browser_origin = "http://localhost:5173"
    headers = {"Origin":browser_origin,"Access-Control-Request-Method":"POST",
               "Access-Control-Request-Headers":"authorization,content-type"}
    for path in (PROFILE + "/upload-extract", DIAGNOSIS, SUPPORT, WOMPI + "/wompi/integrity-signature"):
        response = client.options(base + path, headers=headers)
        assert response.is_success and response.headers.get("access-control-allow-origin") == browser_origin, (path, response.status_code, response.headers)
        assert response.headers.get("access-control-allow-credentials") == "true"
        allowed = response.headers.get("access-control-allow-headers", "").lower()
        assert "authorization" in allowed and "content-type" in allowed, (path, allowed)


def documents(client, bases):
    templates = [client.get(base + PROFILE + "/template", params={"name":"Proponente Ñ & Compañía", "nit":"900.123.450-1",
                  "email":"proponente@example.test", "department":"Antioquia", "city":"Medellín"}) for base in bases]
    assert all(read_docx(response) == read_docx(templates[0]) for response in templates)
    assert b"900.123.450-1" in read_docx(templates[0])
    assert all(".docx" in response.headers["content-disposition"] for response in templates)
    natural = [client.get(base + PROFILE + "/template", params={"proponent_type":"persona_natural"}) for base in bases]
    assert read_docx(natural[0]) == read_docx(natural[-1])
    assert b"[SOPORTE_CEDULA]" in read_docx(natural[-1])

    same([client.post(base + PROFILE + "/upload-extract") for base in bases], 401)
    files = {"file":("ficha.docx", templates[0].content)}
    results = [client.post(base + PROFILE + "/upload-extract", headers=AUTH, files=files) for base in bases]
    assert all(result.headers["x-ratelimit-limit"] == "8" for result in results), [(r.status_code, r.text[:1500]) for r in results]
    data = []
    for response in results:
        result = response.json()
        result["provenance"].pop("extracted_at")
        assert result["success"] and result["provenance"]["filename"] == "ficha.docx"
        data.append(result)
    assert all(body == data[0] for body in data), data
    import fitz
    with fitz.open() as pdf:
        pdf.new_page().insert_text((50,50), "[NOMBRE_PROPONENTE] Persona del Piloto\n[NUMERO_IDENTIFICACION] 901234567\n[CORREO_CONTACTO] prueba@example.test")
        pdf_bytes = pdf.tobytes()
    pdf_results = [client.post(base + PROFILE + "/upload-extract", headers=AUTH, files={"file":("ficha.pdf", pdf_bytes)}) for base in bases]
    values = []
    for result in pdf_results:
        assert result.status_code == 200, result.text
        body = result.json()
        body["provenance"].pop("extracted_at")
        values.append(body)
    assert all(value == values[0] for value in values), values
    assert values[0]["data"]["contact_email"] == "prueba@example.test", values[0]
    same([client.post(base + PROFILE + "/upload-extract", headers=AUTH, files={"file":("corrupto.docx", b"no zip")}) for base in bases], 422)

    payload = {"profile_data": {**data[0]["data"], "legal_representative":"Ana Pérez"}, "confirmed_by_user":True}
    approved = same([client.post(base + PROFILE + "/confirm", json=payload) for base in bases], omit=("confirmed_at",))
    assert approved["authorized"] and approved["permissions"]["can_access_minima_cuantia"]
    payload["confirmed_by_user"] = False
    same([client.post(base + PROFILE + "/confirm", json=payload) for base in bases], 422)
    payload["confirmed_by_user"] = None
    same([client.post(base + PROFILE + "/confirm", json=payload) for base in bases], 422)
    print("Profile template, DOCX/PDF extraction and confirmation verified", flush=True)


def diagnosis(client, bases, fixtures):
    def checked(batch):
        responses = [client.post(base + DIAGNOSIS, json=batch, headers=AUTH) for base in bases]
        assert all(response.status_code == 200 for response in responses), [(r.status_code, r.text) for r in responses]
        results = [response.json() for response in responses]
        assert results[-1].pop("pending_pages") == [7]
        assert all(result == results[-1] for result in results), results
        return results[-1]

    batch = {"pages":[{"page":7,"text":DISCUSSION + "\nSIMULAR_REINTENTO"}]}
    same([client.post(base + DIAGNOSIS, json=batch) for base in bases], 401)
    rows = checked(batch)
    assert len(rows["requirements"]) == 2 and rows["requirements"][0]["numeral"] == "2.1" and rows["incomplete"]
    assert rows["requirements"][1]["page"] is None
    upstream = [client.get(fixture + "/remaining-state").json()["model_calls"] for fixture in fixtures]
    assert all(len(calls) == 2 and calls[0] == calls[1] for calls in upstream), upstream
    assert upstream[-1][0]["generationConfig"]["responseJsonSchema"]["required"] == ["pages"]
    order = {"pages":[{"page":2,"text":"texto"},{"page":1,"text":"otro"}]}
    same([client.post(base + DIAGNOSIS, json=order, headers=AUTH) for base in bases], 422)
    for invalid in ({"pages":[]}, {"pages":None}, {"pages":[{}, {"page":301,"text":""}, None, {"page":3.5,"text":17}]}):
        same([client.post(base + DIAGNOSIS, json=invalid, headers=AUTH) for base in bases], 422)
    assert checked({"pages":[{"page":"7","text":DISCUSSION}]}) == rows
    print("Diagnosis verified, including literal spans, page coverage and provider retry", flush=True)


def support(client, bases):
    payload = {"company_name":"Empresa de prueba", "sender_email":"test@example.test", "subject":"Consulta", "message":"Caso local"}
    same([client.post(base + SUPPORT, json=payload) for base in bases], omit=("timestamp",))
    same([client.post(base + SUPPORT, json={}) for base in bases], 422)
    print("Support ticket contract verified", flush=True)


def payments(client, bases, fixtures):
    base, fixture = bases[-1], fixtures[-1]
    config = client.get(base + WOMPI + "/wompi/config").json()
    assert config["checkout_available"] and config["environment"] == "sandbox"
    assert config["public_key"] == WOMPI_PUBLIC
    signature_url = base + WOMPI + "/wompi/integrity-signature"
    signature_body = {"reference":REFERENCE, "amount_in_cents":29000000, "plan_id":"pyme",
                      "organization_id":ORG, "billing_cycle":"monthly", "currency":"COP"}
    assert client.post(signature_url, json=signature_body).status_code == 401
    assert client.post(signature_url, headers=AUTH, json={}).status_code == 422
    assert client.post(signature_url, headers=AUTH, json={**signature_body,"amount_in_cents":1000}).status_code == 400
    assert client.post(signature_url, headers={"Authorization":"Bearer paid"}, json=signature_body).status_code == 403
    signature = client.post(signature_url,headers=AUTH,json=signature_body)
    assert signature.status_code==200, signature.text
    assert signature.json()["signature"] == sha256(f"{REFERENCE}29000000COP{WOMPI_INTEGRITY}".encode()).hexdigest()

    endpoint = base + WOMPI + "/subscription/" + ORG
    assert client.get(endpoint).json()["plan_id"] == "free"
    simulated = client.post(base + WOMPI + "/wompi/test-simulate-approval", params={"reference":REFERENCE})
    assert simulated.status_code == 410 and client.get(endpoint).json()["plan_id"] == "free"
    event = {"event":"transaction.updated","environment":"test","data":{"transaction":PAYMENT},
             "timestamp":1797422400,"signature":{"properties":["transaction.id","transaction.status","transaction.amount_in_cents"]}}
    webhook = base + WOMPI + "/wompi/webhook"
    assert client.post(webhook, json=event).status_code == 403
    assert not client.get(fixture + "/remaining-state").json()["payments"]

    event["signature"]["checksum"] = sha256(f"{PAYMENT['id']}APPROVED290000001797422400{WOMPI_SECRET}".encode()).hexdigest()
    assert client.post(webhook, json={**event,"environment":"prod"}).status_code == 403
    approved = client.post(webhook, json=event)
    assert approved.status_code == 200, approved.text
    assert approved.json()["result"]["transaction_status"] == "APPROVED"
    assert client.post(webhook, json=event).json() == approved.json()
    state = client.get(fixture + "/remaining-state").json()
    assert len(state["payments"]) == 1 and state["payments"][0]["organization_id"] == ORG
    assert state["subscriptions"][ORG]["plan_id"] == "pyme"
    assert state["subscriptions"][ORG]["wompi_transaction_id"] == PAYMENT["id"]
    public = client.get(endpoint).json()
    assert public["plan_id"] == "pyme" and "wompi_transaction_id" not in public
    own_receipt = client.get(endpoint, headers=AUTH).json()
    assert own_receipt["wompi_transaction_id"] == PAYMENT["id"] and own_receipt["wompi_reference"] == REFERENCE
    assert client.get(endpoint, headers={"Authorization":"Bearer paid"}).status_code == 403
    assert client.get(base + WOMPI + "/subscription/" + OTHER).json()["plan_id"] == "free"
    print("Wompi: authorized signature, disabled simulation, signed Sandbox webhook, persistence and idempotent replay", flush=True)


def test_plan_access(client, base, fixture):
    endpoint = base + WOMPI + "/test-plan"
    signed_in = {"Authorization": "Bearer plan-test"}
    assert client.get(endpoint).status_code == 401
    assert client.post(endpoint, json={"plan_id": "enterprise"}).status_code == 401
    for token in ("free", "plan-unconfirmed", "plan-unrelated"):
        headers = {"Authorization": f"Bearer {token}"}
        assert client.get(endpoint, headers=headers).json() == {"available": False, "plan_id": None}
        assert client.post(endpoint, headers=headers, json={"plan_id": "enterprise"}).status_code == 403

    assert client.get(endpoint, headers=signed_in).json() == {"available": True, "plan_id": None}
    assert client.post(endpoint, headers=signed_in, json={"plan_id": "unknown"}).status_code == 400
    before = client.get(fixture + "/remaining-state").json()
    chat_url = base + "/api/v1/chat/tender-query"
    for plan in ("pyme", "enterprise", "free"):
        expected = {"available": True, "plan_id": plan}
        selected = client.post(endpoint, headers=signed_in, json={"plan_id": plan})
        assert selected.status_code == 200 and selected.json() == expected, selected.text
        assert selected.headers["cache-control"] == "private, no-store"
        assert client.get(endpoint, headers=signed_in).json() == expected
        chat = client.post(chat_url, headers=signed_in, json={"query": "¿Cuál es el presupuesto oficial?"})
        assert chat.status_code == (403 if plan == "free" else 200), chat.text
    after = client.get(fixture + "/remaining-state").json()
    assert before["payments"] == after["payments"] and before["subscriptions"] == after["subscriptions"]
    print("Test plans: verified individual account only, selection persists, paid features follow plan, no Wompi mutations", flush=True)


def alerts(client, bases, fixtures):
    same([client.post(base + ALERTS) for base in bases], 403)
    expected = {"status":"completed","sent":1,"skipped":0,"no_matches":0,"failed":0}
    assert same([client.post(base + ALERTS, headers=ALERT_AUTH) for base in bases]) == expected
    assert same([client.post(base + ALERTS, headers=ALERT_AUTH) for base in bases]) == {**expected,"sent":0,"skipped":1}
    mail = [client.get(fixture + "/remaining-state").json()["mail"] for fixture in fixtures]
    assert all(len(events) == 1 and events == mail[0] for events in mail), mail
    assert "Empresa &lt;&amp;&gt;" in mail[0][0]["email"]["html"]
    print("Alert scheduling, SECOP filtering, email rendering and resend idempotency verified", flush=True)


def gmail(client, binary, env, implementations):
    with ExitStack() as stack:
        bases, fixtures = [], []
        for name in implementations:
            port, source_port = free_port(), free_port()
            source = origin(source_port)
            command = [sys.executable,"-m","uvicorn","remaining_fixture:app","--host",HOST,"--port",str(source_port),"--log-level","warning"]
            stack.enter_context(server(command, source_port, SOURCE, working_dir=HERE))
            configuration = {**env, "SUPABASE_URL":source,"LICITIA_GEMINI_ORIGIN":source,"LICITIA_ALERTS_PROVIDER_ORIGIN":source,
                             "ALERTS_EMAIL_PROVIDER":"gmail","GMAIL_OAUTH_CLIENT_ID":"local-gmail-id",
                             "GMAIL_OAUTH_CLIENT_SECRET":"local-gmail-secret","GMAIL_OAUTH_REFRESH_TOKEN":"local-gmail-refresh"}
            with patch.dict(os.environ, configuration):
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
            bases.append(origin(port))
            fixtures.append(source)
        assert same([client.post(base + ALERTS, headers=ALERT_AUTH) for base in bases])["sent"] == 1
        assert same([client.post(base + ALERTS, headers=ALERT_AUTH) for base in bases])["skipped"] == 1
        messages = []
        for fixture in fixtures:
            events = client.get(fixture + "/remaining-state").json()["mail"]
            assert len(events) == 1 and events[0]["provider"] == "gmail"
            message = Parser(policy=policy.default).parsestr(events[0]["mime"])
            messages.append(([str(message[header]) for header in ("From","To","Subject","Message-ID")], message.get_content().strip()))
        assert all(message == messages[0] for message in messages), messages
        assert all(messages[0][0]), messages
    print("Gmail OAuth, MIME and duplicate-send protection verified", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--compare-legacy", action="store_true", help="Include the historical FastAPI checkout")
    args = parser.parse_args()
    implementations = ("FastAPI", "Laravel Rust") if args.compare_legacy else ("Laravel Rust",)
    binary = args.binary.resolve(strict=True)
    with ExitStack() as stack, httpx.Client(trust_env=False, timeout=30) as client:
        bases, fixtures = [], []
        for name in implementations:
            port, source_port = free_port(), free_port()
            source = origin(source_port)
            command = [sys.executable,"-m","uvicorn","remaining_fixture:app","--host",HOST,"--port",str(source_port),"--log-level","warning"]
            stack.enter_context(server(command, source_port, SOURCE, working_dir=HERE))
            env = {"SUPABASE_URL":source,"SUPABASE_ANON_KEY":ANON_KEY,"SUPABASE_SERVICE_ROLE_KEY":SERVICE_KEY,
                   "LICITIA_GEMINI_ORIGIN":source,"GEMINI_API_KEY2":GEMINI_KEY,"GEMINI_MODEL":GEMINI_MODEL,
                   "LICITIA_ALERTS_PROVIDER_ORIGIN":source,"LICITIA_ALERTS_TEST_NOW":NOW,
                   "LICITIA_ALERTS_TOKEN":ALERT_TOKEN,"RESEND_API_KEY":"local-resend","ALERTS_FROM_EMAIL":"LicitIA <alertas@example.test>",
                   "ALERTS_EMAIL_PROVIDER":"resend","WOMPI_ENVIRONMENT":"sandbox","WOMPI_PUBLIC_KEY":WOMPI_PUBLIC,
                   "WOMPI_PRIVATE_KEY":WOMPI_PRIVATE,"WOMPI_INTEGRITY_SECRET":WOMPI_INTEGRITY,"WOMPI_EVENTS_SECRET":WOMPI_SECRET,"LICITIA_WOMPI_ORIGIN":source}
            with patch.dict(os.environ, env):
                stack.enter_context(service(name, binary, port, source_port, False, probe="/"))
            bases.append(origin(port))
            fixtures.append(source)
        frontend_preflights(client, bases[-1])
        documents(client, bases)
        diagnosis(client, bases, fixtures)
        support(client, bases)
        alerts(client, bases, fixtures)
        test_plan_access(client, bases[-1], fixtures[-1])
        payments(client, bases, fixtures)
        gmail(client, binary, env, implementations)


if __name__ == "__main__":
    main()
