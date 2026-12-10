import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCompanyVault, saveCompanyVault, type VaultDocument } from '../services/companyVaultService';
import { getApplicationsHistory, saveApplicationsHistory, type ApplicationRecord } from '../services/submissionsService';

test('La bóveda y el historial se aíslan por sesión y nunca toman datos guardados solo por NIT', context => {
  const values = new Map<string, string>();
  const browserStore = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const install = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  install('window', { localStorage: browserStore });
  install('localStorage', browserStore);

  const nit = '900456789';
  const alice = '10000000-0000-4000-8000-000000000001';
  const bob = '10000000-0000-4000-8000-000000000002';
  const documents: VaultDocument[] = [{
    id: 'vault_doc_demo', name: 'Documento de prueba', category: 'juridicos', filename: 'ficha.pdf',
    uploadedAt: '2026-01-01', fileType: 'application/pdf', sizeBytes: 4,
    status: 'valid', description: '', legalBasis: '', matchKeywords: [],
  }];
  const records = [{
    id: 'app-prueba', processNumber: 'MC-1', tenderId: 'CO1.REQ.1', sourcePlatform: 'SECOP_II',
  }] as ApplicationRecord[];
  browserStore.setItem('licitia_vault_' + nit, JSON.stringify(documents));
  browserStore.setItem('licitia_applications_history_' + nit, JSON.stringify(records));

  assert.deepEqual(loadCompanyVault(nit, alice), []);
  assert.deepEqual(getApplicationsHistory(nit, alice), []);
  assert.equal(saveCompanyVault(nit, documents, alice), true);
  saveApplicationsHistory(records, nit, alice);
  assert.equal(loadCompanyVault('900.456.789', alice).length, 1);
  assert.equal(getApplicationsHistory(nit, alice).length, 1);
  assert.deepEqual(loadCompanyVault(nit, bob), []);
  assert.deepEqual(getApplicationsHistory(nit, bob), []);
  assert.deepEqual(loadCompanyVault(nit, undefined), []);
  assert.deepEqual(getApplicationsHistory(nit, undefined), []);
  assert.ok(browserStore.getItem('licitia_vault_' + nit));
});
