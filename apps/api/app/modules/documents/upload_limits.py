"""Limits applied before multipart parsing and while extracting documents."""

import asyncio
import os
import subprocess
import sys
from pathlib import Path

from fastapi import HTTPException, Request
from starlette.datastructures import Headers, UploadFile
from starlette.responses import JSONResponse


MAX_FILE_BYTES = 15 * 1024 * 1024
MAX_EXTRACTED_TEXT = 250_000
UPLOAD_BODY_LIMIT = MAX_FILE_BYTES + 64 * 1024
_document_slots = asyncio.Semaphore(2)


class LimitedRequestBody:
    def __init__(self, app, limits):
        self.app = app
        self.limits = limits

    async def __call__(self, scope, receive, send):
        limit = None
        if scope["type"] == "http" and scope["method"] == "POST":
            path = scope["path"]
            limit = self.limits.get(path) or self.limits.get(path.removeprefix(scope.get("root_path", "")))
        if limit is None:
            await self.app(scope, receive, send)
            return

        length = Headers(scope=scope).get("content-length")
        if length is not None and (not length.isascii() or not length.isdecimal() or len(length) > 12):
            await JSONResponse({"detail": "Tamaño de solicitud inválido."}, status_code=400)(scope, receive, send)
            return
        if length is not None and int(length) > limit:
            await JSONResponse({"detail": "La solicitud supera el tamaño permitido."}, status_code=413)(scope, receive, send)
            return

        received = 0
        exceeded = False
        rejected = False

        async def read():
            nonlocal received, exceeded
            message = await receive()
            received += len(message.get("body", b""))
            if received > limit:
                exceeded = True
                raise HTTPException(413, "La solicitud supera el tamaño permitido.")
            return message

        async def respond(message):
            nonlocal rejected
            if not exceeded:
                await send(message)
            elif not rejected:
                rejected = True
                await JSONResponse({"detail": "La solicitud supera el tamaño permitido."}, status_code=413)(scope, receive, send)

        await self.app(scope, read, respond)


def _extract_in_worker(kind: str, extension: str, data: bytes) -> bytes:
    # Los analizadores no necesitan credenciales del backend.
    environment = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT", "WINDIR", "PYTHONPATH", "TEMP", "TMP") if key in os.environ}
    completed = subprocess.run(
        [sys.executable, "-m", "app.modules.documents.upload_worker", kind, extension],
        input=data, capture_output=True, check=False, timeout=12, env=environment,
    )
    if completed.returncode:
        raise HTTPException(422, "El documento es inválido o supera los límites de procesamiento.")
    return completed.stdout


async def process_document_upload(request: Request, kind: str) -> tuple[bytes, str]:
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data;"):
        raise HTTPException(400, "Adjunta el documento como archivo.")
    if _document_slots.locked():
        raise HTTPException(429, "Hay documentos en procesamiento. Vuelve a intentar en unos segundos.")
    async with _document_slots:
        try:
            async with asyncio.timeout(30):
                async with request.form(max_files=1, max_fields=0) as form:
                    file = form.get("file")
                    if not isinstance(file, UploadFile) or not file.filename:
                        raise HTTPException(400, "Adjunta un documento válido.")
                    extension = Path(file.filename).suffix.lower()
                    allowed = {".pdf"} if kind == "rup" else {".pdf", ".docx"}
                    if extension not in allowed:
                        raise HTTPException(400, "Formato de documento no admitido.")
                    if file.size is not None and file.size > MAX_FILE_BYTES:
                        raise HTTPException(413, "El documento supera el límite de 15 MB.")
                    data = await file.read(MAX_FILE_BYTES + 1)
                    filename = file.filename.rsplit("/", 1)[-1].rsplit("\\", 1)[-1][:255]
        except TimeoutError:
            raise HTTPException(408, "El documento tardó demasiado en llegar.") from None
        if len(data) > MAX_FILE_BYTES:
            raise HTTPException(413, "El documento supera el límite de 15 MB.")
        if not data:
            raise HTTPException(400, "El documento está vacío.")
        try:
            output = await asyncio.to_thread(_extract_in_worker, kind, extension, data)
        except subprocess.TimeoutExpired:
            raise HTTPException(422, "El documento excedió el tiempo de procesamiento.") from None
        return output, filename
