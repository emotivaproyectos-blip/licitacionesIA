/**
 * Repositorio Documental Empresarial (Bóveda Digital de Postulación SECOP)
 * Permite a la empresa cargar sus documentos una sola vez organizados por carpetas:
 * - Jurídicos (RUT, Cámara de Comercio, RUP, Cédula, Parafiscales)
 * - Financieros (Balance General, Estado de Resultados, Dictamen Revisor Fiscal, Renta)
 * - Experiencia (Contratos Ejecutados, Actas de Liquidación, Certificaciones)
 * - Personal (Hojas de Vida, Tarjetas Profesionales, Diplomas, Especialistas)
 * - Certificaciones (ISO 9001, ISO 27001, SST / ISO 45001, Mipyme)
 * 
 * Incluye motor de IA para autovinculación a licitaciones y auditoría de vigencias.
 */

import { isRupCertificate, normalizeProcurementText } from './procurementModalities.ts';

export type VaultCategory = 'juridicos' | 'financieros' | 'experiencia' | 'personal' | 'certificaciones';

export type VaultDocumentKind = 'rut' | 'camara' | 'rup' | 'financieros' | 'antecedentes' | 'procuraduria' | 'contraloria' | 'policia' | 'seguridad_social';

export const VAULT_DOCUMENT_TYPES: Record<VaultDocumentKind, { label: string; category: VaultCategory }> = {
  rut: { label: 'RUT', category: 'juridicos' },
  camara: { label: 'Existencia y representación legal', category: 'juridicos' },
  rup: { label: 'RUP', category: 'juridicos' },
  financieros: { label: 'Estados financieros', category: 'financieros' },
  antecedentes: { label: 'Paquete de antecedentes (Procuraduría, Contraloría y Policía)', category: 'juridicos' },
  procuraduria: { label: 'Antecedentes de Procuraduría', category: 'juridicos' },
  contraloria: { label: 'Antecedentes de Contraloría', category: 'juridicos' },
  policia: { label: 'Antecedentes de Policía', category: 'juridicos' },
  seguridad_social: { label: 'Seguridad social y parafiscales', category: 'juridicos' },
};

export interface VaultDocument {
  id: string;
  category: VaultCategory;
  documentKind?: VaultDocumentKind;
  subcategory?: string;
  name: string;
  filename: string;
  fileType: string;
  sizeBytes: number;
  uploadedAt: string;
  issuedDate?: string;
  expiryDate?: string;
  status: 'valid' | 'expiring_soon' | 'expired';
  matchKeywords: string[];
  description: string;
  legalBasis: string;
  legal_basis?: string;
  fileDataUrl?: string; // Para previsualización o descarga
}

export interface VaultCategoryMeta {
  id: VaultCategory;
  title: string;
  iconName: string;
  description: string;
  color: string;
  suggestedDocs: string[];
}

export const VAULT_CATEGORIES: VaultCategoryMeta[] = [
  {
    id: 'juridicos',
    title: 'Documentos Jurídicos',
    iconName: 'Scale',
    description: 'Capacidad jurídica, representación legal y personería de la empresa',
    color: 'blue',
    suggestedDocs: ['RUT Actualizado', 'Cámara de Comercio (Vigencia 30 días)', 'Certificado RUP Vigente', 'Cédula Representante Legal', 'Paz y Salvo Parafiscales (Ley 789)']
  },
  {
    id: 'financieros',
    title: 'Estados Financieros',
    iconName: 'BadgeDollarSign',
    description: 'Balances, estados de resultados y certificaciones contables',
    color: 'emerald',
    suggestedDocs: ['Balance General / Estado de Situación Financiera', 'Estado de Resultados Integral', 'Certificación y Dictamen de Revisor Fiscal / Contador', 'Declaración de Renta DIAN']
  },
  {
    id: 'experiencia',
    title: 'Soportes de Experiencia',
    iconName: 'Briefcase',
    description: 'Contratos ejecutados, actas de liquidación y certificaciones de cumplimiento',
    color: 'purple',
    suggestedDocs: ['Contratos Públicos y Privados Ejecutados', 'Actas de Liquidación y Entrega Final', 'Certificaciones de Cumplimiento a Satisfacción (SMMLV y UNSPSC)']
  },
  {
    id: 'personal',
    title: 'Personal & Talento Clave',
    iconName: 'Users',
    description: 'Hojas de vida, tarjetas profesionales, diplomas y certificaciones del equipo',
    color: 'amber',
    suggestedDocs: ['Hojas de Vida Función Pública', 'Tarjetas Profesionales (COPNIA, CPNAA, JCC)', 'Diplomas y Actas de Grado', 'Certificaciones de Experiencia Específica de Profesionales']
  },
  {
    id: 'certificaciones',
    title: 'Sistemas de Gestión & Calidad',
    iconName: 'Award',
    description: 'Certificaciones ISO, seguridad y salud en el trabajo, y acreditaciones',
    color: 'sky',
    suggestedDocs: ['ISO 9001 (Calidad)', 'ISO 27001 (Seguridad de la Información)', 'SST / ISO 45001 (Seguridad y Salud)', 'Certificación Mipyme / Industria Nacional']
  }
];

// Comprobar estado de vigencia a partir de la fecha de expedición / vencimiento
const colombiaDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });

export function calculateDocExpiryStatus(expiryDateStr?: string, issuedDateStr?: string, category?: VaultCategory, now = new Date()): VaultDocument['status'] {
  const today = Date.parse(colombiaDate.format(now));
  const day = 86_400_000;
  const expiry = Date.parse(expiryDateStr?.slice(0, 10) || '');
  if (Number.isFinite(expiry)) {
    const diffDays = (expiry - today) / day;
    if (diffDays < 0) return 'expired';
    if (diffDays <= 30) return 'expiring_soon';
    return 'valid';
  }

  // Compatibilidad con la regla histórica de documentos jurídicos sin fecha de vencimiento.
  if (issuedDateStr) {
    const issued = Date.parse(issuedDateStr.slice(0, 10));
    const ageDays = (today - issued) / day;
    
    if (category === 'juridicos') {
      if (ageDays > 30) return 'expired';
      if (ageDays > 20) return 'expiring_soon';
      return 'valid';
    }
  }

  return 'valid';
}

function inferVaultDocumentKind(value: string): VaultDocumentKind | undefined {
  const text = normalizeProcurementText(value);
  if (isRupCertificate(value)) return 'rup';
  if (/\b(?:rut|registro unico tributario)\b/.test(text)) return 'rut';
  if (/\b(?:camara de comercio|existencia y representacion|certificado camara|camara cert)\b/.test(text)) return 'camara';
  if (/\b(?:estados? financieros?|balance general|estado de situacion financiera)\b/.test(text)) return 'financieros';
  if (/\b(?:parafiscales|seguridad social|planilla pila|aportes pila)\b/.test(text)) return 'seguridad_social';
  if (/\b(?:paquete|consolidado)\b.*\bantecedentes\b|\bantecedentes\b.*\b(?:paquete|consolidado)\b/.test(text)) return 'antecedentes';
  if (/\b(?:procuraduria|antecedentes disciplinarios)\b/.test(text)) return 'procuraduria';
  if (/\b(?:contraloria|antecedentes fiscales|responsables fiscales)\b/.test(text)) return 'contraloria';
  if (/\b(?:policia|antecedentes (?:judiciales|penales|policiales))\b/.test(text)) return 'policia';
  return undefined;
}

export function getVaultDocumentKind(doc: VaultDocument): VaultDocumentKind | undefined {
  return doc.documentKind || inferVaultDocumentKind(doc.name) || inferVaultDocumentKind(doc.filename);
}

export function getVaultDocumentStatus(doc: VaultDocument): VaultDocument['status'] {
  const kind = getVaultDocumentKind(doc);
  const legacyCategory = doc.documentKind || kind === 'rut' ? undefined : doc.category;
  return calculateDocExpiryStatus(doc.expiryDate, doc.issuedDate, legacyCategory);
}

export function hasVaultFile(doc: VaultDocument): boolean {
  return typeof doc.fileDataUrl === 'string' && /^data:[^,]*;base64,[a-z0-9+/]/i.test(doc.fileDataUrl);
}

export function isUsableVaultDocument(doc: VaultDocument): boolean {
  return hasVaultFile(doc) && getVaultDocumentStatus(doc) !== 'expired';
}

export function findBestVaultDocument(documents: VaultDocument[], matches: (doc: VaultDocument) => boolean): VaultDocument | undefined {
  const candidates = documents.filter(doc => hasVaultFile(doc) && matches(doc));
  return candidates.find(doc => getVaultDocumentStatus(doc) === 'valid')
    ?? candidates.find(doc => getVaultDocumentStatus(doc) === 'expiring_soon')
    ?? candidates[0];
}

export function isVaultAttachment(attachment: { vaultDocumentId?: string; isFromVault?: boolean; uploadedAt?: string }): boolean {
  return Boolean(attachment.vaultDocumentId || attachment.isFromVault || attachment.uploadedAt?.includes('Vinculado desde Bóveda'));
}

export function isUsableVaultAttachment(attachment: {
  vaultDocumentId?: string; isFromVault?: boolean; uploadedAt?: string; fileDataUrl?: string; name: string;
}, documents: VaultDocument[]): boolean {
  if (!isVaultAttachment(attachment)) return true;
  const source = documents.find(doc => attachment.vaultDocumentId
    ? doc.id === attachment.vaultDocumentId
    : hasVaultFile(doc) && doc.fileDataUrl === attachment.fileDataUrl && doc.filename === attachment.name);
  return Boolean(source && isUsableVaultDocument(source));
}

// Obtener documentos por defecto para una empresa (Vacío en producción - Solo archivos reales)
export function getDefaultCompanyVault(_companyNit?: string, _companyName?: string): VaultDocument[] {
  return [];
}

// Vaciar completamente la Bóveda Documental
export function clearCompanyVault(companyNit: string, accountId: string | undefined): void {
  if (!accountId || typeof window === 'undefined') return;
  const storageKey = `licitia_vault_v2:${accountId}:${companyNit.replace(/[^a-z0-9]/gi, '').toUpperCase()}`;
  try {
    localStorage.removeItem(storageKey);
  } catch (err) {
    console.error('[Company Vault] Error clearing vault:', err);
  }
}

// Cargar Bóveda Documental de LocalStorage (Purga automáticamente cualquier dato demo y conserva solo archivos reales)
export function loadCompanyVault(companyNit: string, accountId: string | undefined): VaultDocument[] {
  if (!accountId || typeof window === 'undefined') return [];

  const storageKey = `licitia_vault_v2:${accountId}:${companyNit.replace(/[^a-z0-9]/gi, '').toUpperCase()}`;
  const stored = localStorage.getItem(storageKey);
  if (!stored) {
    saveCompanyVault(companyNit, [], accountId);
    return [];
  }

  try {
    const parsed: VaultDocument[] = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      saveCompanyVault(companyNit, [], accountId);
      return [];
    }

    // Filtrar documentos de prueba heredados (IDs como 'doc_rut_oficial', 'doc_camara_comercio', etc.)
    // Los documentos reales subidos por el usuario inician con 'vault_doc_'
    const realDocs = parsed.filter(doc => 
      Boolean(doc && doc.id && !doc.id.startsWith('doc_') && doc.id.startsWith('vault_doc_'))
    );

    // Si existían documentos demo de prueba en el navegador, depurarlos de inmediato
    if (realDocs.length !== parsed.length) {
      saveCompanyVault(companyNit, realDocs, accountId);
    }

    // Recalcular estados de vigencia únicamente para los documentos reales
    return realDocs.map(doc => ({
      ...doc,
      status: getVaultDocumentStatus(doc)
    }));
  } catch (err) {
    console.warn('[Company Vault] Error parsing stored vault, resetting to empty:', err);
    saveCompanyVault(companyNit, [], accountId);
    return [];
  }
}

// Guardar Bóveda Documental en LocalStorage
export function saveCompanyVault(companyNit: string, docs: VaultDocument[], accountId: string | undefined): boolean {
  if (!accountId || typeof window === 'undefined') return false;
  const storageKey = `licitia_vault_v2:${accountId}:${companyNit.replace(/[^a-z0-9]/gi, '').toUpperCase()}`;
  try {
    localStorage.setItem(storageKey, JSON.stringify(docs));
    return true;
  } catch (err) {
    console.error('[Company Vault] Error saving vault:', err);
    return false;
  }
}

// Agregar nuevo documento a la Bóveda
export function addDocumentToVault(companyNit: string, newDoc: Omit<VaultDocument, 'id' | 'uploadedAt' | 'status'>, accountId: string | undefined): VaultDocument {
  const currentDocs = loadCompanyVault(companyNit, accountId);
  const id = `vault_doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const uploadedAt = new Date().toISOString().split('T')[0];
  const fullDoc: VaultDocument = {
    ...newDoc,
    id,
    uploadedAt,
    status: 'valid'
  };
  fullDoc.status = getVaultDocumentStatus(fullDoc);

  const updatedDocs = [fullDoc, ...currentDocs];
  if (!saveCompanyVault(companyNit, updatedDocs, accountId)) throw new Error('No se pudo guardar el documento.');
  return fullDoc;
}

// Eliminar documento de la Bóveda
export function removeDocumentFromVault(companyNit: string, docId: string, accountId: string | undefined): VaultDocument[] {
  const currentDocs = loadCompanyVault(companyNit, accountId);
  const updated = currentDocs.filter(d => d.id !== docId);
  saveCompanyVault(companyNit, updated, accountId);
  return updated;
}

/**
 * MOTOR DE EMPAREJAMIENTO INTELIGENTE IA:
 * Cruza los requerimientos de cualquier licitación contra la Bóveda Documental de la Empresa.
 * Identifica cuáles documentos ya existen, cuáles están vigentes y los vincula automáticamente.
 */
export function matchVaultDocsToRequirements(
  requiredDocTitlesOrIds: string[], 
  vaultDocs: VaultDocument[]
): {
  matched: Record<string, VaultDocument>;
  missing: string[];
  expiring: VaultDocument[];
  expired: VaultDocument[];
  readinessPercentage: number;
} {
  const matched: Record<string, VaultDocument> = {};
  const missing: string[] = [];
  const expiring: VaultDocument[] = [];
  const expired: VaultDocument[] = [];

  for (const req of requiredDocTitlesOrIds) {
    const reqLower = normalizeProcurementText(req);
    const requiredKind = inferVaultDocumentKind(req);
    
    // Buscar el mejor documento en la bóveda que coincida por palabras clave o nombre
    const foundDoc = findBestVaultDocument(vaultDocs, vDoc => {
      if (requiredKind) return getVaultDocumentKind(vDoc) === requiredKind;
      const vNameLower = normalizeProcurementText(vDoc.name);
      const keywordHit = [vDoc.name, ...(vDoc.matchKeywords || [])].some(keyword => {
        const normalized = normalizeProcurementText(keyword);
        return normalized && normalized !== vDoc.category && (' ' + reqLower + ' ').includes(' ' + normalized + ' ');
      });
      if (keywordHit) return true;

      if (reqLower.includes('experiencia') && vDoc.category === 'experiencia') return true;
      if ((reqLower.includes('hoja de vida') || reqLower.includes('equipo')) && vDoc.category === 'personal') return true;
      if (reqLower.includes('iso') && vNameLower.includes('iso')) return true;

      return false;
    });

    if (foundDoc) {
      const status = getVaultDocumentStatus(foundDoc);
      if (status !== 'expired') matched[req] = { ...foundDoc, status };
      if (status === 'expiring_soon' && !expiring.some(d => d.id === foundDoc.id)) {
        expiring.push(foundDoc);
      } else if (status === 'expired' && !expired.some(d => d.id === foundDoc.id)) {
        expired.push(foundDoc);
      }
    } else {
      missing.push(req);
    }
  }

  const total = requiredDocTitlesOrIds.length;
  const readyCount = Object.keys(matched).length;
  const readinessPercentage = total > 0 ? Math.round((readyCount / total) * 100) : 100;

  return {
    matched,
    missing,
    expiring,
    expired,
    readinessPercentage
  };
}
