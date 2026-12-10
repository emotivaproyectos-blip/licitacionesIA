(function () {
  const secopOrigin = 'https://community.secop.gov.co';
  const colombiaDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });

  function normalize(value) {
    return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function secopUrl(value) {
    try {
      const url = new URL(value, secopOrigin);
      return url.origin === secopOrigin && !url.username && !url.password ? url : null;
    } catch {
      return null;
    }
  }

  function containsReference(value, reference) {
    const escaped = normalize(reference).replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
    return Boolean(escaped) && new RegExp('(^|[^a-z0-9._-])' + escaped + '(?=$|[^a-z0-9._-])').test(normalize(value));
  }

  function processIds(value) {
    return [...String(value ?? '').matchAll(/\bCO1\.(?:NTC|REQ|BDOS|OPDOS)\.\d+\b/gi)].map(match => match[0].toUpperCase());
  }

  function offerReference(value) {
    const ids = new Set([...String(value ?? '').replace(/%2e/gi, '.').matchAll(/\bCO1\.OFR\.\d+\b/gi)]
      .map(match => match[0].toUpperCase()));
    return ids.size === 1 ? [...ids][0] : '';
  }

  function resolveProcessUrl(value, secopId) {
    const candidate = typeof value === 'string' && value.startsWith('https://') ? secopUrl(value) : null;
    if (candidate && !/\/(?:STS|Login|ErrorPage)\//i.test(candidate.pathname)
      && (processIds(candidate.href).length || !/\/ContractNoticeManagement\/Index\/?$/i.test(candidate.pathname))) return candidate.href;
    if (/^CO1\.NTC\.\d+$/i.test(secopId ?? '')) {
      return secopOrigin + '/Public/Tendering/OpportunityDetail/Index?noticeUID=' + encodeURIComponent(secopId);
    }
    return secopOrigin + '/Public/Tendering/ContractNoticeManagement/Index';
  }

  function matchesProcess(job, pageUrl, headings) {
    const expected = new Set([...processIds(job.secopId), ...processIds(job.processUrl)]);
    const pageIds = processIds(pageUrl);
    const headingIds = headings.flatMap(processIds);
    // El SECOP puede exponer el UID del aviso público o el UID del expediente en su área de trabajo.
    const conflicts = ids => ids.some(id => !expected.has(id) && [...expected].some(value => value.split('.')[1] === id.split('.')[1]));
    if (conflicts(pageIds) || conflicts(headingIds)) return false;
    if ([...pageIds, ...headingIds].some(id => expected.has(id))) return true;
    return headings.some(heading => containsReference(heading, job.processNumber));
  }

  function isExpired(document, now = new Date()) {
    return /^\d{4}-\d{2}-\d{2}$/.test(document.expiresOn ?? '') && document.expiresOn < colombiaDate.format(now);
  }

  function isSafeDraftAction(text) {
    return normalize(text) === 'crear oferta';
  }

  const attachmentActions = {
    documents: ['documentos'],
    open: ['anexar documentos', 'anexar documento'],
    new: ['anexar nuevo documento'],
    attach: ['anexar'],
    close: ['cerrar'],
    save: ['validar y actualizar', 'guardar', 'guardar borrador'],
  };

  function isAttachmentAction(kind, label) {
    return attachmentActions[kind]?.includes(normalize(label).replace(/^\d+[.)]?\s+/, '')) ?? false;
  }

  function attachmentNotice(message) {
    const value = normalize(message);
    if (/\b(?:error|rechazad[oa]|fall[oó]|no se pudo|no se ha podido|no se puede|no permitido|supera el|invalido|obligatori[oa]s?|pendiente de responder|sin responder|debe (?:adjuntar|anexar|diligenciar)|campos requeridos)\b/.test(value)) return 'failed';
    if (/^(?:la )?oferta (?:se ha |ha sido )?(?:guardad[ao]|actualizad[ao])(?: con exito| correctamente| satisfactoriamente)?[.!]?$/.test(value)
        || /^(?:los )?cambios (?:se han |han sido )?guardados(?: con exito| correctamente| satisfactoriamente)?[.!]?$/.test(value)) return 'saved';
    return '';
  }

  function receiptForDraft(rows, job) {
    if (!job.boundDraft) return null;
    const matches = rows.filter(row => normalize(row.status) === 'presentada'
      && (job.boundDraft.reference
        ? row.reference === job.boundDraft.reference
        : normalize(row.name) === normalize(job.draftName)));
    if (matches.length !== 1 || !matches[0].reference) return null;
    const row = matches[0];
    return { radicadoCode: row.reference, submittedAt: row.submittedAt || '', receiptUrl: row.url || '' };
  }

  function uniqueDocumentForSlot(labels, documents) {
    // Se acepta una coincidencia explícita por requisito. Nunca se asigna por posición.
    const names = new Set(labels.map(normalize).filter(Boolean));
    const matches = documents.filter(doc => names.has(normalize(doc.requirement)));
    return matches.length === 1 ? matches[0] : null;
  }

  globalThis.LicitiaOfferFlow = {
    secopOrigin, normalize, secopUrl, containsReference, offerReference, resolveProcessUrl,
    matchesProcess, isSafeDraftAction, receiptForDraft, uniqueDocumentForSlot, isExpired,
    isAttachmentAction, attachmentNotice,
  };
})();
