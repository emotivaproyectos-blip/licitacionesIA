import {
  hasLocalVaultFile, isUsableVaultDocument, loadCompanyVault, readLocalVault, saveCompanyVault, setSyncedVault, type VaultDocument,
} from './companyVaultService';
import { diagnosisCitationKey, type DiagnosisConfirmation } from './diagnosisConfirmations';
import {
  applicationKey, readLocalApplications, saveApplicationsHistory, setSyncedApplications, type ApplicationRecord,
} from './submissionsService';
import { applyApplicationTracking } from './secopTracking';
import { supabase } from './supabase';

const table = 'licitia_company_workspaces';
export const vaultBucket = 'licitia-vault-supports';
export const workspaceChanged = 'licitia:company-workspace';

interface Workspace {
  documents: VaultDocument[];
  applications: ApplicationRecord[];
  removedDocuments: string[];
  removedApplications: string[];
  diagnosisConfirmations?: DiagnosisConfirmation[];
}

type WorkspaceRow = { revision: number; workspace: Workspace };
type Scope = { accountId: string; companyKey: string };
const empty: Workspace = { documents: [], applications: [], removedDocuments: [], removedApplications: [] };
const queues = new Map<string, Promise<unknown>>();

export function normalizeCompanyKey(nit: string): string {
  return nit.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function localWorkspaceCompanies(accountId: string): string[] {
  const prefixes = [`licitia_vault_v2:${accountId}:`, `licitia_applications_history_v2:${accountId}:`];
  const companies = new Set<string>();
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      const prefix = prefixes.find(value => key?.startsWith(value));
      if (!key || !prefix) continue;
      const company = key.slice(prefix.length);
      if (/^[A-Z0-9]{0,64}$/.test(company)) companies.add(company);
    }
  } catch {
    // La sesión puede seguir usando Supabase si el navegador bloquea el almacenamiento local.
  }
  return [...companies];
}

function scopeFor(nit: string, accountId?: string): Scope {
  if (!accountId) throw new Error('Inicia sesión en LicitIA para acceder a tus datos guardados.');
  return { accountId, companyKey: normalizeCompanyKey(nit) };
}

export function vaultFilePath(nit: string, accountId: string, documentId: string): string {
  const { companyKey } = scopeFor(nit, accountId);
  if (!/^vault_doc_[a-z0-9_]+$/i.test(documentId)) throw new Error('El soporte tiene un identificador inválido.');
  return `${accountId}/${companyKey || '_'}/${documentId}`;
}

function serialize<T>(scope: Scope, action: () => Promise<T>): Promise<T> {
  const key = `${scope.accountId}:${scope.companyKey}`;
  const task = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
  queues.set(key, task);
  const clear = () => { if (queues.get(key) === task) queues.delete(key); };
  void task.then(clear, clear);
  return task;
}

function scopedRows({ accountId, companyKey }: Scope) {
  return supabase.from(table).select('revision,workspace')
    .eq('user_id', accountId).eq('company_key', companyKey);
}

async function updateWorkspace(scope: Scope, edit: (current: Workspace) => Workspace): Promise<Workspace> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data: row, error } = await scopedRows(scope).maybeSingle<WorkspaceRow>();
    if (error) throw new Error('No se pudo consultar la bóveda y las postulaciones en Supabase.');
    const previous = row?.workspace ?? empty;
    const workspace = edit(previous);
    if (previous === workspace) return previous;
    const request = row
      ? supabase.from(table).update({ workspace, revision: row.revision + 1 })
        .eq('user_id', scope.accountId).eq('company_key', scope.companyKey).eq('revision', row.revision)
      : supabase.from(table).insert({ user_id: scope.accountId, company_key: scope.companyKey, workspace });
    const result = await request.select('revision,workspace').maybeSingle<WorkspaceRow>();
    if (result.data) return result.data.workspace;
    if (result.error && (row || result.error.code !== '23505')) {
      throw new Error('No se pudo guardar el cambio en Supabase. Intenta nuevamente.');
    }
  }
  throw new Error('Otro equipo actualizó el espacio de trabajo. Intenta nuevamente.');
}

function mergeApplications(current: Workspace, local: ApplicationRecord[]): Workspace {
  const removed = new Set(current.removedApplications);
  const known = new Map(current.applications.map(record => [applicationKey(record), record]));
  let changed = false;
  for (const record of local) {
    const key = applicationKey(record);
    if (removed.has(key)) continue;
    const saved = known.get(key);
    if (!saved) {
      known.set(key, record);
      changed = true;
    } else if (record.tracking && record.lastSyncedAt > (saved.lastSyncedAt ?? '')) {
      known.set(key, applyApplicationTracking(saved, record.tracking, record.lastSyncedAt));
      changed = true;
    }
  }
  if (!changed) return current;
  return { ...current, applications: [...known.values()]
    .sort((a, b) => (b.submittedAt ?? '').localeCompare(a.submittedAt ?? '') || b.id.localeCompare(a.id)) };
}

function publish(scope: Scope, workspace: Workspace) {
  const { accountId, companyKey } = scope;
  const localVault = readLocalVault(companyKey, accountId);
  const represented = new Set([...workspace.removedDocuments, ...workspace.documents.map(doc => doc.id)]);
  const pending = localVault.filter(doc => !represented.has(doc.id));
  const documents = workspace.documents.map(doc => {
    const local = !doc.cloudFile && localVault.find(item => item.id === doc.id && hasLocalVaultFile(item));
    return local ? { ...doc, fileDataUrl: local.fileDataUrl } : doc;
  });
  setSyncedVault(companyKey, accountId, [...pending, ...documents]);
  setSyncedApplications(companyKey, accountId, mergeApplications(workspace, readLocalApplications(companyKey, accountId)).applications);
  window.dispatchEvent(new CustomEvent(workspaceChanged, { detail: scope }));
}

async function storeVaultFile(scope: Scope, document: VaultDocument): Promise<VaultDocument> {
  const { fileDataUrl, cloudFile, ...metadata } = document;
  if (!fileDataUrl || !hasLocalVaultFile(document)) return metadata;
  const storage = supabase.storage.from(vaultBucket);
  const path = vaultFilePath(scope.companyKey, scope.accountId, document.id);
  const body = await (await fetch(fileDataUrl)).blob();
  const { error } = await storage.upload(path, body, { contentType: 'application/octet-stream' });
  // Una carga que ya terminó puede reaparecer al retomar una importación interrumpida.
  if (error && !(await storage.exists(path)).data) throw new Error('No se pudo cargar el soporte en Supabase.');
  return { ...metadata, cloudFile: true };
}

export async function refreshCompanyWorkspace(nit: string, accountId: string): Promise<void> {
  const scope = scopeFor(nit, accountId);
  await serialize(scope, async () => {
    const history = readLocalApplications(nit, accountId);
    let workspace = await updateWorkspace(scope, current => mergeApplications(current, history));
    publish(scope, workspace);

    const removed = new Set(workspace.removedDocuments);
    const existing = new Map(workspace.documents.map(doc => [doc.id, doc]));
    const migrated: VaultDocument[] = [];
    let failed = false;
    for (const doc of readLocalVault(nit, accountId)) {
      const saved = existing.get(doc.id);
      if (removed.has(doc.id) || (saved && (saved.cloudFile || !hasLocalVaultFile(doc)))) continue;
      try {
        migrated.push(await storeVaultFile(scope, doc));
      } catch {
        failed = true;
      }
    }
    if (migrated.length) {
      workspace = await updateWorkspace(scope, current => {
        const known = new Map(current.documents.map(doc => [doc.id, doc]));
        const deleted = new Set(current.removedDocuments);
        for (const doc of migrated) {
          if (deleted.has(doc.id)) continue;
          const saved = known.get(doc.id);
          if (!saved) known.set(doc.id, doc);
          else if (!saved.cloudFile && doc.cloudFile) known.set(doc.id, { ...saved, cloudFile: true });
        }
        return { ...current, documents: [...known.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)) };
      });
      publish(scope, workspace);
    }
    if (failed) throw new Error('Algunos archivos siguen en este navegador. Reintenta la sincronización para importarlos.');
  });
}

export async function addCloudVaultDocument(nit: string, accountId: string | undefined, document: VaultDocument) {
  const scope = scopeFor(nit, accountId);
  return serialize(scope, async () => {
    const saved = await storeVaultFile(scope, document);
    const workspace = await updateWorkspace(scope, current => (
      current.documents.some(doc => doc.id === saved.id) || current.removedDocuments.includes(saved.id)
        ? current : { ...current, documents: [saved, ...current.documents] }
    ));
    publish(scope, workspace);
    return loadCompanyVault(nit, scope.accountId);
  });
}

export async function loadDiagnosisConfirmations(nit: string, accountId: string, processKey: string) {
  const scope = scopeFor(nit, accountId);
  return serialize(scope, async () => {
    const { data, error } = await scopedRows(scope).maybeSingle<WorkspaceRow>();
    if (error) throw new Error('No pudimos recuperar las vinculaciones guardadas.');
    return (data?.workspace.diagnosisConfirmations ?? []).filter(item => item.processKey === processKey);
  });
}

export async function saveDiagnosisConfirmation(nit: string, accountId: string, confirmation: DiagnosisConfirmation, remove = false) {
  const scope = scopeFor(nit, accountId);
  const { processKey, sourceVersion, requirement, documentId } = confirmation;
  const citation = diagnosisCitationKey(sourceVersion, requirement);
  return serialize(scope, async () => {
    const workspace = await updateWorkspace(scope, current => {
      if (!remove && !current.documents.some(doc => doc.id === documentId && isUsableVaultDocument(doc))) {
        throw new Error('El soporte debe estar disponible en la bóveda sincronizada antes de vincularlo.');
      }
      const confirmations = current.diagnosisConfirmations ?? [];
      const remaining = confirmations.filter(item => (
        item.processKey !== processKey
        || diagnosisCitationKey(item.sourceVersion, item.requirement) !== citation
        || (remove && item.documentId !== documentId)
      ));
      if (remove && remaining.length === confirmations.length) return current;
      return { ...current, diagnosisConfirmations: remove ? remaining : [...remaining, confirmation] };
    });
    return (workspace.diagnosisConfirmations ?? []).filter(item => item.processKey === processKey);
  });
}

export async function removeCloudVaultDocuments(nit: string, accountId?: string, documentId?: string) {
  const scope = scopeFor(nit, accountId);
  return serialize(scope, async () => {
    const local = readLocalVault(nit, scope.accountId);
    const shouldRemove = (doc: VaultDocument) => !documentId || doc.id === documentId;
    const workspace = await updateWorkspace(scope, current => ({
      ...current,
      documents: current.documents.filter(doc => !shouldRemove(doc)),
      diagnosisConfirmations: current.diagnosisConfirmations?.filter(item => documentId && item.documentId !== documentId),
      removedDocuments: [...new Set([...current.removedDocuments, ...[...local, ...current.documents]
        .filter(shouldRemove).map(doc => doc.id), ...(documentId ? [documentId] : [])])],
    }));
    const removed = new Set(workspace.removedDocuments);
    saveCompanyVault(nit, readLocalVault(nit, scope.accountId).filter(doc => !removed.has(doc.id)), scope.accountId);
    publish(scope, workspace);
    // Incluye cargas que terminaron antes de registrar sus metadatos.
    const ids = documentId ? [documentId] : workspace.removedDocuments;
    const storage = supabase.storage.from(vaultBucket);
    for (let offset = 0; offset < ids.length; offset += 100) {
      const { error } = await storage.remove(ids.slice(offset, offset + 100)
        .map(id => vaultFilePath(nit, scope.accountId, id)));
      if (error) throw new Error('La bóveda se actualizó, pero quedó pendiente eliminar archivos de Supabase.');
    }
    return loadCompanyVault(nit, scope.accountId);
  });
}

export async function updateCloudApplications(nit: string, accountId: string | undefined,
  edit: (current: ApplicationRecord[]) => ApplicationRecord[],
) {
  const scope = scopeFor(nit, accountId);
  return serialize(scope, async () => {
    const local = readLocalApplications(nit, scope.accountId);
    const rows = await updateWorkspace(scope, current => {
      const merged = mergeApplications(current, local);
      return { ...merged, applications: edit(merged.applications) };
    });
    publish(scope, rows);
    return rows.applications;
  });
}

export async function removeCloudApplications(nit: string, accountId?: string, applicationId?: string) {
  const scope = scopeFor(nit, accountId);
  return serialize(scope, async () => {
    const local = readLocalApplications(nit, scope.accountId);
    const rows = await updateWorkspace(scope, current => {
      const merged = mergeApplications(current, local);
      const removed = [...local, ...merged.applications].filter(record => !applicationId || record.id === applicationId);
      const keys = new Set([...merged.removedApplications, ...removed.map(applicationKey)]);
      return { ...merged, applications: merged.applications.filter(record => !keys.has(applicationKey(record))),
        removedApplications: [...keys] };
    });
    const deleted = new Set(rows.removedApplications);
    saveApplicationsHistory(readLocalApplications(nit, accountId).filter(record => !deleted.has(applicationKey(record))), nit, accountId);
    publish(scope, rows);
    return rows.applications;
  });
}
