import json
import os
import unittest
from unittest.mock import AsyncMock, patch
from uuid import UUID

import httpx
from fastapi import HTTPException, Response
from fastapi.security import HTTPAuthorizationCredentials
from starlette.requests import Request

from app.core.access import account_plan, require_account
from app.core.rate_limiter import RateLimiter
from app.main import app, cache_manager
from app.modules.documents.upload_limits import UPLOAD_BODY_LIMIT, LimitedRequestBody


ACCOUNT = UUID("10000000-0000-4000-8000-000000000001")


class SecurityBoundariesTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        redis = patch.object(cache_manager, "_get_redis", new_callable=AsyncMock, return_value=None)
        redis.start()
        self.addCleanup(redis.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver")

    async def asyncTearDown(self):
        await self.client.aclose()

    async def test_maintenance_authorization_only_clears_application_cache(self):
        token = "local-test-operator-token-with-sufficient-length"
        with patch.dict(os.environ, {"LICITIA_ADMIN_TOKEN": token}), patch.object(
            cache_manager, "clear_prefix", new_callable=AsyncMock, return_value=2,
        ) as clear:
            for path in ("/api/v1/cache/clear", "/api/v1/health/circuit-breaker/reset", "/api/v1/secop/sync"):
                self.assertEqual((await self.client.post(path)).status_code, 403)
            self.assertEqual((await self.client.post("/api/v1/cache/clear", headers={
                "Authorization": f"Bearer {token}",
            }, params={"prefix": "ratelimit"})).status_code, 422)
            clear.assert_not_called()
            result = await self.client.post("/api/v1/cache/clear", headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(result.json(), {"status": "ok", "cleared_keys": 4})
            self.assertEqual([call.args[0] for call in clear.await_args_list], ["tenders_list:", "secop_live:"])

    async def test_cache_health_returns_status_without_connection_string(self):
        fake_url = "redis://placeholder-user:placeholder-password@redis.invalid:6379"
        with patch.object(cache_manager, "redis_url", fake_url), patch.object(cache_manager, "_redis_connected", True), patch.object(
            cache_manager, "_get_redis", new_callable=AsyncMock, return_value=object(),
        ):
            result = await self.client.get("/api/v1/health/cache")
        self.assertTrue(result.json()["redis_connected"])
        self.assertNotIn("redis_url", result.json())
        self.assertNotIn("placeholder-password", result.text)

    async def test_ip_limit_uses_verified_peer(self):
        limiter = RateLimiter()
        request = Request({
            "type": "http", "headers": [(b"x-forwarded-for", b"198.51.100.1")],
            "client": ("198.51.100.2", 1234),
        })
        response = Response()
        with patch.object(limiter, "enforce", new_callable=AsyncMock) as enforce:
            await limiter(request, response)
        enforce.assert_awaited_once_with("ip:198.51.100.2", response)

    async def test_chat_requires_verified_session_and_paid_plan(self):
        path = "/api/v1/chat/tender-query"
        payload = {"query": "¿Qué documentos debo revisar?"}
        self.assertEqual((await self.client.post(path, json=payload)).status_code, 401)
        app.dependency_overrides[require_account] = lambda: ACCOUNT
        self.addCleanup(app.dependency_overrides.pop, require_account)
        with patch("app.core.access.account_plan", new_callable=AsyncMock) as plan, patch(
            "app.main.ChatAgentNode.run", new_callable=AsyncMock,
            return_value={"answer": "Consulta el expediente oficial."},
        ) as agent:
            plan.return_value = "free"
            self.assertEqual((await self.client.post(path, json=payload)).status_code, 403)
            agent.assert_not_awaited()
            plan.return_value = "pyme"
            result = await self.client.post(path, json={**payload, "provider": "otro", "model": "modelo-cliente"})
            self.assertEqual(result.status_code, 200)
            self.assertEqual(agent.call_args.kwargs["provider"], "google")
            self.assertNotEqual(agent.call_args.kwargs["model"], "modelo-cliente")

    async def test_plan_uses_verified_membership(self):
        real_client = httpx.AsyncClient
        requests = []
        organization = "10000000-0000-4000-8000-000000000002"

        def respond(request):
            requests.append(request)
            if request.url.path == "/rest/v1/users":
                return httpx.Response(200, json=[{"organization_id": organization}])
            return httpx.Response(200, json=[{"plan_id": "pyme"}])

        with patch.dict(os.environ, {"SUPABASE_URL": "https://example.invalid", "SUPABASE_SERVICE_ROLE_KEY": "fake"}), patch(
            "app.core.access.httpx.AsyncClient",
            side_effect=lambda **options: real_client(transport=httpx.MockTransport(respond), **options),
        ):
            self.assertEqual(await account_plan(ACCOUNT), "pyme")
        self.assertEqual(requests[0].url.params["auth_user_id"], f"eq.{ACCOUNT}")
        self.assertEqual(requests[0].url.params["membership_verified_at"], "not.is.null")
        self.assertEqual(requests[1].url.params["organization_id"], f"eq.{organization}")

    async def test_session_identity_comes_from_supabase(self):
        real_client = httpx.AsyncClient
        requests = []

        def respond(request):
            requests.append(request)
            if request.headers["authorization"] == "Bearer verified-test-session":
                return httpx.Response(200, json={"id": str(ACCOUNT), "role": "authenticated"})
            return httpx.Response(401)

        with patch.dict(os.environ, {"SUPABASE_URL": "https://example.invalid", "SUPABASE_ANON_KEY": "fake"}), patch(
            "app.core.access.httpx.AsyncClient",
            side_effect=lambda **options: real_client(transport=httpx.MockTransport(respond), **options),
        ):
            verified = HTTPAuthorizationCredentials(scheme="Bearer", credentials="verified-test-session")
            self.assertEqual(await require_account(verified), ACCOUNT)
            legacy = HTTPAuthorizationCredentials(scheme="Bearer", credentials="local_token")
            with self.assertRaises(HTTPException) as rejected:
                await require_account(legacy)
        self.assertEqual(rejected.exception.status_code, 401)
        self.assertEqual(requests[0].url.path, "/auth/v1/user")

    async def test_upload_rejects_over_limit_before_authorization_and_counts_streamed_body(self):
        path = "/api/v1/proponent-profile/upload-extract"
        rejected = await self.client.post(path, headers={"Content-Length": str(UPLOAD_BODY_LIMIT + 1)})
        self.assertEqual(rejected.status_code, 413)
        app.dependency_overrides[require_account] = lambda: ACCOUNT
        self.addCleanup(app.dependency_overrides.pop, require_account)

        async def body():
            yield b"123456789"
            yield b"123456789"

        async with httpx.AsyncClient(transport=httpx.ASGITransport(
            app=LimitedRequestBody(app, {"/api/v1/chat/tender-query": 16}),
        ), base_url="http://testserver") as client:
            result = await client.post("/api/v1/chat/tender-query", content=body(), headers={
                "Content-Type": "application/json",
            })
        self.assertEqual(result.status_code, 413)

    async def test_upload_checks_file_type_and_reads_legitimate_document(self):
        from app.modules.documents.proponent_profile import create_proponent_docx_template

        app.dependency_overrides[require_account] = lambda: ACCOUNT
        self.addCleanup(app.dependency_overrides.pop, require_account)
        path = "/api/v1/proponent-profile/upload-extract"
        result = await self.client.post(path, files={"file": ("archivo.pdf", b"un documento sin formato PDF")})
        self.assertEqual(result.status_code, 422)
        with create_proponent_docx_template("persona_natural") as document:
            result = await self.client.post(path, files={"file": ("ficha.docx", document.read())})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(json.loads(result.text)["provenance"]["filename"], "ficha.docx")

    async def test_rup_uses_text_from_pdf_worker(self):
        import fitz

        app.dependency_overrides[require_account] = lambda: ACCOUNT
        self.addCleanup(app.dependency_overrides.pop, require_account)
        with fitz.open() as source:
            source.new_page().insert_text((50, 50), "Registro Unico de Proponentes")
            pdf = source.tobytes()
        with patch("app.main.RUPExtractorService.extract_rup_data_with_ai", new_callable=AsyncMock) as extractor:
            from app.modules.documents.rup_extractor import ExtractedRupData
            extractor.return_value = ExtractedRupData()
            result = await self.client.post("/api/v1/rup/upload-extract", files={"file": ("rup.pdf", pdf)})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertIn("Registro Unico de Proponentes", extractor.await_args.args[0])
        self.assertEqual(extractor.await_args.args[1], "rup.pdf")
