import type { CitedRequirement } from './tenderDiagnosis';

export interface DiagnosisSource {
  name: string;
  url: string;
  version: string;
}

export interface DiagnosedRequirement extends CitedRequirement {
  source: DiagnosisSource;
}

export interface DiagnosisConfirmation {
  processKey: string;
  sourceVersion: string;
  requirement: CitedRequirement;
  documentId: string;
}

export async function diagnosisSourceVersions(files: File[]): Promise<string[]> {
  const digests = await Promise.all(files.map(async file => {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }));
  const documentSet = [...new Set(digests)].sort();
  return digests.map(digest => JSON.stringify([digest, documentSet]));
}

export function diagnosisCitationKey(sourceVersion: string, row: CitedRequirement): string {
  return JSON.stringify([sourceVersion, row.page, row.numeral, row.quote?.normalize().replace(/\s+/g, ' ').trim()]);
}

export function restoreDiagnosisRequirements(
  rows: DiagnosedRequirement[], sources: DiagnosisSource[], confirmations: DiagnosisConfirmation[],
): DiagnosedRequirement[] {
  const known = new Set(rows.map(row => diagnosisCitationKey(row.source.version, row)));
  const restored: DiagnosedRequirement[] = [];
  for (const confirmation of confirmations) {
    const source = sources.find(item => item.version === confirmation.sourceVersion);
    if (!source) continue;
    const key = diagnosisCitationKey(source.version, confirmation.requirement);
    if (known.has(key)) continue;
    known.add(key);
    restored.push({ ...confirmation.requirement, source });
  }
  return restored.length ? [...rows, ...restored].sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source)
    || (a.page ?? Infinity) - (b.page ?? Infinity)) : rows;
}
