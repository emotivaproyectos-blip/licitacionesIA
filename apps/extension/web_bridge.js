/* Canal de la página de LicitIA al servicio de preparación. */
(function () {
  const version = chrome.runtime.getManifest().version;
  const origin = window.location.origin;
  if (!origin || origin === 'null') return;
  const post = message => window.postMessage({ source: 'LICITIA_EXTENSION', ...message }, origin);

  document.documentElement.setAttribute('data-licitia-extension-installed', 'true');
  document.documentElement.setAttribute('data-licitia-extension-version', version);

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== origin || event.data?.source !== 'LICITIA_WEB') return;
    const { action, requestId, payload, jobId, fileId, data, focus, retry } = event.data;
    if (typeof requestId !== 'string' || !requestId) return;
    if (action === 'PING') {
      post({ type: 'PONG', requestId, version, protocol: 3, tracking: true });
      return;
    }
    const tracking = /^TRACK_(?:GET|START|OPEN)$/.test(action ?? '');
    if (!tracking && !/^OFFER_(?:GET|START|FILE|OPEN)$/.test(action ?? '')) return;
    const type = tracking ? 'TRACK_REPLY' : 'OFFER_REPLY';
    try {
      chrome.runtime.sendMessage({ action, payload, jobId, fileId, data, focus, retry }).then(
        result => post({ type, requestId, result }),
        () => post({ type, requestId, result: { error: 'Recarga LicitIA para conectar con la extensión actualizada.' } }),
      );
    } catch {
      post({ type, requestId, result: { error: 'Recarga LicitIA para conectar con la extensión actualizada.' } });
    }
  });
})();
