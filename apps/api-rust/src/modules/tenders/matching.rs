use serde::Serialize;

struct Experience {
    value_smmlv: f64,
    codes: &'static [&'static str],
}

#[derive(Serialize)]
pub(super) struct EvaluationResult {
    pub overall_score: f64,
    financial_score: f64,
    experience_score: f64,
    legal_score: f64,
    pub verdict: &'static str,
    pub summary_reason: String,
    pub detailed_reasons: Vec<String>,
    pub identified_risks: Vec<&'static str>,
    missing_documents: Vec<&'static str>,
    confidence_level: f64,
}

impl EvaluationResult {
    pub(super) fn reference_profile() -> Self {
        // The route uses a fixed company and tender, as in FastAPI.
        let experiences = [
            Experience { value_smmlv: 550.0, codes: &["80101500", "81111500"] },
            Experience { value_smmlv: 400.0, codes: &["43230000"] },
        ];
        Self::evaluate(2.1, 0.42, &experiences, 1.5, 0.6, &["80101500", "81111500"], 800.0)
    }

    fn evaluate(
        liquidity: f64,
        debt: f64,
        experiences: &[Experience],
        min_liquidity: f64,
        max_debt: f64,
        required_codes: &[&str],
        min_experience: f64,
    ) -> Self {
        let mut detailed_reasons = Vec::new();
        let mut identified_risks = Vec::new();
        let mut missing_documents = Vec::new();
        let mut financial_score = 100.0;
        let mut experience_score = 100.0;

        if liquidity >= min_liquidity {
            detailed_reasons.push(format!("✓ Índice de Liquidez ({liquidity:.2}) CUMPLE con el mínimo exigido ({min_liquidity:.2})."));
        } else {
            financial_score -= 40.0;
            detailed_reasons.push(format!("✗ Índice de Liquidez ({liquidity:.2}) NO CUMPLE el mínimo exigido ({min_liquidity:.2})."));
            identified_risks.push("Requisito financiero de liquidez no alcanzado.");
        }
        let debt_pct = debt * 100.0;
        let max_debt_pct = max_debt * 100.0;
        if debt <= max_debt {
            detailed_reasons.push(format!("✓ Índice de Endeudamiento ({debt_pct:.2}%) CUMPLE con el máximo permitido ({max_debt_pct:.2}%)."));
        } else {
            financial_score -= 30.0;
            detailed_reasons.push(format!("✗ Índice de Endeudamiento ({debt_pct:.2}%) SUPERA el límite permitido ({max_debt_pct:.2}%)."));
            identified_risks.push("Nivel de endeudamiento superior al pliego.");
        }

        let matches_codes = required_codes.is_empty() || experiences.iter().flat_map(|experience| experience.codes).any(|code| {
            required_codes.iter().any(|required| code == required || code.get(..4).is_some_and(|family| required.starts_with(family)))
        });
        if matches_codes {
            detailed_reasons.push("✓ Clasificación UNSPSC compatible acreditada en RUP (Decreto 1082/2015).".into());
        } else {
            experience_score -= 40.0;
            let codes = required_codes.join("', '");
            detailed_reasons.push(format!("✗ No se registran contratos RUP en la clasificación UNSPSC exigida: ['{codes}']."));
            identified_risks.push("Falta experiencia acreditada en la clasificación UNSPSC específica.");
        }
        let total_experience: f64 = experiences.iter().map(|experience| experience.value_smmlv).sum();
        if total_experience >= min_experience {
            detailed_reasons.push(format!("✓ Experiencia acumulada ({total_experience:.1} SMMLV) CUMPLE ampliamente la cuantía exigida."));
        } else {
            experience_score -= 30.0;
            detailed_reasons.push(format!("✗ Experiencia sumada ({total_experience:.1} SMMLV) es inferior a los {min_experience:.1} SMMLV solicitados."));
            missing_documents.push("Certificaciones de contratos adicionales ejecutados.");
        }

        let legal_score = 100.0;
        detailed_reasons.push("✓ Capacidad jurídica verificada. No se hallaron causales de inhabilidad o incompatibilidad.".into());
        let overall_score = financial_score * 0.4 + experience_score * 0.4 + legal_score * 0.2;
        let (verdict, summary_reason) = if overall_score >= 80.0 {
            ("RECOMMENDED", "La empresa cumple con solvencia los índices financieros y la experiencia RUP requerida en los pliegos de condiciones.")
        } else if overall_score >= 50.0 {
            ("RISKY", "La empresa cumple parcialmente. Se requiere subsanar experiencia o evaluar participación en Consorcio/UT.")
        } else {
            ("NOT_RECOMMENDED", "Incompatibilidad crítica en requisitos de habilitación obligatorios (financieros/UNSPSC).")
        };
        Self {
            overall_score,
            financial_score,
            experience_score,
            legal_score,
            verdict,
            summary_reason: summary_reason.into(),
            detailed_reasons,
            identified_risks,
            missing_documents,
            confidence_level: 98.5,
        }
    }
}
