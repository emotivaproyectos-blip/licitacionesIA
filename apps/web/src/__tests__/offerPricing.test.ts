import assert from 'node:assert/strict';
import { test } from 'node:test';
import JSZip from 'jszip';
import { formatOfferPrice, isValidOfferPrice, parseOfferPrice } from '../services/offerPricing.ts';
import {
  generateDossierZip, generateLetterOfOffer, generateFinancialMatrix, generateChecklistDoc,
  generateEconomicProposal, generateIntegrityCert, generateMipymeCert, generateRiskMatrixDoc,
} from '../services/dossierGenerator.ts';
import { summarizeTenderHistory } from '../services/tenderHistory.ts';

test('El precio confirmado conserva los centavos y respeta el presupuesto', () => {
  assert.equal(parseOfferPrice('59.100.000,35'), 59100000.35);
  assert.equal(parseOfferPrice('59100000.35'), 59100000.35);
  assert.equal(parseOfferPrice('59.100.000'), 59100000);
  assert.equal(parseOfferPrice('1e6'), null);
  assert.equal(parseOfferPrice('0'), null);
  assert.equal(isValidOfferPrice(60100000, 60000000), false);
  assert.equal(isValidOfferPrice(60000000, 60000000), true);
});

test('El expediente usa un solo precio y excluye anexos del valor anterior', async () => {
  const price = 59100000.35;
  const company = {
    name: 'Proveedor de prueba', nit: '900000001', sector: 'Suministros',
    current_assets: 0, current_liabilities: 0, total_assets: 0, total_liabilities: 0,
    operating_income: 0, interest_expense: 0, smmlv_experience: 0, unspsc_codes: [],
  };
  const tender = {
    id: 'CO1.REQ.1', secop_id: 'CO1.REQ.1', process_number: 'MC-1',
    entity_name: 'Entidad de prueba', title: 'Suministros', budget_cop: 60000000,
    budget_smmlv: 0, department: 'Valle del Cauca', closing_date: '2026-12-31',
    status: 'Abierto', source_platform: 'SECOP_II' as const, contract_type: 'Mínima cuantía', unspsc_codes: ['43211500'],
  };
  const dossier = await generateDossierZip(company, tender, {
    offerPrice: price,
    attachedFiles: { letter: { name: 'precio-anterior.pdf', offerPrice: 58000000 } },
  });
  const zip = await JSZip.loadAsync(await dossier.arrayBuffer());
  for (const label of ['Carta_Oferta', 'Propuesta_Economica', 'INSTRUCCIONES_RADICACION']) {
    const file = Object.values(zip.files).find(entry => !entry.dir && entry.name.split('/').pop()?.includes(label));
    assert.ok(file, label);
    assert.ok((await file.async('string')).includes(formatOfferPrice(price)), label);
  }
  assert.ok(Object.keys(zip.files).every(name => !name.endsWith('precio-anterior.pdf')));
});

test('Las plantillas de vista previa, impresión y exportación escapan los textos externos', () => {
  const text = 'Suministros <especial> & Cía.';
  const company = {
    name: text, nit: '900000001', sector: 'Tecnología',
    current_assets: 0, current_liabilities: 0, total_assets: 0, total_liabilities: 0,
    operating_income: 0, interest_expense: 0, smmlv_experience: 0, unspsc_codes: [],
  };
  const tender = {
    id: 'CO1.REQ.1', secop_id: 'CO1.REQ.1', process_number: 'MC-1',
    entity_name: 'Entidad de prueba', title: text, budget_cop: 60000000, budget_smmlv: 0,
    department: 'Valle del Cauca', closing_date: '2026-12-31', status: 'Abierto',
    source_platform: 'SECOP_II' as const, unspsc_codes: ['43211500'],
  };
  for (const generate of [
    generateLetterOfOffer, generateFinancialMatrix, generateChecklistDoc, generateEconomicProposal,
    generateIntegrityCert, generateMipymeCert, generateRiskMatrixDoc,
  ]) {
    const result = generate(company, tender, 59000000);
    assert.ok(result.includes('Suministros &lt;especial&gt; &amp; Cía.'), generate.name);
    assert.ok(!result.includes('<especial>'), generate.name);
    assert.ok(result.includes('Content-Security-Policy'), generate.name);
  }
});

test('El histórico agrupa por portafolio, deduplica oferentes y excluye datos ausentes de las medianas', () => {
  const summary = summarizeTenderHistory([
    { id_del_proceso: 'CO1.REQ.1', id_del_portafolio: 'CO1.BDOS.12', precio_base: '100', valor_total_adjudicacion: '80' },
    { id_del_proceso: 'CO1.REQ.2', id_del_portafolio: 'CO1.BDOS.34', precio_base: '100', valor_total_adjudicacion: '90' },
    { id_del_proceso: 'CO1.REQ.3', id_del_portafolio: 'CO1.BDOS.56' },
    { id_del_proceso: 'CO1.REQ.4', id_del_portafolio: 'CO1.BDOS.12', precio_base: '100', valor_total_adjudicacion: '80' },
  ], [
    { id_del_proceso_de_compra: 'CO1.BDOS.12', nit_del_proveedor: '900123456', c_digo_proveedor: '12345' },
    { id_del_proceso_de_compra: 'CO1.BDOS.12', nit_del_proveedor: '900123456', c_digo_proveedor: '65432' },
    { id_del_proceso_de_compra: 'CO1.BDOS.34', nit_del_proveedor: '900123456' },
    { id_del_proceso_de_compra: 'CO1.BDOS.34', nit_del_proveedor: '900987654' },
  ]);

  assert.equal(summary.processes.length, 3);
  assert.deepEqual(summary.processes.map(row => row.bidders), [1, 2, null]);
  assert.equal(summary.bidderSampleSize, 2);
  assert.equal(summary.priceSampleSize, 2);
  assert.equal(summary.medianBidders, 1.5);
  assert.equal(summary.singleBidderShare, 0.5);
  assert.ok(Math.abs((summary.medianDiscount ?? 0) - 0.15) < Number.EPSILON);
});
