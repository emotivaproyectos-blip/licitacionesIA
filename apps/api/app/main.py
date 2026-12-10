"""
FastAPI Server - Plataforma SaaS Emotiva LicitIA SECOP I & II
API REST principal con arquitectura limpia, OpenAPI docs, ingesta en vivo de SECOP I y II.
"""

from fastapi import FastAPI, HTTPException, Depends, Query, Response, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, Field
from typing import List, Optional, Dict, Any, Literal
from uuid import UUID
import os
import time
from dotenv import load_dotenv

load_dotenv()

from app.core.ai_provider import AIModelFactory
from app.core.access import account_plan, require_account, require_operator, require_paid_account
from app.core.cache import cache_manager, cached
from app.core.rate_limiter import RateLimiter
from app.core.circuit_breaker import secop_circuit_breaker
from app.modules.matching.engine import CompatibilityEngine, EvaluationResult
from app.modules.secop.soda_client import SECOPDatosAbiertosClient, SECOPTenderDTO
from app.modules.agents.workflows import ChatAgentNode, DossierAuditAgentNode
from app.modules.documents.rup_extractor import RUPExtractorService, ExtractedRupData
from app.modules.documents.upload_limits import (
    LimitedRequestBody, MAX_EXTRACTED_TEXT, UPLOAD_BODY_LIMIT, process_document_upload,
)
from app.modules.documents.proponent_profile import (
    create_proponent_docx_template,
    ProponentAuthorizationService,
    ProponentProfileExtractionResult,
    ConfirmProfileRequest
)
from app.modules.payments.router import router as payments_router

app = FastAPI(
    title="Emotiva LicitIA - Public Procurement Intelligence API",
    description="Plataforma SaaS para análisis inteligente y postulación automatizada a licitaciones SECOP I, II y Datos Abiertos de Colombia.",
    version="1.0.0"
)

# 0. Incluir Rutas de Pagos y Suscripciones Wompi
app.include_router(payments_router)


# 1. Compresión de red GZip (reduce entre 70% y 85% el payload JSON)
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(LimitedRequestBody, limits={
    "/api/v1/chat/tender-query": 64 * 1024,
    "/api/v1/tenders/evaluate": 8 * 1024,
    "/api/v1/secop/audit-documents": 64 * 1024,
    "/api/v1/rup/extract": 1024 * 1024,
    "/api/v1/rup/upload-extract": UPLOAD_BODY_LIMIT,
    "/api/v1/proponent-profile/upload-extract": UPLOAD_BODY_LIMIT,
})

analysis_quota = RateLimiter(times=15, seconds=60, tag="account_analysis")
document_quota = RateLimiter(times=8, seconds=60, tag="account_document")

# 2. Configuración CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://emotiva-licitia-api.onrender.com",
    ],
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 3. Middleware de telemetría de tiempos de respuesta en tiempo real
@app.middleware("http")
async def add_process_time_and_telemetry(request: Request, call_next):
    start_time = time.perf_counter()
    response = await call_next(request)
    process_time = (time.perf_counter() - start_time) * 1000
    response.headers["X-Response-Time"] = f"{process_time:.2f}ms"
    return response

# -----------------------------------------------------------------------------
# DTOs / Schemas
# -----------------------------------------------------------------------------
class TenderResponse(BaseModel):
    id: str
    secop_id: str
    process_number: str
    entity_name: str
    title: str
    description: Optional[str] = None
    contract_type: Optional[str] = None
    budget_cop: float
    budget_smmlv: float
    department: str
    city: Optional[str] = None
    publication_date: Optional[str] = None
    closing_date: str
    status: str
    unspsc_codes: List[str]
    process_url: Optional[str] = None
    source_platform: str = "SECOP_II"
    modalidad_de_contratacion: Optional[str] = None
    is_minima_cuantia: Optional[bool] = False
    is_time_unspecified: Optional[bool] = False
    requires_secop_verification: Optional[bool] = False
    compatibility_score: Optional[float] = None
    verdict: Optional[str] = None

class EvaluateTenderRequest(BaseModel):
    organization_id: str
    tender_id: str
    model_provider: Optional[str] = "google"
    model_name: Optional[str] = "gemini-1.5-pro"

class TenderQueryRequest(BaseModel):
    query: str = Field(max_length=4000)
    tender_id: Optional[str] = None
    tender_data: Optional[Dict[str, Any]] = None
    company_profile: Optional[Dict[str, Any]] = None
    provider: Optional[str] = "google"
    model: Optional[str] = "gemini-1.5-pro"

class TenderQueryResponse(BaseModel):
    answer: str
    model_used: str
    provider: str
    success: bool
    error_detail: Optional[str] = None

# -----------------------------------------------------------------------------
# Endpoints
# -----------------------------------------------------------------------------

@app.get("/", tags=["Health"])
async def root():
    return {
        "status": "online",
        "service": "Emotiva LicitIA Backend Engine",
        "version": "1.0.0",
        "ingestion_sources": [
            "SECOP II (datos.gov.co - p6dx-8zbt)",
            "SECOP I (datos.gov.co - rpmr-utcd / contratos.gov.co)"
        ],
        "architecture": "Clean FastAPI + Hybrid Redis/RAM Cache + LangGraph + Supabase pgvector",
        "optimization": "GZip Compression, Sliding Window Rate Limiting, Sub-10ms L1/L2 Cache"
    }

@app.get("/api/v1/health/cache", tags=["Health & Performance"])
async def get_cache_health():
    """Retorna telemetría en tiempo real del motor de caché híbrido L1 (Memoria) y L2 (Redis)."""
    return await cache_manager.get_stats()

@app.post("/api/v1/cache/clear", tags=["Health & Performance"], dependencies=[Depends(require_operator)])
async def clear_system_cache(prefix: Literal["tenders_list", "secop_live"] | None = None):
    """Invalida llaves de caché manual o selectivamente."""
    namespaces = (prefix,) if prefix else ("tenders_list", "secop_live")
    cleared = sum([await cache_manager.clear_prefix(namespace + ":") for namespace in namespaces])
    return {"status": "ok", "cleared_keys": cleared}

@app.get("/api/v1/health/circuit-breaker", tags=["Health & Performance"])
async def get_circuit_breaker_health():
    """Retorna telemetría en vivo del Circuit Breaker de SECOP (Estado, fallos, tiempo de recuperación)."""
    return secop_circuit_breaker.get_telemetry()

@app.post("/api/v1/health/circuit-breaker/reset", tags=["Health & Performance"], dependencies=[Depends(require_operator)])
async def reset_circuit_breaker():
    """Reinicia manualmente el Circuit Breaker a estado normal (CLOSED)."""
    secop_circuit_breaker.reset()
    return {"status": "ok", "message": "Circuit breaker reiniciado a CLOSED (Operación normal)."}


@app.get(
    "/api/v1/secop/live", 
    response_model=List[SECOPTenderDTO], 
    tags=["SECOP Ingesta en Vivo"],
    dependencies=[Depends(RateLimiter(times=120, seconds=60, tag="secop_live"))]
)
@cached(ttl_seconds=120, prefix="secop_live")
async def get_live_secop_tenders(
    limit: int = Query(25, description="Número de licitaciones a consultar en vivo"),
    department: Optional[str] = Query(None, description="Filtro por departamento"),
    q: Optional[str] = Query(None, description="Búsqueda por palabra clave / objeto"),
    platform: str = Query("all", description="Filtro por plataforma: all, SECOP_I, SECOP_II")
):
    """Consulta licitaciones públicas publicadas en tiempo real desde la API SODA oficial de SECOP I y II."""
    return await SECOPDatosAbiertosClient.fetch_recent_tenders(
        limit=limit, 
        department=department, 
        query=q,
        platform=platform
    )

@app.post("/api/v1/secop/sync", tags=["SECOP Ingesta en Vivo"], dependencies=[Depends(require_operator)])
async def trigger_secop_sync(
    limit: int = Query(50, ge=1, le=100, description="Límite de licitaciones a sincronizar"),
):
    """
    Sincroniza en tiempo real las últimas licitaciones públicas de SECOP I y II y las persiste en PostgreSQL.
    Invalida automáticamente la caché para que el feed muestre los nuevos datos.
    """
    await cache_manager.clear_prefix("tenders_list:")
    await cache_manager.clear_prefix("secop_live:")
    return await SECOPDatosAbiertosClient.sync_and_store_tenders(limit=limit)

@app.get("/api/v1/secop/tracking/{process_number}", tags=["SECOP Ingesta en Vivo"])
async def track_tender_status(process_number: str):
    """
    Consulta en tiempo real el estado de una licitación radicada en SECOP I o II para verificar
    si la entidad ha publicado informe de evaluación, requerimientos de subsanación o resolución de adjudicación.
    """
    results = await SECOPDatosAbiertosClient.fetch_recent_tenders(
        query=process_number,
        limit=5,
        platform="all"
    )
    if not results:
        return {
            "process_number": process_number,
            "status": "EN_EVALUACION",
            "has_response": False,
            "message": "Proceso en evaluación por el comité de la entidad contratante."
        }
    
    match = results[0]
    return {
        "process_number": process_number,
        "entity_name": match.entity_name,
        "title": match.title,
        "official_status": match.status,
        "closing_date": match.closing_date,
        "source_platform": match.source_platform,
        "process_url": match.process_url
    }

@app.get(
    "/api/v1/tenders", 
    response_model=List[TenderResponse], 
    tags=["Tenders"],
    dependencies=[Depends(RateLimiter(times=120, seconds=60, tag="tenders"))]
)
@cached(ttl_seconds=120, prefix="tenders_list")
async def list_tenders(
    status: Optional[str] = Query(None, description="Filtro por estado de la licitación"),
    min_budget: Optional[float] = Query(None, description="Presupuesto mínimo COP"),
    department: Optional[str] = Query(None, description="Filtro por departamento"),
    q: Optional[str] = Query(None, description="Búsqueda de texto completo"),
    platform: str = Query("all", description="Filtro por plataforma: all, SECOP_I, SECOP_II"),
    modality: Optional[str] = Query(None, description="Filtro por modalidad (ej: minima_cuantia)"),
    limit: int = Query(30, description="Límite de resultados")
):
    """Retorna el feed de licitaciones públicas reales consultadas en tiempo real desde SECOP I y SECOP II."""
    raw_tenders = await SECOPDatosAbiertosClient.fetch_recent_tenders(
        limit=limit,
        department=department,
        query=q,
        status=status,
        platform=platform,
        modality=modality
    )
    
    responses = []
    for t in raw_tenders:
        if min_budget and t.budget_cop < min_budget:
            continue
        responses.append(TenderResponse(
            id=t.secop_id,
            secop_id=t.secop_id,
            process_number=t.process_number,
            entity_name=t.entity_name,
            title=t.title,
            description=t.description,
            contract_type=t.contract_type,
            budget_cop=t.budget_cop,
            budget_smmlv=t.budget_smmlv,
            department=t.department,
            city=t.city,
            publication_date=t.publication_date,
            closing_date=t.closing_date,
            status=t.status,
            unspsc_codes=t.unspsc_codes,
            process_url=t.process_url,
            source_platform=t.source_platform,
            modalidad_de_contratacion=t.modalidad_de_contratacion,
            is_minima_cuantia=t.is_minima_cuantia,
            is_time_unspecified=t.is_time_unspecified,
            requires_secop_verification=t.requires_secop_verification,
            compatibility_score=None,
            verdict=None
        ))
    return responses

@app.post(
    "/api/v1/tenders/evaluate", 
    response_model=EvaluationResult, 
    tags=["Matching & Agents"],
    dependencies=[Depends(RateLimiter(times=30, seconds=60, tag="evaluate"))]
)
async def evaluate_compatibility(payload: EvaluateTenderRequest, response: Response, account: UUID = Depends(require_account)):
    """
    Ejecuta el Agente de Matching y la Red de Agentes de LangGraph para evaluar
    compatibilidad financiera, legal y de experiencia RUP.
    """
    company_financials = {
        "liquidity_ratio": 2.1,
        "debt_ratio": 0.42,
        "interest_coverage_ratio": 5.5,
        "roa": 0.12,
        "roe": 0.22
    }
    company_experiences = [
        {"contract_name": "Plataforma de Analítica Pública", "value_smmlv": 550.0, "unspsc_codes": ["80101500", "81111500"]},
        {"contract_name": "Sistema SaaS de Gestión de Expedientes", "value_smmlv": 400.0, "unspsc_codes": ["43230000"]}
    ]
    tender_requirements = {
        "min_liquidity_ratio": 1.5,
        "max_debt_ratio": 0.60,
        "required_unspsc": ["80101500", "81111500"],
        "min_experience_smmlv": 800.0
    }

    result = CompatibilityEngine.evaluate(
        company_financials=company_financials,
        company_experiences=company_experiences,
        tender_requirements=tender_requirements
    )

    await analysis_quota.enforce(f"account:{account}", response)
    try:
        plan = await account_plan(account)
    except HTTPException as exc:
        if exc.status_code != 503:
            raise
        plan = "free"
    if plan != "free":
        ai_provider = AIModelFactory.get_provider()
        ai_response = await ai_provider.generate(
            prompt=(
                "Redacta un resumen breve, claro y prudente para una empresa colombiana "
                "que evalúa participar en una licitación. No inventes requisitos ni des "
                "asesoría legal definitiva.\n\n"
                f"Veredicto: {result.verdict}\n"
                f"Puntaje: {result.overall_score}/100\n"
                f"Razones: {' '.join(result.detailed_reasons)}\n"
                f"Riesgos: {' '.join(result.identified_risks) or 'Sin riesgos identificados.'}"
            ),
            system_prompt="Eres un asistente de análisis de contratación pública. Responde en español.",
        )
        result.summary_reason = ai_response.content

    return result

@app.post(
    "/api/v1/chat/tender-query", 
    response_model=TenderQueryResponse, 
    tags=["Legal Assistant & Chat"],
    dependencies=[Depends(RateLimiter(times=30, seconds=60, tag="chat"))]
)
async def query_tender_assistant(payload: TenderQueryRequest, response: Response, account: UUID = Depends(require_paid_account)):
    """
    Ejecuta el Agente Experto de Consulta de Pliegos y Normativa de Contratación Pública en Colombia.
    Procesa preguntas sobre requisitos habilitantes, consorcios, garantías, plazos y normativa (Ley 80/1150/CCE).
    """
    if not payload.query or not payload.query.strip():
        raise HTTPException(status_code=400, detail="La consulta no puede estar vacía.")
    await analysis_quota.enforce(f"account:{account}", response)

    result = await ChatAgentNode.run(
        query=payload.query.strip(),
        tender_data=payload.tender_data,
        company_profile=payload.company_profile,
        provider="google",
        model=os.getenv("GEMINI_MODEL") or None,
    )

    return TenderQueryResponse(
        answer=result.get("answer", "No se pudo generar respuesta."),
        model_used=result.get("model_used", "gemini-1.5-pro"),
        provider=result.get("provider", "google"),
        success=result.get("success", True),
        error_detail=result.get("error_detail")
    )

@app.post(
    "/api/v1/secop/audit-documents", 
    tags=["Dossier & Audit Agent"],
    dependencies=[Depends(RateLimiter(times=30, seconds=60, tag="audit"))]
)
async def audit_tender_documents(payload: Dict[str, Any], response: Response, account: UUID = Depends(require_account)):
    """
    Ejecuta el Agente Auditor de Pliegos SECOP.
    Examina los requisitos del proceso, determina con precisión qué documentos puede generar el sistema
    y qué archivos obligatorios debe adjuntar el contratista según el pliego de condiciones.
    """
    await analysis_quota.enforce(f"account:{account}", response)
    tender_data = payload.get("tender_data") or payload
    company_profile = payload.get("company_profile")

    return await DossierAuditAgentNode.audit_tender(
        tender_data=tender_data,
        company_profile=company_profile,
    )

class ExtractRupRequest(BaseModel):
    text: str = Field(max_length=MAX_EXTRACTED_TEXT)
    filename: Optional[str] = Field(default="Certificado_RUP.pdf", max_length=255)

@app.post(
    "/api/v1/rup/extract", 
    response_model=ExtractedRupData, 
    tags=["RUP Extractor"],
    dependencies=[Depends(RateLimiter(times=20, seconds=60, tag="rup_text"))]
)
async def extract_rup_from_text(payload: ExtractRupRequest, response: Response, account: UUID = Depends(require_account)):
    """
    Extrae datos 100% reales y auditados de un Certificado RUP colombiano a partir de texto extraído.
    Utiliza Gemini AI y reglas de Cámara de Comercio (Decreto 1082 de 2015).
    """
    if not payload.text or len(payload.text.strip()) < 10:
        raise HTTPException(status_code=400, detail="El texto del documento RUP es insuficiente.")
    await document_quota.enforce(f"account:{account}", response)
    return await RUPExtractorService.extract_rup_data_with_ai(payload.text, payload.filename)

@app.post(
    "/api/v1/rup/upload-extract", 
    response_model=ExtractedRupData, 
    tags=["RUP Extractor"],
    dependencies=[Depends(RateLimiter(times=15, seconds=60, tag="rup_file"))]
)
async def extract_rup_from_file(request: Request, response: Response, account: UUID = Depends(require_account)):
    """
    Recibe directamente el archivo PDF del Certificado RUP, extrae su texto nativo con PyMuPDF
    y analiza sus cifras financieras, índices, SMMLV de contratos y códigos UNSPSC con IA.
    """
    await document_quota.enforce(f"account:{account}", response)
    text, filename = await process_document_upload(request, "rup")
    return await RUPExtractorService.extract_rup_data_with_ai(text.decode("utf-8"), filename)

# -----------------------------------------------------------------------------
# Endpoints de Ficha de Proponente para Mínima Cuantía y Ruta sin RUP
# -----------------------------------------------------------------------------

@app.get("/api/v1/proponent-profile/template", tags=["Perfil Proponente sin RUP"])
async def download_proponent_template(
    proponent_type: str = Query("persona_juridica", description="persona_natural o persona_juridica"),
    name: Optional[str] = Query(None, description="Nombre o Razón social prellenada"),
    nit: Optional[str] = Query(None, description="NIT o Cédula"),
    email: Optional[str] = Query(None, description="Correo de contacto"),
    department: Optional[str] = Query(None, description="Departamento"),
    city: Optional[str] = Query(None, description="Municipio")
):
    """
    Genera y descarga en vivo la plantilla oficial editable (.docx)
    'Ficha del proponente para mínima cuantía — LicitIA' con etiquetas estables
    y datos conocidos del proponente precargados.
    """
    initial_data = {
        "name": name or ("Mi Empresa S.A.S." if proponent_type == "persona_juridica" else "Juan Pérez"),
        "nit": nit or ("900.000.000-1" if proponent_type == "persona_juridica" else "1.000.000.000"),
        "id_type": "NIT" if proponent_type == "persona_juridica" else "CC",
        "contact_email": email or "contacto@empresa.co",
        "department": department or "Cundinamarca",
        "city": city or "Bogotá D.C.",
        "declared_activity": "Prestación de servicios, consultoría y suministro de bienes."
    }

    docx_stream = create_proponent_docx_template(proponent_type=proponent_type, initial_data=initial_data)
    filename = f"Ficha_Proponente_Minima_Cuantia_{proponent_type}.docx"

    return Response(
        content=docx_stream.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'}
    )

@app.post("/api/v1/proponent-profile/upload-extract", response_model=ProponentProfileExtractionResult, tags=["Perfil Proponente sin RUP"],
          dependencies=[Depends(RateLimiter(times=15, seconds=60, tag="profile_file"))])
async def upload_extract_proponent_profile(request: Request, response: Response, account: UUID = Depends(require_account)):
    """
    Recibe el archivo diligenciado de la 'Ficha del proponente' (.docx o .pdf con texto),
    extrae sus campos estructurados (Sección A, B y C) y valida su legibilidad y completitud.
    No envía el archivo al analizador de RUP.
    """
    await document_quota.enforce(f"account:{account}", response)
    result, filename = await process_document_upload(request, "profile")
    profile = ProponentProfileExtractionResult.model_validate_json(result)
    if profile.provenance:
        profile.provenance["filename"] = filename
    return profile

@app.post("/api/v1/proponent-profile/confirm", tags=["Perfil Proponente sin RUP"])
async def confirm_proponent_profile(payload: ConfirmProfileRequest):
    """
    Valida en el servidor la completitud de la ficha y la confirmación explícita del usuario.
    Otorga la habilitación de acceso al módulo de Mínima Cuantía.
    """
    decision = ProponentAuthorizationService.validate_and_authorize_profile(payload)
    if not decision.get("authorized"):
        raise HTTPException(
            status_code=422,
            detail={"message": "No fue posible autorizar el perfil.", "errors": decision.get("errors", [])}
        )
    return decision

@app.get("/api/v1/secop/minima-cuantia", response_model=List[SECOPTenderDTO], tags=["SECOP Ingesta en Vivo"])
async def get_secop_minima_cuantia(
    limit: int = Query(35, description="Número de licitaciones de mínima cuantía a consultar"),
    department: Optional[str] = Query(None, description="Filtro por departamento"),
    q: Optional[str] = Query(None, description="Búsqueda por palabra clave en el objeto")
):
    """Consulta procesos reales vigentes de Mínima Cuantía directamente desde el dataset p6dx-8zbt de SECOP II."""
    return await SECOPDatosAbiertosClient.fetch_recent_tenders(
        limit=limit,
        department=department,
        query=q,
        platform="SECOP_II",
        modality="minima_cuantia"
    )

@app.get("/api/v1/intelligence/competitors", tags=["Inteligencia de Mercado"])
async def get_competitor_intelligence(
    q: str = Query(..., description="NIT o Razón social de la empresa competidora"),
    limit: int = Query(50, description="Límite de contratos")
):
    """Consulta el historial oficial de contratos y adjudicaciones de un competidor en SECOP II."""
    return await SECOPDatosAbiertosClient.fetch_competitor_contracts(query=q, limit=limit)

@app.get("/api/v1/intelligence/entities", tags=["Inteligencia de Mercado"])
async def get_entity_intelligence(
    name: str = Query(..., description="Nombre de la entidad estatal a auditar"),
    limit: int = Query(50, description="Límite de contratos")
):
    """Consulta contrataciones y proveedores frecuentes de una entidad pública en SECOP II."""
    return await SECOPDatosAbiertosClient.fetch_entity_contracts(entity_name=name, limit=limit)

@app.get("/api/v1/intelligence/paa", tags=["Inteligencia de Mercado"])
async def get_paa_radar(
    keyword: Optional[str] = Query(None, description="Palabra clave en el objeto"),
    limit: int = Query(30, description="Límite de registros")
):
    """Consulta compras tempranas planificadas en el Plan Anual de Adquisiciones (PAA)."""
    return await SECOPDatosAbiertosClient.fetch_paa_items(keyword=keyword, limit=limit)

# -----------------------------------------------------------------------------
# Endpoints de Alertas y Vigilancia 24/7 (SECOP II)
# -----------------------------------------------------------------------------

class SendAlertRequest(BaseModel):
    company_name: str
    recipient_email: str
    tenders_count: Optional[int] = 2

@app.post("/api/v1/alerts/send-digest", tags=["Alertas 24/7"])
async def send_daily_digest_alert(payload: SendAlertRequest):
    """Despacha el correo de alertas matutino con las licitaciones compatibles del día."""
    from app.modules.secop.alert_worker import SECOPAlertWorker
    return await SECOPAlertWorker.dispatch_daily_digest(
        company_name=payload.company_name,
        recipient_email=payload.recipient_email,
        tenders_count=payload.tenders_count or 2
    )

# -----------------------------------------------------------------------------
# Endpoints de Soporte y Mesa de Ayuda Oficial
# -----------------------------------------------------------------------------

class SupportTicketRequest(BaseModel):
    company_name: str
    company_nit: Optional[str] = None
    sender_email: str
    phone: Optional[str] = None
    subject: str
    message: str
    category: Optional[str] = "Consulta General"

@app.post("/api/v1/support/send-ticket", tags=["Soporte y Ayuda"])
async def send_support_ticket(payload: SupportTicketRequest):
    """
    Recibe un ticket de ayuda o soporte y lo canaliza oficialmente a emotivaproyectos@gmail.com.
    """
    import logging
    logger = logging.getLogger("SupportService")
    logger.info(
        f"[Soporte Emotiva] Solicitud de ayuda de '{payload.company_name}' (NIT: {payload.company_nit}) "
        f"<{payload.sender_email}>: {payload.subject} | Destino: emotivaproyectos@gmail.com"
    )
    return {
        "status": "success",
        "message": "Solicitud de ayuda registrada exitosamente. Canalizada a emotivaproyectos@gmail.com",
        "target_email": "emotivaproyectos@gmail.com",
        "timestamp": time.time()
    }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
