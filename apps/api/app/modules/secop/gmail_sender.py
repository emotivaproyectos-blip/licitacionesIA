"""Envío HTTPS desde una cuenta de Gmail con el permiso gmail.send."""

import asyncio
from base64 import urlsafe_b64encode
from email.message import EmailMessage
from email.policy import SMTP
from hashlib import sha256

import httpx


GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"


def encode_message(payload: dict, digest_key: str) -> str:
    message = EmailMessage(policy=SMTP)
    message["From"] = payload["from"]
    message["To"] = ", ".join(payload["to"])
    message["Subject"] = payload["subject"]
    sender_domain = message["From"].addresses[0].domain
    message["Message-ID"] = f"<licitia-{sha256(digest_key.encode()).hexdigest()}@{sender_domain}>"
    message.set_content(payload["html"], subtype="html")
    return urlsafe_b64encode(message.as_bytes()).decode("ascii")


class GmailSender:
    def __init__(self, client: httpx.AsyncClient, client_id: str, client_secret: str, refresh_token: str):
        self.client = client
        self.credentials = {
            "client_id": client_id, "client_secret": client_secret,
            "refresh_token": refresh_token, "grant_type": "refresh_token",
        }
        self._token: str | None = None
        self._token_lock = asyncio.Lock()

    async def access_token(self) -> str:
        async with self._token_lock:
            if self._token is None:
                response = await self.client.post(GOOGLE_TOKEN_URL, data=self.credentials)
                response.raise_for_status()
                token = response.json().get("access_token")
                if not isinstance(token, str) or not token:
                    raise ValueError("Google no confirmó la autorización de correo")
                self._token = token
            return self._token

    async def send(self, token: str, raw_message: str) -> httpx.Response:
        return await self.client.post(GMAIL_SEND_URL, headers={"Authorization": f"Bearer {token}"}, json={"raw": raw_message})
