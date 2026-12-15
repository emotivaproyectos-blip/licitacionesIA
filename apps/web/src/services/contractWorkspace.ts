import {
  hasVaultFile, loadCompanyVault, type VaultDocument,
} from './companyVaultService';
import {
  mergeLocalContracts, readLocalContractRecords, type ContractRecord,
} from './contractPayments';
import { supabase } from './supabase';
import { readVaultFile } from './vaultFiles';

const table = 'licitia_contract_workspaces';
const bucket = 'licitia-contract-supports';
const fields = 'contracts,revision';

interface WorkspaceRow {
  contracts: ContractRecord[];
  revision: number;
}

function workspaceError(error: { code?: string; message?: string }): Error {
  if (error.code === 'PGRST205' || error.code === '42P01') {
    return new Error('La base de datos de LicitIA todavía no tiene habilitado el módulo de contratos.');
  }
  if (error.code === 'PGRST301' || error.code === '42501') {
    return new Error('La sesión no tiene acceso a los contratos. Vuelve a iniciar sesión en LicitIA.');
  }
  return new Error('No se pudo conectar con Supabase para sincronizar los contratos. Intenta de nuevo.');
}

async function loadWorkspace(userId: string) {
  const { data, error } = await supabase.from(table).select(fields).eq('user_id', userId).maybeSingle<WorkspaceRow>();
  if (error) throw workspaceError(error);
  return data;
}

export async function updateContractWorkspace(userId: string, update: (current: ContractRecord[]) => ContractRecord[]): Promise<ContractRecord[]> {
  // Cada escritura compara la revisión que leyó para conservar los cambios de otros equipos.
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await loadWorkspace(userId);
    const current = row?.contracts ?? [];
    const contracts = update(current);
    if (contracts === current) return current;

    const result = row
      ? await supabase.from(table).update({ contracts, revision: row.revision + 1 })
        .eq('user_id', userId).eq('revision', row.revision).select(fields).maybeSingle<WorkspaceRow>()
      : await supabase.from(table).insert({ user_id: userId, contracts }).select(fields).maybeSingle<WorkspaceRow>();
    if (result.data) return result.data.contracts;
    if (result.error && (row || result.error.code !== '23505')) throw workspaceError(result.error);
  }
  throw new Error('Otro equipo está actualizando los contratos. Intenta guardar el cambio de nuevo.');
}

function supportPath(userId: string, documentId: string): string {
  if (!/^vault_doc_[a-z0-9_]+$/i.test(documentId)) throw new Error('El soporte tiene un identificador de bóveda inválido.');
  return userId + '/' + documentId;
}

export async function syncContractSupport(userId: string, document: VaultDocument, companyNit: string): Promise<Omit<VaultDocument, 'fileDataUrl'>> {
  if (!hasVaultFile(document)) throw new Error('El archivo de la bóveda ya no está disponible.');
  const { fileDataUrl, ...metadata } = document;
  const path = supportPath(userId, metadata.id);
  const body = await readVaultFile(document, companyNit, userId);
  const storage = supabase.storage.from(bucket);
  const { error } = await storage.upload(path, body, { contentType: 'application/octet-stream' });
  if (error && !(await storage.exists(path)).data) {
    throw new Error('No se pudo guardar el soporte en Supabase. El archivo original sigue en la bóveda.');
  }
  return metadata;
}

export async function downloadContractSupport(userId: string, documentId: string): Promise<Blob> {
  const { data, error } = await supabase.storage.from(bucket).download(supportPath(userId, documentId));
  if (error || !data) throw new Error('No se pudo descargar el soporte de Supabase.');
  return data;
}

async function importLocalContracts(
  userId: string, local: ReturnType<typeof readLocalContractRecords>, saved: ContractRecord[],
): Promise<ContractRecord[]> {
  const existingIds = new Set(saved.map(contract => contract.id));
  const pending = local.filter(item => !existingIds.has(item.contract.id));
  if (!pending.length) return saved;

  const vaults = new Map<string, VaultDocument[]>();
  for (const nit of new Set(pending.map(item => item.nit))) {
    vaults.set(nit, loadCompanyVault(nit, userId));
  }

  const synced = new Map<string, Omit<VaultDocument, 'fileDataUrl'>>();
  const contracts: ContractRecord[] = [];
  for (const { contract, nit } of pending) {
    const docs = vaults.get(nit) ?? [];
    const payments = [];
    for (const payment of contract.payments) {
      const supports = [];
      for (const support of payment.supports) {
        const doc = support.documentId && !support.notApplicable
          ? docs.find(candidate => candidate.id === support.documentId && hasVaultFile(candidate)) : undefined;
        if (doc && !synced.has(doc.id)) synced.set(doc.id, await syncContractSupport(userId, doc, nit));
        supports.push(doc ? { ...support, document: synced.get(doc.id) } : support);
      }
      payments.push({ ...payment, supports });
    }
    contracts.push({ ...contract, payments });
  }
  return updateContractWorkspace(userId, current => mergeLocalContracts(current, contracts));
}

export async function openContractWorkspace(): Promise<{ userId: string; records: ContractRecord[]; importError?: string }> {
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user || user.is_anonymous) {
    throw new Error('Inicia sesión con tu cuenta de Supabase en LicitIA para sincronizar tus contratos.');
  }
  const records = (await loadWorkspace(user.id))?.contracts ?? [];
  try {
    const local = readLocalContractRecords(user.email ?? '', localStorage);
    return { userId: user.id, records: await importLocalContracts(user.id, local, records) };
  } catch {
    return {
      userId: user.id,
      records,
      importError: 'Algunas fichas de este navegador están pendientes de importar. Siguen guardadas en este equipo.',
    };
  }
}
