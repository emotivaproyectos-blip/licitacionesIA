import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDocumentReadiness } from '../services/documentReadiness.ts';
import { getRupExemptModality } from '../services/procurementModalities.ts';
import { isUsableVaultAttachment, calculateDocExpiryStatus, type VaultDocument } from '../services/companyVaultService.ts';
import { linkVaultRequirements } from '../services/dossierVaultAttachments.ts';
import { applyDossierRupExemption, getTenderRequiredDocuments, type RequiredDossierDoc, type TenderData } from '../services/dossierGenerator.ts';

function vaultDoc(id: string, name: string, expiryDate?: string): VaultDocument {
  return {
    id, name, expiryDate, category: 'juridicos', filename: name + '.pdf',
    uploadedAt: '2025-01-01', fileType: 'application/pdf', sizeBytes: 4,
    status: 'valid', description: '', legalBasis: '', matchKeywords: [name],
    fileDataUrl: 'data:application/pdf;base64,dGVzdA==',
  };
}

const rutRequirement: RequiredDossierDoc = {
  id: 'rut_cert', title: 'Registro Único Tributario', category: 'juridico', mandatory: true,
  source: 'user_attached', filename: 'RUT.pdf', legal_basis: '', description: '',
};

test('El checklist distingue los cinco estados y requiere un archivo para marcar un soporte listo', () => {
  const soon = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const items = getDocumentReadiness([
    vaultDoc('rut', 'RUT'),
    vaultDoc('camara', 'Cámara de Comercio', soon),
    vaultDoc('seguridad', 'Certificado de seguridad social', '2000-01-01'),
    { ...vaultDoc('financieros', 'Estados financieros'), fileDataUrl: undefined },
    vaultDoc('procuraduria', 'Certificado Procuraduría'),
  ], { rupExempt: 'contratacion_directa', secopAccount: true });

  assert.equal(items.length, 7);
  assert.deepEqual(Object.fromEntries(items.map(item => [item.id, item.status])), {
    rut: 'ready', camara: 'expiring', rup: 'not_applicable', financieros: 'missing',
    antecedentes: 'missing', seguridad_social: 'expired', secop: 'ready',
  });
  assert.match(items.find(item => item.id === 'antecedentes')!.detail!, /Contraloría pendiente/);
});

test('La vigencia incluye el día de vencimiento en Colombia', () => {
  assert.equal(calculateDocExpiryStatus('2026-01-01', undefined, undefined, new Date('2026-01-02T04:59:00Z')), 'expiring_soon');
  assert.equal(calculateDocExpiryStatus('2026-01-01', undefined, undefined, new Date('2026-01-02T05:00:00Z')), 'expired');
});

test('Los vencidos y los registros sin archivo quedan fuera de la autovinculación', () => {
  const expired = vaultDoc('old', 'RUT', '2000-01-01');
  const missingFile = { ...vaultDoc('metadata', 'RUT'), fileDataUrl: undefined };
  const current = vaultDoc('current', 'RUT', '2999-01-01');
  assert.deepEqual(linkVaultRequirements([rutRequirement], [expired, missingFile], {}), {});

  const legacy = { name: expired.filename, fileDataUrl: expired.fileDataUrl, uploadedAt: '⚡ Vinculado desde Bóveda' };
  assert.equal(isUsableVaultAttachment(legacy, [expired]), false);
  const linked = linkVaultRequirements([rutRequirement], [expired, missingFile, current], { rut_cert: legacy });
  assert.equal(linked.rut_cert.vaultDocumentId, current.id);
  assert.equal(isUsableVaultAttachment(linked.rut_cert, []), false);
});

test('La modalidad oficial de contratación directa prevalece y el expediente omite el certificado RUP', () => {
  const direct: TenderData = {
    id: 'test', secop_id: 'CO1.REQ.1', process_number: 'CD-2026-1', entity_name: 'Entidad', title: 'Suministro',
    budget_cop: 20000000, budget_smmlv: 0, department: 'Valle del Cauca', closing_date: '2026-12-31',
    status: 'Abierto', source_platform: 'SECOP_II', contract_type: 'Suministro',
    modalidad_de_contratacion: 'Contratación directa con ofertas', is_minima_cuantia: true, unspsc_codes: [],
  };
  const rupRequirement = { ...rutRequirement, id: 'rup_cert', title: 'Certificado RUP vigente' };
  assert.equal(getRupExemptModality(direct), 'contratacion_directa');
  const dossier = getTenderRequiredDocuments(direct);
  assert.ok(dossier.length > 0);
  assert.ok(!dossier.some(doc => doc.id === 'rup_cert'));
  assert.deepEqual(applyDossierRupExemption(direct, [rupRequirement, rutRequirement]), [rutRequirement]);
  assert.ok(getTenderRequiredDocuments({ ...direct, modalidad_de_contratacion: 'Licitación pública' }).some(doc => doc.id === 'rup_cert'));
});
