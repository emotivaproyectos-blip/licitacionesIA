// Respeta la ventana de cuota del servidor y conserva el lote en curso.
export async function requestWithDiagnosisQuota<T extends Response | undefined>(
  request: () => Promise<T>, signal: AbortSignal, onQuotaProgress?: (seconds: number) => void,
): Promise<T> {
  for (let retries = 0; ; retries += 1) {
    signal.throwIfAborted();
    const response = await request();
    signal.throwIfAborted();
    if (response?.status !== 429 || retries >= 2) return response;

    const body = await response.clone().json().catch(() => null);
    const seconds = Number(response.headers.get('retry-after') ?? body?.detail?.retry_after_seconds);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 120) return response;

    const delay = Math.ceil(seconds) + 1;
    onQuotaProgress?.(delay);
    await waitForQuota(delay, signal);
    onQuotaProgress?.(0);
  }
}

function waitForQuota(seconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, seconds * 1000);
    signal.addEventListener('abort', abort, { once: true });
  });
}
