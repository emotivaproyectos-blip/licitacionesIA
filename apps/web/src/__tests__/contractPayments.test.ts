import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPayment, getContractSecopUrl, getPaymentStatus, getPaymentSupportStatus, mergeLocalContracts, readLocalContractRecords, recordPaymentEvent,
  type ContractRecord, type PaymentSupport,
} from '../services/contractPayments.ts';
import { isUsableVaultDocument, type VaultDocument } from '../services/companyVaultService.ts';

test('La fecha y el radicado inicial se conservan tras devolver, corregir, aceptar y pagar una factura', () => {
  const today = '2026-12-09';
  const draft = createPayment({ concept: 'Primera entrega', amount: 1500000 });
  const filed = { type: 'filed', date: '2026-12-01', invoiceNumber: 'FAC-1', filingNumber: 'RAD-1' } as const;
  let payment = recordPaymentEvent(draft, filed, today);
  assert.throws(() => recordPaymentEvent(payment, { type: 'accepted', date: '2026-11-30' }, today));
  assert.throws(() => recordPaymentEvent(payment, { type: 'paid', date: today, note: '' }, today));
  payment = recordPaymentEvent(payment, { type: 'returned', date: '2026-12-02', note: 'Falta firma' }, today);
  assert.throws(() => recordPaymentEvent(payment, { type: 'accepted', date: '2026-12-03' }, today));
  payment = recordPaymentEvent(payment, { type: 'resubmitted', date: '2026-12-03', invoiceNumber: 'FAC-1', filingNumber: 'RAD-2' }, today);
  payment = recordPaymentEvent(payment, { type: 'accepted', date: '2026-12-04' }, today);
  payment = recordPaymentEvent(payment, { type: 'paid', date: today, note: 'Transferencia' }, today);

  assert.equal(getPaymentStatus(payment), 'paid');
  assert.deepEqual(payment.events[0], filed);
  assert.equal(payment.events.find(event => event.type === 'accepted')?.date, '2026-12-04');
  assert.equal(draft.events.length, 0);
});

test('El checklist distingue soportes retirados, vencidos, vigentes y no aplicables', () => {
  const support: PaymentSupport = { id: 'invoice', label: 'Factura', documentId: 'vault_doc_1' };
  const vaultDoc: VaultDocument = {
    id: 'vault_doc_1', name: 'Factura', filename: 'factura.pdf', category: 'financieros', fileType: 'application/pdf',
    sizeBytes: 5, uploadedAt: '2025-01-01', status: 'valid', matchKeywords: [], description: '', legalBasis: '',
    fileDataUrl: 'data:application/pdf;base64,SG9sYQ==',
  };
  const expired = { ...vaultDoc, expiryDate: '2000-01-01' };
  assert.equal(getPaymentSupportStatus(support), 'missing');
  assert.equal(getPaymentSupportStatus(support, { ...vaultDoc, fileDataUrl: undefined }), 'missing');
  assert.equal(getPaymentSupportStatus(support, expired), 'expired');
  assert.equal(isUsableVaultDocument(expired), false);
  assert.equal(getPaymentSupportStatus(support, vaultDoc), 'ready');
  const { fileDataUrl, ...cloudDoc } = vaultDoc;
  assert.equal(getPaymentSupportStatus({ ...support, document: cloudDoc }), 'ready');
  assert.equal(getPaymentSupportStatus({ ...support, notApplicable: true }, vaultDoc), 'not_applicable');
});

test('Solo se importan las fichas de la cuenta autenticada y se conservan los cobros de Supabase al reintentar', () => {
  const key = (email: string, nit: string) => 'licitia_contracts_v1_' + encodeURIComponent(JSON.stringify([email, nit]));
  const original: ContractRecord = { id: '1', title: 'Contrato anterior', reference: 'CT-1', paymentTerms: '', entity: 'Entidad', secopUrl: '', payments: [] };
  const fromAnotherNit = { ...original, id: '2', reference: 'CT-2' };
  const legacy = new Map([
    [key('a@example.com', '9001234567'), JSON.stringify([original])],
    [key('a@example.com', '123abc'), JSON.stringify([fromAnotherNit])],
    [key('b@example.com', '9001234567'), JSON.stringify([{ ...original, id: '3' }])],
    [key('', '9001234567'), JSON.stringify([{ ...original, id: '4' }])],
  ]);
  const storage = { length: legacy.size, key: (index: number) => Array.from(legacy.keys())[index] ?? null, getItem: (name: string) => legacy.get(name) ?? null };
  const local = readLocalContractRecords('A@example.com', storage);
  assert.deepEqual(local.map(item => [item.contract.id, item.nit]), [['1', '9001234567'], ['2', '123ABC']]);
  const cloud = [{ ...original, title: 'Actualizado en Supabase', payments: [createPayment({ concept: 'Entrega', amount: 900 })] }];
  const records = mergeLocalContracts(cloud, local.map(item => item.contract));
  assert.deepEqual(records, [cloud[0], fromAnotherNit]);
  assert.strictEqual(mergeLocalContracts(records, local.map(item => item.contract)), records);
});

test('El enlace del contrato solo acepta direcciones oficiales de SECOP', () => {
  assert.equal(getContractSecopUrl('https://community.secop.gov.co/Public/'), 'https://community.secop.gov.co/Public/');
  assert.equal(getContractSecopUrl('https://community.secop.gov.co.example.com'), undefined);
  assert.equal(getContractSecopUrl('javascript:alert(1)'), undefined);
});
