/* Asistente de preparación de ofertas. El proveedor confirma el envío en SECOP II. */
(function () {
  const flow = LicitiaOfferFlow;
  let job;
  let panel;
  let observer;
  let timer;
  let watchdog;
  let working = false;
  let again = false;
  let lastReport = '';
  let lastRender = '';

  async function request(action, payload = {}) {
    const response = await chrome.runtime.sendMessage({ action, jobId: job?.id, ...payload });
    if (response?.error) throw new Error(response.error);
    if (response?.job) job = response.job;
    return response ?? {};
  }

  const text = element => (element?.innerText ?? element?.textContent ?? '').trim();
  const shown = element => Boolean(element?.getClientRects().length && !element.closest('[hidden], [aria-hidden="true"]'));
  const elements = (selector, root = document) => [...root.querySelectorAll(selector)].filter(element => shown(element) && !panel?.contains(element));
  const writable = input => !input.disabled && !input.readOnly;

  function labelTexts(input) {
    const field = input.closest('fieldset, [data-requirement], [data-requisito], tr');
    return [
      input.getAttribute('aria-label'),
      ...[...input.labels ?? []].map(text),
      ...String(input.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => text(document.getElementById(id))),
      field?.getAttribute('data-requirement'), field?.getAttribute('data-requisito'),
      text(field?.querySelector('legend, [scope="row"], .requirement-title, .question-title')),
    ].filter(Boolean);
  }

  function identity() {
    if (/\/(?:Login|STS)\//i.test(location.pathname) || document.querySelector('#txtPassword, input[type="password"]')) {
      return 'Inicia sesión en SECOP II con la cuenta del proveedor y vuelve al proceso.';
    }
    const user = elements('#ctl00_lblUser, #ctl00_lblUserName, [id$="_lblUser"], .user-profile, #user-details, .header-user-name, .top-nav-user, a[href*="UserProfile"], [data-current-user]');
    const provider = elements('[data-current-provider], [data-supplier-nit], #ctl00_lblCompany, [id$="_lblCompanyName"], [id$="_lblOrganizationName"], .current-provider');
    const email = user.flatMap(element => text(element).match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []);
    const expectedNit = job.providerNit.replace(/[^a-z0-9]/gi, '').toUpperCase();
    const nits = provider.flatMap(element => {
      const value = element.getAttribute('data-supplier-nit') || text(element).match(/\bNIT\s*[:#]?\s*([\d.-]+)/i)?.[1];
      return value ? [value.replace(/[^a-z0-9]/gi, '').toUpperCase()] : [];
    });
    if (expectedNit && nits.some(nit => nit !== expectedNit)) return 'Selecciona la cuenta del proveedor que corresponde al NIT de la oferta.';
    if (email.length && !email.some(value => flow.normalize(value) === job.userEmail)) {
      return 'La cuenta activa en SECOP II tiene un correo distinto al de LicitIA.';
    }
    const companyName = name => flow.normalize(name).replace(/[.,]/g, '').replace(/\s+/g, ' ');
    const expectedName = companyName(job.providerName);
    const providerNames = provider.map(element => companyName(element.getAttribute('data-current-provider')
      || text(element).replace(/^(?:proveedor|empresa|organización)\s*:\s*/i, '')))
      .filter(name => name && !/^nit\b/.test(name));
    const namedProvider = Boolean(expectedName) && providerNames.includes(expectedName);
    if (expectedName && providerNames.length && !namedProvider && !nits.includes(expectedNit)) {
      return 'Comprueba el proveedor que tienes seleccionado en SECOP II.';
    }
    const expectedProvider = (expectedNit && nits.includes(expectedNit)) || namedProvider;
    if (expectedProvider || email.some(value => flow.normalize(value) === job.userEmail)) return '';
    return 'Abre el área de trabajo del proveedor con su perfil visible para verificar la cuenta activa.';
  }

  function processMatches() {
    const headings = elements('h1, h2, h3, [role="heading"], [id*="lblProcess" i], [id*="lblOpportunity" i], [data-process-reference], legend')
      .map(element => element.getAttribute('data-process-reference') || text(element));
    return flow.matchesProcess(job, location.href, headings);
  }

  function controlText(element) {
    return element.value || element.getAttribute('aria-label') || text(element);
  }

  function safeCreateButton() {
    const matches = elements('button, a, input[type="button"], input[type="submit"]')
      .filter(element => !element.disabled && element.getAttribute('aria-disabled') !== 'true' && flow.isSafeDraftAction(controlText(element)));
    return matches.length === 1 ? matches[0] : null;
  }

  function namesInEditor() {
    return elements('input[type="text"], input:not([type])').filter(writable).filter(input => {
      const labels = labelTexts(input).map(flow.normalize);
      return labels.some(label => /^(?:nombre|referencia) de la oferta\s*[:*]?$/.test(label))
        || /(?:OfferName|OfferTitle|TenderName|TenderReference|BidName)$/i.test(input.id);
    });
  }

  function pageOfferReference() {
    const values = elements('[data-offer-reference], [id$="_lblOfferReference"], [id$="_lblTenderReference"], [id$="_lblOfferUID"]')
      .map(element => element.getAttribute('data-offer-reference') || text(element));
    return flow.offerReference([location.href, ...values].join(' '));
  }

  function draftIsOpen(nameField, reference) {
    if (job.boundDraft?.reference && reference && job.boundDraft.reference !== reference) return false;
    if (nameField?.value.trim() === job.draftName) return true;
    if (job.boundDraft?.reference && job.boundDraft.reference === reference) return true;
    return Boolean(job.boundDraft) && elements('[data-offer-name], [id$="_lblOfferName"], [id$="_lblTenderName"], h1, h2, [role="heading"]')
      .some(element => flow.normalize(element.getAttribute('data-offer-name') || text(element)) === flow.normalize(job.draftName));
  }

  function updateInput(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function columns(table) {
    const head = [...table.rows].find(row => row.cells.length > 1
      && [...row.cells].every(cell => cell.tagName === 'TH' || cell.getAttribute('role') === 'columnheader'));
    if (head) return [...head.cells].map(cell => flow.normalize(text(cell)));
    // También hay tablas del portal con una fila de título y encabezados renderizados como celdas.
    const cells = [...table.rows].map(row => [...row.cells].map(cell => flow.normalize(text(cell))));
    return cells.find(row => (row.includes('estado') && row.includes('referencia'))
      || (row.includes('cantidad') && row.includes('precio unitario'))
      || (row.includes('nombre del documento') && row.includes('detalle'))) ?? [];
  }

  function quantityIsOne(input) {
    const row = input.closest('tr');
    const table = row?.closest('table');
    if (!table) return false;
    const index = columns(table).findIndex(label => /^(?:cantidad|cant\.)$/.test(label));
    if (index < 0) return false;
    const offeringRows = [...table.rows].filter(item => [...item.querySelectorAll('input')].some(field => shown(field) && writable(field)));
    return offeringRows.length === 1 && /^(?:1|1[,.]0+)$/.test(text(row.cells[index]));
  }

  function readMoney(raw) {
    const value = String(raw).replace(/\s|COP|\$/gi, '');
    if (!value) return null;
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(value)) return Number(value.replace(/\./g, '').replace(',', '.'));
    return /^\d+(?:[,.]\d{1,2})?$/.test(value) ? Number(value.replace(',', '.')) : null;
  }

  function preparePrice() {
    const fields = elements('input[type="text"], input[type="number"]').filter(writable);
    const totals = fields.filter(input => labelTexts(input).some(label =>
      /^(?:valor total(?: de la oferta)?|precio total(?: de la oferta)?|valor global)\s*[:*]?$/.test(flow.normalize(label))));
    const lots = elements('a, button, legend, h1, h2, h3, [role="tab"]').some(element =>
      /^(?:lotes|lote\s+\d+|presentar oferta en los siguientes lotes)$/.test(flow.normalize(controlText(element))));
    const prices = totals.length ? totals : fields.filter(input => !lots && quantityIsOne(input)
      && [...labelTexts(input).map(flow.normalize), ...columns(input.closest('table'))].some(label => /^precio unitario\s*[:*]?$/.test(label))
      && /price|precio|valor/i.test(input.id + ' ' + input.name + ' ' + labelTexts(input).join(' ')));
    if (prices.length !== 1) return undefined;
    const [input] = prices;
    if (!input.value.trim() && (input.type === 'number' || Number.isInteger(job.proposedBudget))) {
      updateInput(input, String(job.proposedBudget));
    }
    return readMoney(input.value) === job.proposedBudget && input.validity.valid;
  }


  const fileSelector = 'input[type="file"]';
  const controlSelector = 'button, a, input[type="button"], input[type="submit"], [role="button"], [role="menuitem"], [role="tab"]';
  const noticeSelector = '[role="alert"], [role="status"], [aria-live], .alert-danger, .alert-success, .validation-summary-errors, [id*="ValidationSummary" i], [data-save-status]';
  const uploadTimeout = 55000;
  const page = crypto.randomUUID();
  let saveBaseline = new Map();
  let triedDocuments = false;
  let secondaryUpload = false;

  function uniqueAction(root, action) {
    const controls = elements(controlSelector, root).filter(element => !element.disabled
      && element.getAttribute('aria-disabled') !== 'true' && flow.isAttachmentAction(action, controlText(element)));
    return controls.length === 1 ? controls[0] : null;
  }

  function documentTables() {
    return elements('table').filter(table => {
      const headers = columns(table);
      return headers.some(label => /^(?:nombre(?: del (?:archivo|documento))?|documento|archivo)$/.test(label))
        && headers.some(label => /^(?:acciones?|tamano|fecha(?: de (?:carga|anexo))?|detalle|opciones)$/.test(label));
    });
  }

  function attachmentRows() {
    return documentTables().flatMap(table => {
      const headers = columns(table);
      const requirement = headers.indexOf('pregunta');
      const filename = headers.findIndex(label => /^(?:nombre(?: del (?:archivo|documento))?|archivo)$/.test(label));
      return [...table.tBodies].flatMap(body => [...body.rows]).filter(shown).map(row => ({
        row, requirement: text(row.cells[requirement]), name: text(row.cells[filename]),
      }));
    });
  }

  function documentEvidence(rows) {
    return job.documents.flatMap(doc => {
      const slots = rows.filter(item => item.requirement && flow.containsReference(item.requirement, doc.requirement));
      const matches = rows.filter(item => (
        !item.requirement || flow.normalize(item.requirement) === 'otros anexos' || slots.includes(item)
      ) && flow.normalize(item.name) === flow.normalize(doc.name)
        && elements(controlSelector, item.row).some(element => {
          const action = flow.normalize(controlText(element) + ' ' + (element.getAttribute('title') ?? ''));
          const href = element.getAttribute('href');
          return !element.disabled && (/\bdetalle\b|descargar|ver documento|ver archivo/.test(action)
            || (href && flow.secopUrl(href) && /(?:download|descargar|GetFile)/i.test(href)));
        }));
      if (matches.length === 1) return [{ id: doc.id, status: 'attached' }];
      if (matches.length > 1 || (slots.length && ['verified', 'attached'].includes(doc.status))) {
        return [{ id: doc.id, status: 'changed', detail: 'SECOP II muestra un anexo duplicado, ausente o distinto para este requisito.' }];
      }
      return [];
    });
  }

  function inlineSlots() {
    return elements(fileSelector).filter(writable).map(input => ({
      input, doc: flow.uniqueDocumentForSlot(labelTexts(input), job.documents),
    }));
  }

  function uploaderPanel(root, standalone = false) {
    const candidate = elements('dialog[open], [role="dialog"], .modal.show, [data-attachment-dialog]', root)
      .filter(element => element.querySelector(fileSelector) || (
        uniqueAction(element, 'close') && (uniqueAction(element, 'attach') || /\bdocumento anexo\b/.test(flow.normalize(text(element))))));
    if (candidate.length === 1) return candidate[0];
    if (candidate.length > 1) return null;
    const titled = elements('h1,h2,h3,legend,[role="heading"],[data-attachment-title]', root).some(heading =>
      /^anexar (?:nuevo )?documento[s]?$/.test(flow.normalize(text(heading))));
    return standalone && titled && (root.querySelector(fileSelector) || uniqueAction(root, 'attach') || uniqueAction(root, 'close')) ? root : null;
  }

  function visibleUploader() {
    const own = uploaderPanel(document, Boolean(job.upload));
    if (own) return own;
    const frames = [];
    for (const frame of elements('iframe')) {
      try {
        const doc = frame.contentDocument;
        if (doc && flow.secopUrl(doc.URL)) {
          const child = uploaderPanel(doc, true);
          if (child) frames.push(child);
        }
      } catch {
        // Se espera al portal si el contenido todavía no está disponible.
      }
    }
    return frames.length === 1 ? frames[0] : null;
  }

  function portalNotices(root = document) {
    return elements(noticeSelector, root).map(element => ({
      element, message: text(element) || element.getAttribute('data-save-status') || '',
    })).filter(item => flow.attachmentNotice(item.message));
  }

  function uploadResult(root, filename) {
    const row = elements('tr, [data-upload-file]', root).find(element =>
      [...(element.cells ?? element.querySelectorAll('[data-file-name]'))].some(cell =>
        flow.normalize(text(cell)) === flow.normalize(filename))
      || flow.normalize(element.getAttribute('data-upload-file')) === flow.normalize(filename));
    if (!row) return '';
    const state = flow.normalize(text(row));
    if (flow.attachmentNotice(state) === 'failed') return 'failed';
    if (/\b(?:documento anexo|anexado correctamente|documento anexado|carga completa|cargado correctamente)\b/.test(state)) return 'attached';
    return '';
  }

  function draftContext() {
    const reference = pageOfferReference();
    const names = namesInEditor();
    return !identity() && (processMatches() || (job.boundDraft?.reference && job.boundDraft.reference === reference))
      && draftIsOpen(names.length === 1 ? names[0] : undefined, reference);
  }

  function uploadContext(root) {
    if (secondaryUpload) return uploaderPanel(document, true) === root;
    if (visibleUploader() === root) return Boolean(job.upload && job.boundDraft);
    return draftContext();
  }

  async function step(fileId, value, detail) {
    const response = await request('SECOP_OFFER_UPLOAD_STEP', { fileId, step: value, detail });
    return response.accepted;
  }

  async function selectFile(doc, input, root, stillUnique) {
    const valid = () => input.isConnected && !input.files?.length && writable(input)
      && uploadContext(root) && stillUnique() && !flow.isExpired(doc);
    if (!valid()) return false;
    const { data } = await request('SECOP_OFFER_FILE', { fileId: doc.id });
    if (!data || !valid()) return false;
    const blob = await (await fetch(data)).blob();
    if (!valid() || !(await step(doc.id, 'selected'))) return false;
    if (!valid()) return false;
    const view = input.ownerDocument.defaultView;
    const transfer = new view.DataTransfer();
    transfer.items.add(new view.File([blob], doc.name, { type: blob.type }));
    input.files = transfer.files;
    input.dispatchEvent(new view.Event('input', { bubbles: true }));
    input.dispatchEvent(new view.Event('change', { bubbles: true }));
    return true;
  }

  async function finishUpload(root, active, doc) {
    const result = uploadResult(root, doc.name);
    const rejected = portalNotices(root).find(item => flow.attachmentNotice(item.message) === 'failed');
    if (result === 'failed' || rejected) {
      const close = uniqueAction(root, 'close');
      const ownedDialog = secondaryUpload || visibleUploader() === root;
      const recorded = await step(doc.id, 'failed', rejected?.message || 'SECOP II rechazó este archivo.');
      if (recorded && ownedDialog && close?.isConnected && uniqueAction(root, 'close') === close) close.click();
      return recorded;
    }
    if (Date.now() - active.startedAt > uploadTimeout) {
      return step(doc.id, 'failed', 'SECOP II no confirmó el anexo. Revisa la lista del borrador antes de reintentar.');
    }

    if (active.step === 'opening' || active.step === 'new') {
      const files = [...root.querySelectorAll(fileSelector)].filter(writable);
      if (files.length === 1) return selectFile(doc, files[0], root, () =>
        [...root.querySelectorAll(fileSelector)].filter(writable).length === 1);
    }
    if (active.step === 'selected') {
      const attach = uniqueAction(root, 'attach');
      if (attach && uploadContext(root) && await step(doc.id, 'attaching')) {
        if (attach.isConnected && uploadContext(root) && uniqueAction(root, 'attach') === attach) attach.click();
        return true;
      }
    }
    if (active.step === 'attaching' && result === 'attached') {
      const close = uniqueAction(root, 'close');
      if (close && uploadContext(root) && await step(doc.id, 'closing')) {
        if (close.isConnected && uploadContext(root) && uniqueAction(root, 'close') === close) close.click();
        return true;
      }
    }
    return false;
  }

  async function advanceAttachments(rows, evidence) {
    const active = job.upload;
    const dialog = visibleUploader();
    if (active) {
      const doc = job.documents.find(item => item.id === active.fileId);
      if (!doc) return false;
      if (flow.isExpired(doc)) return step(doc.id, 'failed', 'El soporte está vencido.');
      if (active.popupTabId) {
        if (Date.now() - active.startedAt > uploadTimeout) {
          return step(doc.id, 'failed', 'SECOP II no confirmó la carga desde la ventana de anexos.');
        }
        return false;
      }
      if (dialog) return finishUpload(dialog, active, doc);
      if (evidence.some(item => item.id === doc.id && item.status === 'attached')) return false;
      if (active.step === 'opening') {
        const create = uniqueAction(document, 'new');
        if (create && draftContext() && await step(doc.id, 'new')) {
          if (create.isConnected && draftContext() && uniqueAction(document, 'new') === create) create.click();
          return true;
        }
      }
      const direct = inlineSlots().filter(slot => slot.doc?.id === doc.id);
      const root = direct.length === 1 ? direct[0].input.closest('tr, fieldset, form') : null;
      if (root && uniqueAction(root, 'attach') && active.step === 'selected') return finishUpload(root, active, doc);
      if (Date.now() - active.startedAt > uploadTimeout) {
        return step(doc.id, 'failed', 'SECOP II no confirmó el anexo. Revisa la lista del borrador antes de reintentar.');
      }
      return false;
    }
    // Si ya hay una ventana de carga que abrió el usuario, no se reutiliza para otro requisito.
    if (dialog) return false;
    const current = new Set(evidence.map(item => item.id));
    const candidates = job.documents.filter(doc => doc.status === 'stored' && !flow.isExpired(doc) && !current.has(doc.id));
    const slots = inlineSlots();
    for (const doc of candidates) {
      const matchingInputs = slots.filter(slot => slot.doc?.id === doc.id);
      if (matchingInputs.length === 1 && !matchingInputs[0].input.files?.length) {
        const { input } = matchingInputs[0];
        const root = input.closest('tr, fieldset, form') ?? document;
        if (await selectFile(doc, input, root, () =>
          inlineSlots().filter(slot => slot.doc?.id === doc.id && slot.input === input).length === 1
            && inlineSlots().filter(slot => slot.doc?.id === doc.id).length === 1)) return true;
      }

      const matchingRows = rows.filter(item => flow.containsReference(item.requirement, doc.requirement));
      if (matchingRows.length !== 1 || !/^(?:|[-–—]|sin documento|ningun documento|sin archivo)$/.test(flow.normalize(matchingRows[0].name))) continue;
      const { row } = matchingRows[0];
      const open = uniqueAction(row, 'open');
      if (open && draftContext() && await step(doc.id, 'opening')) {
        if (open.isConnected && draftContext() && uniqueAction(row, 'open') === open) open.click();
        return true;
      }
    }
    if (candidates.length && !triedDocuments && !rows.length && !slots.length) {
      const nav = uniqueAction(document, 'documents');
      if (nav && draftContext() && nav.getAttribute('aria-current') !== 'page' && nav.getAttribute('aria-selected') !== 'true') {
        triedDocuments = true;
        nav.click();
        return true;
      }
    }
    return false;
  }

  async function saveDraft(evidence) {
    const save = job.draftSave;
    if (save?.stage === 'failed') return;
    if (save?.stage === 'saving') {
      const notices = portalNotices().filter(item => save.page !== page || saveBaseline.get(item.element) !== item.message);
      const error = notices.find(item => flow.attachmentNotice(item.message) === 'failed');
      if (error) return { status: 'failed', message: error.message };
      const shownAfterSave = job.documents.every(doc => evidence.some(item => item.id === doc.id && item.status === 'attached'));
      if ((save.page !== page && shownAfterSave) || notices.some(item => flow.attachmentNotice(item.message) === 'saved')) {
        return { status: 'saved' };
      }
      if (Date.now() - save.startedAt > uploadTimeout) {
        return { status: 'failed', message: 'SECOP II aún no confirmó que el borrador se guardó. Revisa el portal o reintenta el guardado.' };
      }
      return;
    }
    if (save?.stage === 'saved' || job.upload || !job.documents.every(doc => doc.status === 'attached' && !flow.isExpired(doc))) return;
    const button = uniqueAction(document, 'save');
    if (!button || visibleUploader()) return;
    saveBaseline = new Map(portalNotices().map(item => [item.element, item.message]));
    if ((await request('SECOP_OFFER_SAVE_DRAFT', { page })).accepted && button.isConnected
        && draftContext() && !visibleUploader() && uniqueAction(document, 'save') === button) button.click();
  }

  function submittedRows() {
    const offers = elements('table').filter(table => {
      const headers = columns(table);
      return headers.includes('estado') && headers.some(label => /^(?:referencia|nombre(?: de la oferta)?)$/.test(label))
        && headers.some(label => /^(?:valor (?:global|total)|presentada|fecha de presentacion)$/.test(label));
    });
    const rows = offers.flatMap(table => {
      const headers = columns(table);
      const status = headers.indexOf('estado');
      const name = headers.findIndex(label => /^(?:referencia|nombre(?: de la oferta)?)$/.test(label));
      const date = headers.findIndex(label => /^(?:presentada|fecha de presentacion)$/.test(label));
      return [...table.tBodies].flatMap(body => [...body.rows]).filter(shown).map(row => {
        const rowLinks = [...row.querySelectorAll('a[href]')].map(link => flow.secopUrl(link.getAttribute('href'))).filter(Boolean);
        const reference = flow.offerReference([text(row), ...rowLinks.map(url => url.href)].join(' '));
        const time = text(row.cells[date]);
        const url = rowLinks.find(link => flow.offerReference(link.href) === reference)?.href;
        return {
          status: text(row.cells[status]), name: text(row.cells[name]), reference,
          submittedAt: /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{4}|\d{4}-\d{2}-\d{2})\b/.test(time) ? time : '',
          url: url ?? location.href,
        };
      });
    });
    // Algunas vistas muestran la confirmación en el propio detalle de la oferta.
    const status = elements('[data-offer-status], [id$="_lblOfferStatus"], [id$="_lblTenderStatus"]');
    const reference = pageOfferReference();
    if (status.length === 1 && reference && draftIsOpen(namesInEditor()[0], reference)) {
      const date = elements('[data-submission-date], [id$="_lblSubmissionDate"]')[0];
      if (!rows.some(row => row.reference === reference && flow.normalize(row.status) === 'presentada')) rows.push({
        status: status[0].getAttribute('data-offer-status') || text(status[0]),
        name: job.draftName,
        reference,
        submittedAt: date?.getAttribute('data-submission-date') || text(date),
        url: location.href,
      });
    }
    return rows;
  }

  async function report(value) {
    const encoded = JSON.stringify(value);
    if (encoded !== lastReport) {
      await request('SECOP_OFFER_REPORT', { report: value });
      lastReport = encoded;
    }
    render();
  }

  async function inspect() {
    if (job.phase === 'submitted') return render();
    if (secondaryUpload) {
      const dialog = uploaderPanel(document, true);
      const doc = job.documents.find(item => item.id === job.upload?.fileId);
      if (dialog && doc && job.upload) await finishUpload(dialog, job.upload, doc);
      return;
    }
    const dialog = job.upload && visibleUploader();
    if (dialog && !job.upload.popupTabId && job.boundDraft) {
      const doc = job.documents.find(item => item.id === job.upload.fileId);
      if (doc) await finishUpload(dialog, job.upload, doc);
      return render();
    }
    const identityIssue = identity();
    if (identityIssue) return report({ phase: 'needs_review', message: identityIssue });
    const nameField = namesInEditor().length === 1 ? namesInEditor()[0] : undefined;
    const reference = pageOfferReference();
    const correctProcess = processMatches();
    const sameDraft = draftIsOpen(nameField, reference);
    const pinnedReference = Boolean(job.boundDraft?.reference && job.boundDraft.reference === reference);
    if (!correctProcess && !pinnedReference) {
      return report({ phase: 'needs_review', message: 'Abre el proceso ' + job.processNumber + ' o el mismo borrador desde Mis ofertas.' });
    }

    const receipt = flow.receiptForDraft(submittedRows(), job);
    if (receipt) return report({ receipt: { ...receipt, confirmed: true } });

    if (!sameDraft && job.boundDraft) {
      return report({ phase: 'needs_review', message: 'En Mis ofertas, abre el borrador ' + job.draftName + ' o su detalle si ya lo presentaste.' });
    }
    if (!sameDraft && correctProcess && nameField && !nameField.value.trim()) {
      updateInput(nameField, job.draftName);
    }
    if (!draftIsOpen(nameField, reference)) {
      const create = correctProcess && !job.creationRequested && !job.boundDraft ? safeCreateButton() : null;
      if (create && !nameField) {
        const result = await request('SECOP_OFFER_CREATE');
        if (result.accepted && create.isConnected && processMatches() && !identity() && safeCreateButton() === create) create.click();
        return report({ phase: 'preparing', message: 'Abriendo el formulario del borrador en SECOP II.' });
      }
      return report({ phase: 'needs_review', message: 'Crea o abre tu borrador en SECOP II. Usa el nombre ' + job.draftName + ' para identificar esta oferta.' });
    }

    // Enlazar el borrador antes de seleccionar archivos, incluso si se recarga la página.
    if (!job.boundDraft || (reference && !job.boundDraft.reference)) await report({
      bound: true, reference, phase: 'preparing', message: 'Borrador identificado. Revisando precio y anexos.',
    });
    if (elements('button, a, input[type="button"], input[type="submit"]').some(element =>
      flow.normalize(controlText(element)) === 'aplicar modificacion')) {
      return report({ phase: 'needs_review', message: 'SECOP II muestra una modificación pendiente. Revísala en el portal antes de continuar.' });
    }
    const priceVerified = job.upload ? undefined : preparePrice();
    const rows = attachmentRows();
    const evidence = documentEvidence(rows);
    const changed = evidence.filter(item => {
      if (job.upload?.fileId === item.id && job.upload.popupTabId && job.upload.step !== 'closing') return false;
      const status = job.documents.find(doc => doc.id === item.id)?.status;
      return item.status === 'changed' || (status !== 'attached' && status !== 'verified');
    });
    if (changed.length || (priceVerified !== undefined && priceVerified !== job.priceVerified)) {
      await report({ bound: true, reference, priceVerified, documents: changed });
    }
    if (job.draftSave?.stage !== 'saving' && await advanceAttachments(rows, evidence)) return render();
    if (job.upload) return render();

    const result = await saveDraft(evidence);
    if (result) await report({ save: result });
    if (job.draftSave?.stage === 'saving') return render();
    if (job.draftSave?.stage === 'failed') {
      return report({ phase: 'needs_review', message: job.draftSave.detail });
    }

    const allSaved = job.draftSave?.stage === 'saved' && job.documents.every(doc => doc.status === 'verified' && !flow.isExpired(doc));
    if (allSaved && job.priceVerified) {
      return report({ phase: 'awaiting_confirmation', message: 'Oferta lista para confirmar. Revisa y confirma el envío en SECOP II.' });
    }
    if (rows.length && !visibleUploader()) {
      const pending = job.documents.filter(doc => doc.status === 'stored' && !flow.isExpired(doc));
      if (pending.length) return report({
        documents: pending.map(doc => ({ id: doc.id, status: 'review', detail: 'No se identificó un campo de SECOP II para este requisito.' })),
        phase: 'needs_review', message: 'Revisa los requisitos que la extensión no pudo vincular con los anexos.',
      });
    }
    const allAttached = job.documents.every(doc => ['attached', 'verified'].includes(doc.status));
    return report({ phase: 'needs_review', message: allSaved
      ? 'Anexos guardados. Confirma que el precio total coincide en SECOP II.'
      : allAttached
        ? 'Anexos incorporados. Falta que SECOP II confirme el guardado del borrador.'
        : 'Revisa los resultados de la carga de anexos en LicitIA.' });
  }

  function line(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }

  function render(problem) {
    const identityBlocked = Boolean(identity());
    const renderKey = JSON.stringify([job.id, job.message, problem, job.receipt, job.boundDraft, job.documents, identityBlocked]);
    if (lastRender === renderKey && panel?.isConnected) return;
    lastRender = renderKey;
    if (!panel?.isConnected) {
      panel = document.createElement('details');
      panel.open = true;
      panel.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;max-width:min(350px,90vw);max-height:45vh;overflow:auto;background:white;color:#14233c;border:1px solid #ccd8eb;border-radius:10px;padding:12px;box-shadow:0 4px 16px #0003;font:13px/1.4 system-ui';
      document.body.append(panel);
    }
    const title = line('summary', 'LicitIA · ' + job.processNumber);
    title.style.cssText = 'font-weight:700;cursor:pointer';
    const info = line('p', problem || job.message);
    info.setAttribute('role', 'status');
    const display = [title, info];
    if (job.receipt) {
      display.push(line('p', 'Radicado ' + job.receipt.radicadoCode));
    } else {
      const copyName = line('button', 'Copiar nombre del borrador');
      copyName.type = 'button';
      copyName.addEventListener('click', () => {
        navigator.clipboard.writeText(job.draftName).then(() => { copyName.textContent = 'Nombre copiado'; }).catch(() => {});
      });
      const items = line('ul', '');
      for (const doc of job.documents) {
        const expired = flow.isExpired(doc);
        const labels = { verified: 'Guardado', attached: 'Anexado · por guardar', selected: 'Cargando', failed: 'Falló la carga', review: 'Requiere revisión' };
        const state = expired ? 'Vencido' : labels[doc.status] ?? 'Por anexar';
        const item = line('li', doc.name + ' · ' + state);
        if (doc.detail) item.append(line('p', doc.detail));
        if (!identityBlocked && !expired && job.boundDraft && doc.status !== 'verified') {
          const download = line('button', 'Descargar');
          download.type = 'button';
          download.addEventListener('click', async () => {
            try {
              if (identity() || (!processMatches() && (!job.boundDraft?.reference || job.boundDraft.reference !== pageOfferReference()))) return;
              const { data } = await request('SECOP_OFFER_FILE', { fileId: doc.id, manual: true });
              if (!data) throw new Error('El archivo sigue pendiente en LicitIA.');
              const anchor = document.createElement('a');
              anchor.href = data;
              anchor.download = doc.name;
              anchor.click();
            } catch (error) {
              info.textContent = error.message;
            }
          });
          item.append(' ', download);
        }
        items.append(item);
      }
      display.push(copyName, items);
    }
    panel.replaceChildren(...display);
  }

  async function check() {
    if (working) { again = true; return; }
    working = true;
    try {
      let current = await request(secondaryUpload ? 'SECOP_OFFER_UPLOAD_POPUP' : 'SECOP_OFFER_READY');
      if (!current.job && !secondaryUpload && uploaderPanel(document, true)) {
        current = await request('SECOP_OFFER_UPLOAD_POPUP');
        secondaryUpload = Boolean(current.job);
      }
      if (!current.job) { job = undefined; panel?.remove(); panel = undefined; return; }
      if (!observer) {
        observer = new MutationObserver(changes => {
          if (changes.some(change => !panel?.contains(change.target))) schedule();
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'href', 'aria-hidden', 'hidden'] });
        window.addEventListener('popstate', schedule);
        document.addEventListener('change', schedule);
      }
      await inspect();
      if (job.phase === 'submitted') {
        observer?.disconnect();
        observer = undefined;
        window.removeEventListener('popstate', schedule);
        document.removeEventListener('change', schedule);
      }
    } catch (error) {
      if (job && !secondaryUpload) render(error.message || 'Retoma la preparación desde LicitIA.');
    } finally {
      working = false;
      if (again) { again = false; schedule(); }
      clearTimeout(watchdog);
      if (job?.phase !== 'submitted' && (job?.upload || job?.draftSave?.stage === 'saving')) watchdog = setTimeout(check, 900);
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(check, 150);
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message.action !== 'OFFER_CHECK') return false;
    schedule();
    respond({ status: 'ok' });
    return false;
  });
  void check();
})();
