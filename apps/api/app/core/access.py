"""Authorization for account and maintenance operations."""

from datetime import datetime, timezone
from hmac import compare_digest
import os
from uuid import UUID

import httpx
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer


bearer = HTTPBearer(auto_error=False)


def require_operator(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)) -> None:
    operator_token = os.getenv("LICITIA_ADMIN_TOKEN", "")
    if len(operator_token) < 32 or credentials is None or not compare_digest(
        credentials.credentials.encode(), operator_token.encode()
    ):
        raise HTTPException(403, "Operación de mantenimiento reservada.")


def _supabase_url() -> str:
    url = os.getenv("SUPABASE_URL", "").rstrip("/").removesuffix("/rest/v1")
    if not url:
        raise HTTPException(503, "La verificación de cuenta está temporalmente indisponible.")
    return url


async def require_account(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)) -> UUID:
    if credentials is None or len(credentials.credentials) > 16384:
        raise HTTPException(401, "Inicia sesión para continuar.", headers={"WWW-Authenticate": "Bearer"})
    apikey = os.getenv("SUPABASE_ANON_KEY") or os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    if not apikey:
        raise HTTPException(503, "La verificación de cuenta está temporalmente indisponible.")
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(f"{_supabase_url()}/auth/v1/user", headers={
                "apikey": apikey, "Authorization": f"Bearer {credentials.credentials}",
            })
        if response.status_code in (401, 403):
            raise HTTPException(401, "La sesión expiró. Vuelve a iniciar sesión.")
        response.raise_for_status()
        user = response.json()
        if user.get("is_anonymous") or user.get("role") != "authenticated":
            raise HTTPException(403, "Se requiere una cuenta autenticada.")
        return UUID(user["id"])
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
        raise HTTPException(503, "No se pudo verificar la sesión.") from None


async def account_plan(account: UUID) -> str:
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    if not key:
        raise HTTPException(503, "El plan de la cuenta está temporalmente indisponible.")
    base = f"{_supabase_url()}/rest/v1"
    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    try:
        async with httpx.AsyncClient(timeout=5.0, headers=headers) as client:
            profile = await client.get(f"{base}/users", params={
                "auth_user_id": f"eq.{account}",
                "deleted_at": "is.null",
                "membership_verified_at": "not.is.null",
                "select": "organization_id,organizations!inner(is_active,deleted_at)",
                "organizations.is_active": "eq.true",
                "organizations.deleted_at": "is.null",
                "limit": "1",
            })
            profile.raise_for_status()
            rows = profile.json()
            if not rows:
                return "free"
            organization_id = UUID(rows[0]["organization_id"])
            subscription = await client.get(f"{base}/subscriptions", params={
                "organization_id": f"eq.{organization_id}", "status": "eq.active",
                "current_period_end": f"gt.{datetime.now(timezone.utc).isoformat()}",
                "deleted_at": "is.null", "select": "plan_id", "limit": "1",
            })
            subscription.raise_for_status()
            rows = subscription.json()
            plan = rows[0]["plan_id"] if rows else "free"
            return plan if plan in ("pyme", "enterprise") else "free"
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError, IndexError):
        raise HTTPException(503, "No se pudo verificar el plan de la cuenta.") from None


async def require_paid_account(account: UUID = Depends(require_account)) -> UUID:
    if await account_plan(account) == "free":
        raise HTTPException(403, "Esta función requiere un plan Pyme o Enterprise activo.")
    return account
