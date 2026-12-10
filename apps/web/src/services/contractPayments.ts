import { getVaultDocumentStatus, hasVaultFile } from './companyVaultService.ts';
import type { VaultDocument } from './companyVaultService.ts';
import type { ReadinessStatus } from './documentReadiness.ts';

export interface ContractDetails {
  reference: string;
  title: string;
  entity: string;
  secopUrl: string;
  paymentTerms: string;
}

export interface ContractRecord extends ContractDetails {
  id: string;
  applicationId?: string;
  payments: ContractPayment[];
}

export interface PaymentDetails {
  concept: string;
  amount: number;
}

export interface PaymentSupport {
  id: string;
  label: string;
  documentId?: string;
  document?: Omit<VaultDocument, 'fileDataUrl'>;
  notApplicable?: boolean;
}

export interface ContractPayment extends PaymentDetails {
  id: string;
  supports: PaymentSupport[];
  events: PaymentEvent[];
}

export type PaymentEvent =
  | { type: 'filed' | 'resubmitted'; date: string; filingNumber: string; invoiceNumber: string }
  | { type: 'returned'; date: string; note: string }
  | { type: 'accepted'; date: string }
  | { type: 'paid'; date: string; note: string };

export type PaymentStatus = 'draft' | PaymentEvent['type'];

export const paymentStatusLabels: Record<PaymentStatus, string> = {
  draft: 'En preparación', filed: 'Radicada', returned: 'Devuelta',
  resubmitted: 'Radicada de nuevo', accepted: 'Aceptada', paid: 'Pagada',
};

export const nextPaymentEvents: Record<PaymentStatus, PaymentEvent['type'][]> = {
  draft: ['filed'], filed: ['accepted', 'returned'], returned: ['resubmitted'],
  resubmitted: ['accepted', 'returned'], accepted: ['paid'], paid: [],
};

export function getPaymentStatus(payment: ContractPayment): PaymentStatus {
  return payment.events[payment.events.length - 1]?.type ?? 'draft';
}

export function createPayment(details: PaymentDetails): ContractPayment {
  return {
    ...details,
    id: crypto.randomUUID(),
    supports: [
      { id: 'invoice', label: 'Factura' },
      { id: 'receipt', label: 'Recibido a satisfacción o informe del supervisor' },
      { id: 'social_security', label: 'Seguridad social y parafiscales' },
    ],
    events: [],
  };
}

export function getPaymentSupportStatus(support: PaymentSupport, doc?: VaultDocument): ReadinessStatus {
  if (support.notApplicable) return 'not_applicable';
  const source = support.document ?? (doc && hasVaultFile(doc) ? doc : undefined);
  if (!source) return 'missing';
  const status = getVaultDocumentStatus(source);
  if (status === 'expired') return 'expired';
  return status === 'expiring_soon' ? 'expiring' : 'ready';
}

const bogotaDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function getPaymentToday(): string {
  return bogotaDate.format(new Date());
}

export function recordPaymentEvent(payment: ContractPayment, event: PaymentEvent, today = getPaymentToday()): ContractPayment {
  if (!nextPaymentEvents[getPaymentStatus(payment)].includes(event.type)) {
    throw new Error('El estado del cobro cambió. Revisa el historial e inténtalo de nuevo.');
  }
  const minimum = payment.events[payment.events.length - 1]?.date;
  const time = Date.parse(event.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(event.date) || !Number.isFinite(time)
    || new Date(time).toISOString().slice(0, 10) !== event.date
    || event.date > today || (minimum && event.date < minimum)) {
    throw new Error('Ingresa una fecha válida que respete el orden de los eventos y no sea futura.');
  }
  if ((event.type === 'filed' || event.type === 'resubmitted') && (!event.filingNumber.trim() || !event.invoiceNumber.trim())) {
    throw new Error('Ingresa el número de factura y el radicado.');
  }
  return { ...payment, events: [...payment.events, event] };
}

export function getContractSecopUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password
      && /^(?:[a-z0-9-]+\.)*(?:secop|contratos)\.gov\.co$/i.test(url.hostname)) return url.href;
  } catch {
    return undefined;
  }
}

const localContractsPrefix = 'licitia_contracts_v1_';

export function normalizeCompanyNit(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function readLocalContractRecords(account: string, storage: Pick<Storage, 'length' | 'key' | 'getItem'>): { contract: ContractRecord; nit: string }[] {
  if (!account) return [];
  const local: { contract: ContractRecord; nit: string }[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(localContractsPrefix)) continue;
    let scope: unknown;
    try {
      scope = JSON.parse(decodeURIComponent(key.slice(localContractsPrefix.length)));
    } catch {
      continue;
    }
    if (!Array.isArray(scope) || scope[0] !== account.toLowerCase() || typeof scope[1] !== 'string') continue;
    const records: unknown = JSON.parse(storage.getItem(key) ?? '[]');
    if (!Array.isArray(records)) throw new Error('Hay fichas locales que el navegador no pudo leer.');
    local.push(...records.map(contract => ({ contract, nit: normalizeCompanyNit(scope[1]) })));
  }
  return local;
}

export function mergeLocalContracts(saved: ContractRecord[], local: ContractRecord[]): ContractRecord[] {
  const ids = new Set(saved.map(contract => contract.id));
  const missing = local.filter(contract => {
    if (ids.has(contract.id)) return false;
    ids.add(contract.id);
    return true;
  });
  return missing.length ? [...saved, ...missing] : saved;
}
