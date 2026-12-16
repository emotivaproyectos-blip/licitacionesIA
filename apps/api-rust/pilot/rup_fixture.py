"""Synthetic Gemini responses for the RUP text extraction pilot."""

import json

from fastapi import HTTPException, Request

from evaluation_fixture import GEMINI_KEY, app


LEGACY_MODEL = "gemini-1.5-pro"
RUP_MODEL_OVERRIDE = "fixture-rup-active"
AI_EXTRACTED = {
    "company_name": "Construcciones del piloto S.A.S.", "nit": "901.111.222-3",
    "chamber_of_commerce": "Cámara de Comercio de Cali", "matricula_rup": "RUP-1020", "expedition_date": "16/12/2026",
    "current_assets": "7000000", "current_liabilities": 2800000, "total_assets": 15000000, "total_liabilities": 5160000,
    "patrimony": "9_840_000", "operating_income": 856000, "interest_expense": 214000,
    "liquidity": 0, "debt_ratio": 0.344, "coverage_ratio": 0,
    "roe": 0.2, "roa": 0.1, "smmlv_experience": 230.25, "contracts_count": "3",
    "unspsc_codes": ["80-10-15-00", "80101500", 81111500, "99121100", "20201111", "9"],
    "notes": "Registro sintético para comparación de backends.",
}
calls = []


@app.post("/v1beta/models/{model}:generateContent")
async def rup_generation(model: str, request: Request):
    assert model in (LEGACY_MODEL, RUP_MODEL_OVERRIDE)
    assert request.headers["x-goog-api-key"] == GEMINI_KEY
    payload = await request.json()
    assert payload["generationConfig"] == {"temperature": 0.1, "responseMimeType": "application/json"}
    prompt = payload["contents"][0]["parts"][0]["text"]
    calls.append({"model": model, "payload": payload})
    if "MODO_SIN_MODELO" in prompt:
        raise HTTPException(404)
    if "MODO_AGOTADO" in prompt:
        raise HTTPException(429)
    if "MODO_SIN_CANDIDATOS" in prompt:
        return {"candidates": []}
    data = AI_EXTRACTED
    if "MODO_RATIOS" in prompt:
        data = {**data, "debt_ratio": 0}
    if "MODO_OBJETO_VACIO" in prompt:
        data = {}
    if "MODO_TIPO_INVALIDO" in prompt:
        data = {**data, "company_name": 3}
    raw = "json incompleto" if "MODO_JSON_INVALIDO" in prompt else json.dumps(data, ensure_ascii=False)
    half = len(raw) // 2
    return {"candidates": [{"content": {"parts": [
        {"text": "```json\n" + raw[:half], "thought": True}, {"text": raw[half:] + "\n```"},
    ]}}]}


@app.get("/calls/rup")
def rup_calls():
    return calls
