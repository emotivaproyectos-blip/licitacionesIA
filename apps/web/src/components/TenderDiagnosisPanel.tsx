import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { FileSearch, ExternalLink, Loader2, ShieldCheck } from 'lucide-react';
import { isUsableVaultDocument, type VaultDocument } from '../services/companyVaultService';
import { diagnosisSourceVersions, type DiagnosedRequirement, type DiagnosisSource } from '../services/diagnosisConfirmations';
import {
  analyzeDiagnosisDocument, fetchOfficialTenderPdf, mentionsProcessReference, verifyCompanySupport,
  type CitedRequirement,
} from '../services/tenderDiagnosis';
import { groupVaultEvidence, pendingVaultMessages, readVaultForDiagnosis, readVaultSupport, requiresRupReview, reviewVaultRequirements, vaultReviewCandidates, type VaultCitation, type VaultPending } from '../services/vaultDiagnosis';

interface Props {
  companyNit: string;
  companyName: string;
  isActive: boolean;
  closingDate?: string;
  budgetCop?: number;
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

export function TenderDiagnosisPanel({ companyNit, companyName, accountId, vaultDocs, processUrl, processNumber, sourcePlatform, secopId, rupExempt, isActive, closingDate, budgetCop, onOpenVault }: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [sources, setSources] = useState<DiagnosisSource[]>([]);
  const [requirements, setRequirements] = useState<DiagnosedRequirement[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [analysis, setAnalysis] = useState<AbortController | null>(null);
  const activeAnalysis = useRef<AbortController | null>(null);
  const [completed, setCompleted] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const supports = useMemo(() => vaultDocs.filter(isUsableVaultDocument), [vaultDocs]);
  const [vaultFiles, setVaultFiles] = useState<{
    documents: VaultDocument[];
    result: Awaited<ReturnType<typeof readVaultForDiagnosis>>;
  } | null>(null);
  const [vaultReview, setVaultReview] = useState<{
    documents: VaultDocument[];
    requirements: DiagnosedRequirement[];
    evidence: Map<number, VaultCitation[]>;
    pending: Map<number, VaultPending>;
  } | null>(null);
  const lastVaultReview = useRef<typeof vaultReview>(null);
  const [vaultProgress, setVaultProgress] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [vaultRetry, setVaultRetry] = useState(0);

  useEffect(() => () => sources.forEach(source => URL.revokeObjectURL(source.url)), [sources]);

  useEffect(() => {
    if (!accountId || !isActive || !supports.length) return;
    const controller = new AbortController();
    void readVaultForDiagnosis(supports, companyNit, accountId, controller.signal).then(result => {
      if (!controller.signal.aborted) setVaultFiles({ documents: supports, result });
    }).catch(() => {
      if (!controller.signal.aborted) setVaultError('No pudimos leer los soportes de la bóveda.');
    });
    return () => controller.abort();
  }, [accountId, companyNit, isActive, supports, vaultRetry]);

  useEffect(() => {
    if (!isActive || !completed || sources.length !== 1 || notes.some(note => note.includes('La referencia no aparece'))
        || vaultFiles?.documents !== supports || !vaultFiles.result.readable.length) return;
    const candidates = vaultReviewCandidates(requirements, rupExempt);
    if (!candidates.length) return;

    const controller = new AbortController();
    const { signal } = controller;
    const previous = lastVaultReview.current;
    const evidence = new Map<number, VaultCitation[]>(
      previous?.documents === supports && previous.requirements === requirements ? previous.evidence : undefined,
    );
    const pending = new Map<number, VaultPending>();
    const { readable } = vaultFiles.result;
    const publish = () => {
      const review = { documents: supports, requirements, evidence: new Map(evidence), pending: new Map(pending) };
      lastVaultReview.current = review;
      setVaultReview(review);
    };
    const originals = readable.filter(doc => doc.pdf && !doc.simulation);
    for (const candidate of candidates) {
      const verified = verifyCompanySupport(requirements[candidate.id], originals, companyNit);
      if (verified) evidence.set(candidate.id, [verified]);
    }
    publish();
    setVaultError('');
    setVaultProgress('Gemini está verificando los soportes de la bóveda…');
    void reviewVaultRequirements(candidates.filter(candidate => !evidence.has(candidate.id)), readable, {
      nit: companyNit, name: companyName,
    }, signal, (matches, _processed, reasons) => {
      for (const [id, citations] of matches) evidence.set(id, citations);
      for (const [id, reason] of reasons) pending.set(id, reason);
      publish();
    }, { closingDate, budgetCop }, seconds => setVaultProgress(seconds
        ? `La revisión de la bóveda continuará automáticamente en ${seconds} s…`
        : 'Gemini está verificando los soportes de la bóveda…')).catch(failure => {
      if (!signal.aborted) setVaultError(failure instanceof Error ? failure.message : 'No pudimos verificar la bóveda.');
    }).finally(() => {
      if (!signal.aborted) setVaultProgress('');
    });
    return () => {
      controller.abort();
      setVaultProgress('');
    };
  }, [budgetCop, closingDate, companyName, companyNit, completed, isActive, notes, requirements, rupExempt, sources, supports, vaultFiles]);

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
    setInterrupted(false);
    setRequirements([]);
    setSources([]);
    setNotes([]);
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
    setInterrupted(false);
    setRequirements([]);
    setSources([]);
    setNotes([]);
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
          const showAnalyzing = (numbers: number[]) => {
            setProgress(`${source.name} · Analizando páginas ${numbers.join(', ')} de ${pages.length}…`);
          };
          const result = await analyzeDiagnosisDocument(pages, signal, showAnalyzing, (seconds, numbers) => {
            if (seconds) {
              setProgress(`${source.name} · El análisis continuará automáticamente en ${seconds} s…`);
            } else {
              showAnalyzing(numbers);
            }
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
      setInterrupted(interrupted);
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
      openSupport(document, await readVaultSupport(document, companyNit, accountId), page);
    } catch {
      setError('No pudimos abrir el soporte de la bóveda. Comprueba el archivo y vuelve a subirlo si hace falta.');
    }
  }

  return (
    <section aria-labelledby="diagnosis-title" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 id="diagnosis-title" className="flex items-center gap-2 text-base font-bold"><FileSearch className="h-5 w-5 text-blue-600" /> Diagnóstico del pliego</h3>
          <p className="text-sm text-slate-600 dark:text-slate-300">LicitIA analiza el pliego de SECOP y vincula automáticamente los soportes de la bóveda que acreditan sus requisitos.</p>
        </div>
        {processUrl && <a href={processUrl} target="_blank" rel="noreferrer" className={linkStyle}>Abrir expediente en SECOP <ExternalLink className="h-3.5 w-3.5" /></a>}
      </div>

      {accountId && <div className="flex flex-wrap items-center gap-3">
        {!analysis && (!completed || interrupted) && <button type="button" className={linkStyle} onClick={() => void runDiagnosis()}>
          {error || interrupted ? 'Reintentar diagnóstico' : 'Buscar pliego en SECOP'}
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
      {accountId ? <p className="text-xs text-slate-500 dark:text-slate-400">Gemini revisa los fragmentos relacionados del pliego y de los soportes de tu empresa.</p>
        : <p className="text-sm text-slate-600 dark:text-slate-300">Inicia sesión para analizar el pliego y verificar los soportes de tu empresa.</p>}
      {progress && <p role="status" className="text-sm text-blue-700 dark:text-blue-300">{progress}</p>}
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}

      {completed && <>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <h4 className="font-bold">Requisitos identificados ({requirements.length})</h4>
          <button type="button" onClick={onOpenVault} className={linkStyle}>Abrir bóveda documental</button>
        </div>
        {supports.length > 0 && vaultFiles?.documents !== supports && !vaultError && <p role="status" className="text-sm text-blue-700 dark:text-blue-300">Leyendo los archivos de la bóveda…</p>}
        {vaultProgress && <p role="status" className="flex items-center gap-2 text-sm text-blue-700 dark:text-blue-300">
          <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />{vaultProgress}
        </p>}
        {vaultError && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{vaultError}</p>
          <button type="button" className={linkStyle} onClick={() => { setVaultError(''); setVaultRetry(value => value + 1); }}>Reintentar revisión de la bóveda</button>
        </div>}
        {vaultFiles?.documents === supports && vaultFiles.result.unreadable > 0 && <p className="text-sm text-slate-600 dark:text-slate-300">
          Archivos de la bóveda sin texto legible para la revisión: {vaultFiles.result.unreadable}.
        </p>}
        {sources.length === 1 && <a href={sources[0].url} target="_blank" rel="noreferrer" className={linkStyle}>
          {sources[0].name} <ExternalLink className="h-3.5 w-3.5" />
        </a>}
        {sources.length > 1 && <p className="text-sm text-slate-600 dark:text-slate-300">La revisión de la bóveda queda pendiente cuando hay varios pliegos o adendas por conciliar.</p>}
        {notes.length > 0 && <details className="rounded-lg border border-amber-200 p-3 text-sm dark:border-amber-800" open>
          <summary className="cursor-pointer font-semibold">Por verificar · Páginas pendientes de revisión</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">{notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
        </details>}
        {!requirements.length && <p className="text-sm"><span className={pendingStyle}>Por verificar</span> Revisa el PDF original para identificar sus requisitos.</p>}
        <ul className="space-y-3">
          {requirements.map((row, index) => {
            const rupToReview = requiresRupReview(row, rupExempt);
            const result = vaultReview?.documents === supports && vaultReview.requirements === requirements
              ? vaultReview : undefined;
            const evidence = result?.evidence.get(index);
            const pending = result?.pending.get(index);
            const explanation = rupToReview ? 'Falta confirmar si el RUP aplica en esta modalidad.'
              : !row.page || !row.numeral || !row.quote || row.verification_note ? 'Falta verificar la cita o el numeral del pliego.'
              : sources.length !== 1 ? 'Falta conciliar el pliego y sus adendas.'
              : notes.some(note => note.includes('La referencia no aparece')) ? 'Falta confirmar que el pliego corresponda al proceso.'
              : pending ? pendingVaultMessages[pending.reason]
              : !supports.length ? 'La bóveda no tiene archivos disponibles y vigentes para verificar el requisito.'
              : vaultError ? 'La revisión de este requisito quedó interrumpida.'
              : vaultFiles?.documents === supports && !vaultFiles.result.readable.length
                ? 'Falta una versión con texto legible de los archivos de la bóveda.'
              : 'LicitIA está revisando los archivos de la bóveda.';
            return <li key={index} className="space-y-2.5 rounded-xl border border-slate-200 p-3.5 dark:border-slate-800">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h5 className="min-w-0 break-words text-sm font-bold">{row.title}</h5>
                <span className={evidence ? verifiedStyle : pendingStyle}>{evidence ? 'Cumple' : 'Por verificar'}</span>
              </div>
              {row.page && row.quote ? <div className="space-y-1.5">
                <a href={`${row.source.url}#page=${row.page}`} target="_blank" rel="noreferrer" className={`${linkStyle} break-all`}>
                  {row.source.name} · Pág. {row.page} · {row.numeral ? `${/^[a-z]$/.test(row.numeral) ? 'Literal' : 'Numeral'} ${row.numeral}` : 'Numeral por verificar'}
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
                <blockquote className="break-words border-l-2 border-blue-200 pl-3 text-sm text-slate-600 dark:border-blue-700 dark:text-slate-300">{row.quote}</blockquote>
              </div> : <p className="text-sm text-slate-600 dark:text-slate-300">{row.source.name} · Cita por verificar</p>}
              {row.verification_note && <p className="text-xs text-slate-600 dark:text-slate-300">{row.verification_note}</p>}
              {!evidence && <p className="text-sm text-slate-600 dark:text-slate-300">
                {explanation}{pending?.excerpt && <> Revisa esta condición del pliego: <q>{pending.excerpt}</q>.</>}
              </p>}
              {evidence && <div className="space-y-2 rounded-lg bg-emerald-50 p-2.5 text-sm text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
                <p className="flex items-center gap-1.5 font-semibold"><ShieldCheck className="h-4 w-4" /> Soportes vinculados automáticamente</p>
                <ul className="space-y-2 pl-5">
                  {groupVaultEvidence(evidence).map(({ key, document, page, holder, excerpts }) => <li key={key} className="space-y-1">
                    <div>
                      <button type="button" className="break-all text-left font-semibold underline" onClick={() => void showSupport(document, page)}>{document.filename}</button>
                      {page && <span> · Pág. {page}</span>}
                    </div>
                    {holder && <dl className="flex flex-wrap gap-x-5 gap-y-1">
                      <div><dt className="inline font-semibold">Razón social</dt>{' '}<dd className="inline">{holder.name}</dd></div>
                      <div><dt className="inline font-semibold">NIT</dt>{' '}<dd className="inline">{holder.nit}</dd></div>
                    </dl>}
                    {[...excerpts].map(excerpt => <p className="break-words" key={excerpt}>{excerpt}</p>)}
                  </li>)}
                </ul>
              </div>}
            </li>;
          })}
        </ul>
      </>}

    </section>
  );
}
