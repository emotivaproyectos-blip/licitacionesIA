"""Resúmenes matutinos de invitaciones públicas de mínima cuantía."""

import asyncio
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation
from html import escape
import logging
import os
import re
import unicodedata
from urllib.parse import parse_qs, quote, urlsplit
from zoneinfo import ZoneInfo

import httpx

from app.modules.secop.gmail_sender import GmailSender, encode_message


BOGOTA = ZoneInfo("America/Bogota")
SECOP_URL = "https://www.datos.gov.co/resource/p6dx-8zbt.json"
SECOP_SEARCH_URL = "https://community.secop.gov.co/Public/Tendering/ContractNoticeManagement/Index?currentLanguage=es-CO"
RESEND_URL = "https://api.resend.com/emails"
OFFER_PHASES = {"presentacion de oferta", "presentacion de ofertas", "fase de ofertas"}
OPEN_STATES = {"publicado", "en proceso", "presentacion de oferta", "presentacion de ofertas", "abierto"}
PAGE_SIZE = 500
EMAIL_ITEM_LIMIT = 25
EMAIL_SEND_INTERVAL = 0.25
logger = logging.getLogger(__name__)


def normalize(value: str | None) -> str:
    plain_text = unicodedata.normalize("NFKD", value or "").encode("ascii", "ignore").decode().lower()
    return " ".join(re.findall(r"[a-z0-9]+", plain_text))


def department_key(value: str) -> str:
    name = normalize(value)
    if name == "bogota" or name.startswith(("bogota d c", "bogota dc", "distrito capital de bogota")):
        return "bogota"
    if "san andres" in name:
        return "san andres"
    return name


def unspsc_prefix(value: str | None) -> str:
    code = (value or "").strip().upper().removeprefix("V1.")
    if not re.fullmatch(r"(?:[0-9]{2}){1,4}", code):
        return ""
    while code.endswith("00"):
        code = code[:-2]
    return code


@dataclass(frozen=True)
class Invitation:
    process_id: str
    process_number: str
    title: str
    entity: str
    department: str
    code: str
    budget: str
    closes_at: datetime
    url: str | None


def read_invitation(row: dict, now: datetime) -> Invitation | None:
    if (
        normalize(row.get("modalidad_de_contratacion", "")) != "minima cuantia"
        or normalize(row.get("fase", "")) not in OFFER_PHASES
        or normalize(row.get("estado_del_procedimiento", "")) not in OPEN_STATES
        or normalize(row.get("adjudicado", "")) == "si"
    ):
        return None
    process_id = row.get("id_del_proceso", "")
    department = row.get("departamento_entidad", "")
    category = row.get("codigo_principal_de_categoria", "")
    if not process_id or not department or not unspsc_prefix(category):
        return None
    try:
        closes_at = datetime.fromisoformat(row["fecha_de_recepcion_de"])
    except (KeyError, ValueError, TypeError):
        return None
    closes_at = closes_at.astimezone(BOGOTA) if closes_at.tzinfo else closes_at.replace(tzinfo=BOGOTA)
    if closes_at <= now or closes_at.time().isoformat() == "00:00:00":
        return None

    url_data = row.get("urlproceso")
    raw_url = url_data.get("url", "") if isinstance(url_data, dict) else url_data or ""
    try:
        link = urlsplit(raw_url)
        notice = parse_qs(link.query).get("noticeUID", [""])[0] if link.hostname == "community.secop.gov.co" else ""
    except ValueError:
        notice = ""
    if not re.fullmatch(r"CO1\.NTC\.[0-9]+", notice):
        notice = process_id
    url = None
    if re.fullmatch(r"CO1\.NTC\.[0-9]+", notice):
        url = (
            "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index"
            f"?noticeUID={notice}&isFromPublicArea=True&isModal=False"
        )

    try:
        price = Decimal(str(row.get("precio_base", "0")))
    except InvalidOperation:
        price = Decimal(0)
    budget = f"${price:,.0f}".replace(",", ".") + " COP" if price.is_finite() and price > 0 else "Presupuesto por consultar"
    return Invitation(
        process_id, row.get("referencia_del_proceso") or process_id, row.get("nombre_del_procedimiento") or process_id,
        row.get("entidad") or "Entidad contratante", department, unspsc_prefix(category), budget, closes_at, url,
    )


async def load_open_invitations(client: httpx.AsyncClient, now: datetime) -> list[Invitation]:
    local_timestamp = now.astimezone(BOGOTA).replace(tzinfo=None).isoformat(timespec="seconds")
    where = (
        "lower(modalidad_de_contratacion) in ('mínima cuantía', 'minima cuantia')"
        f" AND fecha_de_recepcion_de > '{local_timestamp}'"
    )
    token = os.getenv("SOCRATA_APP_TOKEN", "").strip()
    headers = {"X-App-Token": token} if token else {}
    invitations = {}
    for offset in range(0, 10000, PAGE_SIZE):
        response = await client.get(SECOP_URL, headers=headers, params={
            "$where": where, "$order": "id_del_proceso ASC", "$limit": PAGE_SIZE, "$offset": offset,
            "$select": "id_del_proceso,referencia_del_proceso,entidad,nombre_del_procedimiento,departamento_entidad,"
                       "urlproceso,precio_base,fecha_de_recepcion_de,codigo_principal_de_categoria,adjudicado,"
                       "modalidad_de_contratacion,fase,estado_del_procedimiento",
        })
        response.raise_for_status()
        rows = response.json()
        if not isinstance(rows, list):
            raise ValueError("Respuesta inesperada de SECOP II")
        for row in rows:
            invitation = read_invitation(row, now)
            if invitation:
                invitations[row["id_del_proceso"]] = invitation
        if len(rows) < PAGE_SIZE:
            return sorted(invitations.values(), key=lambda item: item.closes_at)
    raise ValueError("El resumen de SECOP II excedió el límite de lectura")


def matching_invitations(subscription: dict, invitations: list[Invitation], now: datetime) -> list[Invitation]:
    departments = {department_key(item) for item in subscription["departments"]}
    prefixes = {unspsc_prefix(item) for item in subscription["unspsc_codes"]} - {""}
    return [
        item for item in invitations
        if item.closes_at > now and department_key(item.department) in departments
        and any(item.code.startswith(prefix) or (len(item.code) == 6 and prefix.startswith(item.code)) for prefix in prefixes)
    ]


def email_payload(subscription: dict, invitations: list[Invitation], sender: str) -> dict:
    total = len(invitations)
    details = "".join(
        f"<li><strong>{escape(tender.title)}</strong><br>"
        f"{escape(tender.entity)} · {escape(tender.department)} · UNSPSC {escape(tender.code)}<br>"
        f"{escape(tender.process_number)} · {escape(tender.budget)}<br>"
        f"Cierre: {tender.closes_at:%d/%m/%Y %H:%M} (Colombia)<br>"
        + (
            f'<a href="{escape(tender.url, quote=True)}">Abrir en SECOP II</a>' if tender.url
            else f'<a href="{SECOP_SEARCH_URL}">Buscar en SECOP II</a>'
        )
        + f' · <a href="{SECOP_URL}?id_del_proceso={quote(tender.process_id, safe="")}">'
        "Ver registro en Datos Abiertos</a></li>"
        for tender in invitations[:EMAIL_ITEM_LIMIT]
    )
    limit_note = f"<p>Se muestran las {EMAIL_ITEM_LIMIT} invitaciones con cierre más próximo.</p>" if total > EMAIL_ITEM_LIMIT else ""
    return {
        "from": sender, "to": [subscription["email"]],
        "subject": f"LicitIA · Mínima cuantía · {total} {'invitación abierta' if total == 1 else 'invitaciones abiertas'}",
        "html": f"<h1>Mínima cuantía</h1><p>Invitaciones para {escape(subscription['company_name'])} según los departamentos y rubros configurados.</p>"
                f"{limit_note}<ul>{details}</ul><p>SECOP II puede pedirte marcar «No soy un robot». "
                "Confirma el cronograma en SECOP II antes de presentar una oferta. "
                "Puedes pausar el resumen desde Alertas en LicitIA.</p>",
    }


class DailyAlertWorker:
    def __init__(self, client: httpx.AsyncClient, database_url: str, database_key: str, resend_key: str, sender: str,
                 gmail: GmailSender | None = None):
        self.client = client
        self.database_url = database_url
        self.db_headers = {"apikey": database_key, "Authorization": f"Bearer {database_key}"}
        self.resend_key = resend_key
        self.sender = sender
        self.gmail = gmail
        self.provider = "gmail" if gmail else "resend"
        self.send_lock = asyncio.Lock()
        self.next_send = 0.0

    async def database(self, method: str, table: str, **kwargs) -> list[dict]:
        headers = {**self.db_headers, **kwargs.pop("headers", {})}
        response = await self.client.request(method, f"{self.database_url}/rest/v1/{table}", headers=headers, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else []

    async def process(self, subscription: dict, invitations: list[Invitation], today: str) -> str:
        org_id = subscription["organization_id"]
        key = {"organization_id": f"eq.{org_id}", "digest_date": f"eq.{today}"}
        table = "licitia_alert_deliveries"
        now = datetime.now(BOGOTA)
        matches = matching_invitations(subscription, invitations, now)
        rows = await self.database("GET", table, params=key)
        if not rows:
            payload = {
                "provider": self.provider,
                "email": email_payload(subscription, matches, self.sender),
                "departments": subscription["departments"], "unspsc_codes": subscription["unspsc_codes"],
                "process_ids": [invitation.process_id for invitation in matches[:EMAIL_ITEM_LIMIT]],
            } if matches else None
            new_run = {
                "organization_id": org_id, "digest_date": today, "match_count": len(matches),
                "status": "pending" if matches else "no_matches",
                "payload": payload,
                "valid_until": matches[0].closes_at.isoformat() if matches else None,
            }
            # La clave empresa/fecha fija el contenido que se reutiliza al reintentar.
            rows = await self.database("POST", table, json=new_run, headers={
                "Prefer": "resolution=ignore-duplicates,return=representation",
            })
            if not rows:
                return "skipped"
        run = rows[0]
        if run["status"] == "no_matches":
            return "no_matches"
        if run["status"] != "pending":
            return "skipped"

        pending = {**key, "status": "eq.pending"}
        payload = run["payload"]
        if payload.get("gmail_started") or payload.get("provider", "resend") != self.provider:
            return "skipped"
        # Revalidar el destinatario y la vigencia del resumen antes de enviarlo.
        eligible = await self.database("GET", "licitia_alert_recipients", params={
            "organization_id": f"eq.{org_id}", "select": "email,departments,unspsc_codes",
        })
        if (
            not eligible or eligible[0]["email"] != payload["email"]["to"][0]
            or eligible[0]["departments"] != payload["departments"]
            or eligible[0]["unspsc_codes"] != payload["unspsc_codes"]
            or datetime.fromisoformat(run["valid_until"]) <= datetime.now(BOGOTA)
            or not set(payload["process_ids"]).issubset(item.process_id for item in matches)
        ):
            await self.database("PATCH", table, params=pending, json={"status": "failed", "payload": None})
            return "failed"

        # Escalonar peticiones aunque se resuelvan varias empresas en paralelo.
        async with self.send_lock:
            loop = asyncio.get_running_loop()
            await asyncio.sleep(max(0, self.next_send - loop.time()))
            self.next_send = loop.time() + EMAIL_SEND_INTERVAL
        digest_key = f"licitia-digest/{org_id}/{today}"
        if self.gmail:
            token = await self.gmail.access_token()
            message = encode_message(payload["email"], digest_key)
            # Gmail no acepta una clave de idempotencia. Un resultado ambiguo conserva
            # la reserva para impedir otro envío del mismo resumen.
            claimed = await self.database("PATCH", table, params={**pending, "payload->>gmail_started": "is.null"},
                headers={"Prefer": "return=representation"}, json={"payload": {**payload, "gmail_started": True}})
            if not claimed:
                return "skipped"
            response = await self.gmail.send(token, message)
            if response.status_code in (401, 403, 429):
                # Google rechazó explícitamente el envío. Se puede reintentar en el siguiente turno.
                await self.database("PATCH", table, params=pending, json={"payload": payload})
        else:
            response = await self.client.post(RESEND_URL, json=payload["email"], headers={
                "Authorization": f"Bearer {self.resend_key}", "Idempotency-Key": digest_key,
            })
        response.raise_for_status()
        provider_id = response.json().get("id")
        if not isinstance(provider_id, str) or not provider_id:
            raise ValueError("El proveedor no confirmó el envío")
        await self.database("PATCH", table, params=pending, json={
            "status": "sent", "provider_id": provider_id, "sent_at": datetime.now(BOGOTA).isoformat(), "payload": None,
        })
        return "sent"

    async def dispatch(self, now: datetime) -> dict[str, int]:
        totals = dict.fromkeys(("sent", "no_matches", "skipped", "failed"), 0)
        invitations = None
        today = now.date().isoformat()
        filters = {"order": "organization_id.asc", "limit": 50}
        while True:
            subscriptions = await self.database("GET", "licitia_alert_recipients", params=filters)
            if not subscriptions:
                return totals
            if invitations is None:
                invitations = await load_open_invitations(self.client, now)

            async def process_company(subscription: dict) -> str:
                try:
                    return await self.process(subscription, invitations, today)
                except (httpx.HTTPError, ValueError, KeyError) as error:
                    status = error.response.status_code if isinstance(error, httpx.HTTPStatusError) else None
                    logger.warning("Fallo de resumen diario: %s (HTTP %s)", type(error).__name__, status)
                    return "failed"

            for start in range(0, len(subscriptions), 8):
                for result in await asyncio.gather(*(process_company(item) for item in subscriptions[start:start + 8])):
                    totals[result] += 1
            if len(subscriptions) < 50:
                return totals
            filters["organization_id"] = f"gt.{subscriptions[-1]['organization_id']}"
