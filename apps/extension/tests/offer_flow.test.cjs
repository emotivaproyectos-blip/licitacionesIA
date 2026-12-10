const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInContext, createContext } = require('node:vm');
const { webcrypto } = require('node:crypto');

const sources = Object.fromEntries(['offer_flow.js', 'background.js', 'tracking_flow.js', 'secop_tracking.js'].map(name =>
  [name, readFileSync(join(__dirname, '..', name), 'utf8')]));
const secop = 'https://community.secop.gov.co';
const processUrl = secop + '/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.123';
const scope = { userEmail: 'ofertas@ejemplo.co', providerNit: '900001', tenderId: 'CO1.REQ.456' };
const details = {
  ...scope, secopId: scope.tenderId, processNumber: 'MC-12', processUrl, providerName: 'Empresa de prueba',
  proposedBudget: 1500000, sourcePlatform: 'SECOP_II',
  documents: [{ id: 'carta', name: 'carta.pdf', requirement: 'Carta de presentación', size: 1 }],
};

function loadFlow() {
  const context = createContext({ URL, Date });
  runInContext(sources['offer_flow.js'], context);
  return context.LicitiaOfferFlow;
}

test('verifica la referencia del proceso antes de trabajar con el borrador', () => {
  const flow = loadFlow();
  assert.equal(flow.matchesProcess(details, processUrl, []), true);
  assert.equal(flow.matchesProcess(details, secop + '/area', ['Proceso: Suministro - MC-12 (id.CO1.REQ.456)']), true);
  assert.equal(flow.matchesProcess(details, secop + '/area', ['Proceso: Suministro - MC-123']), false);
  assert.equal(flow.matchesProcess(details, secop + '/area?noticeUID=CO1.NTC.124', ['Proceso MC-12']), false);
  assert.equal(flow.resolveProcessUrl('https://example.com/secop.gov.co', 'CO1.NTC.123'), processUrl);
});

test('solo acepta la fila Presentada del borrador identificado y conserva la fecha del portal', () => {
  const flow = loadFlow();
  const job = { draftName: 'Oferta LicitIA ABC', boundDraft: { reference: 'CO1.OFR.205' } };
  const earlier = { name: 'Una oferta anterior', status: 'Presentada', reference: 'CO1.OFR.99' };
  const ownDraft = { name: job.draftName, status: 'Oferta en edición', reference: 'CO1.OFR.205' };
  assert.equal(flow.receiptForDraft([earlier, ownDraft], job), null);
  assert.equal(flow.receiptForDraft([{ ...earlier, name: job.draftName }], job), null);
  assert.equal(flow.receiptForDraft([{ ...ownDraft, status: 'No presentada' }], job), null);
  const presented = { ...ownDraft, status: 'Presentada', submittedAt: '3/12/2026 1:42 PM', url: processUrl };
  const receipt = flow.receiptForDraft([earlier, presented], job);
  assert.equal(receipt.radicadoCode, 'CO1.OFR.205');
  assert.equal(receipt.submittedAt, presented.submittedAt);
  assert.equal(flow.receiptForDraft([presented, presented], job), null);
  assert.equal(flow.receiptForDraft([earlier], { ...job, boundDraft: {} }), null);
  assert.equal(flow.receiptForDraft([{ ...presented, submittedAt: '' }], { ...job, boundDraft: {} }).submittedAt, '');
});

test('asigna los anexos solo cuando el requisito coincide y nunca autoriza el botón final', () => {
  const flow = loadFlow();
  const carta = details.documents[0];
  const docs = [carta, { id: 'rut', requirement: 'RUT', name: 'rut.pdf' }];
  assert.equal(flow.uniqueDocumentForSlot(['Buscar documentos'], docs), null);
  assert.equal(flow.uniqueDocumentForSlot(['Carta de presentacion'], docs)?.id, 'carta');
  assert.equal(flow.uniqueDocumentForSlot(['Carta de presentación', 'RUT'], docs), null);
  assert.equal(flow.isSafeDraftAction(' Crear Oferta '), true);
  for (const text of ['Ir a presentar', 'Presentar oferta', 'Confirmar', 'Modificar oferta']) {
    assert.equal(flow.isSafeDraftAction(text), false);
    for (const step of ['documents', 'open', 'new', 'attach', 'close', 'save']) {
      assert.equal(flow.isAttachmentAction(step, text), false);
    }
  }
  assert.equal(flow.isAttachmentAction('attach', 'Anexar'), true);
  assert.equal(flow.isAttachmentAction('save', 'Validar y actualizar'), true);
  assert.equal(flow.isAttachmentAction('save', 'Guardar y presentar'), false);
  assert.equal(flow.attachmentNotice('Oferta guardada correctamente'), 'saved');
  assert.equal(flow.attachmentNotice('Error: la oferta no se pudo guardar'), 'failed');
  assert.equal(flow.attachmentNotice('Documento anexo'), '');
  assert.equal(flow.isExpired({ expiresOn: '2026-12-08' }, new Date('2026-12-09T12:00:00Z')), true);
  assert.equal(flow.isExpired({ expiresOn: '2026-12-09' }, new Date('2026-12-09T12:00:00Z')), false);
});

function fakeIndexedDB(files) {
  return { open() {
    const load = {};
    queueMicrotask(() => {
      load.result = {
        close() {},
        transaction() {
          const tx = {};
          const makeRequest = operation => {
            const request = {};
            queueMicrotask(() => {
              request.result = operation();
              tx.oncomplete?.();
            });
            return request;
          };
          tx.objectStore = () => ({
            put: (value, key) => makeRequest(() => files.set(key, value)),
            get: key => makeRequest(() => files.get(key)),
            delete: key => makeRequest(() => files.delete(key)),
          });
          return tx;
        },
      };
      load.onsuccess?.();
    });
    return load;
  } };
}

function createWorker(profile) {
  let messageListener;
  let removeListener;
  let startupListener;
  const chrome = {
    runtime: {
      onMessage: { addListener(callback) { messageListener = callback; } },
      onStartup: { addListener(callback) { startupListener = callback; } },
    },
    storage: {
      local: {
        async setAccessLevel(config) { assert.equal(config.accessLevel, 'TRUSTED_CONTEXTS'); },
        async get(key) { return structuredClone(key ? { [key]: profile.storage[key] } : profile.storage); },
        async set(data) { Object.assign(profile.storage, structuredClone(data)); },
      },
      session: {
        async get(key) { return structuredClone(key ? { [key]: profile.session?.[key] } : (profile.session ?? {})); },
        async set(data) { Object.assign(profile.session ??= {}, structuredClone(data)); },
      },
    },
    tabs: {
      async create(props) {
        const tab = { id: ++profile.lastTab, windowId: 1, ...props };
        profile.tabs.set(tab.id, tab);
        return tab;
      },
      async get(id) { return profile.tabs.get(id); },
      async update(id, props) { return Object.assign(profile.tabs.get(id), props); },
      async sendMessage() {},
      onRemoved: { addListener(callback) { removeListener = callback; } },
    },
    windows: { async update() {} },
  };
  const context = createContext({ URL, Date, crypto: webcrypto, indexedDB: fakeIndexedDB(profile.files), chrome });
  context.importScripts = name => runInContext(sources[name], context);
  runInContext(sources['background.js'], context);
  const app = { frameId: 0, tab: { id: 1 }, url: 'http://localhost:3000/' };
  const send = (message, sender = app) => new Promise(resolve => {
    if (!messageListener(message, sender, response => resolve(structuredClone(response)))) resolve(undefined);
  });
  return {
    send, startup: () => startupListener(),
    remove: id => { profile.tabs.delete(id); removeListener(id); },
    sendFromSecop: (message, id, openerTabId) => send(message, { frameId: 0, tab: { id, openerTabId }, url: processUrl }),
  };
}

test('distingue las solicitudes entrantes, publicaciones y resultados de un radicado', () => {
  const context = createContext({ URL, Date });
  runInContext(sources['offer_flow.js'], context);
  runInContext(sources['tracking_flow.js'], context);
  const { classifyNotice, offerOutcome, providerMatches } = context.LicitiaTrackingFlow;
  const message = { title: 'Solicitud de subsanación', status: 'Nuevo', sender: 'Municipio de Prueba', channel: 'private', deadline: '12/12/2026' };
  assert.equal(classifyNotice(message, 'Municipio de Prueba').deadline, '12/12/2026');
  assert.equal(classifyNotice({ ...message, channel: 'public' }, 'Municipio de Prueba'), null);
  assert.equal(classifyNotice({ ...message, sender: 'Empresa competidora' }, 'Municipio de Prueba'), null);
  assert.equal(classifyNotice({ ...message, status: 'Enviado' }, 'Municipio de Prueba'), null);
  assert.equal(classifyNotice({ ...message, status: 'Respondido' }, 'Municipio de Prueba').answered, true);
  assert.equal(classifyNotice({ title: '02. Informe de evaluación definitivo.pdf', channel: 'public' }).type, 'INFORME');
  assert.equal(classifyNotice({ title: 'Resolución de adjudicación', channel: 'public' }).type, 'ADJUDICACION');
  assert.equal(classifyNotice({ title: 'Observaciones al informe de selección', channel: 'public' }), null);
  assert.equal(offerOutcome('CO1.OFR.41', 'Adjudicada', 'CO1.OFR.42'), undefined);
  assert.equal(offerOutcome('CO1.OFR.42', 'Adjudicada', 'CO1.OFR.42'), 'ADJUDICADA');
  assert.equal(offerOutcome('CO1.OFR.42', 'No adjudicada', 'CO1.OFR.42'), 'NO_ADJUDICADA');
  assert.equal(providerMatches({ ...scope, providerNit: '900.123.456-7' }, { nit: ['900123456'] }), true);
  assert.equal(providerMatches(scope, { nit: ['900600'], email: [scope.userEmail] }), false);
});

test('el lector conserva publicaciones al retomar el expediente y aísla cada consulta', async () => {
  const profile = { storage: {}, session: {}, tabs: new Map(), files: new Map(), lastTab: 1 };
  const worker = createWorker(profile);
  const payload = { ...details, applicationId: 'app-1', radicadoCode: 'CO1.OFR.42' };
  const get = () => worker.send({ action: 'TRACK_GET', payload });
  const started = await worker.send({ action: 'TRACK_START', payload });
  assert.equal(started.tracking.status, 'scanning');
  assert.equal(profile.tabs.get(2).active, false);
  assert.equal(profile.tabs.get(2).url, processUrl);
  assert.equal((await worker.send({ action: 'TRACK_GET', payload }, {
    frameId: 0, url: 'https://sitio-ajeno.vercel.app/',
  })).error?.includes('dominio'), true);
  assert.equal((await worker.send({ action: 'TRACK_GET', payload: { ...payload, userEmail: 'separado@ejemplo.co' } })).tracking, null);
  const ready = id => worker.sendFromSecop({ action: 'SECOP_TRACK_READY' }, id);
  const report = (jobId, data, tabId = 2) => worker.sendFromSecop({ action: 'SECOP_TRACK_REPORT', jobId, report: data }, tabId);
  assert.equal((await ready(3)).scope, undefined);
  const { scope: first } = await ready(2);
  await report(first.id, {
    publicChecked: true, settled: true, reason: 'Inicia sesión',
    notices: [{ title: 'Informe de evaluación', type: 'INFORME', url: processUrl },
      { title: 'Solicitud privada sin verificar', type: 'SUBSANACION' }],
  });
  const partial = (await get()).tracking;
  assert.equal(partial.status, 'partial');
  assert.equal(partial.result.notices.length, 1);
  assert.equal(partial.result.privateCheckedAt, undefined);
  await worker.send({ action: 'TRACK_OPEN', payload });
  assert.equal(profile.tabs.get(2).active, true);
  assert.equal(profile.tabs.size, 1);
  const { scope: second } = await ready(2);
  assert.notEqual(first.id, second.id);
  await report(first.id, { privateChecked: true, notices: [{ title: 'Dato atrasado', type: 'SUBSANACION' }] });
  await report(second.id, { privateChecked: true, provider: true, outcome: 'NO_ADJUDICADA',
    notices: [{ title: 'Subsanación', type: 'SUBSANACION', url: 'https://dominio-ajeno.example/info' }] });
  const complete = (await get()).tracking;
  assert.equal(complete.status, 'done');
  assert.equal(complete.result.outcome, 'NO_ADJUDICADA');
  assert.equal(complete.result.notices.length, 2);
  assert.equal(complete.result.notices[1].url, undefined);
  assert.equal(complete.result.publicCheckedAt, partial.result.publicCheckedAt);
  assert.equal(Object.keys(profile.storage).length, 0);
});

test('reanuda el mismo borrador tras reiniciar el worker o cerrar SECOP y limpia archivos al capturar el radicado', async () => {
  const profile = { storage: {}, tabs: new Map(), files: new Map(), lastTab: 1 };
  let worker = createWorker(profile);
  const started = await worker.send({ action: 'OFFER_START', payload: details });
  const jobId = started.job.id;
  assert.equal(started.job.phase, 'collecting');
  await worker.send({ action: 'OFFER_FILE', jobId, payload: scope, fileId: 'carta', data: 'data:application/pdf;base64,QQ==' });
  assert.equal(profile.files.size, 1);
  const open = await worker.send({ action: 'OFFER_OPEN', jobId, payload: scope });
  assert.equal(open.job.phase, 'opening');
  assert.equal(profile.tabs.get(2).active, true);
  assert.equal(await worker.send({ action: 'START_RADICACION', payload: details }), undefined);

  const create = await worker.sendFromSecop({ action: 'SECOP_OFFER_CREATE', jobId }, 2);
  assert.equal(create.accepted, true);
  await worker.sendFromSecop({ action: 'SECOP_OFFER_REPORT', jobId, report: { bound: true, reference: 'CO1.OFR.205' } }, 2);
  worker = createWorker(profile);
  const existing = await worker.sendFromSecop({ action: 'SECOP_OFFER_READY' }, 2);
  assert.equal(existing.job.boundDraft.reference, 'CO1.OFR.205');
  assert.equal((await worker.sendFromSecop({ action: 'SECOP_OFFER_CREATE', jobId }, 2)).accepted, false);
  worker.remove(2);
  assert.equal((await worker.send({ action: 'OFFER_GET', payload: scope })).job.phase, 'interrupted');
  await worker.send({ action: 'OFFER_OPEN', jobId, payload: scope });
  assert.equal(profile.tabs.get(3).active, true);
  assert.equal((await worker.sendFromSecop({ action: 'SECOP_OFFER_FILE', jobId, fileId: 'carta' }, 3)).data, 'data:application/pdf;base64,QQ==');
  await worker.sendFromSecop({ action: 'SECOP_OFFER_REPORT', jobId,
    report: { documents: [{ id: 'carta', status: 'attached' }] } }, 3);
  assert.equal((await worker.send({ action: 'OFFER_GET', payload: scope })).job.receipt, undefined);
  const sent = await worker.sendFromSecop({ action: 'SECOP_OFFER_REPORT', jobId, report: {
    receipt: { radicadoCode: 'CO1.OFR.205', submittedAt: '3/12/2026 1:42 PM', receiptUrl: processUrl, confirmed: true },
  } }, 3);
  assert.equal(sent.job.phase, 'submitted');
  assert.equal(sent.job.receipt.radicadoCode, 'CO1.OFR.205');
  assert.equal(profile.files.size, 0);
  worker = createWorker(profile);
  worker.startup();
  assert.equal((await worker.send({ action: 'OFFER_GET', payload: scope })).job.receipt.submittedAt, '3/12/2026 1:42 PM');
});

test('distingue anexo rechazado, anexo incorporado y guardado confirmado sin repetir clics', async () => {
  const profile = { storage: {}, tabs: new Map(), files: new Map(), lastTab: 1 };
  let worker = createWorker(profile);
  const send = message => worker.send(message);
  const { job: { id: jobId } } = await send({ action: 'OFFER_START', payload: details });
  await send({ action: 'OFFER_FILE', jobId, payload: scope, fileId: 'carta', data: 'data:application/pdf;base64,QQ==' });
  await send({ action: 'OFFER_OPEN', jobId, payload: scope, focus: false });
  assert.equal(profile.tabs.get(2).active, false);
  const portal = (action, payload) => worker.sendFromSecop({ action, jobId, ...payload }, 2);
  const report = data => portal('SECOP_OFFER_REPORT', { report: data });
  const step = (value, extra = {}) => portal('SECOP_OFFER_UPLOAD_STEP', { fileId: 'carta', step: value, ...extra });
  const get = async () => (await send({ action: 'OFFER_GET', payload: scope })).job;

  await report({ bound: true, reference: 'CO1.OFR.205', priceVerified: true });
  assert.equal((await step('opening')).accepted, true);
  assert.equal((await step('opening')).accepted, false);
  assert.equal((await step('selected')).accepted, true);
  assert.equal((await step('attaching')).accepted, true);
  assert.equal((await step('attaching')).accepted, false);
  const failure = 'SECOP II rechazó el archivo por su tamaño.';
  assert.equal((await step('failed', { detail: failure })).accepted, true);
  const rejected = await get();
  assert.equal(rejected.documents[0].status, 'failed');
  assert.equal(rejected.documents[0].detail, failure);
  assert.equal((await portal('SECOP_OFFER_SAVE_DRAFT', { page: 'draft-page' })).accepted, false);

  worker = createWorker(profile);
  await send({ action: 'OFFER_OPEN', jobId, payload: scope, focus: false, retry: true });
  assert.equal((await get()).documents[0].status, 'stored');
  await step('selected');
  await report({ documents: [{ id: 'carta', status: 'attached' }], phase: 'awaiting_confirmation' });
  assert.equal((await get()).documents[0].status, 'attached');
  assert.equal((await get()).phase, 'needs_review');
  assert.equal((await portal('SECOP_OFFER_SAVE_DRAFT', { page: 'draft-page' })).accepted, true);
  worker = createWorker(profile);
  assert.equal((await portal('SECOP_OFFER_SAVE_DRAFT', { page: 'draft-page' })).accepted, false);
  assert.equal((await get()).saveStatus, 'saving');
  await report({ save: { status: 'saved' }, phase: 'awaiting_confirmation' });
  assert.equal((await get()).documents[0].status, 'verified');
  assert.equal((await get()).phase, 'awaiting_confirmation');
  assert.equal((await get()).receipt, undefined);
});

test('relaciona la ventana secundaria con el requisito que abrió el mismo borrador', async () => {
  const profile = { storage: {}, tabs: new Map(), files: new Map(), lastTab: 1 };
  const worker = createWorker(profile);
  const { job: { id: jobId } } = await worker.send({ action: 'OFFER_START', payload: details });
  await worker.send({ action: 'OFFER_FILE', jobId, payload: scope, fileId: 'carta', data: 'data:application/pdf;base64,QQ==' });
  await worker.send({ action: 'OFFER_OPEN', jobId, payload: scope });
  await worker.sendFromSecop({ action: 'SECOP_OFFER_REPORT', jobId, report: { bound: true, reference: 'CO1.OFR.205' } }, 2);
  assert.equal((await worker.sendFromSecop({ action: 'SECOP_OFFER_UPLOAD_POPUP' }, 3, 2)).job, undefined);
  await worker.sendFromSecop({ action: 'SECOP_OFFER_UPLOAD_STEP', jobId, fileId: 'carta', step: 'opening' }, 2);
  assert.equal((await worker.sendFromSecop({ action: 'SECOP_OFFER_UPLOAD_POPUP' }, 3, 9)).job, undefined);
  const attached = await worker.sendFromSecop({ action: 'SECOP_OFFER_UPLOAD_POPUP' }, 3, 2);
  assert.equal(attached.job.upload.fileId, 'carta');
  assert.equal(attached.job.upload.popupTabId, 3);
  assert.equal((await worker.sendFromSecop({ action: 'SECOP_OFFER_FILE', jobId, fileId: 'carta' }, 3, 2)).data,
    'data:application/pdf;base64,QQ==');
});
