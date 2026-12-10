# LicitIA · Asistente para SECOP II

La extensión abre el proceso en una pestaña visible de SECOP II y prepara una oferta identificada por un nombre de borrador único. Trabaja con la sesión del proveedor que ya esté iniciada en el navegador.

## Preparar y confirmar una oferta

1. Abre el expediente en LicitIA, confirma el precio y adjunta la carta firmada y los soportes.
2. Selecciona **Preparar oferta en SECOP II**. Si el portal requiere una suscripción al proceso, hazla en SECOP II y vuelve al área de trabajo.
3. Sigue el estado de cada archivo desde LicitIA. La extensión puede abrir el cargador del requisito, seleccionar el archivo, anexarlo y pulsar **Guardar** o **Validar y actualizar** en el borrador. Identifica cada archivo como guardado cuando SECOP II confirma la operación.
4. Si el portal rechaza un archivo o falta identificar su requisito, revisa el detalle del resultado en LicitIA. Usa **Reintentar pendientes** para comprobar el borrador y retomar la carga. Los cuestionarios de varios ítems o lotes pueden requerir revisión en SECOP II.
5. Cuando LicitIA muestre **Oferta lista para confirmar**, abre el borrador, revisa el cuestionario y confirma personalmente el envío en SECOP II. Si el código de la oferta no aparece en **Mis ofertas**, abre el detalle o la constancia de esa fila.
6. Regresa al asistente de LicitIA para ver el radicado guardado. El asistente toma la fecha de presentación cuando SECOP II la muestra en la oferta identificada.

## Retomar

Usa **Retomar en SECOP II** desde la misma cuenta, proceso y perfil de navegador. Si la pestaña se cerró, abre en **Mis ofertas** el borrador con el nombre que muestra LicitIA. El progreso se guarda en el almacenamiento de la extensión y los archivos se guardan localmente en IndexedDB mientras se prepara el borrador. Cuando se registra el radicado, la extensión elimina sus copias temporales de los anexos.

## Instalar o actualizar en Chrome o Edge

Abre **Extensiones**, activa **Modo de desarrollador** y carga la carpeta **apps/extension** si aún no la tienes instalada. Si ya está cargada, usa **Recargar** en su tarjeta. Actualiza las pestañas de LicitIA y de SECOP II para usar la versión 1.3.

## Consultar una oferta presentada

Desde **Historial de postulaciones**, usa **Actualizar estados públicos** para consultar Datos Abiertos de SECOP II. En la postulación, **Consultar mensajes e informes** abre el expediente en otra pestaña y lee las publicaciones visibles. Para importar subsanaciones, usa la sesión del proveedor y deja visible **Mensajes** del mismo proceso. Si SECOP II solicita iniciar sesión o completar una validación de acceso, usa **Abrir expediente y continuar**.

El seguimiento privado está habilitado en el dominio de LicitIA y en el entorno local de desarrollo. El historial conserva fechas, asuntos y enlaces. Los plazos y el resultado de la oferta se importan cuando aparecen explícitamente en el portal.

La guía de Colombia Compra Eficiente describe el cuestionario, el cargue y la presentación desde el portal. [Presentar ofertas en SECOP II](https://www.colombiacompra.gov.co/base-conocimiento/presentar-ofertas-secop-ii)
