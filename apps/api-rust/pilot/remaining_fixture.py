"""Local fixtures for the remaining routes, including recorded mail and payment writes."""

import base64
from datetime import datetime, timezone
from importlib.util import find_spec
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Request, Response

from evaluation_fixture import ACCOUNTS, SERVICE_KEY, app, subscriptions as account_subscriptions, users as account_users


NOW = "2026-12-16T12:00:00Z"
ORG = "12345678-abcd-4011-8000-000000000001"
OTHER = "22345678-abcd-4011-8000-000000000001"
ALERT_TOKEN = "local-alert-test-token-000000000001"
WOMPI_PUBLIC = "pub_test_fixturePublic1234567890"
WOMPI_PRIVATE = "prv_test_fixturePrivate1234567890"
WOMPI_INTEGRITY = "test_integrity_fixtureIntegrity1234567890"
WOMPI_SECRET = "test_events_fixtureEvents1234567890"
REFERENCE = "LICITIA-PYME-12345678abcd-1797422400000"
QUOTE = "El proponente deberá adjuntar el certificado de existencia y representación legal."
DISCUSSION = "2.1. " + QUOTE
PAYMENT = {"id":"fixture-transaction", "reference":REFERENCE, "status":"APPROVED", "amount_in_cents":29000000,
           "currency":"COP", "payment_method_type":"PSE", "customer_email":"test@example.test", "finalized_at":datetime.now(timezone.utc).isoformat()}
RECIPIENT = {"organization_id":ORG, "email":"destino@example.test", "company_name":"Empresa <&>",
             "departments":["Bogotá D.C."], "unspsc_codes":["80101500"]}
deliveries = {}
subscriptions = {}
payments = {}
mail = []
model_calls = []
app.router.routes[:] = [route for route in app.router.routes
                       if getattr(route, "endpoint", None) not in (account_subscriptions, account_users)]


@app.get("/resource/p6dx-8zbt.json")
def invitations(request: Request):
    assert request.query_params["$order"] == "id_del_proceso ASC"
    common = {"referencia_del_proceso":"PQ-01", "entidad":"Entidad <Prueba>", "nombre_del_procedimiento":"Objeto público",
              "departamento_entidad":"Bogotá DC", "precio_base":"1500500", "codigo_principal_de_categoria":"V1.80101500",
              "modalidad_de_contratacion":"Mínima Cuantía", "fase":"Presentación de ofertas", "estado_del_procedimiento":"Publicado"}
    return [{**common, "id_del_proceso":"CO1.NTC.42", "fecha_de_recepcion_de":"2026-12-16T09:00:00"},
            {**common, "id_del_proceso":"CO1.NTC.43", "fecha_de_recepcion_de":"2026-12-16T00:00:00"},
            {**common, "id_del_proceso":"CO1.NTC.44", "fecha_de_recepcion_de":"2026-12-16T09:00:00", "adjudicado":"Sí"}]


@app.get("/rest/v1/licitia_alert_recipients")
def recipients():
    return [RECIPIENT]


@app.api_route("/rest/v1/licitia_alert_deliveries", methods=["GET","POST","PATCH"])
async def alert_delivery(request: Request):
    if request.method == "POST":
        incoming = await request.json()
        key = (incoming["organization_id"], incoming["digest_date"])
        if key in deliveries:
            return []
        deliveries[key] = incoming
        return [incoming]
    key = (request.query_params["organization_id"][3:], request.query_params["digest_date"][3:])
    row = deliveries.get(key)
    if request.method == "GET":
        return [row] if row else []
    if not row or row["status"] != "pending":
        return []
    if "payload->>gmail_started" in request.query_params and row["payload"].get("gmail_started"):
        return []
    row.update(await request.json())
    return [row] if request.headers.get("Prefer") == "return=representation" else Response(status_code=204)


@app.post("/emails")
async def resend(request: Request):
    mail.append({"provider":"resend", "key":request.headers["Idempotency-Key"], "email":await request.json()})
    return {"id":"resend-message-1"}


@app.post("/token")
def token():
    return {"access_token":"gmail-test-token"}


@app.post("/gmail/v1/users/me/messages/send")
async def gmail(request: Request):
    assert request.headers["authorization"] == "Bearer gmail-test-token"
    encoded = (await request.json())["raw"]
    mail.append({"provider":"gmail", "mime":base64.urlsafe_b64decode(encoded).decode()})
    return {"id":"gmail-message-1"}


@app.post("/v1beta/models/gemini-3.1-flash-lite:generateContent")
@app.post("/v1beta/models/gemini-3.5-flash-lite:generateContent")
@app.post("/v1beta/models/gemini-flash-lite-latest:generateContent")
async def diagnose(request: Request):
    body = await request.json()
    model_calls.append(body)
    pages = body["contents"][0]["parts"][0]["text"]
    if "SIMULAR_REINTENTO" in pages and sum("SIMULAR_REINTENTO" in call["contents"][0]["parts"][0]["text"] for call in model_calls) == 1:
        raise HTTPException(503)
    import json
    if body.get("generationConfig", {}).get("responseJsonSchema"):
        content = {"pages": [{"page": 7, "incomplete": False, "requirements": [
            {"title": "Certificado", "firstLine": 1, "lastLine": 1},
            {"title": "Certificado duplicado", "firstLine": 1, "lastLine": 1},
            {"title": "Inventado", "firstLine": 99, "lastLine": 99},
        ]}]}
    else:
        content = {"requirements":[{"page":7,"title":"Certificado", "numeral":"2.1", "quote":DISCUSSION},
            {"page":7,"title":"Certificado duplicado", "numeral":"2.1", "quote":DISCUSSION},
            {"page":7,"title":"Inventado","quote":"Este fragmento no está en la página."}],"incomplete":False}
    return {"candidates":[{"content":{"parts":[{"text":json.dumps(content)}]}}]}


@app.get("/v1/transactions/{transaction_id}")
def transaction(transaction_id: str, request: Request):
    assert transaction_id == PAYMENT["id"]
    assert request.headers["authorization"] == f"Bearer {WOMPI_PRIVATE}"
    return {"data":PAYMENT}


@app.get("/rest/v1/organizations")
def organizations(request: Request):
    filters = request.query_params.getlist("id")
    if len(filters) == 1:
        return [{"id":org} for org in (ORG, OTHER) if filters[0] == f"eq.{org}"]
    lower, upper = filters
    return [{"id":org} for org in (ORG, OTHER) if lower[4:] <= org <= upper[4:]]


@app.get("/rest/v1/users")
def payment_owners(request: Request):
    if "organization_id" not in request.query_params:
        return account_users(request)
    assert request.headers["apikey"] == SERVICE_KEY
    assert request.query_params.get("role") in (None, "in.(owner,admin)")
    if request.query_params["auth_user_id"] == f"eq.{ACCOUNTS['free']}" and request.query_params["organization_id"] == f"eq.{ORG}":
        return [{"organization_id": ORG}]
    return []


@app.api_route("/rest/v1/payment_transactions", methods=["GET","POST"])
async def payment_transactions(request: Request):
    if request.method == "GET":
        return [row for row in payments.values() if row["wompi_id"] == request.query_params["wompi_id"][3:]
                and row["reference"] == request.query_params["reference"][3:]][:1]
    row = await request.json()
    payments[row.get("id", row["reference"])] = row
    return Response(status_code=201)


@app.api_route("/rest/v1/subscriptions", methods=["GET","POST","PATCH"])
async def payment_subscription(request: Request):
    if request.method == "GET":
        row = subscriptions.get(request.query_params.get("organization_id", "")[3:])
        return [row] if row else []
    row = await request.json()
    if request.method == "POST" and "ignore-duplicates" in request.headers.get("Prefer", ""):
        subscriptions.setdefault(row["organization_id"], row)
    else:
        subscriptions[row["organization_id"]] = row
    return Response(status_code=204)


@app.get("/remaining-state")
def state():
    return {"mail":mail, "deliveries":list(deliveries.values()), "payments":list(payments.values()), "subscriptions":subscriptions,
            "model_calls":model_calls}


def redirect_baseline_alerts(origin):
    if find_spec("app.modules.alerts"):
        from app.modules.alerts import router, worker
    else:
        from app.modules.secop import alert_router as router, alert_worker as worker

    assert origin.startswith("http://127.0.0.1:") and origin.removeprefix("http://127.0.0.1:").isdigit()

    class FixtureClient(httpx.AsyncClient):
        async def request(self, method, url, **kwargs):
            parsed = urlsplit(url)
            if parsed.hostname in {"www.datos.gov.co", "api.resend.com", "oauth2.googleapis.com", "gmail.googleapis.com"}:
                url = origin + parsed.path + ("?" + parsed.query if parsed.query else "")
            assert urlsplit(url).hostname == "127.0.0.1"
            return await super().request(method, url, **kwargs)

    class FixedDate(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromisoformat(NOW).astimezone(tz)

    router.httpx = SimpleNamespace(AsyncClient=FixtureClient, HTTPError=httpx.HTTPError)
    router.datetime = worker.datetime = FixedDate
