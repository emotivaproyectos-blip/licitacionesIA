import type { SecopPortalTracking } from './secopTracking';

export interface ExtensionStatus {
  installed: boolean;
  version?: string;
  protocol?: number;
  tracking?: boolean;
}

export interface TrackingScope {
  userEmail: string;
  providerNit: string;
  providerName: string;
  applicationId: string;
  radicadoCode: string;
  processNumber: string;
  secopId?: string;
  processUrl?: string;
  entityName: string;
}

export interface TrackingScan {
  status: 'scanning' | 'done' | 'partial';
  result?: SecopPortalTracking;
  reason?: string;
}

export interface OfferScope {
  userEmail: string;
  providerNit: string;
  tenderId: string;
}

export interface OfferDocument {
  id: string;
  requirement: string;
  name: string;
  size: number;
  expiresOn?: string;
  status: 'pending' | 'stored' | 'selected' | 'attached' | 'verified' | 'expired' | 'failed' | 'review';
  detail?: string;
}

export interface OfferDraft {
  id: string;
  phase: 'collecting' | 'opening' | 'preparing' | 'needs_review' | 'awaiting_confirmation' | 'submitted' | 'interrupted';
  message: string;
  draftName: string;
  documents: OfferDocument[];
  priceVerified: boolean;
  saveStatus?: 'saving' | 'saved' | 'failed';
  proposedBudget: number;
  receipt?: { radicadoCode: string; submittedAt: string; receiptUrl: string };
}

export interface OfferDetails extends OfferScope {
  providerName: string;
  processNumber: string;
  secopId?: string;
  sourcePlatform: string;
  processUrl?: string;
  proposedBudget: number;
}

export type OfferFile = Omit<OfferDocument, 'status' | 'size' | 'detail'> & { blob: Blob };

function send<T>(action: string, type: string, payload?: object, fields?: object, timeoutMs = 12000): Promise<T> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const origin = window.location.origin;
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== origin || event.data?.source !== 'LICITIA_EXTENSION'
          || event.data.requestId !== requestId || event.data.type !== type) return;
      finish();
      if (type === 'PONG') resolve(event.data as T);
      else if (event.data.result?.error) reject(new Error(event.data.result.error));
      else resolve(event.data.result as T);
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error('La extensión no respondió. Recarga LicitIA o retoma desde el asistente.'));
    }, timeoutMs);
    window.addEventListener('message', receive);
    window.postMessage({ source: 'LICITIA_WEB', requestId, action, payload, ...fields }, origin);
  });
}

export async function checkExtensionAvailability(): Promise<ExtensionStatus> {
  try {
    const status = await send<ExtensionStatus>('PING', 'PONG', undefined, undefined, 750);
    return { installed: true, version: status.version, protocol: status.protocol, tracking: status.tracking };
  } catch {
    const version = document.documentElement.getAttribute('data-licitia-extension-version');
    return version ? { installed: true, version } : { installed: false };
  }
}

export async function readApplicationUpdates(action: 'START' | 'GET' | 'OPEN', scope: TrackingScope): Promise<TrackingScan | null> {
  const response = await send<{ tracking?: TrackingScan }>('TRACK_' + action, 'TRACK_REPLY', scope, undefined, 4500);
  return response.tracking ?? null;
}

function command(action: 'GET' | 'START' | 'FILE' | 'OPEN', scope: OfferScope & { documents?: Omit<OfferDocument, 'status'>[] }, fields?: object, timeoutMs?: number) {
  return send<{ job?: OfferDraft | null }>('OFFER_' + action, 'OFFER_REPLY', scope, fields, timeoutMs);
}

export async function getOfferDraft(scope: OfferScope): Promise<OfferDraft | null> {
  return (await command('GET', scope)).job ?? null;
}

export async function reopenOfferDraft(scope: OfferScope, jobId: string, { focus = true, retry = false } = {}): Promise<OfferDraft | null> {
  return (await command('OPEN', scope, { jobId, focus, retry })).job ?? null;
}

function fileToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('No se pudo leer uno de los anexos.'));
    reader.readAsDataURL(blob);
  });
}

export async function prepareOfferDraft(
  details: OfferDetails, files: OfferFile[], onProgress: (job: OfferDraft) => void,
): Promise<OfferDraft> {
  const documents = files.map(({ blob, ...doc }) => ({ ...doc, size: blob.size }));
  const result = await command('START', { ...details, documents });
  let job = result.job;
  if (!job) throw new Error('La extensión no pudo iniciar el borrador.');
  onProgress(job);
  if (job.phase === 'collecting') {
    for (const doc of job.documents.filter(item => item.status === 'pending')) {
      const source = files.find(file => file.id === doc.id && file.name === doc.name && file.blob.size === doc.size);
      if (!source) throw new Error('Vuelve a adjuntar ' + doc.name + ' para completar la preparación guardada.');
      const data = await fileToBase64(source.blob);
      const progress = await command('FILE', details, { jobId: job.id, fileId: doc.id, data }, 30000);
      if (progress.job) {
        job = progress.job;
        onProgress(job);
      }
    }
  }
  const open = await reopenOfferDraft(details, job.id, { focus: false });
  if (!open) throw new Error('No se pudo abrir el borrador de SECOP II.');
  onProgress(open);
  return open;
}
