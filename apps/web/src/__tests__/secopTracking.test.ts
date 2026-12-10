import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyApplicationTracking, fetchPublicApplicationTracking, summarizePublicProcess, type PublicProcessRow } from '../services/secopTracking';
import type { ApplicationRecord } from '../services/submissionsService';

const checkedAt = '2026-12-10T15:00:00Z';
const url = 'https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.123';
const record: ApplicationRecord = {
  id: 'app-1', tenderId: 'CO1.REQ.456', processNumber: 'MC-12', title: 'Suministro', entityName: 'Municipio de Prueba',
  sourcePlatform: 'SECOP_II', budgetCop: 500, proposedValue: 400, radicadoCode: 'CO1.OFR.42', submittedAt: '2026-12-01',
  closingDate: '', department: '', status: 'EN_EVALUACION', lastSyncedAt: '',
  entityResponse: { hasResponse: false, responseType: 'EN_REVISION', title: '', summary: '', responseDate: '' },
  timeline: [{ title: 'Radicación', date: '2026-12-01', description: '', status: 'completed' }],
};
const row: PublicProcessRow = {
  id_del_proceso: 'CO1.REQ.456', id_del_portafolio: 'CO1.BDOS.12', referencia_del_proceso: record.processNumber,
  entidad: record.entityName, estado_del_procedimiento: 'Seleccionado', adjudicado: 'Si',
  nit_del_proveedor_adjudicado: '900123456', fecha_adjudicacion: '2026-12-05T00:00:00.000', urlproceso: { url },
};

test('la adjudicación pública identifica a la empresa por NIT y conserva el enlace', () => {
  const toUs = summarizePublicProcess(record, [row], '900.123.456-7', checkedAt);
  assert.equal(toUs?.outcome, 'ADJUDICADA');
  assert.equal(toUs?.processUrl, url);
  assert.equal(toUs?.awardDate, '2026-12-05');
  assert.equal(applyApplicationTracking(record, toUs!, checkedAt).tracking?.outcomeSource, 'public');

  const toAnother = summarizePublicProcess(record, [row], '900.123.999-7', checkedAt);
  assert.equal(toAnother?.processAwarded, true);
  assert.equal(toAnother?.outcome, undefined);
  assert.equal(applyApplicationTracking(record, toAnother!, checkedAt).status, 'EN_EVALUACION');
});

test('exige un proceso inequívoco y conserva el resultado explícito del radicado', () => {
  const oldRecord = { ...record, tenderId: 'antiguo' };
  assert.equal(summarizePublicProcess(oldRecord, [{ ...row, entidad: 'Otra entidad' }], '', checkedAt), undefined);
  const duplicated = [{ ...row, id_del_proceso: 'CO1.REQ.987', id_del_portafolio: 'CO1.BDOS.33' }, row];
  assert.equal(summarizePublicProcess(oldRecord, duplicated, '', checkedAt), undefined);
  assert.equal(summarizePublicProcess(record, duplicated, '', checkedAt)?.processState, 'Seleccionado');

  const verified = applyApplicationTracking(record, { outcome: 'NO_ADJUDICADA', outcomeSource: 'portal' }, checkedAt);
  const merged = applyApplicationTracking(verified, summarizePublicProcess(record, [row], '900123456', checkedAt)!, checkedAt);
  assert.equal(merged.status, 'NO_ADJUDICADA');
  const deserted = summarizePublicProcess(record, [{ ...row, estado_del_procedimiento: 'Desierto', adjudicado: 'No' }], '', checkedAt);
  assert.equal(deserted?.outcome, 'DESIERTA');
});

test('mantiene los avisos entre consultas y registra un plazo solo si fue observado', () => {
  const initial = applyApplicationTracking(record, { notices: [{ type: 'INFORME', title: 'Informe de evaluación' }] }, checkedAt);
  const request = { type: 'SUBSANACION' as const, title: 'Solicitud de subsanación', date: '10/12/2026' };
  const updated = applyApplicationTracking(initial, { notices: [request, { type: 'INFORME', title: 'Informe de evaluación', url, date: '8/12/2026' }] }, checkedAt);
  assert.equal(updated.status, 'SUBSANACION_REQUERIDA');
  assert.equal(updated.entityResponse.actionDeadline, undefined);
  assert.equal(updated.tracking?.notices.length, 2);
  const answered = applyApplicationTracking(updated, { notices: [{ ...request, deadline: '12/12/2026 11:00 AM', answered: true }] }, checkedAt);
  assert.equal(answered.status, 'INFORME_PRELIMINAR');
  assert.equal(answered.tracking?.notices[1].answered, true);
  assert.equal(answered.tracking?.notices[1].deadline, '12/12/2026 11:00 AM');
  assert.equal(answered.timeline[0].title, 'Radicación');
});

test('consulta el conjunto oficial por el ID o la referencia y propaga fallos de la fuente', async context => {
  const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json([row]));
  assert.deepEqual(await fetchPublicApplicationTracking([record]), [row]);
  const request = new URL(String(fetch.mock.calls[0].arguments[0]));
  assert.equal(request.pathname, '/resource/p6dx-8zbt.json');
  assert.match(request.searchParams.get('$where') ?? '', /CO1\.REQ\.456.*MC-12/);
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  await assert.rejects(fetchPublicApplicationTracking([record]), /HTTP 503/);
});
