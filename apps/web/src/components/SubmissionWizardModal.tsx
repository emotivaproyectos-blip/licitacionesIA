import React, { useState, useEffect, useRef } from 'react';
import { 
  X, 
  CheckCircle2, 
  FileCheck, 
  FileText, 
  Building2, 
  ShieldCheck, 
  UploadCloud, 
  Printer, 
  Download, 
  Sparkles, 
  Clock, 
  AlertCircle, 
  AlertTriangle, 
  Paperclip, 
  Check, 
  Loader2, 
  DollarSign, 
  SendHorizontal, 
  Archive, 
  Layers, 
  FileSpreadsheet, 
  Trash2, 
  ExternalLink, 
  BookOpen,
  Chrome,
  RefreshCw,
  HelpCircle,
  Info,
  Lock,
  ArrowRight,
  Copy
} from 'lucide-react';
import { 
  CompanyData, 
  TenderData, 
  RequiredDossierDoc,
  AttachedFileInfo,
  formatCOP, 
  numeroALetrasCOP, 
  generateLetterOfOffer,
  generateDossierZip, 
  getTenderRequiredDocuments,
  findSignedOfferLetter,
  isCurrentOfferAttachment,
  isOfferLetter,
  needsConfirmedOfferPrice,
  applyDossierRupExemption,
  triggerFileDownload 
} from '../services/dossierGenerator';
import {
  checkExtensionAvailability,
  getOfferDraft,
  prepareOfferDraft,
  reopenOfferDraft,
  type ExtensionStatus,
  type OfferDraft,
  type OfferFile
} from '../services/secopExtensionBridge';
import { OfferPriceEditor, type OfferPriceProps } from './OfferPriceEditor';
import { formatOfferPrice, isValidOfferPrice } from '../services/offerPricing';
import { getVaultDocumentKind, isUsableVaultAttachment, loadCompanyVault, type VaultDocument } from '../services/companyVaultService';
import { linkVaultRequirements } from '../services/dossierVaultAttachments';
import { readAttachment } from '../services/vaultFiles';

interface SubmissionWizardModalProps extends OfferPriceProps {
  isOpen: boolean;
  accountId?: string;
  onClose: () => void;
  company: CompanyData;
  tender: TenderData;
  userEmail?: string;
  dossierDocs?: RequiredDossierDoc[];
  userAttachments: Record<string, AttachedFileInfo>;
  vaultDocs: VaultDocument[];
  onAttachmentsChange: (update: (previous: Record<string, AttachedFileInfo>) => Record<string, AttachedFileInfo>) => void;
  onSubmissionComplete?: (submissionInfo: {
    tenderId: string;
    radicadoCode: string;
    submittedAt: string;
    proposedValue: number;
    receiptUrl: string;
  }) => void;
}

export const SubmissionWizardModal: React.FC<SubmissionWizardModalProps> = ({
  isOpen,
  accountId,
  onClose,
  company,
  tender,
  userEmail,
  offerPrice,
  onConfirmOfferPrice,
  dossierDocs,
  userAttachments,
  vaultDocs,
  onAttachmentsChange,
  onSubmissionComplete
}) => {
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [offerDraft, setOfferDraft] = useState<OfferDraft | null>(null);
  const [isCheckingDraft, setIsCheckingDraft] = useState(false);
  const savedReceipt = useRef('');
  const receipt = offerDraft?.phase === 'submitted' && /^CO1\.OFR\.\d+$/.test(offerDraft.receipt?.radicadoCode ?? '')
    ? offerDraft.receipt : undefined;
  const isCompleted = Boolean(receipt);
  const radicadoCode = receipt?.radicadoCode ?? '';
  const submissionTimestamp = receipt?.submittedAt || 'Sin fecha publicada en la vista de SECOP II';
  const submittedPrice = receipt && offerDraft ? offerDraft.proposedBudget : null;
  const verifiedUrl = receipt?.receiptUrl.startsWith('https://community.secop.gov.co/') ? receipt.receiptUrl : undefined;
  
  const [extensionStatus, setExtensionStatus] = useState<ExtensionStatus>({ installed: false });
  const [isCheckingExtension, setIsCheckingExtension] = useState<boolean>(true);
  const extensionReady = extensionStatus.protocol === 3;
  const [showInstallGuide, setShowInstallGuide] = useState<boolean>(false);
  const [copiedPath, setCopiedPath] = useState<boolean>(false);
  const chromeStoreUrl = (import.meta.env.VITE_CHROME_EXTENSION_STORE_URL as string) || '';
  const extensionFolderPath = 'c:\\Users\\EMOTIVA1\\Desktop\\apppostulaciones\\apps\\extension';

  const handleCopyPath = () => {
    navigator.clipboard.writeText(extensionFolderPath);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 3000);
  };
  
  // Lista dinámica de documentos del pliego
  const activeDocs = React.useMemo(() => {
    return dossierDocs && dossierDocs.length > 0 
      ? applyDossierRupExemption(tender, dossierDocs)
      : getTenderRequiredDocuments(tender, company);
  }, [dossierDocs, tender, company]);

  useEffect(() => {
    if (!isOpen || isSubmitting || isCompleted) return;
    const currentVault = loadCompanyVault(company.nit, accountId);
    onAttachmentsChange(previous => linkVaultRequirements(activeDocs, currentVault, previous));
  }, [isOpen, isSubmitting, isCompleted, activeDocs, vaultDocs, company.nit, accountId, onAttachmentsChange]);

  // Mapa local de archivos adjuntados
  const [validationError, setValidationError] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<{
    code?: string;
    message: string;
    secopEmailFound?: string;
    expectedEmail?: string;
  } | null>(null);

  // Correo de verificación para la sesión de SECOP II
  const targetEmail = (userEmail || company.email || '').trim();
  const offerScope = React.useMemo(() => ({
    userEmail: targetEmail, providerNit: company.nit, tenderId: tender.id,
  }), [targetEmail, company.nit, tender.id]);
  const isSecop1 = tender.source_platform === 'SECOP_I';

  // Comprobar la extensión al abrir el modal
  useEffect(() => {
    if (isOpen) {
      let active = true;
      setValidationError(null);
      setErrorDetails(null);
      setIsCheckingExtension(true);

      // Verificar si la extensión de Chrome está instalada
      checkExtensionAvailability().then(status => {
        if (!active) return;
        setExtensionStatus(status);
        setIsCheckingExtension(false);
      });
      return () => { active = false; };
    }
  }, [isOpen]);

  useEffect(() => {
    setOfferDraft(null);
    savedReceipt.current = '';
  }, [offerScope]);

  useEffect(() => {
    if (!isOpen || !extensionReady || !targetEmail || isSecop1 || isSubmitting || isCompleted) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      let watch = true;
      try {
        const draft = await getOfferDraft(offerScope);
        watch = Boolean(draft && draft.phase !== 'submitted');
        if (active) setOfferDraft(previous => JSON.stringify(previous) === JSON.stringify(draft) ? previous : draft);
      } catch {
        // El botón Retomar permite recuperar la conexión sin repetir la preparación.
      } finally {
        if (active) {
          setIsCheckingDraft(false);
          if (watch) timer = window.setTimeout(refresh, 2500);
        }
      }
    };
    setIsCheckingDraft(true);
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [isOpen, extensionReady, targetEmail, isSecop1, isSubmitting, isCompleted, offerScope]);

  useEffect(() => {
    if (!isOpen || !receipt || submittedPrice === null || savedReceipt.current === receipt.radicadoCode) return;
    savedReceipt.current = receipt.radicadoCode;
    onSubmissionComplete?.({
      tenderId: tender.id, radicadoCode: receipt.radicadoCode, submittedAt: receipt.submittedAt,
      proposedValue: submittedPrice, receiptUrl: verifiedUrl || '',
    });
  }, [isOpen, receipt, submittedPrice, tender.id, verifiedUrl, onSubmissionComplete]);

  if (!isOpen) return null;

  const confirmedPrice = isValidOfferPrice(offerPrice, tender.budget_cop) ? offerPrice : null;
  const proposedBudget = offerDraft?.proposedBudget ?? confirmedPrice;
  const usableAttachments = Object.entries(userAttachments).filter(([, file]) => isUsableVaultAttachment(file, vaultDocs));
  const hasUnavailableVaultAttachments = usableAttachments.length < Object.keys(userAttachments).length;
  const attachments = Object.fromEntries(usableAttachments.filter(([id, file]) =>
    isCurrentOfferAttachment(id, file, activeDocs, proposedBudget)));
  const hasStaleAttachments = usableAttachments.length > Object.keys(attachments).length;

  // Clasificación de documentos
  const agentDocs = activeDocs.filter(d => d.source === 'agent_generated');
  const userRequiredDocs = activeDocs.filter(d => d.source === 'user_attached');
  const pliegoRefDocs = activeDocs.filter(d => d.source === 'pliego_reference');

  // Comprobar si la carta de presentación firmada está adjunta
  const signedLetterEntry = findSignedOfferLetter(attachments, activeDocs);
  const signedLetter = signedLetterEntry?.[1];
  const hasSignedLetter = Boolean(signedLetter);

  // Comprobar si hay algún documento requerido por el pliego que falte por adjuntar
  const missingMandatoryDocs = activeDocs.filter(doc => {
    if (!doc.mandatory || isOfferLetter(doc.id, doc)) return false;
    const previousPriceAttachment = userAttachments[doc.id]?.offerPrice !== undefined;
    return (doc.source === 'user_attached' || previousPriceAttachment)
      && !(attachments[doc.id]?.file || attachments[doc.id]?.fileDataUrl || attachments[doc.id]?.vaultDocumentId);
  });

  // Manejar carga de archivo para un documento específico
  const handleFileUpload = (docId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const priced = needsConfirmedOfferPrice(docId, activeDocs.find(doc => doc.id === docId));
    if (isSubmitting || (priced && proposedBudget === null)) return;
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      const attachInfo: AttachedFileInfo = {
        file,
        name: file.name,
        size: file.size,
        uploadedAt: new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
        ...(priced && proposedBudget !== null ? { offerPrice: proposedBudget } : {}),
      };

      onAttachmentsChange(prev => ({ ...prev, [docId]: attachInfo }));
      setValidationError(null);
      setErrorDetails(null);
    }
  };

  const handleDownloadDraftLetter = () => {
    if (confirmedPrice === null) return;
    const content = generateLetterOfOffer(company, tender, confirmedPrice);
    const mimeType = 'application/msword;charset=utf-8';
    const blob = new Blob([content], { type: mimeType });
    triggerFileDownload(blob, `FORMATOS_OFICIALES_${tender.process_number.replace(/[^a-zA-Z0-9_-]/g, '_')}.doc`);
  };

  // Re-verificar disponibilidad de la extensión manualmente
  const handleRefreshExtension = async () => {
    setIsCheckingExtension(true);
    const status = await checkExtensionAvailability();
    setExtensionStatus(status);
    setIsCheckingExtension(false);
  };


  const handlePrepareOffer = async (retry = false) => {
    if (isSubmitting || isSecop1) return;
    if (!targetEmail) {
      setValidationError('Inicia sesión en LicitIA para asociar el borrador con tu cuenta.');
      return;
    }
    if (!extensionReady) {
      setErrorDetails({
        code: 'EXTENSION_REQUIRED',
        message: 'Instala o recarga la extensión de LicitIA 1.2 y actualiza esta página para preparar la oferta.',
      });
      setShowInstallGuide(true);
      return;
    }
    if (!offerDraft) {
      if (confirmedPrice === null) {
        setValidationError('Confirma el precio de la oferta antes de prepararla.');
        return;
      }
      if (!hasSignedLetter) {
        setValidationError('Adjunta la carta de presentación firmada antes de preparar la oferta.');
        return;
      }
      if (missingMandatoryDocs.length > 0 || hasUnavailableVaultAttachments) {
        setValidationError(missingMandatoryDocs.length
          ? 'Completa los documentos obligatorios: ' + missingMandatoryDocs.map(doc => doc.title).join(', ') + '.'
          : 'Actualiza los soportes vencidos o retirados de la bóveda.');
        return;
      }
    }
    setValidationError(null);
    setErrorDetails(null);
    setIsSubmitting(true);
    try {
      if (offerDraft && offerDraft.phase !== 'collecting') {
        setOfferDraft(await reopenOfferDraft(offerScope, offerDraft.id, { focus: !retry, retry }));
        return;
      }

      const currentVault = loadCompanyVault(company.nit, accountId);
      const sourceFiles = activeDocs.flatMap(doc => {
        const file = attachments[doc.id];
        return file && !isOfferLetter(doc.id, doc) ? [{ id: doc.id, requirement: doc.title, file }] : [];
      });
      if (signedLetterEntry) {
        const [id, file] = signedLetterEntry;
        sourceFiles.unshift({
          id, file, requirement: activeDocs.find(doc => doc.id === id || isOfferLetter(doc.id, doc))?.title ?? 'Carta de presentación',
        });
      }

      const files: OfferFile[] = [];
      for (const { id, requirement, file } of sourceFiles) {
        if (offerDraft && !offerDraft.documents.some(doc => doc.id === id && doc.status === 'pending')) continue;
        if (!isUsableVaultAttachment(file, currentVault)) {
          throw new Error('Actualiza el soporte de bóveda ' + file.name + ' antes de preparar la oferta.');
        }
        const blob = await readAttachment(file, currentVault, company.nit, accountId);
        if (!blob) throw new Error('Vuelve a adjuntar ' + file.name + ' para preparar la oferta.');
        const sourceDoc = currentVault.find(doc => doc.id === file.vaultDocumentId);
        let expiresOn = sourceDoc?.expiryDate?.slice(0, 10);
        if (!expiresOn && sourceDoc?.issuedDate && !sourceDoc.documentKind && sourceDoc.category === 'juridicos'
            && getVaultDocumentKind(sourceDoc) !== 'rut') {
          const issued = Date.parse(sourceDoc.issuedDate.slice(0, 10));
          if (Number.isFinite(issued)) expiresOn = new Date(issued + 30 * 86400000).toISOString().slice(0, 10);
        }
        files.push({ id, requirement, name: file.name, blob, expiresOn });
      }
      const price = offerDraft?.proposedBudget ?? confirmedPrice;
      if (price === null) throw new Error('Confirma el precio de la oferta.');
      await prepareOfferDraft({
        ...offerScope, providerName: company.name, processNumber: tender.process_number, secopId: tender.secop_id,
        sourcePlatform: tender.source_platform, processUrl: tender.process_url, proposedBudget: price,
      }, files, setOfferDraft);
    } catch (error) {
      setErrorDetails({ message: error instanceof Error ? error.message : 'No se pudo preparar la oferta. Intenta retomarla.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDownloadReceipt = () => {
    if (!receipt) return;
    const contents = [
      'Resumen de seguimiento de LicitIA',
      'Proceso ' + tender.process_number,
      'Radicado SECOP II ' + receipt.radicadoCode,
      'Fecha de presentación ' + submissionTimestamp,
      verifiedUrl ?? '',
    ].filter(Boolean).join('\n');
    triggerFileDownload(new Blob([contents], { type: 'text/plain;charset=utf-8' }), 'RADICADO_' + receipt.radicadoCode + '.txt');
  };

  // Descargar ZIP completo
  const handleDownloadCompleteZip = async () => {
    if (submittedPrice === null) return;
    try {
      const zipBlob = await generateDossierZip(company, tender, {
        offerPrice: submittedPrice,
        signedLetter,
        attachedFiles: attachments,
        customDocs: activeDocs,
      });
      triggerFileDownload(zipBlob, `EXPEDIENTE_RADICADO_${tender.process_number.replace(/[^a-zA-Z0-9_-]/g, '_')}.zip`);
    } catch (err) {
      console.error('Error generando zip de postulación:', err);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/80 backdrop-blur-sm p-4 overflow-y-auto animate-in fade-in duration-200">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 w-full max-w-4xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        
        {/* CABECERA */}
        <div className="px-6 py-5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center font-bold shadow-md shadow-blue-500/20">
              <SendHorizontal className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Preparación de la oferta
                </h2>
                <span className={`px-2 py-0.5 text-[10px] font-bold rounded-md border ${
                  isSecop1 
                    ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300' 
                    : 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300'
                }`}>
                  {tender.source_platform.replace('_', ' ')}
                </span>
                <span className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                  {activeDocs.length} Documentos
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-xl">
                Proceso: <span className="font-semibold text-slate-800 dark:text-slate-200">{tender.process_number}</span> • Entidad: <span className="font-semibold text-slate-800 dark:text-slate-200">{tender.entity_name}</span>
              </p>
            </div>
          </div>

          <button 
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* CUERPO PRINCIPAL */}
        <div className="flex-1 p-6 overflow-y-auto space-y-6">
          
          {!isCompleted ? (
            <>
              {/* INSIGNIA DE ESTADO DE LA EXTENSIÓN DE NAVEGADOR */}
              <div className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 flex-wrap transition-all ${
                extensionStatus.installed
                  ? 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800/80 text-emerald-900 dark:text-emerald-200'
                  : 'bg-indigo-50/80 dark:bg-indigo-950/30 border-indigo-200 dark:border-indigo-800 text-indigo-900 dark:text-indigo-200'
              }`}>
                <div className="flex items-center gap-2.5">
                  <div className={`w-8 h-8 rounded-xl flex items-center justify-center ${
                    extensionStatus.installed ? 'bg-emerald-600 text-white' : 'bg-indigo-600 text-white'
                  }`}>
                    <Chrome className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold">
                        {extensionReady ? 'Asistente de SECOP II conectado' : 'Asistente de preparación de ofertas'}
                      </span>
                      {extensionStatus.installed && (
                        <span className="px-2 py-0.5 text-[9.5px] font-bold rounded-full bg-emerald-200/70 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300">
                          v{extensionStatus.version || '1.0.0'}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] opacity-80 mt-0.5">
                      {extensionReady
                        ? 'LicitIA carga y guarda los anexos en SECOP II. Sigue el resultado desde esta pantalla.'
                        : 'Instala o actualiza la extensión de LicitIA y recarga esta página.'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={handleRefreshExtension}
                    disabled={isCheckingExtension}
                    className="p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/5 text-xs font-semibold flex items-center gap-1 transition-colors"
                    title="Verificar conexión con la extensión"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isCheckingExtension ? 'animate-spin' : ''}`} />
                    <span className="text-[10.5px]">Comprobar</span>
                  </button>

                  {!extensionReady && (
                    <button
                      onClick={() => setShowInstallGuide(true)}
                      className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1 shadow-xs transition-colors"
                    >
                      <HelpCircle className="w-3.5 h-3.5" />
                      <span>Cómo instalar (30s)</span>
                    </button>
                  )}
                </div>
              </div>

              {/* BANNER DE IDENTIDAD Y VALIDACIÓN DE CORREO */}
              <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5">
                  <div className="p-1.5 rounded-lg bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400">
                    <Lock className="w-4 h-4" />
                  </div>
                  <div>
                    <span className="font-bold text-slate-900 dark:text-white">Validación de Correo y Seguridad Jurídica:</span>
                    <span className="ml-1.5 font-mono font-bold text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/80 px-2 py-0.5 rounded-md border border-blue-200 dark:border-blue-800">
                      {targetEmail}
                    </span>
                  </div>
                </div>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 hidden sm:inline">
                  Verificación de correspondencia con la sesión de SECOP II
                </span>
              </div>

              {/* RESUMEN DE LA OFERTA */}
              <div className="p-4 rounded-2xl bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-slate-900 dark:to-slate-900 border border-blue-100 dark:border-slate-800 flex items-center justify-between gap-4 flex-wrap">
                <div>
                  <span className="text-[10px] font-bold uppercase text-slate-400">Proponente Oficial</span>
                  <p className="text-xs font-bold text-slate-900 dark:text-white">{company.name} (NIT {company.nit})</p>
                </div>

                <div>
                  <span className="text-[10px] font-bold uppercase text-slate-400">Valor Propuesta Económica</span>
                  <p className="text-sm font-mono font-bold text-blue-600 dark:text-blue-400">
                    {proposedBudget === null ? 'Por confirmar' : `${formatOfferPrice(proposedBudget)} COP`}
                  </p>
                </div>

                <div>
                  <span className="text-[10px] font-bold uppercase text-slate-400">Plataforma Oficial</span>
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">{tender.source_platform.replace('_', ' ')}</p>
                </div>

                {tender.process_url && (
                  <a
                    href={tender.process_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 font-semibold hover:underline"
                  >
                    <span>Ver en SECOP</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>

              {/* ERRORES DE RADICACIÓN O CORREO NO COINCIDE */}
              {errorDetails && (
                <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border-2 border-rose-400 dark:border-rose-700/80 space-y-3 text-xs text-rose-900 dark:text-rose-200">
                  <div className="flex items-start gap-3">
                    <div className="p-1.5 rounded-xl bg-rose-600 text-white font-bold flex-shrink-0 mt-0.5">
                      <AlertTriangle className="w-4 h-4" />
                    </div>
                    <div className="flex-1">
                      <p className="font-bold">
                        {errorDetails.code === 'EMAIL_MISMATCH' 
                          ? 'Protección de Identidad: El correo de SECOP II no coincide'
                          : errorDetails.code === 'NO_SECOP_SESSION'
                            ? 'Sesión no iniciada en SECOP II'
                            : errorDetails.code === 'EXTENSION_REQUIRED'
                              ? 'Actualiza la extensión de LicitIA'
                              : 'No se pudo completar la preparación'}
                      </p>
                      <p className="text-[11.5px] text-rose-800 dark:text-rose-300 mt-1 leading-relaxed">
                        {errorDetails.message}
                      </p>
                    </div>
                  </div>

                  {errorDetails.code === 'EXTENSION_REQUIRED' && (
                    <div className="pt-2 flex items-center gap-2 border-t border-rose-200 dark:border-rose-900/60 flex-wrap">
                      <button
                        onClick={() => setShowInstallGuide(true)}
                        className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1.5 transition-colors shadow-xs"
                      >
                        <Chrome className="w-3.5 h-3.5" />
                        <span>Ver Cómo Activar el Asistente (30s)</span>
                      </button>
                      <button
                        onClick={handleRefreshExtension}
                        disabled={isCheckingExtension}
                        className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold flex items-center gap-1 transition-colors"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isCheckingExtension ? 'animate-spin' : ''}`} />
                        <span>Ya lo activé, Comprobar</span>
                      </button>
                    </div>
                  )}

                  {errorDetails.code === 'NO_SECOP_SESSION' && (
                    <div className="pt-2 flex items-center gap-2 border-t border-rose-200 dark:border-rose-900/60">
                      <a
                        href="https://community.secop.gov.co/STS/Users/Login/Index"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center gap-1.5 transition-colors"
                      >
                        <span>Abrir SECOP II e Iniciar Sesión</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                      <span className="text-[11px] text-rose-700 dark:text-rose-400">
                        Una vez iniciada tu sesión en SECOP II, vuelve aquí y presiona "Reintentar Radicación".
                      </span>
                    </div>
                  )}

                  {errorDetails.code === 'EMAIL_MISMATCH' && (
                    <div className="p-3 rounded-xl bg-white/70 dark:bg-slate-900/70 border border-rose-200 dark:border-rose-800 text-[11px] space-y-1">
                      <p>• Correo detectado en SECOP II: <strong className="font-mono text-rose-700 dark:text-rose-300">{errorDetails.secopEmailFound}</strong></p>
                      <p>• Correo registrado en LicitIA: <strong className="font-mono text-blue-700 dark:text-blue-300">{errorDetails.expectedEmail}</strong></p>
                      <p className="text-slate-500 dark:text-slate-400 pt-1">
                        Para proteger a tu empresa de radicar bajo una persona jurídica equivocada, debes iniciar sesión en SECOP II con el mismo correo registrado.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* ALERTA DE ERROR DE VALIDACIÓN LOCAL */}
              {validationError && (
                <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border-2 border-rose-400 dark:border-rose-700/80 flex items-start gap-3 text-xs text-rose-900 dark:text-rose-200">
                  <div className="p-1.5 rounded-xl bg-rose-600 text-white font-bold flex-shrink-0 mt-0.5">
                    <AlertTriangle className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="font-bold">No es posible proceder con la radicación</p>
                    <p className="text-[11.5px] text-rose-800 dark:text-rose-300 mt-0.5 leading-relaxed">
                      {validationError}
                    </p>
                  </div>
                </div>
              )}


              {(isSubmitting || isCheckingDraft || offerDraft) && (
                <section aria-label="Estado del borrador en SECOP II" className="space-y-3 rounded-2xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-100">
                  {offerDraft?.phase === 'awaiting_confirmation' && <h3 className="font-bold text-emerald-800 dark:text-emerald-300">Oferta lista para confirmar</h3>}
                  <p role="status" className="font-semibold">
                    {offerDraft?.message || (isSubmitting ? 'Guardando la preparación…' : 'Buscando un borrador guardado…')}
                  </p>
                  {offerDraft && (
                    <>
                      <p className="text-xs">Borrador {offerDraft.draftName} · {formatOfferPrice(offerDraft.proposedBudget)}</p>
                      <p className="text-xs font-semibold">{offerDraft.documents.filter(doc => doc.status === 'verified').length} de {offerDraft.documents.length} anexos guardados en SECOP II</p>
                      <ul className="space-y-1 text-xs">
                        {offerDraft.documents.map(doc => (
                          <li key={doc.id} className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
                            <span className="break-all">{doc.name}</span>
                            <span className="font-semibold">
                              {doc.status === 'verified' ? 'Guardado en SECOP II'
                                : doc.status === 'expired' ? 'Vencido'
                                : doc.status === 'failed' ? 'Falló la carga'
                                : doc.status === 'review' ? 'Requiere revisión'
                                : doc.status === 'attached' ? 'Anexado · falta guardar'
                                : doc.status === 'selected' ? 'Cargando en SECOP II'
                                : doc.status === 'stored' ? 'Pendiente de anexar' : 'Pendiente de cargar'}
                            </span>
                            {doc.detail && <p className="w-full text-xs text-slate-700 dark:text-slate-300">{doc.detail}</p>}
                          </li>
                        ))}
                      </ul>
                      {(offerDraft.saveStatus === 'failed' || offerDraft.documents.some(doc => doc.status === 'failed' || doc.status === 'review')) && (
                        <button type="button" disabled={isSubmitting} onClick={() => void handlePrepareOffer(true)}
                          className="rounded-lg border border-blue-300 px-3 py-1.5 text-xs font-semibold hover:bg-blue-100 disabled:opacity-50 dark:border-blue-700 dark:hover:bg-blue-900">
                          Reintentar pendientes
                        </button>
                      )}
                    </>
                  )}
                </section>
              )}

              <OfferPriceEditor tender={tender} offerPrice={proposedBudget} onConfirmOfferPrice={onConfirmOfferPrice}
                disabled={isSubmitting || Boolean(offerDraft)} hasPricedAttachments={Object.values(userAttachments).some(file => file.offerPrice !== undefined)} />
              {(hasStaleAttachments || hasUnavailableVaultAttachments) && (
                <p className="rounded-xl bg-amber-50 p-3 text-xs font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  {hasStaleAttachments && 'Vuelve a adjuntar los documentos vinculados al precio anterior. '}
                  {hasUnavailableVaultAttachments && 'Reemplaza los soportes vencidos o retirados de la bóveda.'}
                </p>
              )}

              {/* BANNER DE REQUISITO: CARTA DE PRESENTACIÓN PENDIENTE */}
              {!hasSignedLetter && (
                <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border-2 border-amber-400 dark:border-amber-700/80 flex items-center justify-between gap-4 flex-wrap">
                  <div className="flex items-start gap-3">
                    <div className="p-2 rounded-xl bg-amber-500 text-white font-bold mt-0.5 flex-shrink-0 shadow-xs">
                      <AlertTriangle className="w-5 h-5" />
                    </div>
                    <div>
                      <p className="font-bold text-amber-950 dark:text-amber-200 text-xs">
                        Requisito Obligatorio: Carta de Presentación Firmada
                      </p>
                      <p className="text-[11.5px] text-amber-900/80 dark:text-amber-300/80 mt-0.5">
                        Para radicar formalmente en SECOP es indispensable adjuntar la Carta de Presentación o Formatos Oficiales firmados en PDF por el Representante Legal.
                      </p>
                    </div>
                  </div>

                  <label className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl shadow-xs cursor-pointer flex items-center gap-1.5 transition-colors flex-shrink-0">
                    <Paperclip className="w-4 h-4" />
                    <span>Adjuntar Carta Firmada (.PDF)</span>
                    <input 
                      type="file" 
                      disabled={confirmedPrice === null || isSubmitting}
                      onChange={(e) => {
                        const letterDoc = activeDocs.find(d => isOfferLetter(d.id, d)) || { id: 'letter' };
                        handleFileUpload(letterDoc.id, e);
                      }} 
                      accept=".pdf,.doc,.docx" 
                      className="hidden" 
                    />
                  </label>
                </div>
              )}

              {/* LISTA DE VERIFICACIÓN DE EXPEDIENTE */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Layers className="w-4 h-4 text-blue-600" />
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      Documentos del expediente ({activeDocs.length})
                    </h3>
                  </div>

                  <button
                    type="button"
                    onClick={handleDownloadDraftLetter}
                    disabled={confirmedPrice === null}
                    className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 flex items-center gap-1 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Descargar borrador para firma</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {activeDocs.map((doc) => {
                    const isLetterDoc = isOfferLetter(doc.id, doc);
                    const userAtt = attachments[doc.id];
                    const isAttached = isLetterDoc ? hasSignedLetter : !!userAtt;
                    const fileName = userAtt ? userAtt.name : isLetterDoc && signedLetter ? signedLetter.name : doc.filename;

                    return (
                      <div 
                        key={doc.id}
                        className={`p-3.5 rounded-2xl border transition-all flex items-start justify-between gap-3 ${
                          isAttached 
                            ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800' 
                            : doc.mandatory 
                              ? 'bg-rose-50/40 dark:bg-rose-950/20 border-rose-200 dark:border-rose-900/60' 
                              : 'bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        <div className="flex items-start gap-2.5 flex-1 min-w-0">
                          <div className={`p-1.5 rounded-lg mt-0.5 flex-shrink-0 ${
                            isAttached 
                              ? 'bg-emerald-500 text-white' 
                              : doc.mandatory 
                                ? 'bg-rose-500 text-white' 
                                : 'bg-slate-300 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                          }`}>
                            {isAttached ? <Check className="w-3.5 h-3.5" /> : <Paperclip className="w-3.5 h-3.5" />}
                          </div>

                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 truncate max-w-[200px]">
                                {doc.title}
                              </span>
                              {doc.mandatory && (
                                <span className="text-[9px] px-1.5 py-0.2 rounded bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 font-bold">
                                  Obligatorio
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                              {fileName}
                            </p>
                          </div>
                        </div>

                        <div className="flex-shrink-0">
                          <label 
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-semibold cursor-pointer flex items-center gap-1"
                            title="Cargar / Cambiar archivo"
                          >
                            <Paperclip className="w-3.5 h-3.5" />
                            {isLetterDoc && !hasSignedLetter && <span className="text-[10px]">Adjuntar</span>}
                            <input type="file" disabled={isSubmitting || (proposedBudget === null && needsConfirmedOfferPrice(doc.id, doc))} onChange={(e) => handleFileUpload(doc.id, e)} accept=".pdf,.doc,.docx" className="hidden" />
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* SECCIÓN DE CONFIRMACIÓN */}
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                  <span className="font-bold text-slate-900 dark:text-white">Verificación de Capacidad Habilitante</span>
                </div>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed text-[11.5px]">
                  {isSecop1
                    ? 'Abre SECOP I para consultar las instrucciones de la entidad.'
                    : 'Cuando LicitIA confirme el guardado, abre el borrador en SECOP II y confirma el envío. El radicado aparecerá aquí.'}
                </p>
              </div>
            </>
          ) : (
            /* ESTADO FINAL: OFERTA RADICADA SATISFACTORIAMENTE */
            <div className="py-6 px-4 text-center space-y-5">
              <div className="w-16 h-16 rounded-3xl bg-emerald-100 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto shadow-sm">
                <CheckCircle2 className="w-10 h-10" />
              </div>

              <div className="space-y-2 max-w-md mx-auto">
                <span className="px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                  OFERTA PRESENTADA EN SECOP II
                </span>
                <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                  Oferta Presentada en {tender.source_platform.replace('_', ' ')}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  SECOP II muestra la oferta de <strong>{tender.entity_name}</strong> como Presentada.
                </p>
              </div>

              {/* TARJETA DE RADICADO OFICIAL */}
              <div className="p-5 rounded-3xl bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 max-w-md mx-auto space-y-3 text-center">
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                    Código Oficial de Radicación (SECOP II)
                  </span>
                  <p className="text-2xl font-mono font-black text-emerald-900 dark:text-emerald-200 mt-0.5 tracking-wide">
                    {radicadoCode}
                  </p>
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-300 pt-2 border-t border-emerald-200 dark:border-emerald-800/80 space-y-0.5">
                  <p>Fecha de presentación: <strong>{submissionTimestamp}</strong></p>
                  <p>Precio confirmado en LicitIA: <strong>{submittedPrice === null ? '—' : formatOfferPrice(submittedPrice)}</strong></p>
                </div>
              </div>

              {/* BOTONES DE DESCARGA POST-RADICACIÓN */}
              <div className="flex items-center justify-center gap-3 flex-wrap pt-2">
                <button
                  onClick={handleDownloadReceipt}
                  className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-bold text-xs shadow-xs hover:bg-slate-800 transition-colors"
                >
                  <Printer className="w-4 h-4" />
                  <span>Descargar resumen</span>
                </button>

                {hasSignedLetter && missingMandatoryDocs.length === 0 && <button
                  onClick={handleDownloadCompleteZip}
                  className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-xs transition-colors"
                >
                  <Archive className="w-4 h-4" />
                  <span>Descargar expediente (.ZIP)</span>
                </button>}

                {(verifiedUrl || tender.process_url) && (
                  <a
                    href={verifiedUrl || tender.process_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 transition-colors"
                  >
                    <span>Ver en Portal SECOP</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </div>
          )}

        </div>

        {/* PIE DE PÁGINA / BOTONES DE ACCIÓN */}
        {!isCompleted && (
          <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-500 hover:text-slate-800 rounded-xl"
            >
              Cerrar
            </button>

            <div className="flex items-center gap-2">
              {!isSecop1 && <button
                type="button"
                onClick={() => void handlePrepareOffer()}
                disabled={isSubmitting || isCheckingDraft || (extensionReady && !offerDraft && confirmedPrice === null)}
                className={`flex items-center gap-2 px-6 py-2.5 rounded-xl shadow-xs transition-all font-bold text-xs disabled:opacity-50 ${
                  !hasSignedLetter
                    ? 'bg-amber-600 hover:bg-amber-700 text-white shadow-amber-500/20'
                    : !extensionStatus.installed
                      ? 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-indigo-500/20'
                      : 'bg-emerald-600 hover:bg-emerald-700 text-white hover:scale-105 shadow-emerald-500/20'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Guardando preparación…</span>
                  </>
                ) : (
                  <>
                    <SendHorizontal className="w-4 h-4" />
                    <span>
                      {offerDraft?.phase === 'awaiting_confirmation' ? 'Abrir SECOP II para confirmar'
                        : offerDraft ? 'Retomar en SECOP II' : extensionReady ? 'Preparar oferta en SECOP II' : 'Activar asistente'}
                    </span>
                  </>
                )}
              </button>}
            </div>
          </div>
        )}

      </div>

      {/* MODAL GUÍA DE INSTALACIÓN DEL ASISTENTE DE CHROME (SIMPLIFICADA) */}
      {showInstallGuide && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden p-6 space-y-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2.5 rounded-2xl bg-blue-600 text-white shadow-md shadow-blue-500/20">
                  <Chrome className="w-6 h-6" />
                </div>
                <div>
                  <h4 className="font-bold text-sm text-slate-900 dark:text-white">
                    Asistente de SECOP II
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Preparación asistida y confirmación en SECOP II
                  </p>
                </div>
              </div>
              <button 
                onClick={() => setShowInstallGuide(false)}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* CÓMO SERÁ EN PRODUCCIÓN (1 CLIC) */}
            {chromeStoreUrl ? (
              <div className="space-y-3">
                <a
                  href={chromeStoreUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-3.5 px-5 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white font-bold text-xs flex items-center justify-center gap-2.5 shadow-lg shadow-blue-500/25 transition-all hover:scale-[1.01]"
                >
                  <Chrome className="w-5 h-5" />
                  <span>Añadir Asistente a Chrome (1 Clic)</span>
                  <ExternalLink className="w-4 h-4" />
                </a>
                <p className="text-[11px] text-center text-slate-500 dark:text-slate-400">
                  Una vez añadida desde la Chrome Web Store, regresa aquí y presiona <strong>"Ya la cargué, Comprobar"</strong>.
                </p>
              </div>
            ) : (
              <div className="p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 text-xs">
                <div className="flex items-center gap-2 text-emerald-800 dark:text-emerald-300 font-bold mb-1">
                  <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>En Producción (Para tus clientes finales):</span>
                </div>
                <p className="text-[11.5px] text-emerald-900/80 dark:text-emerald-200/80 leading-relaxed">
                  Tus usuarios la instalarán con <strong>1 solo clic</strong> desde la Chrome Web Store oficial (presionando el botón azul <em>"Añadir a Chrome"</em>), sin pasos técnicos ni modo desarrollador.
                </p>
              </div>
            )}

            {/* PASOS RÁPIDOS PARA PRUEBAS (AHORA MISMO) */}
            <div className="space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                {chromeStoreUrl ? 'O prueba en modo desarrollo local:' : 'Para probarla ahora en tu equipo (30 segundos):'}
              </p>

              <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-blue-600 text-white font-bold text-[10px] flex items-center justify-center flex-shrink-0 mt-0.5">1</span>
                <div>
                  <p className="font-bold text-slate-900 dark:text-white">Abre extensiones en tu Chrome:</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Ve a <code className="bg-slate-200 dark:bg-slate-700 px-1 py-0.5 rounded font-mono font-bold text-slate-800 dark:text-slate-200">chrome://extensions</code> y activa el <strong>Modo de desarrollador</strong> arriba a la derecha.
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-blue-600 text-white font-bold text-[10px] flex items-center justify-center flex-shrink-0 mt-0.5">2</span>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-slate-900 dark:text-white">Presiona "Cargar descomprimida" y pega la ruta:</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Copia la ruta de la carpeta con este botón y pégala en el explorador de archivos:
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      onClick={handleCopyPath}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold text-xs shadow-xs transition-all ${
                        copiedPath 
                          ? 'bg-emerald-600 text-white' 
                          : 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 hover:bg-slate-800'
                      }`}
                    >
                      {copiedPath ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedPath ? '¡Ruta copiada al portapapeles!' : 'Copiar ruta de la carpeta'}</span>
                    </button>
                    <span className="text-[10px] font-mono text-slate-400 truncate hidden sm:inline">
                      apps/extension
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-2 flex items-center justify-between border-t border-slate-100 dark:border-slate-800">
              <span className="text-[11px] text-slate-400">
                Solo necesitas hacer este paso una vez.
              </span>
              <button
                onClick={() => {
                  setShowInstallGuide(false);
                  handleRefreshExtension();
                }}
                className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5"
              >
                <span>Ya la cargué, Comprobar</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
