import assert from 'node:assert/strict';
import { groupDiagnosisPages, verifyCompanySupport, type CitedRequirement } from '../services/tenderDiagnosis.ts';
import type { VaultDocument } from '../services/companyVaultService.ts';

const requirement: CitedRequirement = {
  title: 'Liquidez', page: 6, numeral: '3.1', quote: 'Índice de liquidez igual o superior a 1,5.',
  full_line: true, verification_note: null,
};
const support: VaultDocument = {
  id: 'vault_doc_prueba', name: 'RUP', filename: 'RUP.pdf', documentKind: 'rup', category: 'juridicos',
  fileType: 'application/pdf', sizeBytes: 10, uploadedAt: '2026-12-01', status: 'valid',
  fileDataUrl: 'data:application/pdf;base64,AAAA', description: '', matchKeywords: [], legalBasis: '',
};
const evidence = [{ document: support, pages: [{ page: 2, text: 'NIT: 900.123.456-7\nÍndice de liquidez: 2,50' }] }];

assert.equal(verifyCompanySupport(requirement, evidence, '900123456-7')?.page, 2);
assert.equal(verifyCompanySupport(requirement, evidence, '900123457-7'), undefined);
assert.equal(verifyCompanySupport({ ...requirement, numeral: null }, evidence, '900123456-7'), undefined);
assert.equal(verifyCompanySupport({ ...requirement, full_line: false }, evidence, '900123456-7'), undefined);
assert.equal(verifyCompanySupport(requirement, [{ ...evidence[0], document: { ...support, expiryDate: '2000-01-01' } }], '900123456-7'), undefined);
assert.equal(verifyCompanySupport(requirement, [...evidence, { document: support, pages: [
  { page: 3, text: 'NIT: 900.123.456-7\nÍndice de liquidez: 1,10' },
] }], '900123456-7'), undefined);
assert.equal(verifyCompanySupport({ ...requirement, quote: 'Adjuntar copia del RUT.' }, [{ document: { ...support, documentKind: 'rut' },
  pages: [{ page: 1, text: 'Registro Único Tributario\nNIT: 900.123.456-7' }],
}], '900123456-7')?.page, 1);

const grouped = groupDiagnosisPages([{ page: 1, text: 'Uno' }, { page: 2, text: '' }, { page: 3, text: 'x'.repeat(32_001) }, { page: 4, text: 'Cuatro' }]);
assert.deepEqual(grouped.skipped, [2, 3]);
assert.deepEqual(grouped.batches.map(batch => batch.map(page => page.page)), [[1, 4]]);
