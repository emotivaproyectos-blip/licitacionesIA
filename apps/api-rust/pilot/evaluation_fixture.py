"""Local Supabase Auth, PostgREST and Gemini fixtures for the analysis pilots."""

from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID

import httpx
from fastapi import FastAPI, HTTPException, Request


ANON_KEY = "fixture-anon-key"
SERVICE_KEY = "fixture-service-key"
GEMINI_KEY = "fixture-gemini-key"
GEMINI_MODEL = "fixture-model"
GEMINI_SUMMARY = "Resumen de pago verificado por el piloto."
TEST_PLAN_EMAIL = "emotivaproyectos@gmail.com"
ORGANIZATION = str(UUID(int=101))
ACCOUNTS = {token: str(UUID(int=index)) for index, token in enumerate((
    "free", "paid", "plan-unavailable", "unsubscribed", "anonymous", "wrong-role", "quota",
    "pyme", "chat-quota", "rup-quota", "rup-upload-slots", "plan-test", "plan-unconfirmed", "plan-unrelated",
), 1)}
ACCOUNTS["quota-refreshed"] = ACCOUNTS["quota"]
ACCOUNTS["chat-quota-refreshed"] = ACCOUNTS["chat-quota"]
ACCOUNTS["rup-quota-refreshed"] = ACCOUNTS["rup-quota"]
app = FastAPI()
generations = []
test_plan_metadata = {"provider": "email"}


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/auth/v1/user")
def auth(request: Request):
    assert request.headers["apikey"] == ANON_KEY
    token = request.headers["authorization"].removeprefix("Bearer ")
    if token == "auth-unavailable":
        raise HTTPException(503)
    if token == "invalid-id":
        return {"id": "invalid", "role": "authenticated"}
    if token not in ACCOUNTS:
        raise HTTPException(401)
    user = {"id": ACCOUNTS[token], "role": "anon" if token == "wrong-role" else "authenticated",
            "is_anonymous": token == "anonymous"}
    if token in {"plan-test", "plan-unconfirmed"}:
        user.update(email=TEST_PLAN_EMAIL, app_metadata=test_plan_metadata,
                    email_confirmed_at="2026-12-01T00:00:00Z" if token == "plan-test" else None)
    elif token == "plan-unrelated":
        user.update(email="otra-cuenta@example.test", email_confirmed_at="2026-12-01T00:00:00Z",
                    user_metadata={"email": TEST_PLAN_EMAIL}, app_metadata={"licitia_test_plan": "enterprise"})
    return user


@app.put("/auth/v1/admin/users/{user_id}")
async def set_test_plan(user_id: str, request: Request):
    assert user_id == ACCOUNTS["plan-test"]
    assert request.headers["apikey"] == SERVICE_KEY
    assert request.headers["authorization"] == f"Bearer {SERVICE_KEY}"
    body = await request.json()
    assert set(body) == {"app_metadata"}
    metadata = body["app_metadata"]
    assert set(metadata) == {"licitia_test_plan"} and metadata["licitia_test_plan"] in {"free", "pyme", "enterprise"}
    test_plan_metadata.update(metadata)
    return {"id": user_id, "app_metadata": test_plan_metadata}


def plan_request(request):
    assert request.headers["apikey"] == SERVICE_KEY
    assert request.headers["authorization"] == f"Bearer {SERVICE_KEY}"
    query = dict(request.query_params)
    assert query.pop("deleted_at") == "is.null"
    assert query.pop("limit") == "1"
    return query


@app.get("/rest/v1/users")
def users(request: Request):
    query = plan_request(request)
    account = query.pop("auth_user_id")
    assert query == {"membership_verified_at": "not.is.null", "organizations.is_active": "eq.true",
                     "organizations.deleted_at": "is.null", "select": "organization_id,organizations!inner(is_active,deleted_at)"}
    if account == f"eq.{ACCOUNTS['plan-unavailable']}":
        raise HTTPException(503)
    memberships = {"paid": ORGANIZATION, "chat-quota": ORGANIZATION, "unsubscribed": str(UUID(int=102)),
                   "pyme": str(UUID(int=103))}
    for token, organization in memberships.items():
        if account == f"eq.{ACCOUNTS[token]}":
            return [{"organization_id": organization}]
    assert account in {f"eq.{ACCOUNTS[token]}" for token in ("free", "quota", "rup-quota", "plan-unrelated")}
    return []


@app.get("/rest/v1/subscriptions")
def subscriptions(request: Request):
    query = plan_request(request)
    expiration = query.pop("current_period_end")
    assert expiration.startswith("gt.")
    assert abs((datetime.fromisoformat(expiration[3:]) - datetime.now(timezone.utc)).total_seconds()) < 60
    organization = query.pop("organization_id")
    assert query == {"status": "eq.active", "select": "plan_id"}
    if organization == f"eq.{ORGANIZATION}":
        return [{"plan_id": "enterprise"}]
    if organization == f"eq.{UUID(int=103)}":
        return [{"plan_id": "pyme"}]
    assert organization == f"eq.{UUID(int=102)}"
    return []


@app.post(f"/v1beta/models/{GEMINI_MODEL}:generateContent")
async def gemini(request: Request):
    assert request.headers["x-goog-api-key"] == GEMINI_KEY
    generation = await request.json()
    generations.append(generation)
    prompt = generation["contents"][0]["parts"][0]["text"]
    if '\n"simular error de cuota"\n' in prompt:
        raise HTTPException(429)
    if '\n"simular respuesta vacía"\n' in prompt:
        return {"candidates": []}
    return {"candidates": [{"content": {"parts": [
        {"text": "pensamiento interno", "thought": True}, {"text": f" {GEMINI_SUMMARY} "},
    ]}}]}


@app.get("/calls/gemini")
def gemini_calls():
    return generations


def redirect_baseline_gemini(origin):
    from app.core import ai_provider
    from app.modules.documents import rup_extractor

    prefix = "https://generativelanguage.googleapis.com"
    assert origin.startswith("http://127.0.0.1:") and origin.removeprefix("http://127.0.0.1:").isdigit()

    class FixtureClient(httpx.AsyncClient):
        async def post(self, url, **kwargs):
            assert url.startswith(prefix + "/")
            return await super().post(origin + url.removeprefix(prefix), **kwargs)

    ai_provider.httpx = SimpleNamespace(AsyncClient=FixtureClient, HTTPError=httpx.HTTPError,
                                        HTTPStatusError=httpx.HTTPStatusError)
    rup_extractor.httpx = SimpleNamespace(AsyncClient=FixtureClient)
