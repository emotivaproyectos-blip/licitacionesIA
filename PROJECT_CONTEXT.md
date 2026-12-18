# Contexto del proyecto: LicitIA

> Documento de referencia para analizar o continuar el proyecto sin tener que recorrer el repositorio completo. Actualizarlo cuando cambien la arquitectura, los flujos principales o el estado de integración.

## Propósito

**LicitIA** (también descrito como *PostulaIA*) es una plataforma SaaS para empresas colombianas que participan en contratación pública. Su objetivo es reducir el trabajo manual de revisar procesos de **SECOP I, SECOP II y Datos Abiertos**:

1. Descubre y monitorea licitaciones públicas.
2. Lee pliegos, anexos y adendas.
3. Extrae requisitos financieros, de experiencia RUP/UNSPSC y jurídicos.
4. Compara esos requisitos contra el perfil de una empresa.
5. Entrega un puntaje, riesgos, faltantes y una recomendación de participación.
6. Pretende preparar una lista de verificación y documentos para la postulación en SECOP II.

La propuesta de producto se resume en: **la empresa no debería tener que leer un pliego completo para saber si puede y conviene postularse**.

## Estado actual

La aplicación publicada usa Laravel Rust. El listado consulta SECOP I y II con caché en memoria y Redis. El diagnóstico toma el PDF oficial de SECOP II y usa Gemini para extraer requisitos con citas. Un ejecutable Rust procesa el PDF y el DOCX de las fichas de proponentes.

## Arquitectura y archivos principales

| Ruta | Responsabilidad |
| --- | --- |
| `apps/web/` | Frontend React, TypeScript, Vite y Tailwind. |
| `apps/api-rust/` | Laravel Rust con SECOP, documentos, alertas y pagos. |
| `apps/extension/` | Extensión Chromium para SECOP II. |
| `supabase/sql/` | Esquema, acceso, alertas y suscripciones. |
| `docker/docker-compose.yml` | API en el puerto 8000, PostgreSQL y Redis para desarrollo. |

## API disponible

| Método y ruta | Uso | Estado |
| --- | --- | --- |
| `GET /` | Salud y metadatos del servicio. | Funcional. |
| `GET /api/v1/tenders` | Lista licitaciones; acepta `status`, `min_budget` y `department`. | Consulta SECOP e incluye un catálogo de respaldo. |
| `POST /api/v1/tenders/evaluate` | Evalúa compatibilidad. Recibe `organization_id`, `tender_id`, `model_provider` y opcionalmente `model_name`. | Ejecuta el motor con perfil y requisitos de demostración. |
| `GET /api/v1/payments/wompi/config` | Configuración pública de Wompi (llave pública, entorno sandbox/producción). | Funcional. |
| `POST /api/v1/payments/wompi/integrity-signature` | Genera la firma SHA-256 de integridad para el Widget oficial de Wompi. | Funcional. |
| `POST /api/v1/payments/wompi/webhook` | Webhook oficial de Wompi; valida checksum de eventos y activa suscripciones en la BD. | Funcional. |
| `GET /api/v1/payments/subscription/{org_id}` | Consulta la suscripción activa de una organización en PostgreSQL / Supabase. | Funcional. |
| `POST /api/v1/payments/wompi/test-simulate-approval` | Ruta de simulación retirada. Devuelve HTTP 410. | Deshabilitada. |


## Lógica de compatibilidad actual

El motor pondera:

- **40 % financiero:** liquidez mínima y endeudamiento máximo.
- **40 % experiencia:** al menos un código UNSPSC en común y valor total de experiencia en SMMLV.
- **20 % jurídico:** actualmente se asume cumplimiento total.

Los veredictos son:

- `RECOMMENDED`: puntaje mayor o igual a 80.
- `RISKY`: puntaje entre 50 y 79.9.
- `NOT_RECOMMENDED`: puntaje menor a 50.

## Modelo de datos previsto

Las entidades principales son: organizaciones, usuarios, perfiles financieros, experiencias RUP, licitaciones, documentos de licitación, embeddings, requisitos extraídos, evaluaciones de compatibilidad y listas de verificación de postulación.

El esquema contempla multitenencia mediante `organization_id`, eliminación lógica en varias tablas, RLS para organizaciones/usuarios y vectores de 1536 dimensiones con pgvector.

## Prioridades técnicas recomendadas

1. Conectar el dashboard React al cliente API y eliminar los datos duplicados/simulados de `App.tsx`.
2. Conectar `GET /api/v1/tenders` con `SECOPDatosAbiertosClient` y, después, persistir resultados en PostgreSQL.
3. Reemplazar perfiles, requisitos y experiencias de demostración por consultas reales a la base de datos.
4. Implementar autenticación, autorización y configuración segura de CORS antes de producción.
5. Completar el procesamiento de documentos: carga de archivos, OCR real, extracción estructurada, embeddings y RAG con fuentes citables.
6. Integrar proveedores LLM reales, validación estructurada de respuestas, trazabilidad y manejo de costos/errores.
7. Convertir el flujo de agentes en un grafo LangGraph real y definir con precisión los 11 agentes anunciados.
8. Implementar generación de documentos y cualquier integración con SECOP solo tras revisar requisitos legales, seguridad y permisos.

## Riesgos y observaciones para futuras revisiones

- Hay texto con problemas de codificación visible como `Ã³` y `âœ“` en archivos fuente; normalizar a UTF-8 sería una mejora transversal.
- `allow_origins=["*"]` junto con credenciales no es adecuado para producción.
- `schema.sql` referencia `auth.uid()` y `auth.users`, propios de Supabase, mientras Docker levanta PostgreSQL/pgvector genérico: esa combinación necesita una estrategia clara para que las políticas RLS funcionen.
- Redis y varias dependencias declaradas no están conectados a lógica de aplicación todavía.
- No hay pruebas automatizadas, migraciones, autenticación ni documentación de instalación en el repositorio.
- No asumir que una recomendación automática basta para una decisión legal o de postulación: debe conservar evidencias de pliego y requerir revisión humana.

## Cómo usar este contexto en futuros pedidos

Al pedir un análisis o cambio, indicar el objetivo y, si aplica, el área: `frontend`, `API`, `SECOP`, `matching`, `documentos/RAG`, `IA`, `base de datos`, `seguridad` o `despliegue`.

Ejemplos:

- "Usa `PROJECT_CONTEXT.md` y revisa qué falta para conectar el frontend a la API."
- "Basado en el contexto, implementa persistencia real de las evaluaciones."
- "Analiza los riesgos de seguridad del MVP de LicitIA y priorízalos."
