import re
from unicodedata import normalize


def normalize_procurement_text(value):
    text = normalize("NFD", str(value or "").lower())
    return re.sub(r"[^a-z0-9]+", " ", re.sub(r"[\u0300-\u036f]", "", text)).strip()


def rup_exempt_modality(tender):
    official = normalize_procurement_text(tender.get("modalidad_de_contratacion"))
    modality = official or normalize_procurement_text(tender.get("contract_type"))
    if re.search(r"\bcontratacion directa\b", modality):
        return "contratacion_directa"
    if re.search(r"\bminima cuantia\b", modality) or (not official and tender.get("is_minima_cuantia")):
        return "minima_cuantia"
    return None


def is_rup_certificate(value):
    text = normalize_procurement_text(value)
    return bool(re.search(
        r"\brup cert(?:ificado)?\b"
        r"|^(?:(?:anexo|formato)?\s*\d+\s+)?(?:certificad[oa]|certificacion|copia)\b.*\b(?:rup|registro unico de proponentes)\b"
        r"|^(?:\d+\s+)?(?:rup|registro unico de proponentes)(?:\s|$)",
        text,
    ))
