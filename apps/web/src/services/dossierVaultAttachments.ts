import { isUsableVaultAttachment, matchVaultDocsToRequirements, type VaultDocument } from './companyVaultService.ts';
import { needsConfirmedOfferPrice, type AttachedFileInfo, type RequiredDossierDoc } from './dossierGenerator.ts';

export function linkVaultRequirements(
  requirements: RequiredDossierDoc[],
  documents: VaultDocument[],
  previous: Record<string, AttachedFileInfo>,
): Record<string, AttachedFileInfo> {
  let next = previous;
  for (const requirement of requirements) {
    if (requirement.source !== 'user_attached' || requirement.preliminary_status === 'no aplica'
      || needsConfirmedOfferPrice(requirement.id, requirement)) continue;
    const existing = previous[requirement.id];
    if (existing && isUsableVaultAttachment(existing, documents)) continue;

    const matches = Object.values(matchVaultDocsToRequirements(
      [requirement.title, requirement.filename, requirement.id], documents,
    ).matched);
    const chosen = matches.find(doc => doc.status === 'valid') ?? matches[0];
    if (!chosen) continue;
    if (next === previous) next = { ...previous };
    next[requirement.id] = {
      name: chosen.filename,
      size: chosen.sizeBytes,
      fileDataUrl: chosen.fileDataUrl,
      uploadedAt: 'Vinculado desde Bóveda',
      isFromVault: true,
      vaultDocumentId: chosen.id,
    };
  }
  return next;
}
