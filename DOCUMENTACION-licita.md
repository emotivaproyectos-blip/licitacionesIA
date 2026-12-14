# Documentación de LicitIA

## 1. Descripción general

**LicitIA** es una plataforma SaaS orientada a empresas colombianas que participan en contratación pública. Centraliza la consulta de oportunidades de **SECOP I**, **SECOP II** y Datos Abiertos, compara los requisitos de un proceso con el perfil de una empresa y asiste la preparación de una postulación.

La aplicación está compuesta por:

- Una aplicación web para consultar oportunidades, administrar el perfil empresarial y usar las herramientas de análisis.
- Una API en FastAPI que integra datos de SECOP, aplica reglas de compatibilidad, procesa documentos y expone servicios auxiliares.
- Una extensión para navegadores Chromium que actúa como puente con SECOP II durante el flujo de radicación asistida.
- Servicios de infraestructura para PostgreSQL con pgvector y Redis.

> Estado del producto: el repositorio contiene un MVP funcional con varias integraciones reales (consulta de Datos Abiertos, Gemini, Wompi y Supabase), junto con flujos que todavía dependen de reglas, datos de respaldo o simulaciones. La recomendación producida por LicitIA no sustituye la revisión del pliego, la verificación en SECOP ni la asesoría jurídica.

## 2. Capacidades funcionales

### Consulta de oportunidades

La plataforma permite consultar procesos activos de SECOP I y SECOP II, con filtros por plataforma, departamento, palabra clave, presupuesto, estado y modalidad. El cliente web usa la API propia y, si esta no responde, puede consultar Datos Abiertos directamente y usar datos de respaldo para mantener la experiencia disponible.

### Perfil de empresa y RUP

El usuario puede registrar información de la empresa, indicadores financieros, experiencia en SMMLV, códigos UNSPSC y datos de representación legal. También puede cargar un certificado RUP en PDF para extraer información estructurada mediante reglas y Gemini.

Para procesos de **mínima cuantía**, se ofrece una ruta alternativa sin RUP: descarga de una ficha de proponente en DOCX, carga de la ficha diligenciada, extracción de sus campos y validación de completitud antes de habilitar el módulo.

### Análisis de compatibilidad

El motor de compatibilidad calcula un puntaje entre 0 y 100 y lo clasifica como:

| Veredicto | Regla |
| --- | --- |
| `RECOMMENDED` | Puntaje igual o superior a 80 |
| `RISKY` | Puntaje entre 50 y 79.9 |
| `NOT_RECOMMENDED` | Puntaje inferior a 50 |

Para procesos ordinarios, las ponderaciones son 40 % financiera, 40 % experiencia y 20 % jurídica. El análisis financiero revisa liquidez y endeudamiento; el de experiencia compara códigos UNSPSC y SMMLV acreditados; el jurídico es una validación preliminar. Para mínima cuantía se aplica una ruta distinta, sin exigir RUP ni indicadores habilitantes, y se evalúa principalmente la afinidad técnica y el perfil declarado.

### Asistentes y herramientas

- Chat contextual sobre pliegos, requisitos, garantías, experiencia, consorcios y normativa.
- Auditoría de documentos de un proceso y generación de una lista preliminar de soportes.
- Simulador de consorcios o uniones temporales, sujeto a restricciones de plan.
- Bóveda documental de la empresa y generación de expedientes.
- Inteligencia de mercado sobre competidores, entidades y Plan Anual de Adquisiciones (PAA).
- Alertas por correo sobre oportunidades compatibles.
- Historial de postulaciones y seguimiento de procesos.
- Suscripciones SaaS mediante Wompi.

### Extensión SECOP II

La extensión Chromium incluida en `apps/extension` enlaza la interfaz web con SECOP II. Coordina la apertura de una pestaña de trabajo, comprueba la sesión del usuario, intercambia eventos con la web y automatiza pasos del formulario de oferta. La persona usuaria debe conservar el control y confirmar que la información, los anexos y el radicado sean correctos antes de finalizar cualquier postulación.

## 3. Arquitectura

```text
Usuario
  |
  v
Aplicación web (React + TypeScript + Vite + Tailwind)
  |                         \
  | HTTP                     \ eventos del navegador
  v                           v
API FastAPI                 Extensión Chromium (Manifest V3)
  |
  +-- SECOP I / SECOP II a través de Datos Abiertos (SODA)
  +-- Motor de compatibilidad y reglas de negocio
  +-- Procesamiento de PDF, RUP y perfil de proponente
  +-- IA con Gemini y abstracción para otros proveedores
  +-- Wompi / Supabase
  |
  v
PostgreSQL + pgvector                 Redis
```

La web también dispone de mecanismos de respaldo en el navegador para consultar las fuentes SODA cuando el backend no está disponible.

## 4. Estructura del repositorio

```text
apps/
  api/                         API FastAPI, módulos de negocio y esquema SQL
  extension/                   Extensión Chromium para SECOP II
  web/                         Aplicación React/Vite
docker/
  docker-compose.yml           PostgreSQL, Redis y API para desarrollo
PROJECT_CONTEXT.md             Contexto resumido y prioridades técnicas
DOCUMENTACION.md               Este documento
```

### Backend: `apps/api/app`

| Ruta | Responsabilidad |
| --- | --- |
| `main.py` | Configuración FastAPI, middleware y endpoints públicos. |
| `core/ai_provider.py` | Fábrica de proveedores de IA; Gemini usa API REST. |
| `core/cache.py` | Caché híbrida en memoria y Redis. |
| `core/rate_limiter.py` | Límites de solicitudes por endpoint. |
| `core/circuit_breaker.py` | Protección ante errores de SECOP/Datos Abiertos. |
| `modules/secop/soda_client.py` | Consulta, normalización y sincronización de SECOP/PAA. |
| `modules/matching/engine.py` | Reglas de evaluación de compatibilidad. |
| `modules/documents/` | Extracción PDF/RUP, perfil de proponente, texto y embeddings. |
| `modules/agents/workflows.py` | Flujos de chat y auditoría de expedientes. |
| `modules/payments/` | Integración y webhook de Wompi. |
| `db/schema.sql` | Modelo relacional, RLS, índices y pgvector. |

### Frontend: `apps/web/src`

| Ruta | Responsabilidad |
| --- | --- |
| `App.tsx` | Orquestación principal del dashboard y sus estados. |
| `components/` | Pantallas, modales y componentes del producto. |
| `components/dashboard/` | Barra lateral, filtros, tarjetas y detalle de oportunidades. |
| `services/api.ts` | Cliente de oportunidades, chat, auditoría y ruta de mínima cuantía. |
| `services/supabase.ts` | Autenticación y acceso a Supabase. |
| `services/payments.ts` | Flujo de suscripción Wompi. |
| `services/*Service.ts` | Persistencia local, alertas, inteligencia de mercado, expedientes y extensión. |
| `lib/` | Utilidades y formateo de texto de contratación. |

### Extensión: `apps/extension`

| Archivo | Responsabilidad |
| --- | --- |
| `manifest.json` | Configuración Manifest V3, permisos y dominios autorizados. |
| `background.js` | Service worker y coordinación de eventos. |
| `web_bridge.js` | Comunicación segura entre la web y la extensión. |
| `secop_automator.js` | Automatización de pasos dentro de `community.secop.gov.co`. |
| `README.md` | Guía de instalación manual en Chrome/Edge. |

## 5. API REST

La documentación interactiva se expone automáticamente al iniciar el backend en `http://localhost:8000/docs`.

### Salud y operación

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/` | Estado y metadatos del servicio. |
| `GET` | `/api/v1/health/cache` | Telemetría de las capas de caché. |
| `POST` | `/api/v1/cache/clear` | Invalida caché total o por prefijo. |
| `GET` | `/api/v1/health/circuit-breaker` | Estado del circuito de protección SECOP. |
| `POST` | `/api/v1/health/circuit-breaker/reset` | Reinicia el circuito de protección. |

### SECOP y oportunidades

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/api/v1/secop/live` | Consulta en vivo SECOP I y II. Admite `limit`, `department`, `q` y `platform`. |
| `POST` | `/api/v1/secop/sync` | Sincroniza oportunidades y limpia caché. |
| `GET` | `/api/v1/secop/tracking/{process_number}` | Consulta el estado de un proceso. |
| `GET` | `/api/v1/tenders` | Feed de oportunidades. Admite filtros de estado, presupuesto, departamento, texto, plataforma, modalidad y límite. |
| `GET` | `/api/v1/secop/minima-cuantia` | Oportunidades vigentes de mínima cuantía en SECOP II. |

### Evaluación, IA y documentos

| Método | Ruta | Descripción |
| --- | --- | --- |
| `POST` | `/api/v1/tenders/evaluate` | Ejecuta el motor de compatibilidad. |
| `POST` | `/api/v1/chat/tender-query` | Responde preguntas contextuales sobre un proceso. |
| `POST` | `/api/v1/secop/audit-documents` | Audita requisitos y documentos de una oportunidad. |
| `POST` | `/api/v1/rup/extract` | Extrae datos RUP a partir de texto. |
| `POST` | `/api/v1/rup/upload-extract` | Extrae datos RUP a partir de un PDF. |
| `GET` | `/api/v1/proponent-profile/template` | Descarga la ficha de proponente en DOCX. |
| `POST` | `/api/v1/proponent-profile/upload-extract` | Extrae una ficha de proponente cargada. |
| `POST` | `/api/v1/proponent-profile/confirm` | Valida y habilita el perfil de proponente. |

### Inteligencia, alertas y soporte

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/api/v1/intelligence/competitors` | Consulta historial de un competidor. |
| `GET` | `/api/v1/intelligence/entities` | Consulta actividad de una entidad pública. |
| `GET` | `/api/v1/intelligence/paa` | Consulta registros del PAA. |
| `POST` | `/api/v1/alerts/send-digest` | Ejecuta el resumen matutino. La llamada se autentica con el secreto del programador. |
| `POST` | `/api/v1/support/send-ticket` | Registra una solicitud de soporte. |

#### Activar las alertas de mínima cuantía

1. Aplica `apps/api/app/db/email_alerts.sql` en el proyecto Supabase después de `supabase_users_sync.sql`.
2. Configura un remitente en el backend. Para usar una cuenta de Gmail existente, sigue los pasos de **Envío con Gmail**. Para Resend, configura `ALERTS_EMAIL_PROVIDER=resend`, `RESEND_API_KEY` y `ALERTS_FROM_EMAIL` con una dirección de un dominio verificado en Resend. Genera un secreto aleatorio de al menos 32 caracteres para `LICITIA_ALERTS_TOKEN` y despliega la API y la web.
3. En Supabase Vault, guarda el mismo secreto como `licitia_alerts_token` y la URL HTTPS base de la API como `licitia_alerts_api_url`. Aplica `apps/api/app/db/email_alerts_schedule.sql` para programar el inicio diario a las 6:30 a. m. de Colombia y los reintentos hasta las 7:30 a. m. Los horarios del script están en UTC.
4. En el dashboard, abre **Alertas de mínima cuantía**, selecciona los departamentos y los códigos UNSPSC y activa el envío. La empresa recibe un correo en la dirección confirmada del propietario o administrador que guardó las preferencias, únicamente en los días con coincidencias.

El resumen usa las invitaciones de SECOP II que siguen en fase de ofertas, con fecha de cierre futura y una categoría UNSPSC principal compatible con el rubro elegido. Bogotá D. C. se trata como una jurisdicción independiente de Cundinamarca. Se muestran hasta 25 invitaciones, ordenadas por cierre próximo.

Cada empresa tiene como máximo un envío por fecha de Colombia. El historial registra cuando el proveedor acepta el mensaje. Los resultados de la llamada programada se pueden consultar en `net._http_response` en Supabase.

#### Envío con Gmail

La API de Gmail funciona por HTTPS en Render y permite usar la dirección existente de LicitIA. Solo el propietario del Gmail remitente autoriza a Google. Las empresas destinatarias reciben el resumen en el correo confirmado que ya tienen en LicitIA.

1. Con el Gmail que enviará los resúmenes, crea un proyecto de Google Cloud dedicado en [modo personal](https://support.google.com/cloud/answer/15544987) y habilita [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) en ese proyecto.
2. Crea un cliente OAuth de tipo **Aplicación web** con `https://developers.google.com/oauthplayground` como URI de redirección autorizada. En [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/), elige **Use your own OAuth credentials** y acceso **Offline**. Autoriza únicamente `https://www.googleapis.com/auth/gmail.send` desde el Gmail remitente e intercambia el código por el token de actualización.
3. Guarda los valores en las variables del backend en Render. Configura `ALERTS_EMAIL_PROVIDER=gmail` y `ALERTS_FROM_EMAIL` con el Gmail autorizado. Guarda el ID de cliente, el secreto del cliente y el token de actualización en `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET` y `GMAIL_OAUTH_REFRESH_TOKEN` respectivamente. Carga el secreto y el token directamente en Render. Retira la URI del Playground del cliente OAuth al terminar la autorización.
4. Completa el despliegue y la programación de Supabase de la sección anterior. El historial registra la aceptación del mensaje por Gmail. Si se pierde la respuesta después de intentar el envío, el resumen queda pendiente de confirmación y no vuelve a enviarse ese día. Revisa **Enviados** en Gmail para comprobar el resultado.

### Pagos

El router de pagos se encuentra bajo `/api/v1/payments/wompi` e incluye configuración pública, generación de firma de integridad, webhook de eventos, consulta de suscripción y una utilidad de simulación para Sandbox.

## 6. Datos y persistencia

El modelo previsto usa PostgreSQL con `pgvector`. Sus entidades principales son:

- `organizations` y `users`: multitenencia y miembros de cada empresa.
- `financial_profiles` y `company_experiences`: información financiera y experiencia RUP/UNSPSC.
- `tenders`, `tender_documents`, `tender_embeddings` y `tender_requirements`: oportunidades, fuentes y requisitos procesados.
- `compatibility_evaluations` y `submission_checklists`: resultados del análisis y avance de postulación.
- `subscriptions` y `payment_transactions`: planes y pagos Wompi.

El esquema contiene índices para las consultas habituales, políticas RLS y un índice vectorial. Algunas políticas usan las funciones de autenticación de Supabase, por lo que la estrategia de despliegue debe ser coherente: Supabase administrado o PostgreSQL con un mecanismo de autenticación equivalente.

## 7. Requisitos para desarrollo

- Node.js 18 o superior y npm.
- Python 3.13 recomendado (la imagen Docker lo utiliza).
- Docker Desktop y Docker Compose para ejecutar los servicios de infraestructura.
- Una cuenta/configuración de Supabase si se usa autenticación y persistencia gestionada.
- Credenciales de Gemini para las capacidades de IA.
- Credenciales de Wompi para pagos.

## 8. Configuración de variables de entorno

No se deben versionar claves privadas ni secretos. Cree un archivo `apps/api/.env` para el backend y, si corresponde, `apps/web/.env.local` para la web.

### Backend: `apps/api/.env`

```dotenv
# IA
GEMINI_API_KEY=tu_clave_de_gemini
GEMINI_MODEL=gemini-1.5-pro
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
DEEPSEEK_API_KEY=

# Datos y caché
DATABASE_URL=postgresql://postgres:tu_contrasena@localhost:5432/licitia_db
REDIS_URL=redis://localhost:6379
SOCRATA_APP_TOKEN=

# Supabase, si se utiliza el flujo gestionado
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=

# Wompi
WOMPI_ENVIRONMENT=sandbox
WOMPI_PUBLIC_KEY=
WOMPI_PRIVATE_KEY=
WOMPI_INTEGRITY_SECRET=
WOMPI_EVENTS_SECRET=
```

### Frontend: `apps/web/.env.local`

```dotenv
VITE_API_URL=http://localhost:8000
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=
VITE_WOMPI_PUBLIC_KEY=
VITE_CHROME_EXTENSION_STORE_URL=
```

Las variables que comienzan por `VITE_` se incorporan al código enviado al navegador; nunca deben contener secretos privados.

## 9. Ejecución local

### 1. Levantar API, base de datos y Redis

Desde la raíz del proyecto:

```powershell
docker compose -f docker/docker-compose.yml up --build
```

Servicios disponibles:

- API: `http://localhost:8000`
- OpenAPI: `http://localhost:8000/docs`
- PostgreSQL: puerto `5432`
- Redis: puerto `6379`

### 2. Levantar la aplicación web

En otra consola:

```powershell
cd apps/web
npm install
npm run dev
```

Vite abre la aplicación en `http://localhost:3000` según la configuración actual.

### 3. Compilar la web

```powershell
cd apps/web
npm run build
```

### 4. Instalar la extensión localmente

1. Abra `chrome://extensions/` o `edge://extensions/`.
2. Active **Modo de desarrollador**.
3. Seleccione **Cargar descomprimida**.
4. Elija `apps/extension`.
5. Confirme los permisos y pruebe el flujo desde la aplicación web.

## 10. Despliegue

- La web contiene una configuración de reescritura para Vercel en `apps/web/vercel.json`, adecuada para una SPA.
- La API puede desplegarse como contenedor; el `Dockerfile` expone el puerto 8000 y ejecuta Uvicorn.
- Antes de producción se deben configurar explícitamente dominios CORS permitidos, secretos, base de datos, Redis, webhooks Wompi y la URL pública del backend.

## 11. Seguridad y consideraciones operativas

- Reemplace las credenciales o valores de prueba antes de desplegar. No reutilice valores predeterminados para pagos o bases de datos.
- Restrinja CORS a los dominios reales de la aplicación y revise cuidadosamente el uso de credenciales en solicitudes entre orígenes.
- Aplique autenticación y autorización a los endpoints operativos, especialmente los de limpieza de caché, sincronización, alertas, soporte y pagos.
- Valide el origen, firma e idempotencia de los eventos de Wompi antes de actualizar suscripciones.
- Proteja archivos RUP, fichas y documentos empresariales con control de acceso, cifrado según corresponda y políticas de retención.
- La automatización de SECOP II debe respetar los permisos, términos de uso y confirmaciones requeridas por Colombia Compra Eficiente. La persona responsable debe revisar la oferta final.
- Conserve las fuentes del pliego y la evidencia que respalda cualquier recomendación; el puntaje es una ayuda de priorización, no una certificación de habilitación o de adjudicación.

## 12. Estado técnico y trabajo pendiente

La base del producto es amplia, pero estas áreas requieren validación o finalización antes de considerarlo listo para producción:

1. Sustituir cualquier perfil, requisito o dato de demostración por datos persistidos y verificables.
2. Completar el procesamiento documental: OCR, tablas, requisitos estructurados, embeddings y citas trazables.
3. Definir y ejecutar los flujos de agentes con tareas, estados, errores y auditoría claramente delimitados.
4. Completar pruebas automatizadas de frontend, API, pagos, documentos e integración SECOP.
5. Aplicar autenticación, autorización por organización, gestión segura de secretos y observabilidad.
6. Formalizar migraciones de base de datos y unificar la estrategia PostgreSQL/Supabase/RLS.
7. Revisar todos los textos y archivos con problemas de codificación para asegurar UTF-8 homogéneo.

## 13. Pruebas disponibles

Actualmente se identifican pruebas de frontend para guardado de oportunidades, recomendaciones, formato de contratación y mínima cuantía, además de una prueba Python para mínima cuantía. Conviene centralizar su ejecución en scripts del proyecto y añadir cobertura para los servicios externos mediante simulaciones controladas.

## 14. Referencias internas

- `PROJECT_CONTEXT.md`: contexto breve, estado y prioridades de evolución.
- `apps/extension/README.md`: instrucciones específicas de la extensión.
- `http://localhost:8000/docs`: contrato OpenAPI generado al ejecutar la API.

