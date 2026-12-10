import unittest
from unittest.mock import patch

import httpx

from app.modules.agents.workflows import DossierAuditAgentNode


class DossierNetworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_audit_rebuilds_official_secop_ii_url(self):
        requests = []
        original_client = httpx.AsyncClient

        def respond(request):
            requests.append(request)
            return httpx.Response(200, text="Requisitos.pdf")

        def fake_client(**options):
            return original_client(transport=httpx.MockTransport(respond), **options)

        with patch("httpx.AsyncClient", side_effect=fake_client):
            result = await DossierAuditAgentNode.audit_tender({
                "source_platform": "SECOP_II",
                "process_url": "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.123&language=es",
            })

        self.assertEqual(result["notice_uid"], "CO1.NTC.123")
        self.assertEqual([str(request.url) for request in requests], [
            "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.123",
        ])

    async def test_out_of_scope_input_does_not_start_a_connection(self):
        with patch("httpx.AsyncClient") as client:
            for url in [
                "https://ejemplo.invalid/expediente",
                "https://community.secop.gov.co/otro?noticeUID=CO1.NTC.2",
                "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.1&noticeUID=CO1.NTC.2",
            ]:
                with self.subTest(url=url):
                    result = await DossierAuditAgentNode.audit_tender({"source_platform": "SECOP_II", "process_url": url})
                    self.assertEqual(result["notice_uid"], "")
                    self.assertTrue(result["documents"])
            client.assert_not_called()

    async def test_secop_i_can_use_a_reference_and_stops_at_redirect(self):
        requests = []
        original_client = httpx.AsyncClient

        def respond(request):
            requests.append(request)
            return httpx.Response(302, headers={"Location": "https://ejemplo.invalid/"})

        def fake_client(**options):
            return original_client(transport=httpx.MockTransport(respond), **options)

        with patch("httpx.AsyncClient", side_effect=fake_client):
            result = await DossierAuditAgentNode.audit_tender({
                "source_platform": "SECOP_I",
                "secop_id": "SECOP1.26-13-14788089",
            })

        self.assertTrue(result["documents"])
        self.assertEqual([str(request.url) for request in requests], [
            "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-13-14788089",
        ])
