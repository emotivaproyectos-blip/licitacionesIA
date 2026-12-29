import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VaultDocument } from '../services/companyVaultService.ts';
import { supabase } from '../services/supabase.ts';
import { buildVaultReviewBatches, groupVaultEvidence, reviewVaultRequirements, vaultReviewCandidates, verifiedVaultCitations } from '../services/vaultDiagnosis.ts';

const company = { name: 'Empresa de prueba', nit: '900.123.456-7' };
const requirement = { id: 7, title: 'Acreditar dos contratos', quote: 'El proponente acreditará dos contratos de suministro terminados.' };
const documents = ['Contrato de suministro 001', 'Contrato de suministro 002'].map((quote, index) => ({
  document: {
    id: `contrato-${index}`, name: quote, filename: `${quote}.pdf`, category: 'experiencia', fileType: 'application/pdf',
    sizeBytes: 1200, uploadedAt: '2026-12-01', status: 'valid', fileDataUrl: 'data:application/pdf;base64,AAAA',
    description: '', matchKeywords: [], legalBasis: '',
  } satisfies VaultDocument,
  pdf: index === 0,
  pages: [{ page: index + 2, text: `Empresa de prueba, NIT 900.123.456-7\n${quote} recibido a satisfacción.` }],
}));

test('the same requirement can show proof from multiple vault documents', () => {
  const [batch] = buildVaultReviewBatches([requirement], documents, company);
  const passages = batch.passages;
  const confirmed = verifiedVaultCitations({ matches: [{ requirement_id: 7, evidence: [
    { passage_id: passages[0].id, quote: paragraphs(0) },
    { passage_id: passages[1].id, quote: paragraphs(1) },
  ] }] }, batch, documents);
  assert.deepEqual(confirmed.get(7)?.map(citation => [citation.document.id, citation.page]), [
    ['contrato-0', 2], ['contrato-1', undefined],
  ]);
});

test('a fabricated or unassigned citation keeps the entire requirement pending', () => {
  const [batch] = buildVaultReviewBatches([requirement], documents, company);
  const first = batch.passages[0].id;
  const second = batch.passages[1].id;
  const withFabrication = { matches: [{ requirement_id: 7, evidence: [
    { passage_id: first, quote: paragraphs(0) },
    { passage_id: second, quote: 'Con renovación hasta 2030.' },
  ] }] };
  assert.equal(verifiedVaultCitations(withFabrication, batch, documents).size, 0);
  const restricted = { ...batch, requirements: [{ ...requirement, passages: [first] }] };
  const unassigned = { matches: [{ requirement_id: 7, evidence: [{ passage_id: second, quote: paragraphs(1) }] }] };
  assert.equal(verifiedVaultCitations(unassigned, restricted, documents).size, 0);
});

test('every cited requirement is scheduled across bounded batches', () => {
  const requirements = Array.from({ length: 27 }, (_, id) => ({ ...requirement, id }));
  const batches = buildVaultReviewBatches(requirements, documents, company);
  assert.deepEqual(batches.flatMap(batch => batch.requirements.map(row => row.id)), requirements.map(row => row.id));
  assert.ok(batches.every(batch => batch.requirements.length <= 8));
});

test('the authenticated review sends excerpts and returns evidence only for verified rows', async context => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'vault-fixture', user: { is_anonymous: false } } }, error: null,
  }));
  const request = context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.match(url, /\/tender-diagnosis\/vault$/);
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer vault-fixture');
    assert.doesNotMatch(String(options.body), /fileDataUrl|filename|base64/);
    const body = JSON.parse(String(options.body));
    assert.deepEqual(body.requirements.map((row: { id: number }) => row.id), [7]);
    assert.equal(body.closing_date, '2026-12-23');
    return Response.json({ matches: [{ requirement_id: 7, evidence: [{ passage_id: body.passages[0].id, quote: paragraphs(0) }] }] });
  });
  const progress: number[] = [];
  const verified: number[] = [];
  const missing: string[] = [];
  const pending = { id: 8, title: 'Garantía', quote: 'Presentar una garantía de seriedad vigente.' };
  await reviewVaultRequirements([requirement, pending], documents, company, new AbortController().signal, (matches, processed, reasons) => {
    verified.push(...matches.keys());
    missing.push(...Array.from(reasons.values(), row => row.reason));
    progress.push(processed);
  }, { closingDate: '2026-12-23T17:00:00' });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(progress, [1, 2]);
  assert.deepEqual(missing, ["no_candidate"]);
  assert.deepEqual(verified, [7]);
});

test('duplicate simulated pages use the original documents and require the simulation label', () => {
  const originals = documents.map(doc => ({ ...doc, simulation: true }));
  const consolidated = { ...originals[0], document: { ...originals[0].document, id: 'consolidated' },
    pages: originals.flatMap(doc => doc.pages) };
  const vault = [consolidated, ...originals];
  const [batch] = buildVaultReviewBatches([requirement], vault, company);
  assert.deepEqual(batch.passages.map(passage => passage.document), [1, 2]);
  const evidence = batch.passages.map((passage, index) => ({ passage_id: passage.id, quote: paragraphs(index) }));
  assert.equal(verifiedVaultCitations({ matches: [{ requirement_id: 7, evidence }] }, batch, vault).size, 0);
  const verified = verifiedVaultCitations({ matches: [{ requirement_id: 7, evidence, simulation: true }] }, batch, vault);
  assert.deepEqual(verified.get(7)?.map(citation => citation.simulation), [true, true]);
});

test('the review includes citations grounded across multiple lines and prioritizes summed qualifying contracts', () => {
  const first = { title: 'Garantía', quote: 'Presentar la garantía de seriedad.', page: 26, numeral: '2.1',
    full_line: true, verification_note: null };
  const experience = { ...first, title: 'Experiencia mínima habilitante', page: 27, numeral: 'c',
    full_line: false, quote: 'Presentar contratos terminados cuya sumatoria sea igual al presupuesto oficial.' };
  const ungrounded = { ...experience, numeral: null, verification_note: 'Comprueba el numeral.' };
  assert.deepEqual(vaultReviewCandidates([first, experience, ungrounded], false).map(row => row.id), [1, 0]);
});

test('a provider limit keeps verified evidence and marks unprocessed requirements without retrying', async context => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'vault-fixture', user: { is_anonymous: false } } }, error: null,
  }));
  const rows = Array.from({ length: 10 }, (_, index) => ({ ...requirement, id: 7 + index }));
  const fetchMock = context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    return Response.json({ provider_status: 'rate_limited', matches: [
      { requirement_id: 7, evidence: [{ passage_id: body.passages[0].id, quote: paragraphs(0) }] },
    ], pending: [{ requirement_id: 8, reason: 'insufficient_evidence', clause_excerpt: 'contratos de suministro' }] });
  });
  const verified: number[] = [];
  const pending = new Map();
  await assert.rejects(reviewVaultRequirements(rows, documents, company, new AbortController().signal, (matches, _processed, reasons) => {
    verified.push(...matches.keys());
    for (const [id, reason] of reasons) pending.set(id, reason);
  }), /alcanzó su límite/);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(verified, [7]);
  assert.deepEqual(pending.get(8), { reason: 'insufficient_evidence', excerpt: 'contratos de suministro' });
  assert.equal(pending.get(16)?.reason, 'rate_limited');
});

test('evidence uses standard company labels while keeping the original citations and document', () => {
  const original = 'Razón social de prueba Emotiva Proyectos NIT del perfil de prueba 900.000.000-1 Objeto contractual simulado Instalaciones eléctricas.';
  const amount = 'Valor total ejecutado $ 52.000.000 COP';
  const vault = [{
    ...documents[0], simulation: true,
    pages: [{ page: 1, text: 'Contrato de suministro 001. ' + original + ' ' + amount }],
  }];
  const [batch] = buildVaultReviewBatches([requirement], vault, company);
  const passage = batch.passages[0].id;
  const verified = verifiedVaultCitations({ matches: [{ requirement_id: 7, simulation: true, evidence: [
    { passage_id: passage, quote: original },
    { passage_id: passage, quote: amount },
  ] }] }, batch, vault);
  const citations = verified.get(7)!;
  const [view] = groupVaultEvidence(citations);
  assert.equal(groupVaultEvidence(citations).length, 1);
  assert.strictEqual(view.document, vault[0].document);
  assert.equal(view.page, 1);
  assert.deepEqual(view.holder, { name: 'Emotiva Proyectos', nit: '900.000.000-1' });
  assert.deepEqual([...view.excerpts], ['Objeto contractual Instalaciones eléctricas.', amount]);
  assert.equal(citations[0].quote, original);
  assert.deepEqual([...groupVaultEvidence([{ ...citations[0], simulation: false }])[0].excerpts], [original]);
});

function paragraphs(index: number) {
  return `${documents[index].document.name} recibido a satisfacción.`;
}

test('a temporary vault request quota resumes the same review and preserves its evidence', async context => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'vault-fixture', user: { is_anonymous: false } } }, error: null,
  }));
  const sent: string[] = [];
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    sent.push(String(options.body));
    if (sent.length === 1) return Response.json({ detail: { retry_after_seconds: 1 } }, { status: 429 });
    const body = JSON.parse(String(options.body));
    return Response.json({ matches: [{ requirement_id: 7, evidence: [{ passage_id: body.passages[0].id, quote: paragraphs(0) }] }] });
  });
  const pauses: number[] = [];
  const verified: number[] = [];
  await reviewVaultRequirements([requirement], documents, company, new AbortController().signal, matches => {
    verified.push(...matches.keys());
  }, {}, seconds => pauses.push(seconds));
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.deepEqual(pauses, [2, 0]);
  assert.deepEqual(verified, [7]);
});
