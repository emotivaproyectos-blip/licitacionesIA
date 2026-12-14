"""Regresiones de selección, reintento e idempotencia del correo matutino."""

from base64 import urlsafe_b64decode
from datetime import datetime, timedelta
from email import policy
from email.parser import BytesParser
import json
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.secop import alert_worker
from app.modules.secop.alert_router import router
from app.modules.secop.gmail_sender import GmailSender, GMAIL_SEND_URL, GOOGLE_TOKEN_URL


class Morning(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 12, 10, 6, 30, tzinfo=tz)


def raw_invitation(**changes):
    return {
        "id_del_proceso": "CO1.BDOS.123",
        "nombre_del_procedimiento": "Mantenimiento <vías>",
        "estado_del_procedimiento": "Publicado",
        "fase": "Presentación de oferta",
        "modalidad_de_contratacion": "Mínima cuantía",
        "departamento_entidad": "Distrito Capital de Bogotá",
        "codigo_principal_de_categoria": "V1.72101500",
        "fecha_de_recepcion_de": "2026-12-10T07:00:00.000",
        "urlproceso": {"url": "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.42"},
        **changes,
    }


class DigestTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.now = Morning.now(alert_worker.BOGOTA)
        self.recipient = {
            "organization_id": "00000000-0000-0000-0000-000000000123",
            "email": "cliente@example.invalid", "company_name": "Empresa de prueba",
            "departments": ["Bogotá D.C."], "unspsc_codes": ["7210"],
        }

    def test_only_open_matching_invitations(self):
        good = alert_worker.read_invitation(raw_invitation(), self.now)
        self.assertIsNotNone(good)
        for changes in (
            {"fase": "Presentación de observaciones"},
            {"estado_del_procedimiento": "Suspendido"},
            {"adjudicado": "Sí"},
            {"modalidad_de_contratacion": "Contratación directa"},
            {"fecha_de_recepcion_de": "2026-12-10T11:29:59Z"},
            {"fecha_de_recepcion_de": "2026-12-11T00:00:00"},
            {"codigo_principal_de_categoria": ""},
        ):
            with self.subTest(changes=changes):
                self.assertIsNone(alert_worker.read_invitation(raw_invitation(**changes), self.now))
        other_department = alert_worker.read_invitation(raw_invitation(departamento_entidad="Cundinamarca"), self.now)
        other_rubro = alert_worker.read_invitation(raw_invitation(codigo_principal_de_categoria="49101500"), self.now)
        self.assertEqual(alert_worker.matching_invitations(self.recipient, [good, other_department, other_rubro], self.now), [good])
        detailed_profile = {**self.recipient, "unspsc_codes": ["72101501"]}
        self.assertEqual(alert_worker.matching_invitations(detailed_profile, [good], self.now), [good])
        self.assertFalse(alert_worker.matching_invitations(self.recipient, [good], self.now + timedelta(hours=1)))

    def test_email_includes_public_secop_link_and_exact_open_data_record(self):
        direct = alert_worker.read_invitation(raw_invitation(), self.now)
        record_only = alert_worker.read_invitation(raw_invitation(
            id_del_proceso="CO1.REQ.456", urlproceso={"url": "https://example.invalid/?noticeUID=CO1.NTC.43"},
        ), self.now)

        html = alert_worker.email_payload(self.recipient, [direct, record_only], "alertas@example.invalid")["html"]

        self.assertIn("noticeUID=CO1.NTC.42&amp;isFromPublicArea=True&amp;isModal=False", html)
        self.assertIn(f'{alert_worker.SECOP_URL}?id_del_proceso=CO1.BDOS.123', html)
        self.assertIn(f'{alert_worker.SECOP_URL}?id_del_proceso=CO1.REQ.456', html)
        self.assertEqual(html.count("Abrir en SECOP II"), 1)
        self.assertIn(f'<a href="{alert_worker.SECOP_SEARCH_URL}">Buscar en SECOP II</a>', html)
        self.assertNotIn("noticeUID=CO1.NTC.43", html)

    async def test_provider_retry_keeps_payload_and_idempotency_key(self):
        invitation = alert_worker.read_invitation(raw_invitation(), self.now)
        store = {}
        provider_requests = []

        def respond(request):
            table = request.url.path.rsplit("/", 1)[-1]
            if table == "licitia_alert_recipients":
                return httpx.Response(200, json=[self.recipient])
            if table == "licitia_alert_deliveries" and request.method == "GET":
                return httpx.Response(200, json=[store] if store else [])
            if table == "licitia_alert_deliveries" and request.method == "POST":
                store.update(json.loads(request.content))
                return httpx.Response(201, json=[store])
            if table == "licitia_alert_deliveries" and request.method == "PATCH":
                store.update(json.loads(request.content))
                return httpx.Response(204)
            self.assertEqual(str(request.url), alert_worker.RESEND_URL)
            provider_requests.append((request.headers["Idempotency-Key"], json.loads(request.content)))
            if len(provider_requests) == 1:
                raise httpx.ReadTimeout("Simula la pérdida de la respuesta", request=request)
            return httpx.Response(200, json={"id": "test-provider-id"})

        with patch.object(alert_worker, "datetime", Morning):
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                worker = alert_worker.DailyAlertWorker(client, "https://db.example.invalid", "db-key", "test-key", "test@example.invalid")
                with self.assertRaises(httpx.ReadTimeout):
                    await worker.process(self.recipient, [invitation], "2026-12-10")
                self.assertEqual(store["status"], "pending")
                self.assertEqual(await worker.process(self.recipient, [invitation], "2026-12-10"), "sent")
                self.assertEqual(await worker.process(self.recipient, [invitation], "2026-12-10"), "skipped")
        self.assertEqual(len(provider_requests), 2)
        self.assertEqual(provider_requests[0], provider_requests[1])
        self.assertIn("&lt;vías&gt;", provider_requests[0][1]["html"])
        self.assertEqual(store["provider_id"], "test-provider-id")
        self.assertIsNone(store["payload"])

    async def test_empty_summary_records_no_matches_without_contacting_resend(self):
        def respond(request):
            self.assertEqual(request.url.host, "db.example.invalid")
            if request.method == "GET":
                return httpx.Response(200, json=[])
            data = json.loads(request.content)
            self.assertEqual(data["status"], "no_matches")
            self.assertIsNone(data["payload"])
            return httpx.Response(201, json=[data])

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            worker = alert_worker.DailyAlertWorker(client, "https://db.example.invalid", "db-key", "test-key", "test@example.invalid")
            self.assertEqual(await worker.process(self.recipient, [], "2026-12-10"), "no_matches")

    async def test_gmail_sends_from_the_configured_account_and_respects_the_claim(self):
        invitation = alert_worker.read_invitation(raw_invitation(), self.now)
        for case in ("accepted", "missing_response", "rate_limited"):
            with self.subTest(case=case):
                store = {}
                messages = []

                def respond(request):
                    if str(request.url) == GOOGLE_TOKEN_URL:
                        self.assertEqual(parse_qs(request.content.decode())["grant_type"], ["refresh_token"])
                        return httpx.Response(200, json={"access_token": "google-test-token"})
                    if str(request.url) == GMAIL_SEND_URL:
                        self.assertTrue(store["payload"]["gmail_started"])
                        self.assertEqual(request.headers["Authorization"], "Bearer google-test-token")
                        raw = urlsafe_b64decode(json.loads(request.content)["raw"])
                        messages.append(BytesParser(policy=policy.default).parsebytes(raw))
                        if len(messages) == 1:
                            if case == "missing_response":
                                raise httpx.ReadTimeout("Respuesta de Gmail perdida", request=request)
                            if case == "rate_limited":
                                return httpx.Response(429, json={})
                        return httpx.Response(200, json={"id": "test-gmail-id"})
                    table = request.url.path.rsplit("/", 1)[-1]
                    if table == "licitia_alert_recipients":
                        return httpx.Response(200, json=[self.recipient])
                    self.assertEqual(table, "licitia_alert_deliveries")
                    if request.method == "GET":
                        return httpx.Response(200, json=[store] if store else [])
                    if request.url.params.get("payload->>gmail_started") == "is.null" and store["payload"].get("gmail_started"):
                        return httpx.Response(200, json=[])
                    store.update(json.loads(request.content))
                    if "return=representation" in request.headers.get("Prefer", ""):
                        return httpx.Response(200, json=[store])
                    return httpx.Response(204)

                with patch.object(alert_worker, "datetime", Morning):
                    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                        gmail = GmailSender(client, "client", "secret", "refresh-token")
                        worker = alert_worker.DailyAlertWorker(client, "https://db.example.invalid", "db-key", "", "LicitIA <prueba@gmail.com>", gmail)
                        if case == "accepted":
                            self.assertEqual(await worker.process(self.recipient, [invitation], "2026-12-10"), "sent")
                        else:
                            with self.assertRaises(httpx.HTTPError):
                                await worker.process(self.recipient, [invitation], "2026-12-10")
                            self.assertEqual(store["status"], "pending")
                        if case == "rate_limited":
                            self.assertEqual(await worker.process(self.recipient, [invitation], "2026-12-10"), "sent")
                            self.assertEqual(messages[0]["Message-ID"], messages[1]["Message-ID"])
                        self.assertEqual(await worker.process(self.recipient, [invitation], "2026-12-10"), "skipped")
                expected = 2 if case == "rate_limited" else 1
                self.assertEqual(len(messages), expected)
                self.assertEqual(messages[0]["From"].addresses[0].addr_spec, "prueba@gmail.com")
                self.assertEqual(messages[0]["To"].addresses[0].addr_spec, self.recipient["email"])
                self.assertIn("Mantenimiento &lt;vías&gt;", messages[0].get_content())

    def test_endpoint_rejects_browser_requests_without_scheduler_token(self):
        app = FastAPI()
        app.include_router(router)
        with patch.dict("os.environ", {"LICITIA_ALERTS_TOKEN": "x" * 32}):
            with TestClient(app) as client:
                self.assertEqual(client.post("/api/v1/alerts/send-digest").status_code, 403)
