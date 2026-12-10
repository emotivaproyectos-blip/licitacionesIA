/* Consulta secciones visibles del expediente y del proveedor. */
(function () {
  const { normalize, matchesProcess, secopUrl } = LicitiaOfferFlow;
  const { providerMatches, classifyNotice, offerOutcome } = LicitiaTrackingFlow;
  const headingSelector = 'h1, h2, h3, h4, h5, [role="heading"], legend, caption, .panel-title, [role="tab"]';
  const headings = /^(?:informacion de la seleccion|informes? (?:de evaluacion|de seleccion)|actos? de adjudicacion|observaciones y mensajes|notificaciones|mensajes(?: recibidos)?|mis ofertas)$/;
  const visible = element => element.getClientRects().length > 0 && !element.closest('[hidden], [aria-hidden="true"]');
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const value = element => (element?.innerText ?? element?.textContent ?? '').trim();
  const label = element => normalize(value(element)).replace(/\s*[:»>]\s*$/, '');
  let generation = 0;

  function sectionOf(element) {
    const panel = element.closest('section, fieldset, [role="region"], [role="tabpanel"], .panel, .portlet, .widget');
    const relevant = candidates => candidates.filter(heading => heading === element || heading.contains(element)
      || (heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING))
      .map(label).filter(heading => headings.test(heading)).at(-1);
    return (panel && relevant(all(panel, headingSelector))) || relevant(all(document, headingSelector)) || '';
  }

  function verifiedProvider(scope) {
    const profiles = all(document, '#ctl00_lblUser, #ctl00_lblUserName, .user-profile, #user-details, .header-user-name, .top-nav-user, [data-current-user]');
    const providers = all(document, '[data-current-provider], header [data-supplier-nit], #ctl00_lblCompany, [id$="_lblCompanyName"], [id$="_lblOrganizationName"], .current-provider');
    const nit = providers.flatMap(node => {
      const parsed = node.getAttribute('data-supplier-nit') || value(node).match(/\bNIT\s*[:#]?\s*([\d.-]+)/i)?.[1];
      return parsed ? [parsed] : [];
    });
    const company = providers.map(node => node.getAttribute('data-current-provider') || value(node).replace(/^(?:proveedor|empresa|organización)\s*:\s*/i, ''))
      .filter(entry => entry && !/^nit\b/i.test(entry));
    const email = profiles.flatMap(node => (node.getAttribute('data-current-user') || value(node)).match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []);
    return providerMatches(scope, { nit, company, email });
  }

  function tableRows(table) {
    const header = [...table.rows].find(row => [...row.cells].some(cell => cell.tagName === 'TH'));
    if (!header) return null;
    const columns = [...header.cells].flatMap(cell => Array(cell.colSpan).fill(normalize(value(cell)).replace(/:$/, '')));
    const rows = [...table.rows].filter(row => row !== header && row.parentElement.tagName !== 'TFOOT'
      && row.cells.length === columns.length && visible(row));
    const empty = /(?:sin resultados|no (?:se encontraron|hay|existen) (?:registros|resultados|documentos|mensajes|notificaciones))/i.test(normalize(value(table)));
    const index = labels => columns.findIndex(column => labels.includes(column));
    return { rows, index, empty };
  }

  function linkFrom(element) {
    const link = element?.matches('a[href]') ? element : element?.querySelector('a[href]');
    const href = link?.getAttribute('href');
    if (!href || href.startsWith('#') || href === '#') return undefined;
    return secopUrl(href.startsWith('/') ? new URL(href, location.href).href : link.href)?.href;
  }

  const possiblePublicSection = section => /^(?:informacion de la seleccion|informes? |actos? de adjudicacion|observaciones y mensajes|notificaciones)/.test(section);
  const messageSection = section => /^mensajes(?: recibidos)?$/.test(section);

  function read(scope) {
    if (/\/GoogleReCaptcha(?:\/|$)/i.test(location.pathname)) {
      return { notices: [], requiresAttention: true, reason: 'SECOP II pide una validación de acceso. Abre el expediente, complétala en el portal y vuelve a LicitIA.' };
    }
    const logIn = /\/(?:STS|Login)(?:\/|$)/i.test(location.pathname) || all(document, 'input[type="password"]').length > 0;
    if (logIn) return { notices: [], requiresAttention: true, reason: 'Inicia sesión en SECOP II y vuelve al expediente de esta oferta.' };
    const processHeadings = all(document, headingSelector + ', [data-process-reference], [id*="lblProcess" i], [id*="lblOpportunity" i]')
      .map(element => element.getAttribute('data-process-reference') || value(element));
    if (!matchesProcess(scope, location.href, processHeadings)) {
      return { notices: [], reason: 'Abre el área de trabajo de este proceso desde su ficha oficial en SECOP II.' };
    }
    const provider = verifiedProvider(scope);
    const notices = [];
    const outcomes = new Set();
    let publicChecked = false;
    let privateChecked = false;
    for (const table of all(document, 'table')) {
      const section = sectionOf(table);
      if (!section) continue;
      const grid = tableRows(table);
      if (!grid) continue;
      const { rows, index } = grid;
      const title = index(['asunto', 'titulo', 'documento', 'nombre del documento', 'nombre del archivo', 'nombre', 'descripcion', 'notificacion', 'archivo']);
      const sender = index(['desde', 'de', 'remitente']);
      const status = index(['estado', 'estado de la oferta']);
      const kind = index(['tipo', 'tipo de mensaje', 'tipo de documento']);
      const date = index(['fecha', 'fecha de envio', 'fecha de publicacion', 'fecha de creacion']);
      const deadline = index(['fecha limite', 'fecha limite de respuesta', 'plazo de respuesta', 'fecha limite para subsanar']);
      const reference = index(['referencia', 'referencia de la oferta', 'id de la oferta', 'identificador de la oferta', 'numero de oferta', 'radicado']);
      const details = index(['detalle', 'detalles', 'acciones', 'ver']);
      if (section === 'mis ofertas' && provider && reference >= 0 && status >= 0) {
        for (const row of rows) {
          const outcome = offerOutcome(value(row.cells[reference]), value(row.cells[status]), scope.radicadoCode);
          if (outcome) outcomes.add(outcome);
        }
        continue;
      }
      const inbox = messageSection(section) && provider && sender >= 0;
      const published = possiblePublicSection(section);
      if (title < 0 || (!inbox && !published) || (!rows.length && !grid.empty)) continue;
      publicChecked ||= published;
      privateChecked ||= inbox;
      for (const row of rows) {
        const notice = classifyNotice({
          channel: inbox ? 'private' : section === 'notificaciones' ? 'notification' : 'public',
          title: value(row.cells[title]), sender: value(row.cells[sender]), status: value(row.cells[status]), kind: value(row.cells[kind]),
          date: value(row.cells[date]) || undefined, deadline: value(row.cells[deadline]) || undefined,
          url: linkFrom(row.cells[title]) || linkFrom(row.cells[details]) || location.href,
        }, scope.entityName);
        if (notice) notices.push(notice);
      }
    }
    for (const link of all(document, 'a[href]')) {
      const section = sectionOf(link);
      if (!possiblePublicSection(section)) continue;
      const url = linkFrom(link);
      const title = value(link);
      if (!url || notices.some(notice => notice.url === url && normalize(notice.title) === normalize(title))) continue;
      const notice = classifyNotice({ title, url, channel: 'public' });
      if (notice) {
        publicChecked = true;
        notices.push(notice);
      }
    }
    const outcome = outcomes.size === 1 ? [...outcomes][0] : undefined;
    const reason = !privateChecked
      ? provider ? 'Abre la sección Mensajes del proceso para que LicitIA consulte las solicitudes de la entidad.'
        : 'Abre el área de trabajo e inicia sesión con el proveedor de esta oferta para consultar subsanaciones.'
      : !publicChecked ? 'Abre Notificaciones o Información de la selección para consultar informes y adjudicaciones.' : undefined;
    return { notices, publicChecked, privateChecked, outcome, reason, provider, matched: true };
  }

  function readNavigation(result) {
    const links = all(document, 'a[href]');
    const workspace = /\/Public\/Tendering\/OpportunityDetail\//i.test(location.pathname)
      && links.find(link => /^(?:ir al |acceder al |ver )?area de trabajo(?: del proceso)?$/.test(label(link)) && linkFrom(link));
    if (workspace) return linkFrom(workspace);
    if (result.provider && !result.privateChecked) {
      const inbox = links.find(link => messageSection(sectionOf(link))
        && /^(?:ver mas|mas informacion|mensajes|mensajes recibidos)$/.test(label(link)) && linkFrom(link));
      if (inbox) return linkFrom(inbox);
    }
  }

  async function scan() {
    const run = ++generation;
    const { scope } = await chrome.runtime.sendMessage({ action: 'SECOP_TRACK_READY' }) ?? {};
    if (!scope || generation !== run) return;
    let previous;
    for (let attempt = 0; attempt < 9 && generation === run; attempt++) {
      const result = read(scope);
      const settled = result.requiresAttention || attempt === 8 || (result.publicChecked && result.privateChecked);
      const report = { ...result, settled };
      const signature = JSON.stringify(report);
      if (signature !== previous) {
        await chrome.runtime.sendMessage({ action: 'SECOP_TRACK_REPORT', jobId: scope.id, report });
        previous = signature;
      }
      if (generation !== run) return;
      const next = result.matched && readNavigation(result);
      if (next && next !== location.href) {
        location.assign(next);
        return;
      }
      if (settled) return;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message.action === 'TRACK_CHECK') void scan().catch(() => {});
  });
  void scan().catch(() => {});
})();
