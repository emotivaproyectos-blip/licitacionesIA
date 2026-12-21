import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { FileSearch, ExternalLink, Loader2, ShieldCheck } from 'lucide-react';
import { getVaultDocumentKind, isUsableVaultDocument, loadCompanyVault, type VaultDocument } from '../services/companyVaultService';
import { loadDiagnosisConfirmations, saveDiagnosisConfirmation } from '../services/companyWorkspace';
import {
  diagnosisCitationKey, diagnosisSourceVersions, restoreDiagnosisRequirements,
  type DiagnosedRequirement, type DiagnosisConfirmation, type DiagnosisSource,
} from '../services/diagnosisConfirmations';
import { normalizeProcurementText } from '../services/procurementModalities';
import {
  analyzeDiagnosisDocument, fetchOfficialTenderPdf, mentionsProcessReference, relatedVaultSupports, verifyCompanySupport,
  type CitedRequirement, type CompanyEvidence,
} from '../services/tenderDiagnosis';
import { readVaultFile } from '../services/vaultFiles';

interface Props {
  companyNit: string;
  accountId?: string;
  vaultDocs: VaultDocument[];
  processUrl?: string;
  processNumber: string;
  sourcePlatform: string;
  secopId?: string;
  rupExempt: boolean;
  onOpenVault: () => void;
}

const officialResults = new Map<string, { requirements: CitedRequirement[]; notes: string[] }>();
const MAX_CACHED_RESULTS = 12;

const pendingStyle = 'rounded-full bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300';
const verifiedStyle = 'rounded-full bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300';
const linkStyle = 'inline-flex items-center gap-1 text-sm font-semibold text-blue-700 underline underline-offset-2 dark:text-blue-300';

async function readSupport(document: VaultDocument, companyNit: string, accountId?: string) {
  const file = await readVaultFile(document, companyNit, accountId);
  const header = new TextDecoder().decode(await file.slice(0, 1024).arrayBuffer());
  return file.slice(0, file.size, header.includes('%PDF-') ? 'application/pdf' : 'application/octet-stream');
}

function openSupport(document: VaultDocument, file: Blob, page?: number) {
  const url = URL.createObjectURL(file);
  const link = window.document.createElement('a');
  link.href = page && file.type === 'application/pdf' ? `${url}#page=${page}` : url;
  link.rel = 'noopener noreferrer';
  if (file.type === 'application/pdf') link.target = '_blank';
  else link.download = document.filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function TenderDiagnosisPanel({ companyNit, accountId, vaultDocs, processUrl, processNumber, sourcePlatform, secopId, rupExempt, onOpenVault }: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [sources, setSources] = useState<DiagnosisSource[]>([]);
  const [requirements, setRequirements] = useState<DiagnosedRequirement[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [analysis, setAnalysis] = useState<AbortController | null>(null);
  const activeAnalysis = useRef<AbortController | null>(null);
  const [completed, setCompleted] = useState(false);
  const [supports, setSupports] = useState<VaultDocument[]>([]);
  const [parsedSupports, setParsedSupports] = useState<CompanyEvidence[]>([]);
  const [confirmations, setConfirmations] = useState<DiagnosisConfirmation[] | null>(null);
  const [confirmationError, setConfirmationError] = useState('');
  const [confirmationRetry, setConfirmationRetry] = useState(0);
  const [savingConfirmation, setSavingConfirmation] = useState(false);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const processReference = secopId?.trim() || processUrl || normalizeProcurementText(processNumber);
  const processKey = processReference ? JSON.stringify([sourcePlatform, processReference]) : '';

  const activeConfirmations = useMemo(() => (confirmations ?? []).filter(item =>
    supports.some(doc => doc.id === item.documentId)), [confirmations, supports]);
  const displayedRequirements = useMemo(() => restoreDiagnosisRequirements(requirements, sources, activeConfirmations),
    [requirements, sources, activeConfirmations]);
  const confirmedDocuments = useMemo(() => new Map(activeConfirmations.map(item => [
    diagnosisCitationKey(item.sourceVersion, item.requirement), item.documentId,
  ])), [activeConfirmations]);

  useEffect(() => () => sources.forEach(source => URL.revokeObjectURL(source.url)), [sources]);

  useEffect(() => {
    if (!accountId || !processKey) return;
    let active = true;
    setConfirmations(null);
    setConfirmationError('');
    void loadDiagnosisConfirmations(companyNit, accountId, processKey).then(saved => {
      if (active) setConfirmations(saved);
    }).catch(() => {
      if (active) setConfirmationError('No pudimos recuperar las vinculaciones guardadas.');
    });
    return () => { active = false; };
  }, [accountId, companyNit, processKey, confirmationRetry]);

  async function changeConfirmation(row: DiagnosedRequirement, documentId: string, remove = false) {
    if (!accountId || !processKey || confirmations === null || savingConfirmation) return;
    const { source, ...requirement } = row;
    setSavingConfirmation(true);
    setConfirmationError('');
    try {
      setConfirmations(await saveDiagnosisConfirmation(companyNit, accountId, {
        processKey, sourceVersion: source.version, requirement, documentId,
      }, remove));
    } catch (failure) {
      setConfirmationError(failure instanceof Error ? failure.message : 'No pudimos guardar la vinculación.');
    } finally {
      setSavingConfirmation(false);
    }
  }

  useEffect(() => {
    const current = loadCompanyVault(companyNit, accountId).filter(isUsableVaultDocument);
    setSupports(current);
    setParsedSupports([]);
    if (!completed || sources.length !== 1 || notes.length || !requirements.some(row => row.full_line && row.numeral)) return;

    const controller = new AbortController();
    void (async () => {
      const { readPdfPages } = await import('../services/pdfPageText');
      const results: CompanyEvidence[] = [];
      for (const doc of current) {
        const kind = getVaultDocumentKind(doc);
        if (controller.signal.aborted) return;
        if (kind !== 'rup' && kind !== 'financieros' && kind !== 'rut') continue;
        try {
          const file = await readSupport(doc, companyNit, accountId);
          if (controller.signal.aborted) return;
          if (file.type === 'application/pdf') results.push({ document: doc, pages: await readPdfPages(file, controller.signal) });
        } catch {
          // Los soportes ilegibles quedan disponibles para revisión manual.
        }
      }
      if (!controller.signal.aborted) setParsedSupports(results);
    })().catch(() => undefined);
    return () => controller.abort();
  }, [companyNit, accountId, vaultDocs, completed, requirements, sources, notes]);

  function selectFiles(event: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!chosen.length) return;
    if (chosen.length > 4 || chosen.some(file => !/\.pdf$/i.test(file.name) || !file.size || file.size > 15 * 1024 * 1024)) {
      setError('Selecciona hasta 4 PDF, cada uno de hasta 15 MB.');
      return;
    }
    setFiles(chosen);
    setError('');
    setCompleted(false);
    setRequirements([]);
    setSources([]);
    setNotes([]);
    setSelected({});
  }

  const runDiagnosis = useCallback(async (manualFiles?: File[]) => {
    if (!accountId) return;
    activeAnalysis.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    activeAnalysis.current = controller;
    setAnalysis(controller);
    setError('');
    setCompleted(false);
    setRequirements([]);
    setSources([]);
    setNotes([]);
    setSelected({});
    const rows: DiagnosedRequirement[] = [];
    const scanNotes: string[] = [];
    let interrupted = false;
    try {
      let inputs = manualFiles;
      let cacheKey: string | undefined;
      if (!inputs) {
        setProgress('Buscando el pliego oficial en SECOP…');
        const { file, version } = await fetchOfficialTenderPdf({
          source_platform: sourcePlatform, secop_id: secopId, process_url: processUrl,
        }, signal);
        if (version) cacheKey = JSON.stringify([accountId, processNumber, file.name, version]);
        inputs = [file];
      }
      const versions = await diagnosisSourceVersions(inputs);
      signal.throwIfAborted();
      const analyzedSources = inputs.map((file, index) => ({
        name: file.name, url: URL.createObjectURL(file), version: versions[index],
      }));
      setSources(analyzedSources);
      const saved = cacheKey ? officialResults.get(cacheKey) : undefined;
      if (saved) {
        setRequirements(saved.requirements.map(requirement => ({ ...requirement, source: analyzedSources[0] })));
        setNotes(saved.notes);
        setCompleted(true);
        return;
      }
      const { readPdfPages } = await import('../services/pdfPageText');
      for (const [index, file] of inputs.entries()) {
        signal.throwIfAborted();
        const source = analyzedSources[index];
        setProgress(`Leyendo ${source.name}…`);
        try {
          const pages = await readPdfPages(file, signal);
          if (processNumber && !mentionsProcessReference(pages, processNumber)) {
            scanNotes.push(`${source.name} · Verifica que el archivo corresponda al proceso ${processNumber}. La referencia no aparece en el texto leído.`);
          }
          const result = await analyzeDiagnosisDocument(pages, signal, numbers => {
            setProgress(`${source.name} · Analizando páginas ${numbers.join(', ')} de ${pages.length}…`);
          });
          rows.push(...result.requirements.map(requirement => ({ ...requirement, source })));
          if (result.skipped.length) {
            interrupted = true;
            scanNotes.push(`${source.name} · Páginas sin texto legible o demasiado extensas: ${result.skipped.join(', ')}.`);
          }
          if (result.pending.length) interrupted = true;
          for (const { pages: pending, message } of result.pending) {
            const range = pending.join(', ');
            scanNotes.push(message
              ? `${source.name} · Páginas ${range}. ${message}`
              : `${source.name} · Revisión parcial en las páginas ${range}.`);
          }
        } catch (failure) {
          signal.throwIfAborted();
          interrupted = true;
          scanNotes.push(`${source.name} · ${failure instanceof Error ? failure.message : 'No se pudo leer el PDF.'}`);
        }
      }
      if (cacheKey && !interrupted) {
        if (officialResults.size >= MAX_CACHED_RESULTS) {
          const oldest = officialResults.keys().next().value;
          if (oldest) officialResults.delete(oldest);
        }
        officialResults.set(cacheKey, {
          requirements: rows.map(({ source: _source, ...requirement }) => requirement),
          notes: scanNotes,
        });
      }
      setRequirements(rows);
      setNotes(scanNotes);
      setCompleted(true);
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : 'No pudimos iniciar el diagnóstico.');
    } finally {
      if (!signal.aborted) {
        activeAnalysis.current = null;
        setAnalysis(null);
        setProgress('');
      }
    }
  }, [accountId, processNumber, processUrl, secopId, sourcePlatform]);

  useEffect(() => {
    if (accountId) void runDiagnosis();
    return () => activeAnalysis.current?.abort();
  }, [accountId, runDiagnosis]);

  async function showSupport(document: VaultDocument, page?: number) {
    try {
      openSupport(document, await readSupport(document, companyNit, accountId), page);
    } catch {
      setError('No pudimos abrir el soporte de la bóveda. Comprueba el archivo y vuelve a subirlo si hace falta.');
    }
  }

  return (
    <section aria-labelledby="diagnosis-title" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 id="diagnosis-title" className="flex items-center gap-2 text-base font-bold"><FileSearch className="h-5 w-5 text-blue-600" /> Diagnóstico del pliego</h3>
          <p className="text-sm text-slate-600 dark:text-slate-300">LicitIA busca el pliego oficial en SECOP y analiza sus requisitos con citas al PDF.</p>
        </div>
        {processUrl && <a href={processUrl} target="_blank" rel="noreferrer" className={linkStyle}>Abrir expediente en SECOP <ExternalLink className="h-3.5 w-3.5" /></a>}
      </div>

      {accountId && <div className="flex flex-wrap items-center gap-3">
        {!analysis && !completed && <button type="button" className={linkStyle} onClick={() => void runDiagnosis()}>
          Buscar pliego en SECOP
        </button>}
        {analysis && <button type="button" className={linkStyle} onClick={() => {
          analysis.abort();
          activeAnalysis.current = null;
          setAnalysis(null);
          setProgress('');
        }}>Cancelar</button>}
      </div>}
      {accountId && <details className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
        <summary className="cursor-pointer font-semibold">Analizar PDF o anexos manualmente</summary>
        <div className="mt-3 flex flex-wrap items-center gap-3">
        <label className={`rounded-lg border border-blue-200 px-3 py-2 text-sm font-semibold text-blue-700 focus-within:ring-2 focus-within:ring-blue-500 dark:border-blue-800 dark:text-blue-300 ${analysis || !accountId ? 'opacity-60' : 'cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-950/50'}`}>
          Cargar pliego y anexos PDF
          <input type="file" className="sr-only" accept="application/pdf,.pdf" multiple disabled={Boolean(analysis) || !accountId} onChange={selectFiles} />
        </label>
        <button type="button" disabled={!files.length || Boolean(analysis) || !accountId} onClick={() => void runDiagnosis(files)}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
          {analysis && <Loader2 className="h-4 w-4 animate-spin" />} Analizar pliego
        </button>
        </div>
        {files.length > 0 && <p className="mt-2 break-words text-xs text-slate-600 dark:text-slate-300">{files.map(file => file.name).join(' · ')}</p>}
      </details>}
      {accountId ? <p className="text-xs text-slate-500 dark:text-slate-400">Gemini analiza el texto del pliego y sus anexos. Los soportes de la bóveda se revisan en tu navegador.</p>
        : <p className="text-sm text-slate-600 dark:text-slate-300">Inicia sesión para analizar el pliego y vincular soportes de la empresa.</p>}
      {progress && <p role="status" className="text-sm text-blue-700 dark:text-blue-300">{progress}</p>}
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}

      {completed && <>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <h4 className="font-bold">Requisitos identificados ({displayedRequirements.length})</h4>
          <button type="button" onClick={onOpenVault} className={linkStyle}>Abrir bóveda documental</button>
        </div>
        {confirmationError && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{confirmationError}</p>
          {confirmations === null && <button type="button" className={linkStyle} onClick={() => setConfirmationRetry(value => value + 1)}>
            Reintentar lectura
          </button>}
        </div>}
        {sources.length === 1 && <a href={sources[0].url} target="_blank" rel="noreferrer" className={linkStyle}>
          {sources[0].name} <ExternalLink className="h-3.5 w-3.5" />
        </a>}
        {sources.length > 1 && <p className="text-sm text-slate-600 dark:text-slate-300">Revisa qué versión de cada requisito está vigente en el pliego y las adendas antes de vincular un soporte.</p>}
        {notes.length > 0 && <details className="rounded-lg border border-amber-200 p-3 text-sm dark:border-amber-800" open>
          <summary className="cursor-pointer font-semibold">Por verificar · Páginas pendientes de revisión</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">{notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
        </details>}
        {!displayedRequirements.length && <p className="text-sm"><span className={pendingStyle}>Por verificar</span> Revisa el PDF original para identificar sus requisitos.</p>}
        <ul className="space-y-3">
          {displayedRequirements.map((row, index) => {
            const rupToReview = rupExempt && /\b(?:rup|registro unico de proponentes)\b/.test(normalizeProcurementText(`${row.title} ${row.quote ?? ''}`));
            const verifiedCitation = !rupToReview && Boolean(row.page && row.numeral && row.quote);
            const citationKey = diagnosisCitationKey(row.source.version, row);
            const manual = verifiedCitation ? supports.find(doc => doc.id === confirmedDocuments.get(citationKey)) : undefined;
            const automatic = verifiedCitation && !manual ? verifyCompanySupport(row, parsedSupports, companyNit) : undefined;
            const evidence = manual ?? automatic?.document;
            const candidates = relatedVaultSupports(`${row.title} ${row.quote ?? ''}`, supports);
            const selectedDoc = supports.find(doc => doc.id === selected[citationKey]);
            return <li key={index} className="space-y-2.5 rounded-xl border border-slate-200 p-3.5 dark:border-slate-800">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h5 className="min-w-0 break-words text-sm font-bold">{row.title}</h5>
                <span className={evidence ? verifiedStyle : pendingStyle}>{manual ? 'Cumple · confirmado por ti' : evidence ? 'Cumple' : 'Por verificar'}</span>
              </div>
              {row.page && row.quote ? <div className="space-y-1.5">
                <a href={`${row.source.url}#page=${row.page}`} target="_blank" rel="noreferrer" className={`${linkStyle} break-all`}>
                  {row.source.name} · Pág. {row.page} · {row.numeral ? `${/^[a-z]$/.test(row.numeral) ? 'Literal' : 'Numeral'} ${row.numeral}` : 'Numeral por verificar'}
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
                <blockquote className="break-words border-l-2 border-blue-200 pl-3 text-sm text-slate-600 dark:border-blue-700 dark:text-slate-300">{row.quote}</blockquote>
              </div> : <p className="text-sm text-slate-600 dark:text-slate-300">{row.source.name} · Cita por verificar</p>}
              {row.verification_note && <p className="text-xs text-slate-600 dark:text-slate-300">{row.verification_note}</p>}
              {rupToReview && <p className="text-xs text-slate-600 dark:text-slate-300">Verifica si la referencia al RUP aplica en esta modalidad.</p>}
              {evidence ? <div className="space-y-1 rounded-lg bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
                <p className="flex flex-wrap items-center gap-1.5"><ShieldCheck className="h-4 w-4" /> Soporte de bóveda
                  <button type="button" className="break-all font-semibold underline" onClick={() => showSupport(evidence, automatic?.page)}>{evidence.filename}</button>
                  {automatic && <span>· Pág. {automatic.page}</span>}
                </p>
                {automatic && <p className="pl-5">{automatic.quote}</p>}
                {manual && <button type="button" className="text-xs underline" disabled={savingConfirmation}
                  onClick={() => void changeConfirmation(row, manual.id, true)}>Quitar confirmación</button>}
              </div> : <>
                {verifiedCitation && <p className="text-sm text-slate-600 dark:text-slate-300">{candidates.length
                  ? <span>Soportes relacionados para revisar: {candidates.map(candidate => candidate.name).join(', ')}.</span>
                  : 'Falta un soporte que acredite este requisito.'}</p>}
                {verifiedCitation && supports.length > 0 && <details className="text-sm">
                  <summary className="cursor-pointer font-semibold text-blue-700 dark:text-blue-300">Revisar y vincular soporte</summary>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <select aria-label={`Soporte para ${row.title}`} value={selected[citationKey] ?? ''} onChange={event => setSelected(previous => ({ ...previous, [citationKey]: event.target.value }))}
                      className="max-w-full rounded-md border border-slate-300 bg-transparent p-2 dark:border-slate-700 dark:bg-slate-900">
                      <option value="">Seleccionar de la bóveda</option>
                      {[...candidates, ...supports.filter(doc => !candidates.includes(doc))].map(doc => <option key={doc.id} value={doc.id}>{doc.filename}</option>)}
                    </select>
                    {selectedDoc && <>
                      <button type="button" className={linkStyle} onClick={() => showSupport(selectedDoc)}>Abrir soporte</button>
                      <button type="button" className="rounded-md bg-emerald-700 px-2.5 py-2 font-semibold text-white disabled:opacity-50"
                        disabled={confirmations === null || savingConfirmation}
                        onClick={() => void changeConfirmation(row, selectedDoc.id)}>Confirmar que acredita el requisito</button>
                    </>}
                  </div>
                </details>}
              </>}
            </li>;
          })}
        </ul>
      </>}

    </section>
  );
}
