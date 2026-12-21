import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDiagnosisConfirmations, saveDiagnosisConfirmation } from '../services/companyWorkspace.ts';
import {
  diagnosisCitationKey, diagnosisSourceVersions, restoreDiagnosisRequirements, type DiagnosisConfirmation,
} from '../services/diagnosisConfirmations.ts';
import type { VaultDocument } from '../services/companyVaultService.ts';
import { supabase } from '../services/supabase.ts';

const document: VaultDocument = {
  id: 'vault_doc_consolidado', name: 'Experiencia consolidada', filename: 'soportes-prueba-sdde-019-2026-demo-01-y-02.pdf',
  category: 'experiencia', fileType: 'application/pdf', sizeBytes: 100, uploadedAt: '2026-12-21',
  status: 'valid', cloudFile: true, description: '', matchKeywords: [], legalBasis: '',
};
const processKey = JSON.stringify(['SECOP_II', 'CO1.NTC.11379184']);
const requirement = {
  title: 'Experiencia mínima habilitante',
  page: 27,
  numeral: 'c',
  quote: 'Los proponentes deberán demostrar su experiencia mediante certificaciones de contratos ejecutados.',
  full_line: true,
  verification_note: null,
};

test('reopening restores the saved SDDE-MC-019-2026 citation against the same PDF and vault document', async context => {
  const original = new File(['Versión original del pliego'], 'Invitacion Publica SDDE-MC-019-2026.pdf');
  const [sourceVersion] = await diagnosisSourceVersions([original]);
  const confirmation: DiagnosisConfirmation = { processKey, sourceVersion, requirement, documentId: document.id };
  let workspace: {
    documents: VaultDocument[]; applications: unknown[]; removedDocuments: string[]; removedApplications: string[];
    diagnosisConfirmations?: DiagnosisConfirmation[];
  } = { documents: [document], applications: [], removedDocuments: [], removedApplications: [] };
  let revision = 0;
  let competingWrite = true;
  context.mock.method(supabase.auth, 'getSession', async () => ({ data: { session: null }, error: null }));
  context.mock.method(globalThis, 'fetch', async (request: URL, options: RequestInit) => {
    const url = new URL(request);
    assert.match(url.pathname, /licitia_company_workspaces$/);
    assert.equal(url.searchParams.get('company_key'), 'eq.9000000001');
    const actor = url.searchParams.get('user_id');
    if (actor !== 'eq.cuenta-pruebas') return Response.json([]);

    if (options.method === 'PATCH') {
      const requestBody = JSON.parse(String(options.body));
      if (competingWrite) {
        workspace = { ...workspace, applications: [{ id: 'existing-app' }] };
        revision += 1;
        competingWrite = false;
      }
      if (url.searchParams.get('revision') !== `eq.${revision}`) {
        return Response.json(null, { status: 406 });
      }
      workspace = requestBody.workspace;
      revision = requestBody.revision;
    }
    const row = { revision, workspace };
    return Response.json(options.method === 'GET' ? [row] : row);
  });

  await saveDiagnosisConfirmation('900.000.000-1', 'cuenta-pruebas', confirmation);
  assert.deepEqual(workspace.applications, [{ id: 'existing-app' }]);
  const saved = await loadDiagnosisConfirmations('900.000.000-1', 'cuenta-pruebas', processKey);
  assert.deepEqual(saved, [confirmation]);
  assert.deepEqual(await loadDiagnosisConfirmations('900.000.000-1', 'otra-cuenta', processKey), []);
  assert.deepEqual(await loadDiagnosisConfirmations('900.000.000-1', 'cuenta-pruebas', 'otro-proceso'), []);

  const [reopenedVersion] = await diagnosisSourceVersions([new File([original], original.name)]);
  const reopenedSource = { version: reopenedVersion, name: original.name, url: 'blob:reopened' };
  const unrelated = { ...requirement, page: 28, quote: 'Se debe presentar el anexo económico.', source: reopenedSource };
  const rebuilt = restoreDiagnosisRequirements([unrelated], [reopenedSource], saved);
  assert.equal(rebuilt[0].title, requirement.title);
  assert.equal(rebuilt[0].source.url, 'blob:reopened');
  assert.equal(saved.find(item => diagnosisCitationKey(item.sourceVersion, item.requirement)
    === diagnosisCitationKey(rebuilt[0].source.version, rebuilt[0]))?.documentId, document.id);
  assert.deepEqual(restoreDiagnosisRequirements(rebuilt, [reopenedSource], saved), rebuilt);

  const [revised] = await diagnosisSourceVersions([new File(['Pliego modificado'], original.name)]);
  const [withAddendum] = await diagnosisSourceVersions([original, new File(['Adenda nueva'], 'adenda.pdf')]);
  for (const version of [revised, withAddendum]) {
    assert.deepEqual(restoreDiagnosisRequirements([], [{ ...reopenedSource, version }], saved), []);
  }
  await saveDiagnosisConfirmation('900.000.000-1', 'cuenta-pruebas', confirmation, true);
  assert.deepEqual(await loadDiagnosisConfirmations('900.000.000-1', 'cuenta-pruebas', processKey), []);
});
