import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.documents import tender_diagnosis as diagnosis
from app.modules.documents.upload_limits import LimitedRequestBody
from app.core.ai_provider import GeminiProvider


PATH = "/api/v1/secop/tender-diagnosis"
QUOTE = "Índice de liquidez igual o superior a 1,5."
PAGES = {"pages": [{"page": 6, "text": f"3.1 Capacidad financiera\n{QUOTE}\n3.2 Garantías\nPresentar la garantía de seriedad."}]}


class TenderDiagnosisTests(unittest.IsolatedAsyncioTestCase):
    def test_lettered_subsection_does_not_inherit_previous_list_item(self):
        quote = "Los consorcios deben entregar el formato correspondiente."
        pages = {26: f"17. Certificación de cuenta bancaria\nc. PARA CONSORCIOS\n{quote}"}
        proposal = diagnosis.ProposedRequirement(title="Formato del consorcio", page=26, numeral="literal c", quote=quote)
        self.assertEqual(diagnosis.cite_requirement(proposal, pages).numeral, "c")
        self.assertIsNone(diagnosis.cite_requirement(proposal.model_copy(update={"numeral": "17"}), pages).numeral)

    async def test_gemini_json_with_detailed_token_metadata(self):
        def respond(request):
            payload = json.loads(request.content)
            self.assertEqual(payload["generationConfig"]["responseMimeType"], "application/json")
            self.assertIn("systemInstruction", payload)
            return httpx.Response(200, json={
                "candidates": [{"content": {"parts": [{"text": '{"requirements":[], "incomplete":false}'}]}}],
                "usageMetadata": {"totalTokenCount": 7, "promptTokensDetails": [{"modality": "TEXT", "tokenCount": 4}]},
            })

        client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        with patch("app.core.ai_provider.httpx.AsyncClient", return_value=client):
            result = await GeminiProvider("test", api_key="test").generate("PDF pages", "Extract requirements", json_output=True)
        self.assertEqual(result.token_usage, {"totalTokenCount": 7})
        self.assertEqual(json.loads(result.content), {"requirements": [], "incomplete": False})

    async def test_checks_literal_quotes_pages_and_numerals(self):
        def candidate(**changes):
            return {"title": "Liquidez", "page": 6, "numeral": "3.1", "quote": QUOTE, **changes}

        generated = SimpleNamespace(content=json.dumps({"requirements": [
            candidate(),
            candidate(title="Garantía", numeral="9.9", quote="Presentar la garantía de seriedad."),
            candidate(title="Página inventada", page=8),
            candidate(title="Umbral inventado", quote="Índice de liquidez igual o superior a 2,5."),
        ], "incomplete": False}))
        model = SimpleNamespace(generate=AsyncMock(return_value=generated))
        with patch.object(diagnosis.AIModelFactory, "get_provider", return_value=model):
            output = await diagnosis.diagnose_pages(diagnosis.DiagnosisBatch.model_validate(PAGES))

        exact, wrong_numeral, wrong_page, invented = output.requirements
        self.assertEqual((exact.page, exact.numeral, exact.quote, exact.full_line), (6, "3.1", QUOTE, True))
        self.assertEqual(wrong_numeral.page, 6)
        self.assertIsNone(wrong_numeral.numeral)
        self.assertIsNone(wrong_page.page)
        self.assertIsNone(invented.quote)
        self.assertTrue(output.incomplete)

    def test_authentication_and_body_limits(self):
        app = FastAPI()
        app.include_router(diagnosis.router)
        app.add_middleware(LimitedRequestBody, limits={PATH: diagnosis.DIAGNOSIS_BODY_LIMIT})
        with TestClient(app) as client:
            self.assertEqual(client.post(PATH, json=PAGES).status_code, 401)
            app.dependency_overrides[diagnosis.require_account] = lambda: UUID(int=1)
            repeated_pages = {"pages": PAGES["pages"] * 2}
            self.assertEqual(client.post(PATH, json=repeated_pages).status_code, 422)
            self.assertEqual(client.post(PATH, content=b"x" * (diagnosis.DIAGNOSIS_BODY_LIMIT + 1)).status_code, 413)
            with patch.object(diagnosis, "diagnose_pages", new=AsyncMock(return_value={"requirements": [], "incomplete": False})):
                self.assertEqual(client.post(PATH, json=PAGES).json(), {"requirements": [], "incomplete": False})
