export type RupExemptModality = 'minima_cuantia' | 'contratacion_directa';

export interface ProcurementModality {
  modalidad_de_contratacion?: string;
  contract_type?: string;
  is_minima_cuantia?: boolean;
}

export type TenderModality = 'all' | 'minima_cuantia' | 'menor_cuantia' | 'licitacion_publica';

export function normalizeProcurementText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function getRupExemptModality(tender: ProcurementModality): RupExemptModality | null {
  const official = normalizeProcurementText(tender.modalidad_de_contratacion || '');
  const modality = official || normalizeProcurementText(tender.contract_type || '');
  if (/\bcontratacion directa\b/.test(modality)) return 'contratacion_directa';
  if (/\bminima cuantia\b/.test(modality) || (!official && tender.is_minima_cuantia)) return 'minima_cuantia';
  return null;
}

export function matchesTenderModality(tender: ProcurementModality, modality: TenderModality): boolean {
  if (modality === 'all') return true;
  if (modality === 'minima_cuantia') return getRupExemptModality(tender) === 'minima_cuantia';
  const text = normalizeProcurementText(tender.modalidad_de_contratacion || tender.contract_type || '');
  return modality === 'menor_cuantia' ? /\bmenor cuantia\b/.test(text) : /^licitacion publica\b/.test(text);
}

export function isRupCertificate(value: string): boolean {
  const label = normalizeProcurementText(value);
  return /\brup cert(?:ificado)?\b/.test(label)
    || /^(?:(?:anexo|formato)?\s*\d+\s+)?(?:certificad[oa]|certificacion|copia)\b.*\b(?:rup|registro unico de proponentes)\b/.test(label)
    || /^(?:\d+\s+)?(?:rup|registro unico de proponentes)(?:\s|$)/.test(label);
}
