import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeDiagnosisBatch, analyzeDiagnosisDocument, fetchOfficialTenderPdf, groupDiagnosisPages, mentionsProcessReference, verifyCompanySupport, type CitedRequirement } from '../services/tenderDiagnosis.ts';
import { supabase } from '../services/supabase.ts';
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

test('a 503 splits the failed batch once and preserves a successful half', async (context) => {
  const sent: number[][] = [];
  const statuses = [503, 200, 503];
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    const status = statuses[sent.length - 1];
    return status === 200
      ? Response.json({ requirements: [requirement], incomplete: false })
      : new Response(null, { status });
  });

  const pages = [5, 6, 7, 8].map(page => ({ page, text: 'Texto del pliego' }));
  const attempts = await analyzeDiagnosisBatch(pages, new AbortController().signal);
  assert.deepEqual(sent, [[5, 6, 7, 8], [5, 6], [7, 8]]);
  assert.deepEqual(attempts[0], { pages: [5, 6], result: { requirements: [requirement], incomplete: false } });
  assert.deepEqual(attempts[1].pages, [7, 8]);
  assert.ok('error' in attempts[1]);
});

test('a diagnosis rate limit does not cause extra requests', async (context) => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  const fetch = context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const pages = [1, 2].map(page => ({ page, text: 'Texto del pliego' }));
  const [attempt] = await analyzeDiagnosisBatch(pages, new AbortController().signal);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(attempt.pages, [1, 2]);
  assert.ok('error' in attempt);
});

test('an unavailable SECOP download is retried once', async (context) => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  let requests = 0;
  context.mock.method(globalThis, 'fetch', async () => {
    requests += 1;
    if (requests === 1) return new Response(null, { status: 502 });
    return new Response('%PDF-test', { headers: {
      'content-type': 'application/pdf',
      'content-disposition': "attachment; filename*=UTF-8''Pliego%20oficial.pdf",
    } });
  });

  const result = await fetchOfficialTenderPdf({ source_platform: 'SECOP_II', secop_id: 'CO1.REQ.1' }, new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(result.file.name, 'Pliego oficial.pdf');
});

const processPages = [{ page: 1, text: 'Pliego definitivo para el proceso SI-18-2026' }];
assert.equal(mentionsProcessReference(processPages, 'SI-18-2026 (Presentación de oferta)'), true);
assert.equal(mentionsProcessReference(processPages, 'SI-18-2026 (Fase de Selección (Presentación de ofertas))'), true);
assert.equal(mentionsProcessReference(processPages, 'SI-18-2026B (Presentación de oferta)'), false);

test('an incomplete empty diagnosis is split but a complete empty result is kept', async (context) => {
  const sent: number[][] = [];
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    return Response.json({ requirements: [], incomplete: sent.length === 1 });
  });

  const pages = [1, 2].map(page => ({ page, text: 'Texto del pliego' }));
  const attempts = await analyzeDiagnosisBatch(pages, new AbortController().signal);
  assert.deepEqual(sent, [[1, 2], [1], [2]]);
  assert.deepEqual(attempts.map(attempt => attempt.pages), [[1], [2]]);
  const complete = await analyzeDiagnosisBatch(pages, new AbortController().signal);
  assert.deepEqual(complete.map(attempt => attempt.pages), [[1, 2]]);
});

test('document recovery retries only pending pages and retains verified requirements', async (context) => {
  const sent: number[][] = [];
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    return Response.json({ requirements: pages.some(page => page.page === 6) ? [requirement] : [],
      incomplete: sent.length === 1 });
  });

  const pages = [5, 6, 7, 8, 9, 10].map(page => ({ page, text: 'Texto legible del pliego' }));
  const result = await analyzeDiagnosisDocument(pages, new AbortController().signal, () => {});
  assert.deepEqual(sent, [[5, 6, 7, 8], [9, 10], [5, 6], [7, 8]]);
  assert.deepEqual(result, { requirements: [requirement], skipped: [], pending: [] });
});

test('document recovery stops after a rate limit and keeps pages visibly pending', async (context) => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  const fetch = context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const pages = [1, 2, 3, 4, 5, 6].map(page => ({ page, text: 'Texto legible del pliego' }));
  const result = await analyzeDiagnosisDocument(pages, new AbortController().signal, () => {});
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(result.pending[0].pages, [1, 2, 3, 4, 5, 6]);
  assert.match(result.pending[0].message ?? '', /límite de análisis/);
});

test('a rate-limited document resumes the same pages after the server quota resets', async (context) => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  const sent: number[][] = [];
  const pauses: Array<[number, number[]]> = [];
  const firstRequirement = { ...requirement, page: 2 };
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    if (sent.length === 2) return Response.json({ detail: { retry_after_seconds: 1 } }, { status: 429 });
    return Response.json({ requirements: [sent.length === 1 ? firstRequirement : requirement], incomplete: false });
  });
  const pages = [1, 2, 3, 4, 5, 6].map(page => ({ page, text: 'Texto legible del pliego' }));
  const result = await analyzeDiagnosisDocument(pages, new AbortController().signal, () => {},
    (seconds, numbers) => pauses.push([seconds, numbers]));
  assert.deepEqual(sent, [[1, 2, 3, 4], [5, 6], [5, 6]]);
  assert.deepEqual(pauses, [[2, [5, 6]], [0, [5, 6]]]);
  assert.deepEqual(result, { requirements: [firstRequirement, requirement], skipped: [], pending: [] });
});

test('canceling a diagnosis during a quota pause does not send another request', async (context) => {
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  const fetch = context.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 429, headers: { 'retry-after': '60' },
  }));
  const controller = new AbortController();
  const pages = [{ page: 1, text: 'Texto legible del pliego' }];
  await assert.rejects(analyzeDiagnosisDocument(pages, controller.signal, () => {},
    () => controller.abort()), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('the final retry uses adjacent context without reopening completed pages', async (context) => {
  const sent: number[][] = [];
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    return Response.json({ requirements: [requirement], incomplete: sent.length === 1 || sent.length === 3 });
  });

  const pages = [5, 6, 7, 8].map(page => ({ page, text: 'Texto legible del pliego' }));
  const result = await analyzeDiagnosisDocument(pages, new AbortController().signal, () => {});
  assert.deepEqual(sent, [[5, 6, 7, 8], [5, 6], [7, 8], [6, 7, 8]]);
  assert.deepEqual(result, { requirements: [requirement], skipped: [], pending: [] });
});

test('document recovery preserves pages already completed by the API', async (context) => {
  const sent: number[][] = [];
  context.mock.method(supabase.auth, 'getSession', async () => ({
    data: { session: { access_token: 'local-diagnosis-fixture', user: { is_anonymous: false } } },
    error: null,
  }));
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const pages = JSON.parse(String(options.body)).pages as Array<{ page: number }>;
    sent.push(pages.map(({ page }) => page));
    return Response.json({
      requirements: [requirement],
      incomplete: sent.length === 1,
      pending_pages: sent.length === 1 ? [8] : [],
    });
  });

  const pages = [5, 6, 7, 8].map(page => ({ page, text: 'Texto legible del pliego' }));
  const result = await analyzeDiagnosisDocument(pages, new AbortController().signal, () => {});
  assert.deepEqual(sent, [[5, 6, 7, 8], [8]]);
  assert.deepEqual(result, { requirements: [requirement], skipped: [], pending: [] });
});
