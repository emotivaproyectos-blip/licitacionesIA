/* Clasifica publicaciones y mensajes a partir de los campos visibles en SECOP II. */
(function () {
  const { normalize, offerReference } = LicitiaOfferFlow;
  const name = value => normalize(value).replace(/[.,]/g, '').replace(/\s+/g, ' ');

  function providerMatches(scope, { email = [], nit = [], company = [] }) {
    const matchesNit = value => {
      const clean = input => normalize(input).replace(/^nit\s*[:#]?\s*/, '').replace(/[.\s]/g, '');
      const a = clean(value);
      const b = clean(scope.providerNit);
      const base = input => input.match(/^(\d{9})-\d$/)?.[1];
      return Boolean(a && b) && (a.replace('-', '') === b.replace('-', '') || base(a) === b || base(b) === a);
    };
    if (nit.length) return nit.every(matchesNit);
    if (company.length) return Boolean(name(scope.providerName)) && company.every(value => name(value) === name(scope.providerName));
    return email.some(value => normalize(value) === normalize(scope.userEmail));
  }

  function classifyNotice(row, entityName) {
    const title = String(row.title ?? '').trim();
    if (!title) return null;
    const subject = normalize(title).replace(/_/g, ' ').replace(/^\d+[.\-)]\s*/, '');
    const kind = normalize(row.kind);
    const status = normalize(row.status);
    const isRequest = /^(?:(?:solicitud|requerimiento) de )?subsanaci[oó]n(?:\b|_)/;
    const related = /^(?:respuesta|observacion(?:es)?|comentario|aclaracion) (?:a|al|sobre|del)\b/;
    const fromEntity = Boolean(name(entityName)) && name(row.sender) === name(entityName);
    const inbound = row.channel === 'private' && fromEntity && !/^(?:enviad[oa]|borrador|saliente)/.test(status);
    let type;
    if (related.test(subject)) return null;
    if (inbound && (isRequest.test(subject) || isRequest.test(kind))) type = 'SUBSANACION';
    if (row.channel === 'public' || inbound || row.channel === 'notification') {
      if (/^(?:(?:publicaci[oó]n|notificaci[oó]n) (?:del?|de la) )?informe (?:preliminar |final |definitivo )?(?:de )?(?:evaluaci[oó]n|selecci[oó]n)\b/.test(subject)
          || /^(?:informe de (?:evaluacion|seleccion))\b/.test(kind)) type = 'INFORME';
      if (/^(?:(?:resolucion|acto(?: administrativo)?|aviso|notificacion|informe|publicacion) (?:de la |de ))?adjudicacion\b/.test(subject)
          || /^(?:resolucion de )?adjudicacion$/.test(kind)) type = 'ADJUDICACION';
    }
    if (!type) return null;
    return {
      type, title, date: row.date, url: row.url,
      ...(type === 'SUBSANACION' && { deadline: row.deadline, answered: /^(?:respondido|respondida|subsanado|subsanada)$/.test(status) }),
    };
  }

  function offerOutcome(reference, state, expected) {
    if (!expected || offerReference(reference) !== expected) return undefined;
    if (normalize(state) === 'adjudicada') return 'ADJUDICADA';
    if (normalize(state) === 'no adjudicada') return 'NO_ADJUDICADA';
  }

  globalThis.LicitiaTrackingFlow = { providerMatches, classifyNotice, offerOutcome };
})();
