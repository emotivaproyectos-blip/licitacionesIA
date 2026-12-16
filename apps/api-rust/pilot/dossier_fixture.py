"""Deterministic official dossier pages, using the analysis pilot's Auth fixture."""

from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
from fastapi import Request
from fastapi.responses import HTMLResponse, RedirectResponse

from evaluation_fixture import app


SECOP_II_PATH = "/Public/Tendering/OpportunityDetail/Index"
SECOP_I_PATH = "/consultas/detalleProceso.do"
NAMES = (
    "FORMATOS.docx", "Propuesta economica.xlsx", "Matriz de Riesgos.pdf", "Oficio Decreto 287.pdf", "CDP.pdf", "PAA.pdf",
    "Estudio del Mercado.pdf", "INVITACION PUBLICA.pdf", "Justificacion tecnica.pdf", "RUP Certificado.pdf",
    "Requisitos generales.rar", "FORMATOS.docx", "bundle.pdf", "logo.pdf",
)
calls = []


def page(names):
    return HTMLResponse("<html><ul>" + "".join(f"<li>{name}</li>" for name in names) + "</ul></html>")


def record(request, parameter):
    keys = request.query_params.multi_items()
    assert keys == [(parameter, request.query_params[parameter])]
    assert request.headers["accept-language"] == "es-ES,es;q=0.9,en;q=0.8"
    calls.append([request.url.path, *keys[0]])
    return keys[0][1]


@app.get(SECOP_II_PATH)
def secop_ii(request: Request):
    notice = record(request, "noticeUID")
    if notice == "CO1.NTC.124":
        return page(NAMES[:2])
    if notice == "CO1.NTC.125":
        return HTMLResponse("Unavailable", status_code=503)
    if notice == "CO1.NTC.126":
        return RedirectResponse("/dossier/redirect-target")
    assert notice in {"CO1.NTC.123", "CO1.NTC.10667693"}, notice
    return page(NAMES)


@app.get(SECOP_I_PATH)
def secop_i(request: Request):
    assert record(request, "numConstancia") == "26-13-123456"
    return page(("Carta de Oferta.pdf", "Pliego definitivo.doc", "Anexo tecnico.zip"))


@app.get("/dossier/redirect-target")
def redirect_target():
    calls.append(["redirect-followed"])
    return page(NAMES)


@app.get("/calls/dossier")
def dossier_calls():
    return calls


def redirect_baseline_dossier(origin):
    from app.modules.agents import workflows

    base = urlsplit(origin)
    assert base.scheme == "http" and base.hostname == "127.0.0.1" and base.port and origin == f"http://127.0.0.1:{base.port}"

    class FixtureClient(httpx.AsyncClient):
        async def get(self, url, **kwargs):
            parsed = urlsplit(url)
            assert parsed.scheme == "https"
            assert (parsed.netloc, parsed.path) in {
                ("community.secop.gov.co", SECOP_II_PATH), ("www.contratos.gov.co", SECOP_I_PATH),
            }
            return await super().get(f"{origin}{parsed.path}?{parsed.query}", **kwargs)

    workflows.httpx = SimpleNamespace(AsyncClient=FixtureClient, HTTPError=httpx.HTTPError)
