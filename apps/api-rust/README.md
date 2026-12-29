# LicitIA en Laravel Rust

`src/main.rs` compone la aplicación. `src/modules/tenders` expone `GET /api/v1/tenders` y `src/modules/secop` expone `GET /api/v1/secop/live`. Ambas rutas usan el mismo cliente HTTP de Laravel Rust para consultar directamente SECOP I y II. El listado de licitaciones aplica el mínimo de presupuesto después del límite de la fuente.

`GET /api/v1/secop/live` admite `limit` (25 por defecto), `department`, `q` y `platform` (`all` por defecto, `SECOP_I` o `SECOP_II`). Devuelve el DTO de SECOP, incluidos `id`, `entity_nit`, `estado_resumen` y `verification_notes`.

## Fuente SECOP y respaldo

- El listado conserva plataforma, departamento, búsqueda y límite. Los modos `minima_cuantia`, `menor_cuantia` y `licitacion_publica` filtran por las modalidades oficiales de la plataforma seleccionada o ambas cuando `platform=all`. El modo `all` consulta las dos plataformas en paralelo e intercala sus resultados hasta el límite solicitado. `status` sigue aceptándose en la URL.
- Con `offset` y una plataforma concreta, `GET /api/v1/tenders` devuelve `{tenders, source, next_offset}`. El cliente continúa con `next_offset` hasta recibir `null`. Los desplazamientos corresponden a los registros oficiales leídos, incluidos los descartados al normalizar; el tamaño de cada página admite de 1 a 100 registros. Una página posterior sin conexión se puede reintentar con el mismo desplazamiento y las capturas disponibles se ofrecen en la primera página.
- Cada plataforma dispone de hasta 30 segundos para responder, con un circuito independiente que se abre tras tres fallos consecutivos y permite un sondeo después de 45 segundos. El monitor de salud incluye las métricas por plataforma.
- Se conservan capturas independientes de cada plataforma durante 24 horas. Una respuesta con datos en vivo de una plataforma y fallos de la otra incluye `X-SECOP-Data-Source: partial`; una captura sin datos en vivo incluye `snapshot`. Las filas recuperadas se marcan con `requires_secop_verification`. Si ninguna fuente responde y no existe una captura, la API devuelve HTTP `503` y `SECOP_UNAVAILABLE`. Solo las respuestas completas en vivo se guardan en la caché de consultas.
- `SOCRATA_APP_TOKEN` es opcional y se envía a Datos Abiertos para SECOP I y II. `LICITIA_SECOP_SODA_ORIGIN` permite usar una fuente de prueba en `http://127.0.0.1`.

## Configuración de las rutas

- `tenders` y `secop/live` guardan sus respuestas en caché durante 120 segundos y tienen una cuota de 120 solicitudes por IP en una ventana deslizante de 60 segundos. Con `REDIS_URL` en el entorno o `.env`, las réplicas Rust y FastAPI comparten el contador correspondiente si usan la misma base de Redis. Los contadores usan `ratelimit:tenders:ip:<dirección>` y `ratelimit:secop_live:ip:<dirección>`. Si Redis falla, aplica un contador local por proceso. La respuesta incluye `X-RateLimit-*`. El código `429` incluye `Retry-After`.
- `FORWARDED_ALLOW_IPS` admite una lista separada por comas de direcciones IP o redes de los proxies de confianza. La cuota usa la IP del cliente determinada por Laravel. Sin proxies configurados, usa la IP de la conexión.
- CORS admite credenciales desde los dos orígenes actuales de Render y desde `localhost` o `127.0.0.1` con HTTP o HTTPS. Los orígenes rechazados quedan sin `Access-Control-Allow-Origin`. Los preflight se resuelven antes del limitador. Gzip se negocia a partir de 1.000 bytes.
- Con `CACHE_STORE=redis` y `REDIS_URL`, cada réplica consulta primero su caché en memoria y luego las respuestas compartidas en la conexión `cache` de Laravel. Las lecturas desde Redis se guardan en memoria hasta 60 segundos, como en FastAPI. La revisión compartida identifica qué respuestas se pueden reutilizar después de una sincronización. Una base indicada en `REDIS_URL`, como `/0`, aplica tanto al contador como a la caché. Sin base explícita, Laravel usa por defecto las bases 0 y 1 respectivamente.

## Prueba de integración con Redis

Usar una instancia local de Redis dedicada a la prueba. Desde `apps/api-rust`, después de instalar `pilot/requirements.txt` y compilar el binario release:

```powershell
docker run --rm -d --name licitia-redis-pilot -p 127.0.0.1:6381:6379 redis:7-alpine
.\.venv\Scripts\python.exe pilot/check_shared_redis.py target/release/licitia-api.exe redis://127.0.0.1:6381/0
docker stop licitia-redis-pilot
```

La prueba arranca dos réplicas de Laravel Rust. Una réplica Rust lee `REDIS_URL` desde `.env`. La prueba comprueba CORS y gzip en ambas rutas, verifica que `secop/live` tiene su propia cuota compartida y que la segunda réplica puede servir respuestas en caché después de detener la fuente. También comprueba el contador local al perder acceso a Redis.

En la ejecución con Redis 7.4.11 para Windows, las tres instancias admitieron exactamente 120 de 126 peticiones concurrentes del mismo cliente en `tenders` y las 6 restantes devolvieron `429`. Después de detener la fuente, Rust sirvió respuestas desde la caché compartida, la captura compartida y la captura previa escrita por FastAPI. Los 18 casos de contrato de ambas rutas coincidieron en respuesta JSON y código HTTP.

## Sincronización de SECOP

`POST /api/v1/secop/sync?limit=50` requiere el token de operador `LICITIA_ADMIN_TOKEN` como `Authorization: Bearer <token>`. El token debe tener al menos 32 caracteres. `limit` admite valores de 1 a 100 y el predeterminado es 50. La respuesta conserva `status`, `synced_count`, `platform` y `timestamp`.

El endpoint invalida los dos listados y consulta SECOP I y II con el cliente Rust y su respaldo. Con `REDIS_URL`, las réplicas apuntan a la misma base de Redis para compartir la invalidación con FastAPI. Las respuestas anteriores vencen según su TTL. Si falla la invalidación en Redis, el endpoint devuelve `503`. Sin Redis, invalida la caché local del proceso.

Esta prueba usa una instancia local de Redis dedicada y una fuente SODA simulada que cambia durante la ejecución.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_sync.py target/release/licitia-api.exe redis://127.0.0.1:6381/0
```

## Salud y telemetría de caché

`GET /` conserva los metadatos de la API FastAPI durante la migración. `GET /api/v1/health/cache` devuelve el tipo, entradas activas, espacios ocupados, capacidad, aciertos, fallos y proporción de aciertos de la caché en memoria del proceso que recibe la petición. La capacidad es de 2.000 entradas. `redis_connected` refleja una comprobación de Redis con un plazo de 250 ms. La ruta devuelve HTTP `200` también cuando Redis está ausente o no responde.

Con una instancia local de Redis dedicada a la prueba, ejecuta el piloto para comparar los dos endpoints con FastAPI y verificar la actividad local y la lectura compartida entre réplicas.

```powershell
.\.venv\Scripts\python.exe pilot/check_cache_health.py target/release/licitia-api.exe redis://127.0.0.1:6381/3
```

`GET /api/v1/health/circuit-breaker` devuelve los estados `CLOSED`, `OPEN` y `HALF_OPEN`, los contadores de fallos y aperturas, y el tiempo restante hasta el sondeo. `POST /api/v1/health/circuit-breaker/reset` requiere `LICITIA_ADMIN_TOKEN` como token Bearer y vuelve a `CLOSED` en la instancia que atiende la petición. El reinicio limpia el contador de fallos y conserva el histórico de aperturas.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_circuit.py target/release/licitia-api.exe
```

## Borrado de caché por prefijo

`POST /api/v1/cache/clear` requiere `LICITIA_ADMIN_TOKEN` como token Bearer. `prefix` admite `tenders_list` o `secop_live`. Si se omite, la ruta borra ambos prefijos. Devuelve `status: "ok"` y `cleared_keys`, calculado como el mayor conteo entre memoria local y Redis por cada prefijo solicitado.

La ruta cambia la revisión de los listados seleccionados y borra sus claves del proceso local y de los espacios de claves de FastAPI y Laravel en Redis. Cada recorrido de Redis tiene un plazo de un segundo. Si Redis no responde, la ruta conserva el borrado local y devuelve su conteo.

```powershell
.\.venv\Scripts\python.exe pilot/check_cache_clear.py target/release/licitia-api.exe redis://127.0.0.1:6381/3
```

## Seguimiento por número de proceso

`GET /api/v1/secop/tracking/{process_number}` busca en SECOP I y II con los filtros de actividad del cliente actual. Comprueba el número de proceso o el identificador de SECOP en los resultados y en los datos de respaldo. Devuelve el estado oficial, la entidad, el título, la fecha de cierre y el enlace al proceso. Sin coincidencias, devuelve la respuesta `EN_EVALUACION` con `has_response: false` y HTTP `200`.

El piloto compara las respuestas con FastAPI y verifica el comportamiento con un respaldo local. Para validar con Datos Abiertos, proporciona una referencia activa y su identificador oficial por plataforma.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_tracking.py target/release/licitia-api.exe
.\.venv\Scripts\python.exe pilot/check_secop_tracking.py target/release/licitia-api.exe --secop-i '236 DE 2026' '26-12-14865729' --secop-ii 'ML-SA-008 DE 2026' 'CO1.REQ.11491015'
```

## Mínima cuantía

`GET /api/v1/secop/minima-cuantia` acepta `limit` (35 por defecto), `department` y `q`. Devuelve el DTO de SECOP y aplica los filtros de vigencia y modalidad a las consultas en vivo de SECOP II. Cuando la fuente falla o devuelve una lista vacía, la ruta conserva el respaldo general del cliente, que puede incluir otras modalidades.

`pilot/compare.py --verify-only` verifica los filtros y errores de validación de Laravel Rust. El siguiente comando verifica un proceso público de Antioquia y su modalidad y fecha de cierre en Datos Abiertos.

```powershell
.\.venv\Scripts\python.exe pilot/check_live_secop.py target/release/licitia-api.exe --path /api/v1/secop/minima-cuantia --department Antioquia --search MC-ANT-00192-2026
```

## Contratos adjudicados a competidores

`GET /api/v1/intelligence/competitors` requiere `q` (NIT o fragmento de razón social) y acepta `limit` (50 por defecto). Consulta SECOP II Contratos Electrónicos (`jbjy-vk9h`) por fecha de firma descendente. Devuelve `query`, `contracts_count`, `total_awarded_cop` y `contracts`. El total suma el valor de los contratos devueltos. Ante una consulta sin coincidencias o un fallo de la fuente, devuelve una lista vacía y un total de cero con HTTP `200`.

El piloto compara el contrato con FastAPI y contrasta los identificadores y valores de una búsqueda real por cada filtro con Datos Abiertos.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_competitors.py target/release/licitia-api.exe
.\.venv\Scripts\python.exe pilot/check_secop_competitors.py target/release/licitia-api.exe --nit 899999115 --name 'ETB SA ESP'
```

## Contratos por entidad pública

`GET /api/v1/intelligence/entities` requiere `name` y acepta `limit` (50 por defecto). Busca por fragmento del nombre de la entidad en SECOP II Contratos Electrónicos y devuelve los registros por fecha de firma descendente. El campo `entity_name` conserva el texto recibido. `contracts_count` y `total_awarded_cop` corresponden a los registros incluidos en `contracts`.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_entities.py target/release/licitia-api.exe
.\.venv\Scripts\python.exe pilot/check_secop_entities.py target/release/licitia-api.exe --name 'Secretaria Distrital de Ambiente'
```

## Plan Anual de Adquisiciones

`GET /api/v1/intelligence/paa` acepta `keyword` (opcional) y `limit` (30 por defecto). Busca en la descripción sin distinguir mayúsculas y devuelve un arreglo de registros con valor estimado, ordenados de mayor a menor valor. Sin coincidencias o ante un fallo de la fuente, devuelve `[]` con HTTP `200`.

El cliente consulta el detalle oficial del PAA de SECOP II (`9sue-ezhx`). El identificador anterior (`7r4z-uua6`) devuelve `404`. La respuesta conserva los campos oficiales y expone `valor_total_esperado` también como `valor_estimado`.

```powershell
.\.venv\Scripts\python.exe pilot/check_secop_paa.py target/release/licitia-api.exe
.\.venv\Scripts\python.exe pilot/check_secop_paa.py target/release/licitia-api.exe --keyword 'mantenimiento preventivo' --limit 2
```

## Evaluación de licitaciones

`POST /api/v1/tenders/evaluate` valida el token Bearer con Supabase Auth. Recibe `organization_id` y `tender_id` como cadenas, y admite `model_provider` y `model_name` como campos opcionales. El cálculo usa el perfil de ejemplo de FastAPI y devuelve los puntajes financiero, de experiencia, jurídico y global, además del veredicto, la justificación, los riesgos, los documentos faltantes y la confianza.

Las cuentas con membresía verificada y una suscripción Pyme o Enterprise activa obtienen el mismo resultado con `summary_reason` generado por Gemini. El modelo se configura en el servidor con `GEMINI_MODEL`. La ruta usa `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` y `GEMINI_API_KEY2` o `GEMINI_API_KEY`. Si la consulta del plan falla, aplica el resultado del plan gratuito.

El cuerpo admite hasta 8 KiB. La ruta aplica 30 solicitudes por IP y 15 evaluaciones por cuenta en ventanas deslizantes de 60 segundos. Con `REDIS_URL`, comparte ambos contadores con FastAPI. Si Redis falla, aplica cuotas locales. La respuesta de éxito informa la cuota de cuenta en `X-RateLimit-*` y el `429` incluye `Retry-After`.

El piloto compara los dos backends por HTTP con proveedores locales de prueba. `--redis-url` verifica las cuotas entre FastAPI y dos instancias Rust usando una base de Redis de prueba vacía.

```powershell
.\.venv\Scripts\python.exe pilot/check_tender_evaluation.py target/release/licitia-api.exe --redis-url redis://127.0.0.1:6381/3
```

## Asistente de licitaciones

`POST /api/v1/chat/tender-query` valida el token Bearer con Supabase Auth y requiere una membresía verificada y una suscripción Pyme o Enterprise activa. Recibe `query` de hasta 4.000 caracteres, `tender_data` y `company_profile` opcionales. También valida los campos opcionales `tender_id`, `provider` y `model`. El servidor elige Gemini y el modelo de `GEMINI_MODEL`, igual que FastAPI.

La respuesta conserva `answer`, `model_used`, `provider`, `success` y `error_detail`. Si Gemini falla, responde con el análisis de respaldo del backend y el detalle del fallo. El cuerpo admite hasta 64 KiB y el chat aplica una cuota propia de 30 solicitudes por IP. Las 15 operaciones de análisis por cuenta se comparten con `POST /api/v1/tenders/evaluate`, incluso en el contador local cuando ambas rutas se atienden en el mismo proceso. Las ventanas son de 60 segundos y `REDIS_URL` permite compartirlas entre instancias Rust y FastAPI.

El piloto compara el contexto enviado a Gemini y la respuesta HTTP de ambos backends con proveedores locales de prueba. `--redis-url` comprueba las cuotas cruzadas entre rutas e instancias usando una base de Redis vacía.

```powershell
.\.venv\Scripts\python.exe pilot/check_tender_chat.py target/release/licitia-api.exe --redis-url redis://127.0.0.1:6381/3
```

## Auditoría de documentos de SECOP

`POST /api/v1/secop/audit-documents` valida el token Bearer con Supabase Auth. Acepta los datos de la licitación directamente o en `tender_data`, junto con `company_profile` opcional. Devuelve el identificador del proceso, su expediente, la lista clasificada de documentos, los conteos por origen, el resumen y la fecha de auditoría.

La consulta reconstruye el enlace HTTPS oficial de SECOP I o II a partir del identificador público y se detiene ante redirecciones. La auditoría conserva el catálogo específico y las reglas de respaldo por modalidad y tipo de contrato, incluida la exención del certificado RUP en mínima cuantía y contratación directa. Aplica el respaldo cuando el expediente aporta menos de tres nombres de archivo.

El cuerpo admite hasta 64 KiB. La auditoría tiene un límite de 30 solicitudes por IP y comparte con el chat y la evaluación el límite de 15 análisis por cuenta. Ambos límites usan ventanas de 60 segundos. Con `REDIS_URL`, los contadores se comparten con FastAPI. El piloto simula las páginas de SECOP y Supabase Auth y compara las respuestas con el handler original de FastAPI.

```powershell
.\.venv\Scripts\python.exe pilot/check_document_audit.py target/release/licitia-api.exe --redis-url redis://127.0.0.1:6381/3
```

## Extracción de RUP desde texto

`POST /api/v1/rup/extract` valida la sesión con Supabase Auth. Recibe `text` de hasta 250.000 caracteres y `filename` opcional de hasta 255, con `Certificado_RUP.pdf` por defecto. El texto debe tener al menos 10 caracteres después de retirar espacios externos y el cuerpo admite hasta 1 MiB. Devuelve los campos de identificación, capacidad financiera, indicadores, experiencia, códigos UNSPSC y los metadatos de extracción de FastAPI.

El límite es de 20 solicitudes por IP y 8 operaciones de documentos por cuenta en ventanas de 60 segundos. Es independiente del cupo de análisis. Con `REDIS_URL`, comparte el cupo de documentos con las rutas de FastAPI que usan `account_document`.

La extracción conserva la solicitud JSON a Gemini para textos de al menos 50 caracteres, con un máximo de 25.000 caracteres en el contexto enviado. Ante un error del proveedor, o cuando falta la clave, usa el analizador local. `GEMINI_RUP_MODEL` permite configurar un modelo activo para esta ruta. El valor de compatibilidad es `gemini-1.5-pro`, el modelo fijado por FastAPI.

El piloto usa texto sintético y simulaciones locales de Supabase y Gemini. Compara las respuestas, el contexto enviado al proveedor y los cupos con FastAPI. `--redis-url` requiere una base de Redis de prueba vacía.

```powershell
.\.venv\Scripts\python.exe pilot/check_rup_extract.py target/release/licitia-api.exe --redis-url redis://127.0.0.1:6381/3
```

## Carga de PDF del RUP

`POST /api/v1/rup/upload-extract` recibe un único campo `file` en `multipart/form-data` y valida la sesión con Supabase Auth. Admite archivos `.pdf` de hasta 15 MiB y cuerpos de hasta 15 MiB más 64 KiB. Conserva la validación de la firma PDF, el rechazo de archivos que requieren contraseña, el máximo de 100 páginas y el límite de 250.000 caracteres de texto extraído.

La ruta admite 15 solicitudes por IP y comparte el cupo de 8 operaciones de documentos por cuenta con `/api/v1/rup/extract`, tanto en memoria local como en Redis. Ambos cupos usan ventanas de 60 segundos. Cada proceso admite dos cargas en procesamiento al mismo tiempo.

Laravel Rust ejecuta la extracción nativa de PDF en un proceso hijo del mismo binario. El archivo viaja por stdin, el proceso recibe un entorno sin credenciales y la API lo termina si excede 12 segundos. En Linux se aplican límites de CPU y memoria al proceso. Después de extraer el texto, la API devuelve el esquema RUP con Gemini o el respaldo local.

```powershell
.\.venv\Scripts\python.exe pilot/check_rup_upload.py target/release/licitia-api.exe --redis-url redis://127.0.0.1:6381/3
```

## Ficha del proponente, diagnóstico, soporte, alertas y pagos

- La ficha conserva las plantillas editables y la confirmación para mínima cuantía. El binario incorpora las plantillas de persona natural y jurídica y rellena sus campos en Rust. La lectura de PDF y DOCX usa el proceso hijo nativo y el cupo `account_document`.
- El diagnóstico de pliegos valida los lotes de páginas, usa `gemini-flash-lite-latest` y verifica las citas con el texto original. Conserva el reintento ante un `503` de Gemini y el cupo `tender_diagnosis`. La ruta de soporte conserva el registro del ticket y la respuesta del servicio original.
- El resumen diario usa el token `LICITIA_ALERTS_TOKEN`, la ventana de 06:30 a 08:00 en Bogotá, las tablas de alertas de Supabase y `ALERTS_EMAIL_PROVIDER` (`resend` o `gmail`). Conserva la reserva por empresa y fecha y la protección ante envíos duplicados. El programador de Supabase debe apuntar al servicio que atienda la API.
- El webhook Wompi exige una firma válida. Cuando usa Supabase, consulta la transacción con `WOMPI_PRIVATE_KEY` y valida el importe del plan antes de actualizar la suscripción. Resuelve el prefijo de organización que genera el frontend y conserva la identidad de la transacción en los reintentos. La ruta de simulación devuelve HTTP 410. Sandbox usa el webhook firmado de Wompi.

El piloto comprueba la ficha, el diagnóstico, soporte, alertas y pagos con Laravel Rust y proveedores locales. La prueba también comprueba que una solicitud de webhook sin firma se rechaza y que el reenvío de un evento firmado conserva una sola transacción en el servicio de prueba.

```powershell
.\.venv\Scripts\python.exe pilot/check_remaining_routes.py target/release/licitia-api.exe
```

Para probar el frontend con el binario local, inicia Laravel Rust y arranca Vite con `VITE_API_URL=http://127.0.0.1:8201`. Los clientes web usan los mismos métodos y rutas. El cron de alertas y el webhook Wompi pueden conservar sus URL si Laravel Rust toma el mismo dominio de la API.

## Desplegar el backend

Los scripts de esquema y Supabase se conservan en `supabase/sql`. Las pruebas de acceso están en `supabase/tests`. En local, usa `apps/api-rust/.env` con base en `.env.example`. Si ya tenías configuración local, traslada las variables que correspondan del archivo anterior. Compose puede arrancar sin este archivo para las comprobaciones públicas.

El contenedor de `apps/api-rust` compila a partir de `Cargo.lock` y lleva el binario, los certificados TLS y la base de zonas horarias. `docker compose -f docker/docker-compose.yml up -d --build api` ejecuta la API con el Redis de Compose y expone el puerto `8000`.

En Render, usa el servicio existente para conservar el dominio. El runtime es `Docker`, el directorio raíz es `apps/api-rust`, el contexto es `.` y el Dockerfile es `./Dockerfile`. Usa `/` como comprobación de salud. El contenedor escucha en `0.0.0.0` y lee el puerto de `PORT`.

Conserva las variables del servicio, incluidas las de Supabase, Gemini, SECOP, operador, alertas y Wompi. Si usa Redis, conserva `REDIS_URL` y configura `CACHE_STORE=redis`. Configura un `APP_KEY` estable en Render y conserva el modo de Wompi activo. El cron de alertas y Wompi deben seguir usando las rutas públicas del servicio existente.

Guarda el identificador del despliegue activo antes del cambio. Después de que Render active el nuevo despliegue, comprueba que `GET /` devuelve `X-Licitia-Runtime: laravel-rust`, y prueba la salud de caché, una consulta SECOP y la descarga de una ficha DOCX. Si falla una comprobación, restaura el despliegue anterior desde el historial de Render.

## Pruebas de contrato y rendimiento

Desde `apps/api-rust`, con Rust 1.99 o superior, Python 3.13 y Node.js. En Windows, ejecutar Cargo desde una terminal con las herramientas C++ x64 de Visual Studio.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r pilot/requirements.txt
cargo build --locked --release
.\.venv\Scripts\python.exe pilot/compare.py target/release/licitia-api.exe --output pilot/results-retest.json
```

En Linux, usar `.venv/bin/python` y `target/release/licitia-api`. `--verify-only` ejecuta solo la verificación del contrato HTTP.

El piloto arranca una fuente SODA sintética en la máquina local y verifica Laravel Rust. El informe de carga incluye latencias p50, p95 y p99, solicitudes exitosas por segundo, errores, CPU y memoria. Los proveedores simulados de las pruebas usan Python y Uvicorn.

Para repetir la comparación histórica, define `LICITIA_LEGACY_API_ROOT` con el directorio `apps/api` de un checkout separado del commit `792d7f6`. Instala también sus dependencias de prueba. `compare.py` y `check_remaining_routes.py` comparan ambos runtimes con `--compare-legacy`. Los otros scripts de paridad con FastAPI descritos arriba usan ese checkout histórico.

## Resultados del piloto local

El 15 de diciembre de 2026 se midió el piloto inicial con el adaptador de Python, antes de incorporar límite de peticiones, CORS, compresión y el cliente SODA nativo. Se comparó FastAPI 0.168.1 con Uvicorn 0.57.0 y Laravel Rust 0.3.0 compilado en modo release, en Windows 11 con cuatro CPU lógicas. Coincidieron los códigos HTTP y los cuerpos JSON de los 11 casos de contrato. Las 24 mediciones de carga sumaron 84.897 solicitudes exitosas y cero errores.

| Caché | Concurrencia | FastAPI req/s | Laravel Rust req/s | FastAPI p95 | Laravel Rust p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| En memoria | 1 | 522 | 1.116 | 3,8 ms | 2,0 ms |
| En memoria | 32 | 784 | 2.171 | 55,3 ms | 28,2 ms |
| Desactivada | 1 | 107 | 337 | 12,6 ms | 5,0 ms |
| Desactivada | 32 | 64 | 597 | 1.197,7 ms | 68,3 ms |

Cada cifra es la mediana de tres rondas. Con 32 conexiones y caché activa, la mediana de pico de memoria residente fue de 60,4 MiB en FastAPI y de 15,9 MiB en Laravel Rust. Las solicitudes con caché desactivada incluyen el costo del cliente HTTP de cada implementación y el del adaptador local compartido. [Resultados por ronda](pilot/results.json)

## Probar con SECOP real

Inicia el binario desde `apps/api-rust` con acceso HTTPS a Datos Abiertos.

```powershell
$env:SERVER_HOST = '127.0.0.1'
$env:SERVER_PORT = '8201'
$env:APP_URL = 'http://127.0.0.1:8201'
$env:CACHE_STORE = 'memory'
$env:APP_KEY = 'base64:' + [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
.\target\release\licitia-api.exe
```

Para usar Redis en este arranque, exporta `REDIS_URL` y define `CACHE_STORE=redis`. Las rutas locales quedan disponibles en [listado de licitaciones](http://127.0.0.1:8201/api/v1/tenders) y [SECOP en vivo](http://127.0.0.1:8201/api/v1/secop/live).

Ejecuta la prueba para consultar el listado por plataforma y comprobar cada ID en los conjuntos oficiales de Datos Abiertos.

```powershell
.\.venv\Scripts\python.exe pilot/check_live_secop.py target/release/licitia-api.exe --path /api/v1/secop/live
```

La prueba del 15 de diciembre de 2026 devolvió HTTP `200` y confirmó dos registros de SECOP I y dos de SECOP II en los conjuntos `f789-7hwg` y `p6dx-8zbt`, respectivamente.
