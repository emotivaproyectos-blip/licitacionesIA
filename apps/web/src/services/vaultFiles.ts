import { hasLocalVaultFile, isVaultAttachment, type VaultDocument } from './companyVaultService.ts';

export async function readVaultFile(document: VaultDocument, companyNit: string, accountId?: string): Promise<Blob> {
  if (document.fileDataUrl && hasLocalVaultFile(document)) return (await fetch(document.fileDataUrl)).blob();
  if (!document.cloudFile || !accountId) throw new Error('Este soporte no tiene un archivo disponible.');
  const [{ supabase }, { vaultBucket, vaultFilePath }] = await Promise.all([
    import('./supabase'), import('./companyWorkspace'),
  ]);
  const { data, error } = await supabase.storage.from(vaultBucket)
    .download(vaultFilePath(companyNit, accountId, document.id));
  if (error || !data) throw new Error('No se pudo descargar el soporte de Supabase.');
  return data.slice(0, data.size, document.fileType || 'application/octet-stream');
}

export async function readAttachment(
  attachment: { file?: File | Blob; fileDataUrl?: string; vaultDocumentId?: string; isFromVault?: boolean; uploadedAt?: string; name: string },
  documents: VaultDocument[], companyNit: string, accountId?: string,
): Promise<Blob | null> {
  if (isVaultAttachment(attachment)) {
    const source = documents.find(doc => attachment.vaultDocumentId
      ? doc.id === attachment.vaultDocumentId
      : Boolean(attachment.fileDataUrl && doc.fileDataUrl === attachment.fileDataUrl && doc.filename === attachment.name));
    return source ? readVaultFile(source, companyNit, accountId) : null;
  }
  return attachment.file || (attachment.fileDataUrl ? (await fetch(attachment.fileDataUrl)).blob() : null);
}
