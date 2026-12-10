"""Isolated parser for uploaded PDF and DOCX documents."""

import asyncio
import io
import sys
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from app.modules.documents.upload_limits import MAX_EXTRACTED_TEXT, MAX_FILE_BYTES


def _limit_process() -> None:
    if sys.platform != "win32":
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
        memory_bytes = 768 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory_bytes, memory_bytes))


def _read_pdf(data: bytes) -> str:
    if b"%PDF-" not in data[:1024]:
        raise ValueError("PDF inválido")
    import fitz

    pages = []
    length = 0
    with fitz.open(stream=data, filetype="pdf") as document:
        if document.needs_pass or document.page_count > 100:
            raise ValueError("PDF cifrado o demasiado largo")
        for page in document:
            text = page.get_text("text")
            length += len(text)
            if length + len(pages) > MAX_EXTRACTED_TEXT:
                raise ValueError("Demasiado texto")
            pages.append(text)
    return "\n".join(pages)


def _check_docx(data: bytes) -> None:
    with ZipFile(io.BytesIO(data)) as archive:
        files = archive.infolist()
        names = {file.filename for file in files}
        if (len(files) > 500 or len(names) != len(files) or
                not {"[Content_Types].xml", "word/document.xml"}.issubset(names) or
                sum(file.file_size for file in files) > 32 * 1024 * 1024 or
                any(file.flag_bits & 1 or file.compress_type not in (ZIP_STORED, ZIP_DEFLATED) for file in files)):
            raise ValueError("DOCX inválido o demasiado grande")


def main() -> None:
    _limit_process()
    kind, extension = sys.argv[1:]
    data = sys.stdin.buffer.read(MAX_FILE_BYTES + 1)
    if not data or len(data) > MAX_FILE_BYTES:
        raise ValueError("Tamaño de archivo inválido")
    if extension == ".pdf":
        text = _read_pdf(data)
        if kind == "rup":
            sys.stdout.buffer.write(text.encode("utf-8"))
            return
    elif kind == "profile" and extension == ".docx":
        _check_docx(data)
        text = None
    else:
        raise ValueError("Formato no admitido")
    from app.modules.documents.proponent_profile import ProponentProfileExtractorService

    profile = asyncio.run(ProponentProfileExtractorService.process_proponent_file(
        data, f"ficha{extension}", extracted_pdf_text=text,
    ))
    sys.stdout.buffer.write(profile.model_dump_json().encode("utf-8"))


if __name__ == "__main__":
    main()
