"""Entrada del programador de alertas, reservada al servidor."""

from datetime import datetime, time
from hmac import compare_digest
import logging
import os

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials

from app.core.access import bearer
from app.modules.secop.alert_worker import BOGOTA, DailyAlertWorker
from app.modules.secop.gmail_sender import GmailSender


router = APIRouter(prefix="/api/v1/alerts", tags=["Alertas"])
logger = logging.getLogger(__name__)


@router.post("/send-digest", include_in_schema=False)
async def send_daily_digest(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)):
    token = os.getenv("LICITIA_ALERTS_TOKEN", "")
    if len(token) < 32 or not credentials or not compare_digest(token.encode(), credentials.credentials.encode()):
        raise HTTPException(403, "Operación reservada al programador de alertas.")

    now = datetime.now(BOGOTA)
    if not time(6, 30) <= now.time() < time(8):
        return {"status": "outside_schedule"}
    database_url = os.getenv("SUPABASE_URL", "").rstrip("/").removesuffix("/rest/v1")
    database_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
    provider = os.getenv("ALERTS_EMAIL_PROVIDER", "resend").strip().lower()
    resend_key = os.getenv("RESEND_API_KEY", "")
    sender = os.getenv("ALERTS_FROM_EMAIL", "")
    gmail_credentials = [os.getenv(name, "") for name in (
        "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_OAUTH_REFRESH_TOKEN",
    )]
    provider_ready = (provider == "gmail" and all(gmail_credentials)) or (provider == "resend" and bool(resend_key))
    if not provider_ready or not all((database_url, database_key, sender)):
        raise HTTPException(503, "Falta configurar la base de datos o el proveedor de correo.")

    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            gmail = GmailSender(client, *gmail_credentials) if provider == "gmail" else None
            totals = await DailyAlertWorker(client, database_url, database_key, resend_key, sender, gmail=gmail).dispatch(now)
    except (httpx.HTTPError, ValueError, KeyError) as error:
        logger.warning("Ejecución de alertas indisponible: %s", type(error).__name__)
        raise HTTPException(503, "No se pudo preparar el resumen diario.") from None
    if totals["failed"]:
        raise HTTPException(503, detail=totals)
    return {"status": "completed", **totals}
