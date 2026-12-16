pub(super) fn rup_prompt(certificate: &str, filename: &str) -> String {
    format!(r#"
Eres un auditor experto en contratación pública en Colombia y análisis de certificados del Registro Único de Proponentes (RUP) emitidos por Cámaras de Comercio según la Ley 1150 de 2007 y Decreto 1082 de 2015.

Analiza el siguiente texto extraído directamente de un Certificado RUP oficial y extrae los datos reales con máxima precisión.
NO INVENTES NINGÚN DATO. Si un dato no está en el documento, déjalo en 0 o null.

TEXTO DEL CERTIFICADO RUP:
"""
{certificate}
"""

NOMBRE DEL ARCHIVO: {filename}

Devuelve EXCLUSIVAMENTE un objeto JSON válido (sin markdown, sin explicaciones adicionales) con esta estructura exacta:
{{
  "company_name": "Razón Social o Nombre del Proponente (ej: VISION & MARKETING S.A.S.)",
  "nit": "NIT del Proponente con o sin DV (ej: 800.144.934-4)",
  "chamber_of_commerce": "Nombre de la Cámara de Comercio emisora (ej: Cámara de Comercio de Bogotá)",
  "matricula_rup": "Número de inscripción RUP",
  "expedition_date": "Fecha de expedición o renovación si aparece",
  "current_assets": 0, /* Activo Corriente en Pesos Colombianos (COP) numérico puro sin puntos */
  "current_liabilities": 0, /* Pasivo Corriente en Pesos Colombianos (COP) numérico puro */
  "total_assets": 0, /* Activo Total en Pesos Colombianos (COP) numérico puro */
  "total_liabilities": 0, /* Pasivo Total en Pesos Colombianos (COP) numérico puro */
  "patrimony": 0, /* Patrimonio Total en Pesos Colombianos (COP) numérico puro */
  "operating_income": 0, /* Utilidad Operacional en Pesos Colombianos (COP) numérico puro */
  "interest_expense": 0, /* Gastos de Intereses en Pesos Colombianos (COP) numérico puro */
  "liquidity": 0.0, /* Índice de Liquidez (Activo Cte / Pasivo Cte) */
  "debt_ratio": 0.0, /* Nivel de Endeudamiento en porcentaje (ej: 34.4 o 45.0) */
  "coverage_ratio": 0.0, /* Cobertura de Intereses (Utilidad Op / Gastos Intereses) */
  "smmlv_experience": 0.0, /* Sumatoria total de SMMLV acreditada en contratos de experiencia */
  "contracts_count": 0, /* Número de contratos de experiencia registrados */
  "unspsc_codes": ["80101500", "81111500"], /* Lista de códigos UNSPSC de 8 dígitos REALES acreditados en el RUP (segmentos válidos 10-95). Excluye números de folio, cédulas o radicados */
  "notes": "Observaciones breves del estado financiero y experiencia del proponente"
}}
"#)
}
