/* La extensión prepara el borrador. La presentación se confirma en SECOP II. */
importScripts('offer_flow.js');

const { normalize, offerReference, resolveProcessUrl, secopOrigin, secopUrl, isExpired } = LicitiaOfferFlow;
const keyPrefix = 'licitiaOfferV2:';
const trackPrefix = 'licitiaTrackV1:';
const trackTimeout = 26000;
const trackSessionMs = 10 * 60 * 1000;
const local = chrome.storage.local;
const protectedStorage = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
let queue = Promise.resolve();

function serialized(task) {
  const next = queue.then(() => protectedStorage).then(task);
  queue = next.catch(() => {});
  return next;
}

function originOf(value) {
  try { return new URL(value).origin; } catch { return ''; }
}

function isWebOrigin(origin) {
  return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)
    || /^https:\/\/(?:[a-z\d-]+\.)*(?:licitia\.com|[a-z\d-]+\.vercel\.app)$/.test(origin);
}

function jobKey(origin, scope) {
  const email = normalize(scope?.userEmail);
  const company = normalize(scope?.providerNit).replace(/[^a-z0-9]/g, '');
  const process = normalize(scope?.tenderId);
  if (!email || !process) throw new Error('Se requiere una cuenta y un proceso de SECOP II.');
  return keyPrefix + encodeURIComponent(JSON.stringify([origin, email, company, process]));
}

async function load(key) {
  return (await local.get(key))[key];
}

async function save(job) {
  await local.set({ [job.key]: job });
  return job;
}

function summary(job) {
  if (!job) return null;
  const { key, webOrigin, tabId, creationRequested, boundDraft, upload, draftSave, ...state } = job;
  return { ...state, saveStatus: draftSave?.stage };
}

function upgradeDraft(job) {
  if (!job || job.attachmentFlow === 1 || job.phase === 'submitted') return job;
  job.attachmentFlow = 1;
  for (const doc of job.documents) {
    if (doc.status === 'verified') doc.status = 'attached';
    if (doc.status === 'selected') {
      doc.status = 'stored';
      doc.detail = 'Se comprobará la lista del portal antes de volver a anexar.';
    }
  }
  if (job.phase === 'awaiting_confirmation') {
    job.phase = 'needs_review';
    job.message = 'Retoma el borrador para comprobar el guardado en SECOP II.';
  }
  return job;
}

function openFiles() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('licitia-offer-attachments', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function filesOperation(mode, operation) {
  const db = await openFiles();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('files', mode);
      const request = operation(transaction.objectStore('files'));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = () => reject(transaction.error ?? new Error('No se pudo guardar el archivo.'));
    });
  } finally {
    db.close();
  }
}

const fileKey = (job, id) => job.id + ':' + id;

async function clearOfferFiles(job) {
  await filesOperation('readwrite', store => {
    for (const doc of job.documents) store.delete(fileKey(job, doc.id));
  });
}

function validateDraft(payload) {
  if (payload?.sourcePlatform !== 'SECOP_II' || !String(payload.processNumber ?? '').trim()) {
    throw new Error('Selecciona un proceso de SECOP II con referencia válida.');
  }
  const price = payload.proposedBudget;
  if (typeof price !== 'number' || price <= 0 || !Number.isSafeInteger(Math.round(price * 100))
      || Math.round(price * 100) / 100 !== price) throw new Error('Confirma un precio válido en COP.');
  if (!Array.isArray(payload.documents) || !payload.documents.length) throw new Error('Adjunta los documentos de la oferta.');
  const ids = new Set();
  const names = new Set();
  for (const doc of payload.documents) {
    if (typeof doc.id !== 'string' || !doc.id || typeof doc.name !== 'string' || !doc.name.trim()
        || typeof doc.requirement !== 'string' || !doc.requirement.trim() || ids.has(doc.id)
        || names.has(normalize(doc.name)) || !Number.isSafeInteger(doc.size) || doc.size <= 0) {
      throw new Error('Cada anexo debe tener un requisito y un nombre de archivo distinto.');
    }
    ids.add(doc.id);
    names.add(normalize(doc.name));
  }
}

async function startDraft(key, webOrigin, payload, existing) {
  if (existing) return existing;
  validateDraft(payload);
  const id = crypto.randomUUID();
  return save({
    key, id, webOrigin,
    userEmail: normalize(payload.userEmail),
    providerNit: String(payload.providerNit ?? ''),
    providerName: String(payload.providerName ?? ''),
    tenderId: payload.tenderId,
    processNumber: String(payload.processNumber).trim(),
    secopId: String(payload.secopId ?? ''),
    processUrl: resolveProcessUrl(payload.processUrl, payload.secopId),
    proposedBudget: payload.proposedBudget,
    draftName: 'Oferta LicitIA ' + id.slice(0, 13),
    phase: 'collecting',
    attachmentFlow: 1,
    message: 'Guardando los anexos para preparar el borrador.',
    priceVerified: false,
    documents: payload.documents.map(doc => ({
      id: doc.id, name: doc.name, requirement: doc.requirement, size: doc.size,
      expiresOn: /^\d{4}-\d{2}-\d{2}$/.test(doc.expiresOn ?? '') ? doc.expiresOn : '',
      status: 'pending',
    })),
  });
}

async function attachFile(job, message) {
  if (job.phase !== 'collecting') throw new Error('La preparación ya está abierta en SECOP II.');
  const doc = job.documents.find(item => item.id === message.fileId);
  const data = message.data;
  if (!doc || typeof data !== 'string') throw new Error('El archivo no coincide con el expediente guardado.');
  if (isExpired(doc)) throw new Error('El soporte ' + doc.name + ' está vencido. Actualízalo antes de usarlo en SECOP II.');
  const match = /^data:([^,]*);base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
  const size = match && Math.floor(match[2].replace(/=+$/, '').length * 3 / 4);
  if (!match || size !== doc.size) throw new Error('El tamaño del anexo no coincide. Vuelve a seleccionarlo.');
  await filesOperation('readwrite', store => store.put(data, fileKey(job, doc.id)));
  doc.status = 'stored';
  return save(job);
}

async function openSecop(job, focus = true) {
  if (job.phase === 'submitted') return job;
  if (job.phase === 'collecting' && job.documents.some(doc => doc.status === 'pending')) {
    throw new Error('Quedan anexos por cargar en la extensión.');
  }

  const tab = job.tabId ? await chrome.tabs.get(job.tabId).catch(() => null) : null;
  if (tab && originOf(tab.pendingUrl || tab.url) === secopOrigin) {
    if (focus) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    chrome.tabs.sendMessage(tab.id, { action: 'OFFER_CHECK' }, { frameId: 0 }).catch(() => {});
    return job;
  }

  const created = await chrome.tabs.create({ url: 'about:blank', active: focus });
  job.tabId = created.id;
  job.phase = 'opening';
  job.message = 'Abriendo el proceso en SECOP II.';
  await save(job);
  try {
    await chrome.tabs.update(created.id, { url: job.processUrl, active: focus });
  } catch {
    job.phase = 'interrupted';
    job.message = 'SECOP II no se pudo abrir. Retoma para volver al proceso.';
    await save(job);
  }
  return job;
}

async function handleWeb(message, sender, origin) {
  if (sender.frameId !== 0 || !isWebOrigin(origin)) return {};
  const key = jobKey(origin, message.payload);
  const job = upgradeDraft(await load(key));
  if (message.action === 'OFFER_GET') return { job: summary(job) };
  if (message.action === 'OFFER_START') return { job: summary(await startDraft(key, origin, message.payload, job)) };
  if (!job || job.id !== message.jobId) throw new Error('La preparación de esta oferta ya no está abierta.');
  if (message.action === 'OFFER_FILE') return { job: summary(await attachFile(job, message)) };
  if (message.action === 'OFFER_OPEN') {
    if (message.retry && job.phase !== 'submitted') {
      for (const doc of job.documents) {
        if (doc.status === 'failed' || doc.status === 'review') {
          doc.status = 'stored';
          delete doc.detail;
        }
      }
      if (job.draftSave?.stage === 'failed') delete job.draftSave;
      await save(job);
    }
    return { job: summary(await openSecop(job, message.focus !== false)) };
  }
  return {};
}

async function findTabJob(tabId) {
  return Object.entries(await local.get(null)).find(([key, value]) => key.startsWith(keyPrefix) && value?.tabId === tabId)?.[1];
}

function secopState(job) {
  const { key, webOrigin, ...details } = job;
  return details;
}

function changeUploadStep(job, message) {
  const doc = job.documents.find(item => item.id === message.fileId);
  if (!job.boundDraft || !doc || job.draftSave || (job.upload && job.upload.fileId !== doc.id)) return false;
  const previous = job.upload?.step ?? '';
  const transitions = {
    opening: [''],
    new: ['opening'],
    selected: ['', 'opening', 'new'],
    attaching: ['selected'],
    closing: ['selected', 'attaching'],
    failed: ['opening', 'new', 'selected', 'attaching', 'closing'],
  };
  if (!transitions[message.step]?.includes(previous) || (isExpired(doc) && message.step !== 'failed')) return false;
  if (message.step === 'failed') {
    doc.status = isExpired(doc) ? 'expired' : 'failed';
    doc.detail = String(message.detail || 'SECOP II no confirmó el anexo.').slice(0, 300);
    delete job.upload;
    job.phase = 'needs_review';
    job.message = 'Revisa el resultado del anexo en LicitIA.';
    return true;
  }
  if (!previous && doc.status !== 'stored') return false;
  job.upload = { ...job.upload, fileId: doc.id, step: message.step, startedAt: Date.now() };
  if (message.step === 'selected') doc.status = 'selected';
  job.phase = 'preparing';
  job.message = 'Procesando ' + doc.name + ' en SECOP II.';
  return true;
}

async function handleSecop(message, sender) {
  if (sender.frameId !== 0 || !sender.tab?.id || originOf(sender.url) !== secopOrigin) return {};
  let job = upgradeDraft(await findTabJob(sender.tab.id));
  // Una ventana secundaria solo participa en la carga que abrió el borrador vinculado.
  if (!job && sender.tab.openerTabId) {
    const parent = upgradeDraft(await findTabJob(sender.tab.openerTabId));
    if (parent?.upload && parent.boundDraft && parent.phase !== 'submitted'
        && ['SECOP_OFFER_UPLOAD_POPUP', 'SECOP_OFFER_UPLOAD_STEP', 'SECOP_OFFER_FILE'].includes(message.action)
        && (!parent.upload.popupTabId || parent.upload.popupTabId === sender.tab.id)) {
      if (message.action === 'SECOP_OFFER_UPLOAD_POPUP' && !parent.upload.popupTabId) {
        parent.upload.popupTabId = sender.tab.id;
        await save(parent);
      }
      if (parent.upload.popupTabId === sender.tab.id) job = parent;
    }
  }
  if (!job || (message.jobId && message.jobId !== job.id)) return {};
  const isPopup = sender.tab.id !== job.tabId;
  if (['SECOP_OFFER_READY', 'SECOP_OFFER_UPLOAD_POPUP'].includes(message.action) || job.phase === 'submitted') {
    return { job: secopState(job) };
  }

  if (message.action === 'SECOP_OFFER_CREATE') {
    if (job.creationRequested || job.boundDraft) return { job: secopState(job), accepted: false };
    job.creationRequested = true;
    await save(job);
    return { job: secopState(job), accepted: true };
  }

  if (message.action === 'SECOP_OFFER_FILE') {
    const doc = job.documents.find(item => item.id === message.fileId);
    if (!job.boundDraft || !doc || isExpired(doc) || (isPopup && job.upload?.fileId !== doc.id)
        || (doc.status !== 'stored' && !(message.manual && ['selected', 'failed', 'review', 'attached'].includes(doc.status)))) return {};
    const data = await filesOperation('readonly', store => store.get(fileKey(job, doc.id)));
    return { data };
  }

  if (message.action === 'SECOP_OFFER_UPLOAD_STEP') {
    if (isPopup && job.upload?.fileId !== message.fileId) return { accepted: false };
    const accepted = changeUploadStep(job, message);
    if (accepted) await save(job);
    return { job: secopState(job), accepted };
  }

  if (message.action === 'SECOP_OFFER_SAVE_DRAFT') {
    if (isPopup || !job.boundDraft || job.upload || job.draftSave || !job.documents.length
        || !job.documents.every(doc => doc.status === 'attached' && !isExpired(doc))) return { accepted: false };
    job.draftSave = { stage: 'saving', startedAt: Date.now(), page: message.page };
    job.phase = 'preparing';
    job.message = 'Guardando los anexos en el borrador de SECOP II.';
    await save(job);
    return { job: secopState(job), accepted: true };
  }

  if (message.action === 'SECOP_OFFER_REPORT') {
    const report = message.report ?? {};
    const reference = offerReference(report.reference);
    if (report.bound && !job.boundDraft) job.boundDraft = { reference };
    else if (report.bound && reference && !job.boundDraft?.reference) job.boundDraft.reference = reference;
    if (report.priceVerified !== undefined && job.boundDraft) job.priceVerified = report.priceVerified === true;

    if (job.boundDraft) {
      for (const doc of job.documents) {
        const evidence = Array.isArray(report.documents) ? report.documents.find(item => item.id === doc.id) : undefined;
        if (isExpired(doc)) {
          doc.status = 'expired';
          doc.detail = 'Reemplaza este soporte antes de confirmar.';
        } else if (evidence?.status === 'attached' && doc.status !== 'verified') {
          doc.status = 'attached';
          delete doc.detail;
        } else if (evidence?.status === 'review' && !['attached', 'verified', 'expired'].includes(doc.status)) {
          doc.status = 'review';
          doc.detail = evidence.detail;
        } else if (evidence?.status === 'changed') {
          doc.status = 'review';
          doc.detail = evidence.detail;
          delete job.draftSave;
        }
        if (job.upload?.fileId === doc.id && ['attached', 'expired'].includes(doc.status)) {
          delete job.upload;
        }
      }
    }

    if (job.draftSave?.stage === 'saving' && report.save?.status === 'failed') {
      job.draftSave.stage = 'failed';
      job.draftSave.detail = String(report.save.message || 'SECOP II no confirmó el guardado.').slice(0, 300);
    }
    if (job.draftSave?.stage === 'saving' && report.save?.status === 'saved'
        && job.documents.every(doc => doc.status === 'attached' && !isExpired(doc))) {
      job.draftSave.stage = 'saved';
      for (const doc of job.documents) doc.status = 'verified';
    }

    if (['preparing', 'needs_review', 'awaiting_confirmation'].includes(report.phase)) {
      const ready = job.draftSave?.stage === 'saved' && job.priceVerified
        && job.documents.every(doc => doc.status === 'verified' && !isExpired(doc));
      job.phase = report.phase === 'awaiting_confirmation' && !ready ? 'needs_review' : report.phase;
      job.message = String(report.message ?? '').slice(0, 400);
      if (report.phase === 'awaiting_confirmation') {
        job.message = ready ? 'Oferta lista para confirmar. Revisa y confirma el envío en SECOP II.'
          : 'Quedan comprobaciones pendientes en el borrador de SECOP II.';
      }
    }

    const receipt = report.receipt;
    const verifiedReference = offerReference(receipt?.radicadoCode);
    const receiptUrl = secopUrl(receipt?.receiptUrl || sender.url);
    if (job.boundDraft && verifiedReference
        && (!job.boundDraft.reference || job.boundDraft.reference === verifiedReference)
        && receiptUrl && receipt?.confirmed === true) {
      job.receipt = { radicadoCode: verifiedReference, submittedAt: String(receipt.submittedAt ?? '').slice(0, 100), receiptUrl: receiptUrl.href };
      job.phase = 'submitted';
      job.message = 'SECOP II muestra esta oferta como Presentada.';
      await save(job);
      await clearOfferFiles(job).catch(() => {});
    } else {
      await save(job);
    }
    return { job: secopState(job) };
  }
  return {};
}

function trackingKey(origin, payload) {
  const email = normalize(payload?.userEmail);
  const nit = normalize(payload?.providerNit).replace(/[^a-z0-9]/g, '');
  if (!email || !nit || typeof payload?.applicationId !== 'string' || !payload.applicationId || payload.applicationId.length > 180) {
    throw new Error('Se requiere una empresa y una postulación de SECOP II.');
  }
  return trackPrefix + JSON.stringify([origin, email, nit, payload.applicationId]);
}

function trackingState(job) {
  if (!job) return null;
  const status = job.status === 'scanning' && Date.now() - job.started > trackTimeout ? 'partial' : job.status;
  return { status, result: job.result, reason: job.reason };
}

async function handleTrackingWeb(message, sender, origin) {
  if (sender.frameId !== 0) return {};
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):(?:3000|5173)$/.test(origin)
      && !/^https:\/\/(?:[a-z\d-]+\.)*licitia\.com$/.test(origin)) {
    throw new Error('Este dominio no está autorizado para consultar el buzón del proveedor. Abre LicitIA desde su dominio oficial.');
  }
  const payload = message.payload;
  const key = trackingKey(origin, payload);
  const session = chrome.storage.session;
  const existing = (await session.get(key))[key];
  if (message.action === 'TRACK_GET') return { tracking: trackingState(existing) };

  const processUrl = typeof payload.processUrl === 'string' ? secopUrl(payload.processUrl) : null;
  if (!processUrl || !/^\/Public\/Tendering\/OpportunityDetail\//i.test(processUrl.pathname)
      || !/^CO1\.NTC\.\d+$/i.test(processUrl.searchParams.get('noticeUID') ?? '')) {
    throw new Error('Actualiza los estados para recuperar el enlace oficial del proceso en SECOP II.');
  }
  const focus = message.action === 'TRACK_OPEN';
  let tab = existing?.tabId ? await chrome.tabs.get(existing.tabId).catch(() => null) : null;
  if (!tab || existing.processUrl !== processUrl.href || originOf(tab.pendingUrl || tab.url) !== secopOrigin) {
    tab = await chrome.tabs.create({ url: 'about:blank', active: focus });
  }
  const job = {
    key, id: crypto.randomUUID(), started: Date.now(), status: 'scanning', tabId: tab.id,
    processUrl: processUrl.href, processNumber: String(payload.processNumber ?? '').slice(0, 180),
    secopId: String(payload.secopId ?? '').slice(0, 100), providerNit: String(payload.providerNit).slice(0, 35),
    providerName: String(payload.providerName ?? '').slice(0, 220), entityName: String(payload.entityName ?? '').slice(0, 220),
    userEmail: normalize(payload.userEmail).slice(0, 320), radicadoCode: offerReference(payload.radicadoCode),
  };
  if (focus && existing?.processUrl === job.processUrl && existing.radicadoCode === job.radicadoCode
      && Date.now() - existing.started < trackSessionMs) job.result = existing.result;
  await session.set({ [key]: job });
  try {
    if (tab.url === 'about:blank' || originOf(tab.pendingUrl || tab.url) !== secopOrigin) {
      await chrome.tabs.update(tab.id, { url: job.processUrl, active: focus });
    } else {
      if (focus) await chrome.tabs.update(tab.id, { active: true });
      chrome.tabs.sendMessage(tab.id, { action: 'TRACK_CHECK' }, { frameId: 0 }).catch(() => {});
    }
    if (focus && tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } catch {
    job.status = 'partial';
    job.reason = 'SECOP II no se pudo abrir. Vuelve a intentar la consulta.';
    await session.set({ [key]: job });
  }
  return { tracking: trackingState(job) };
}

async function handleTrackingSecop(message, sender, origin) {
  if (sender.frameId !== 0 || origin !== secopOrigin || !sender.tab?.id) return {};
  const session = chrome.storage.session;
  const job = Object.entries(await session.get(null)).find(([key, value]) =>
    key.startsWith(trackPrefix) && value?.tabId === sender.tab.id)?.[1];
  if (!job || Date.now() - job.started > trackSessionMs) return {};
  if (message.action === 'SECOP_TRACK_READY') {
    const { key, result, reason, tabId, started, status, ...scope } = job;
    return { scope };
  }
  if (job.id !== message.jobId) return {};
  const report = message.report;
  const previous = job.result;
  const notices = Array.isArray(report?.notices) ? report.notices.slice(0, 150).flatMap(notice => {
    if (!['INFORME', 'ADJUDICACION', 'SUBSANACION'].includes(notice?.type) || typeof notice.title !== 'string'
        || !notice.title.trim() || (notice.type === 'SUBSANACION' && report.privateChecked !== true)) return [];
    return [{
      type: notice.type, title: notice.title.slice(0, 350), url: notice.url ? secopUrl(notice.url)?.href : undefined,
      date: typeof notice.date === 'string' ? notice.date.slice(0, 100) : undefined,
      deadline: typeof notice.deadline === 'string' ? notice.deadline.slice(0, 100) : undefined,
      ...(notice.answered === true && { answered: true }),
    }];
  }) : [];
  const privateChecked = report?.privateChecked === true;
  const publicChecked = report?.publicChecked === true;
  const outcome = report?.provider === true && ['ADJUDICADA', 'NO_ADJUDICADA'].includes(report.outcome) ? report.outcome : undefined;
  if (publicChecked || privateChecked || outcome) {
    const seen = new Map((previous?.notices ?? []).map(notice => [JSON.stringify([notice.type, normalize(notice.title), notice.date]), notice]));
    for (const notice of notices) {
      const noticeKey = JSON.stringify([notice.type, normalize(notice.title), notice.date]);
      const old = seen.get(noticeKey);
      seen.set(noticeKey, { ...notice, url: notice.url || old?.url, deadline: notice.deadline || old?.deadline,
        answered: notice.answered || old?.answered });
    }
    const checkedAt = new Date().toISOString();
    job.result = {
      notices: [...seen.values()].slice(-150),
      privateCheckedAt: privateChecked ? checkedAt : previous?.privateCheckedAt,
      publicCheckedAt: publicChecked ? checkedAt : previous?.publicCheckedAt,
      outcome: outcome ?? previous?.outcome, processUrl: job.processUrl, checkedAt,
    };
  }
  const done = job.result?.publicCheckedAt && job.result?.privateCheckedAt;
  job.status = done ? 'done' : report?.settled ? 'partial' : 'scanning';
  job.reason = done ? undefined : typeof report?.reason === 'string' ? report.reason.slice(0, 300) : undefined;
  await session.set({ [job.key]: job });
  return {};
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof message?.action !== 'string') return false;
  const origin = originOf(sender.url);
  const isWeb = /^OFFER_(?:GET|START|FILE|OPEN)$/.test(message.action);
  const isSecop = /^SECOP_OFFER_(?:READY|CREATE|FILE|UPLOAD_POPUP|UPLOAD_STEP|SAVE_DRAFT|REPORT)$/.test(message.action);
  const trackWeb = /^TRACK_(?:GET|START|OPEN)$/.test(message.action);
  const trackSecop = /^SECOP_TRACK_(?:READY|REPORT)$/.test(message.action);
  if (!isWeb && !isSecop && !trackWeb && !trackSecop) return false;
  serialized(() => {
    if (trackWeb) return handleTrackingWeb(message, sender, origin);
    if (trackSecop) return handleTrackingSecop(message, sender, origin);
    return isWeb ? handleWeb(message, sender, origin) : handleSecop(message, sender);
  })
    .then(respond, error => respond({ error: String(error.message ?? error) }));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  void serialized(async () => {
    const session = chrome.storage.session;
    if (session) {
      const tracked = Object.entries(await session.get(null)).find(([key, value]) =>
        key.startsWith(trackPrefix) && value?.tabId === tabId)?.[1];
      if (tracked) {
        delete tracked.tabId;
        if (tracked.status === 'scanning') {
          tracked.status = 'partial';
          tracked.reason = 'La pestaña de SECOP II se cerró antes de completar la consulta.';
        }
        await session.set({ [tracked.key]: tracked });
      }
    }
    const job = await findTabJob(tabId);
    if (!job) {
      const parent = Object.entries(await local.get(null)).find(([key, value]) =>
        key.startsWith(keyPrefix) && value?.upload?.popupTabId === tabId)?.[1];
      if (!parent) return;
      delete parent.upload.popupTabId;
      await save(parent);
      chrome.tabs.sendMessage(parent.tabId, { action: 'OFFER_CHECK' }, { frameId: 0 }).catch(() => {});
      return;
    }
    if (job.phase === 'submitted') return;
    delete job.tabId;
    job.phase = 'interrupted';
    job.message = 'La pestaña de SECOP II se cerró. Retoma desde LicitIA y abre el mismo borrador o Mis ofertas.';
    await save(job);
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  void serialized(async () => {
    const entries = await local.get(null);
    for (const [key, job] of Object.entries(entries)) {
      if (!key.startsWith(keyPrefix) || !job.tabId) continue;
      delete job.tabId;
      if (job.upload) delete job.upload.popupTabId;
      if (job.phase !== 'submitted') {
        job.phase = 'interrupted';
        job.message = 'Retoma desde LicitIA y abre el mismo borrador o Mis ofertas.';
      }
      await save(job);
    }
  }).catch(() => {});
});
