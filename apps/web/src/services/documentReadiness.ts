import { findBestVaultDocument, getVaultDocumentKind, getVaultDocumentStatus, VAULT_DOCUMENT_TYPES } from './companyVaultService.ts';
import type { VaultDocument, VaultDocumentKind } from './companyVaultService.ts';
import type { RupExemptModality } from './procurementModalities.ts';

export type ReadinessStatus = 'ready' | 'missing' | 'expiring' | 'expired' | 'not_applicable';

export interface ReadinessItem {
  id: VaultDocumentKind | 'secop';
  label: string;
  status: ReadinessStatus;
  detail?: string;
  documents?: VaultDocument[];
}

const issuerKinds = ['procuraduria', 'contraloria', 'policia'] as const;

export function getDocumentReadiness(documents: VaultDocument[], context: {
  rupExempt: RupExemptModality | null;
  naturalPerson?: boolean;
  secopAccount?: boolean;
  forSecopI?: boolean;
}): ReadinessItem[] {
  const find = (kind: VaultDocumentKind) => findBestVaultDocument(documents, doc => getVaultDocumentKind(doc) === kind);
  const statusOf = (doc?: VaultDocument): ReadinessStatus => {
    if (!doc) return 'missing';
    const status = getVaultDocumentStatus(doc);
    return status === 'valid' ? 'ready' : status === 'expiring_soon' ? 'expiring' : 'expired';
  };
  const documentItem = (id: VaultDocumentKind): ReadinessItem => {
    const doc = find(id);
    return { id, label: VAULT_DOCUMENT_TYPES[id].label, status: statusOf(doc), documents: doc ? [doc] : [] };
  };

  const individual = issuerKinds.map(id => ({ id, doc: find(id) }));
  const individualStatuses = individual.map(item => statusOf(item.doc));
  const individualStatus = (['expired', 'missing', 'expiring'] as const).find(status => individualStatuses.includes(status)) ?? 'ready';
  const bundle = find('antecedentes');
  const bundleStatus = statusOf(bundle);
  const useBundle = bundle && (bundleStatus === 'ready' || (bundleStatus === 'expiring' && individualStatus !== 'ready')
    || (bundleStatus === 'expired' && individualStatus === 'missing'));
  const backgrounds: ReadinessItem = {
    id: 'antecedentes', label: 'Antecedentes', status: useBundle ? bundleStatus : individualStatus,
    documents: useBundle ? [bundle] : individual.flatMap(item => item.doc ? [item.doc] : []),
    detail: useBundle ? 'Paquete de Procuraduría, Contraloría y Policía'
      : individual.map(({ id, doc }) => {
        const name = id === 'procuraduria' ? 'Procuraduría' : id === 'contraloria' ? 'Contraloría' : 'Policía';
        return name + (doc ? '' : ' pendiente');
      }).join(' · '),
  };

  return [
    documentItem('rut'),
    context.naturalPerson
      ? { id: 'camara', label: VAULT_DOCUMENT_TYPES.camara.label, status: 'not_applicable', detail: 'Persona natural. Presenta tu cédula cuando corresponda.' }
      : documentItem('camara'),
    context.rupExempt
      ? { id: 'rup', label: 'RUP', status: 'not_applicable', detail: context.rupExempt === 'minima_cuantia' ? 'Mínima cuantía' : 'Contratación directa' }
      : documentItem('rup'),
    documentItem('financieros'),
    backgrounds,
    documentItem('seguridad_social'),
    context.forSecopI
      ? { id: 'secop', label: 'Cuenta de proveedor en SECOP II', status: 'not_applicable', detail: 'Proceso en SECOP I' }
      : { id: 'secop', label: 'Cuenta de proveedor en SECOP II', status: context.secopAccount ? 'ready' : 'missing', detail: context.secopAccount ? 'Cuenta declarada por el proveedor' : 'Registra o confirma tu cuenta' },
  ];
}
