import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { 
  Building2, 
  Calendar, 
  CheckCircle2, 
  AlertTriangle, 
  XCircle, 
  FileText, 
  Send, 
  TrendingUp, 
  DollarSign, 
  ShieldCheck, 
  ChevronRight, 
  Search, 
  SlidersHorizontal,
  Layers,
  Sun,
  Moon,
  FileCheck,
  Download,
  HelpCircle,
  Briefcase,
  ExternalLink,
  Check,
  Building,
  Scale,
  PieChart,
  ArrowRight,
  Plus,
  Edit3,
  X,
  RefreshCw,
  AlertCircle,
  HelpCircle as QuestionIcon,
  Users,
  User,
  UploadCloud,
  LogOut,
  CreditCard,
  Globe2,
  Sparkles,
  Loader2,
  Database,
  Archive,
  SendHorizontal,
  Clock,
  Bot,
  Trash2,
  Inbox,
  Folder,
  LayoutGrid,
  FileSpreadsheet,
  CheckSquare,
  Copy,
  Lock,
  Radio,
  BarChart3,
  Zap,
  Bell,
  Bookmark
} from 'lucide-react';
import { AuthModal } from './components/AuthModal';
import { LandingPage } from './components/LandingPage';
import { TermsPage } from './components/TermsPage';
import { PrivacyPage } from './components/PrivacyPage';
import { OnboardingWizard } from './components/OnboardingWizard';
import { SubscriptionModal } from './components/SubscriptionModal';
import { DossierModal } from './components/DossierModal';
import { SubmissionWizardModal } from './components/SubmissionWizardModal';
import { ApplicationsHistoryModal } from './components/ApplicationsHistoryModal';
import { ContractsModal } from './components/ContractsModal';
import { CompanyVaultModal } from './components/CompanyVaultModal';
import { PlanGateModal, GateFeatureType } from './components/PlanGateModal';
import { ConsortiumSimulatorModal } from './components/ConsortiumSimulatorModal';
import { MarketIntelligenceModal } from './components/MarketIntelligenceModal';
import { EmailAlertsModal } from './components/EmailAlertsModal';
import { SupportHelpModal } from './components/SupportHelpModal';
import { SimilarTendersDeck } from './components/SimilarTendersDeck';
import { DashboardSidebar } from './components/dashboard/DashboardSidebar';
import { DashboardTopBar } from './components/dashboard/DashboardTopBar';
import { DashboardPageHeader } from './components/dashboard/DashboardPageHeader';
import { ModalityFiltersBar, ModalityOption } from './components/dashboard/ModalityFiltersBar';
import { ResultsControlBar, SortOption, ViewMode } from './components/dashboard/ResultsControlBar';
import { TenderGridCard } from './components/dashboard/TenderGridCard';
import { TenderDetailDrawer } from './components/dashboard/TenderDetailDrawer';
import { formatCOP } from './components/dashboard/tenderCategories';
import capitolioHeroImg from './assets/capitolio_colombia.webp';
import { 
  getSavedTenders, 
  getSavedTenderIds, 
  toggleSaveTender, 
  recordUserSearch, 
  recordTenderView, 
  getRecentSearches, 
  getRecentViewedTenders, 
  SAVED_TENDERS_CHANGE_EVENT 
} from './services/savedTendersService';
import { 
  getPersonalizedRecommendations, 
  findSimilarTenders, 
  RecommendedTender 
} from './services/recommendationService';
import { loadCompanyVault, VaultDocument } from './services/companyVaultService';
import { localWorkspaceCompanies, normalizeCompanyKey, refreshCompanyWorkspace, workspaceChanged } from './services/companyWorkspace';
import { fetchTestPlanAccess, type TestPlanAccess } from './services/payments';
import { 
  PlanId, 
  PLAN_LIMITS_MAP, 
  syncPlanWithServer,
  getMonthlyEvaluationsUsage, 
  recordTenderEvaluation, 
  canEvaluateTender 
} from './services/planRestrictions';
import { 
  getApplicationsHistory, 
  addApplicationRecord, 
  ApplicationRecord 
} from './services/submissionsService';
import { RequiredDossierDoc, AttachedFileInfo, getTenderRequiredDocuments } from './services/dossierGenerator';
import { isValidOfferPrice } from './services/offerPricing';
import { getRupExemptModality, matchesTenderModality, type TenderModality } from './services/procurementModalities';
import {
  supabase, signOutUser, getUserProfile, getCurrentUser,
  hasPendingProponentOnboarding, setPendingProponentOnboarding,
} from './services/supabase';
import type { User as SupabaseUser } from '@supabase/supabase-js';
import { 
  TenderDTO, 
  fetchLiveTenders, 
  fetchTenderPages,
  type TenderPageOffsets,
  queryTenderAssistant, 
  formatFriendlyDate, 
  resolveSecopUrl,
  clearClientTendersCache,
  fetchSecopTenderById
} from './services/api';
import { 
  formatProcurementTitle, 
  formatEntityName 
} from './lib/procurementTextFormatter';

interface CompanyProfile {
  name: string;
  nit: string;
  sector: string;
  current_assets: number;     // Activo Corriente
  current_liabilities: number; // Pasivo Corriente
  total_assets: number;       // Activo Total
  total_liabilities: number;   // Pasivo Total
  operating_income: number;   // Utilidad Operacional
  interest_expense: number;   // Gastos de Intereses
  smmlv_experience: number;   // SMMLV Acumulados RUP
  unspsc_codes: string[];     // Códigos UNSPSC Acreditados
  email?: string;
  phone?: string;
  city?: string;
  address?: string;
  legal_rep_name?: string;
  legal_rep_id?: string;
  onboarding_route?: 'with_rup' | 'without_rup_minima_cuantia';
  proponent_type?: 'natural' | 'juridica';
  has_rup?: boolean;
  veracity_confirmed?: boolean;
  can_access_minima_cuantia?: boolean;
  profile_completeness?: number;
  declared_activity?: string;
  tax_status?: string;
  has_secop_account?: boolean;
}

interface EvaluatedTender extends TenderDTO {
  compatibility_score: number;
  verdict: 'RECOMMENDED' | 'RISKY' | 'NOT_RECOMMENDED';
  financial_compliance: {
    liquidity: { value: number; required: number; passes: boolean; gap: number };
    debt: { value: number; max_allowed: number; passes: boolean; gap: number };
  };
  experience_compliance: {
    smmlv_accumulated: number;
    smmlv_required: number;
    unspsc_matched: string[];
    unspsc_missing: string[];
    passes: boolean;
    smmlv_gap: number;
  };
  executive_summary: string;
  reasons: string[];
  risks: string[];
  missing_requirements: string[];
  strategy_recommendation: string;
  required_documents: string[];
}

function renderInlineMarkdown(text: string) {
  const parts = text.split(/(\*\*.*?\*\*)/g);
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={index} className="font-bold text-slate-900 dark:text-slate-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part;
  });
}

function renderMessageContent(content: string) {
  const lines = content.split('\n');
  return (
    <div className="space-y-1.5 text-xs leading-relaxed">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={idx} className="h-0.5" />;

        // Encabezados con estilo
        if (trimmed.startsWith('### ') || trimmed.startsWith('#### ')) {
          const headerText = trimmed.replace(/^#{3,4}\s+/, '');
          return (
            <div key={idx} className="font-bold text-xs text-blue-900 dark:text-blue-300 mt-2 pt-1 border-t border-slate-200/60 dark:border-slate-800/80 flex items-center gap-1.5">
              <span>{headerText}</span>
            </div>
          );
        }

        // Viñetas con viñeta de color
        if (trimmed.startsWith('* ') || trimmed.startsWith('- ') || trimmed.startsWith('• ')) {
          const bulletText = trimmed.replace(/^(\*|-|•)\s+/, '');
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-1 text-slate-700 dark:text-slate-300">
              <span className="text-blue-600 dark:text-blue-400 font-bold mt-0.5">•</span>
              <span className="flex-1">{renderInlineMarkdown(bulletText)}</span>
            </div>
          );
        }

        // Listas numeradas
        const numMatch = trimmed.match(/^(\d+)\.\s+(.*)/);
        if (numMatch) {
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-1 text-slate-700 dark:text-slate-300">
              <span className="text-blue-600 dark:text-blue-400 font-bold text-[11px] min-w-[16px]">{numMatch[1]}.</span>
              <span className="flex-1">{renderInlineMarkdown(numMatch[2])}</span>
            </div>
          );
        }

        return (
          <p key={idx} className="text-slate-700 dark:text-slate-300">
            {renderInlineMarkdown(trimmed)}
          </p>
        );
      })}
    </div>
  );
}

export default function App() {
  const [account, setAccount] = useState<SupabaseUser | null>(null);
  const [newAccountId, setNewAccountId] = useState<string>();
  useEffect(() => {
    let version = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      const current = ++version;
      clearTimeout(timer);
      if (!session?.user || session.user.is_anonymous) {
        setAccount(null);
        setNewAccountId(undefined);
        return;
      }
      setAccount(previous => previous?.id === session.user.id ? previous : null);
      // Consultar Auth fuera de su callback para evitar bloquear el refresco.
      timer = setTimeout(() => {
        void getCurrentUser().catch(() => null).then(verified => {
          if (current === version) setAccount(verified?.id === session.user.id ? verified : null);
        });
      }, 0);
    });
    return () => {
      version++;
      clearTimeout(timer);
      subscription.unsubscribe();
    };
  }, []);

  return (
    <LicitiaApp key={account?.id ?? 'guest'} account={account}
      startOnboarding={Boolean(account && newAccountId === account.id)}
      onAuthenticated={(user, isNewUser) => {
        if (isNewUser) setNewAccountId(user.id);
      }}
    />
  );
}

function LicitiaApp({ account, startOnboarding, onAuthenticated }: {
  account: SupabaseUser | null;
  startOnboarding: boolean;
  onAuthenticated: (user: SupabaseUser, isNewUser?: boolean) => void;
}) {
  const accountId = account?.id;
  const [linkedProcessId] = useState(() => {
    const id = new URLSearchParams(window.location.search).get('proceso');
    return id && /^CO1\.REQ\.\d{1,20}$/.test(id) ? id : null;
  });
  const [linkedTender, setLinkedTender] = useState<TenderDTO | null>(null);
  const [linkedTenderMessage, setLinkedTenderMessage] = useState('');
  useEffect(() => {
    if (!accountId || !linkedProcessId) return;
    const controller = new AbortController();
    setLinkedTenderMessage('Consultando el expediente en SECOP II…');
    void fetchSecopTenderById(linkedProcessId, controller.signal).then(tender => {
      if (controller.signal.aborted) return;
      setLinkedTender(tender);
      setLinkedTenderMessage(tender ? '' : 'No se encontró el expediente en SECOP II.');
    }).catch(() => {
      if (!controller.signal.aborted) setLinkedTenderMessage('No se pudo consultar el expediente. Recarga la página para reintentar.');
    });
    return () => controller.abort();
  }, [accountId, linkedProcessId]);
  const [currentView, setCurrentView] = useState<'landing' | 'dashboard' | 'terms' | 'privacy'>(account ? 'dashboard' : 'landing');
  const [previousView, setPreviousView] = useState<'landing' | 'dashboard'>(account ? 'dashboard' : 'landing');
  const [isDarkMode, setIsDarkMode] = useState<boolean>(false);
  const [showCompanyModal, setShowCompanyModal] = useState<boolean>(false);
  const [filterTab, setFilterTab] = useState<'all' | 'high_match' | 'partial_match' | 'low_match'>('all');
  const [platformFilter, setPlatformFilter] = useState<'all' | 'SECOP_I' | 'SECOP_II'>('all');
  const [modalityFilter, setModalityFilter] = useState<ModalityOption>('all');
  const [activeSidebarNav, setActiveSidebarNav] = useState<string>('licitaciones');
  const [sortOption, setSortOption] = useState<SortOption>('recent');
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [isDetailDrawerOpen, setIsDetailDrawerOpen] = useState<boolean>(false);
  const [detailTab, setDetailTab] = useState<'matrix' | 'assistant' | 'checklist'>('matrix');
  
  // ESTADO DE BÚSQUEDA Y PROCESOS OFICIALES SECOP I & II (SOLO ACTIVAS)
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [activeSector, setActiveSector] = useState<string>('todos');
  const [rawTenders, setRawTenders] = useState<TenderDTO[]>([]);
  const [loadedTenderSelection, setLoadedTenderSelection] = useState('');
  const [pageOffsets, setPageOffsets] = useState<TenderPageOffsets | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [pageError, setPageError] = useState('');
  const pagination = useRef<{ key: string; query?: string; modality: TenderModality; offsets: TenderPageOffsets; batches: number } | null>(null);
  const [tenderFeedSource, setTenderFeedSource] = useState<'live' | 'snapshot' | 'partial' | 'unavailable'>('live');
  const tenderRequest = useRef(0);
  const [isLoadingTenders, setIsLoadingTenders] = useState<boolean>(true);
  const [isSearchingLive, setIsSearchingLive] = useState<boolean>(false);
  const [lastSyncTime, setLastSyncTime] = useState<Date>(new Date());

  // ESTADO DE LICITACIONES GUARDADAS (FAVORITAS) Y RECOMENDACIONES
  const [savedTendersList, setSavedTendersList] = useState<TenderDTO[]>(() => getSavedTenders(accountId));
  const [savedTenderIds, setSavedTenderIds] = useState<Set<string>>(() => getSavedTenderIds(accountId));
  const [recentSearches, setRecentSearches] = useState<string[]>(() => getRecentSearches(accountId));
  const [recentViews, setRecentViews] = useState<TenderDTO[]>(() => getRecentViewedTenders(accountId));

  // Almacenamiento persistente del perfil empresarial real
  const storageCompanyKey = accountId && `licitia_company_profile_v2:${accountId}`;

  function getStoredCompanyProfile(): CompanyProfile | null {
    if (!storageCompanyKey || typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem(storageCompanyKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.name) return parsed;
      }
    } catch (e) {
      console.warn('Error reading stored company profile:', e);
    }
    return null;
  }

  function storeCompanyProfile(comp: CompanyProfile): void {
    if (!storageCompanyKey || typeof window === 'undefined') return;
    try {
      localStorage.setItem(storageCompanyKey, JSON.stringify(comp));
    } catch (e) {
      console.warn('Error saving stored company profile:', e);
    }
  }

  // Perfil de la Empresa Activa (Carga datos reales guardados o arranca en limpio para producción)
  const [company, setCompany] = useState<CompanyProfile>(() => {
    const stored = getStoredCompanyProfile();
    if (stored) return stored;
    return {
      name: 'Mi Empresa S.A.S.',
      nit: '900.000.000-1',
      sector: 'Tecnología, Consultoría y Servicios',
      current_assets: 0,
      current_liabilities: 0,
      total_assets: 0,
      total_liabilities: 0,
      operating_income: 0,
      interest_expense: 0,
      smmlv_experience: 0,
      unspsc_codes: []
    };
  });

  const [formCompany, setFormCompany] = useState<CompanyProfile>(company);

  // ESTADO AUTHENTICACIÓN Y ONBOARDING RUP
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(Boolean(linkedProcessId && !accountId));
  const [authInitialTab, setAuthInitialTab] = useState<'login' | 'signup' | 'magic'>('login');
  const verifiedEmail = account?.email_confirmed_at ? account.email : undefined;
  const [onboardingRoute, setOnboardingRoute] = useState<'select' | 'without_rup' | null>(null);
  const [userSession, setUserSession] = useState<{
    email: string; companyName?: string; organizationId?: string; department?: string; role?: string;
  } | null>(account ? { email: account.email ?? '' } : null);

  // ESTADO MONETIZACIÓN SAAS Y PLANES CON RESTRICCIONES
  const [isSubModalOpen, setIsSubModalOpen] = useState(false);
  const [subscribedPlanId, setSubscribedPlanId] = useState<PlanId>('free');
  const [testPlanAccess, setTestPlanAccess] = useState<TestPlanAccess>();
  const [testPlanError, setTestPlanError] = useState(false);
  const testPlanRequest = useRef(0);
  const [evalUsage, setEvalUsage] = useState(() => getMonthlyEvaluationsUsage());
  const [isPlanGateOpen, setIsPlanGateOpen] = useState(false);
  const [gateFeatureType, setGateFeatureType] = useState<GateFeatureType>('evaluations_limit');

  const currentPlanId = (testPlanAccess?.available ? testPlanAccess.plan_id : null) ?? subscribedPlanId;
  const planLimits = PLAN_LIMITS_MAP[currentPlanId];

  const triggerPlanGate = (feat: GateFeatureType) => {
    setGateFeatureType(feat);
    setIsPlanGateOpen(true);
  };

  const handlePlanUpgraded = (newPlanId: PlanId) => {
    setSubscribedPlanId(newPlanId);
    setEvalUsage(getMonthlyEvaluationsUsage());
  };

  const handleTestPlanChanged = (access: TestPlanAccess) => {
    testPlanRequest.current++;
    setTestPlanAccess(access);
    setTestPlanError(false);
    setEvalUsage(getMonthlyEvaluationsUsage());
  };

  useEffect(() => {
    if (!accountId) return;
    let active = true;
    const refresh = async () => {
      const request = ++testPlanRequest.current;
      try {
        const access = await fetchTestPlanAccess();
        if (active && request === testPlanRequest.current) {
          setTestPlanAccess(access);
          setTestPlanError(false);
        }
      } catch {
        if (active && request === testPlanRequest.current) setTestPlanError(true);
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [accountId, isSubModalOpen]);

  // ESTADO MODAL EXPEDIENTE REAL Y ASISTENTE DE RADICACIÓN
  const [isDossierModalOpen, setIsDossierModalOpen] = useState(false);
  const [isConsortiumModalOpen, setIsConsortiumModalOpen] = useState(false);
  const [isSubmissionWizardOpen, setIsSubmissionWizardOpen] = useState(false);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const [contractsView, setContractsView] = useState<{ application?: ApplicationRecord } | null>(null);
  const [isCompanyVaultOpen, setIsCompanyVaultOpen] = useState(false);
  const [isMarketIntelligenceOpen, setIsMarketIntelligenceOpen] = useState(false);
  const [isEmailAlertsOpen, setIsEmailAlertsOpen] = useState(false);
  const [isSupportModalOpen, setIsSupportModalOpen] = useState(false);
  const [vaultDocs, setVaultDocs] = useState<VaultDocument[]>(() => loadCompanyVault(company.nit, accountId));
  const [applicationsHistory, setApplicationsHistory] = useState<ApplicationRecord[]>(() => getApplicationsHistory(company.nit, accountId));
  const [workspaceError, setWorkspaceError] = useState('');
  const [submittedTenders, setSubmittedTenders] = useState<Record<string, { radicadoCode: string; submittedAt: string }>>({});
  const [confirmedOfferPrices, setConfirmedOfferPrices] = useState<Record<string, number>>({});
  const [dossierDocsMap, setDossierDocsMap] = useState<Record<string, RequiredDossierDoc[]>>({});
  const [dossierAttachmentsMap, setDossierAttachmentsMap] = useState<Record<string, Record<string, AttachedFileInfo>>>({});

  const workspaceScope = JSON.stringify([accountId, normalizeCompanyKey(company.nit)]);
  const activeWorkspace = useRef(workspaceScope);
  activeWorkspace.current = workspaceScope;
  const refreshWorkspace = useCallback(async () => {
    if (!accountId) return;
    try {
      await refreshCompanyWorkspace(company.nit, accountId);
      if (activeWorkspace.current === workspaceScope) setWorkspaceError('');
    } catch (error) {
      if (activeWorkspace.current === workspaceScope) {
        setWorkspaceError(error instanceof Error ? error.message : 'No se pudo sincronizar el espacio de la empresa.');
      }
    }
  }, [company.nit, accountId, workspaceScope]);

  useEffect(() => {
    const showWorkspace = () => {
      setApplicationsHistory(getApplicationsHistory(company.nit, accountId));
      setVaultDocs(loadCompanyVault(company.nit, accountId));
    };
    const onWorkspaceChanged = (event: Event) => {
      const scope = (event as CustomEvent<{ accountId: string; companyKey: string }>).detail;
      if (scope?.accountId === accountId && scope?.companyKey === normalizeCompanyKey(company.nit)) showWorkspace();
    };
    setWorkspaceError('');
    showWorkspace();
    if (!accountId) return;
    window.addEventListener(workspaceChanged, onWorkspaceChanged);
    window.addEventListener('focus', refreshWorkspace);
    window.addEventListener('online', refreshWorkspace);
    void refreshWorkspace();
    return () => {
      window.removeEventListener(workspaceChanged, onWorkspaceChanged);
      window.removeEventListener('focus', refreshWorkspace);
      window.removeEventListener('online', refreshWorkspace);
    };
  }, [company.nit, accountId, refreshWorkspace]);

  useEffect(() => {
    if (!accountId) return;
    const companies = localWorkspaceCompanies(accountId).filter(nit => nit !== normalizeCompanyKey(company.nit));
    for (const nit of companies) {
      void refreshCompanyWorkspace(nit, accountId).catch(() => {
        // Los datos guardados con otro NIT siguen disponibles localmente para reintentar con ese perfil.
      });
    }
  }, [accountId, company.nit]);

  // Salvaguarda: Asegurar que el simulador de consorcios nunca se abra si el usuario no tiene plan Enterprise
  useEffect(() => {
    if (isConsortiumModalOpen && !planLimits.hasAdvancedConsortium) {
      setIsConsortiumModalOpen(false);
      triggerPlanGate('advanced_consortium');
    }
  }, [isConsortiumModalOpen, planLimits.hasAdvancedConsortium]);

  // Sincronizar licitaciones guardadas e intereses del usuario
  useEffect(() => {
    setSavedTendersList(getSavedTenders(accountId));
    setSavedTenderIds(getSavedTenderIds(accountId));
    setRecentSearches(getRecentSearches(accountId));
    setRecentViews(getRecentViewedTenders(accountId));

    const syncSaved = () => {
      setSavedTendersList(getSavedTenders(accountId));
      setSavedTenderIds(getSavedTenderIds(accountId));
    };
    window.addEventListener(SAVED_TENDERS_CHANGE_EVENT, syncSaved);
    return () => window.removeEventListener(SAVED_TENDERS_CHANGE_EVENT, syncSaved);
  }, [accountId]);

  const handleToggleSaveTender = useCallback((tender: TenderDTO) => {
    toggleSaveTender(tender, accountId);
    setSavedTendersList(getSavedTenders(accountId));
    setSavedTenderIds(getSavedTenderIds(accountId));
  }, [accountId]);

  useEffect(() => {
    if (accountId && verifiedEmail && (startOnboarding || hasPendingProponentOnboarding(accountId))) {
      setOnboardingRoute('select');
    }
  }, [accountId, startOnboarding, verifiedEmail]);

  const closeOnboarding = () => {
    if (accountId) setPendingProponentOnboarding(accountId, false);
    setOnboardingRoute(null);
  };

  const completeOnboarding = (profile: CompanyProfile) => {
    setCompany(profile);
    setFormCompany(profile);
    storeCompanyProfile(profile);
    closeOnboarding();
    if (profile.onboarding_route === 'without_rup_minima_cuantia') {
      setModalityFilter('minima_cuantia');
      loadOfficialTenders(undefined, false, 'SECOP_II', 'minima_cuantia');
    }
  };

  useEffect(() => {
    if (!account) return;
    let active = true;
    void getUserProfile(account.id).then(profile => {
      if (!active) return;
      const meta = account.user_metadata;
      const name = profile?.organization?.name || meta.company_name || meta.full_name || meta.name;
      const nit = profile?.organization?.nit || meta.nit;
      const organizationId = profile?.organization ? profile.organization_id : undefined;
      setUserSession({ email: account.email ?? '', companyName: name, organizationId,
        department: profile?.organization?.department, role: profile?.role });
      const applyCompany = (previous: CompanyProfile) => previous.onboarding_route ? previous : {
        ...previous, name: name || previous.name, nit: nit || previous.nit,
      };
      setCompany(applyCompany);
      setFormCompany(applyCompany);
    });
    return () => { active = false; };
  }, [account]);


  const subscribedOrganization = userSession?.organizationId;
  useEffect(() => {
    if (!subscribedOrganization) return;
    let active = true;
    let version = 0;
    const refresh = async () => {
      const requested = ++version;
      const plan = await syncPlanWithServer(subscribedOrganization);
      if (active && requested === version) setSubscribedPlanId(plan);
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [subscribedOrganization]);

  const handleLogout = async () => {
    try {
      await signOutUser();
    } catch (e) {
      console.error('Error signing out:', e);
    }
    setUserSession(null);
    setContractsView(null);
    setCurrentView('landing');
  };

  const handleEnterDashboard = () => {
    if (userSession) {
      setCurrentView('dashboard');
    } else {
      setAuthInitialTab('login');
      setIsAuthModalOpen(true);
    }
  };

  const handleOpenAuth = (mode?: 'login' | 'register') => {
    setAuthInitialTab(mode === 'register' ? 'signup' : 'login');
    setIsAuthModalOpen(true);
  };

  const handleOpenTerms = () => {
    if (currentView !== 'terms') {
      setPreviousView(currentView as 'landing' | 'dashboard');
    }
    setCurrentView('terms');
    window.location.hash = 'terminos';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackFromTerms = () => {
    setCurrentView(previousView || 'landing');
    if (window.location.hash === '#terminos' || window.location.hash === '#terms') {
      try {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (_) {}
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenPrivacy = () => {
    if (currentView !== 'privacy') {
      setPreviousView(currentView as 'landing' | 'dashboard');
    }
    setCurrentView('privacy');
    window.location.hash = 'privacidad';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackFromPrivacy = () => {
    setCurrentView(previousView || 'landing');
    if (window.location.hash === '#privacidad' || window.location.hash === '#privacy') {
      try {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (_) {}
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Detector de hash en URL para acceder directamente a #terminos o #privacidad
  useEffect(() => {
    const checkHash = () => {
      const hash = window.location.hash;
      if (hash === '#terminos' || hash === '#terms') {
        setCurrentView('terms');
      } else if (hash === '#privacidad' || hash === '#privacy') {
        setCurrentView('privacy');
      }
    };
    checkHash();
    window.addEventListener('hashchange', checkHash);
    return () => window.removeEventListener('hashchange', checkHash);
  }, []);

  const [evaluatedTenders, setEvaluatedTenders] = useState<EvaluatedTender[]>([]);
  const evaluatedTenderFeed = useRef<TenderDTO[] | null>(null);
  const [selectedTender, setSelectedTender] = useState<EvaluatedTender | null>(null);

  const [queryMessage, setQueryMessage] = useState<string>('');
  const [isQuerying, setIsQuerying] = useState<boolean>(false);
  const [queryHistory, setQueryHistory] = useState<Array<{ sender: 'user' | 'system'; text: string }>>([
    {
      sender: 'system',
      text: `### 🤖 Asistente Jurídico y de Pliegos Activo
Hola, soy tu consultor experto en contratación estatal colombiana (**Ley 80/1993, Ley 1150/2007, Decreto 1082/2015** y **Colombia Compra Eficiente**).

Puedo responder con fundamentación jurídica sobre **requisitos habilitantes, uniones temporales, subsanabilidad, anticipos, garantías y plazos** para el proceso que tengas seleccionado.`
    }
  ]);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const [copiedRef, setCopiedRef] = useState<boolean>(false);

  // FUNCIÓN PARA CARGAR LICITACIONES REALES ACTIVAS DE SECOP I Y SECOP II
  const loadOfficialTenders = useCallback(async (
    query?: string, 
    isBackground: boolean = false, 
    plat: 'all' | 'SECOP_I' | 'SECOP_II' = platformFilter,
    modality: ModalityOption = modalityFilter
  ) => {
    const apiModality: TenderModality = modality === 'saved' ? 'all' : modality;
    const key = JSON.stringify([query?.trim() || '', plat, apiModality]);
    if (isBackground && pagination.current?.key === key && pagination.current.batches > 1) return;
    const request = ++tenderRequest.current;
    pagination.current = null;
    setPageOffsets(null);
    setIsLoadingMore(false);
    setPageError('');
    if (!isBackground) setIsLoadingTenders(true);
    else setIsSearchingLive(true);

    try {
      const firstOffsets: TenderPageOffsets = { SECOP_I: plat === 'SECOP_II' ? null : 0, SECOP_II: plat === 'SECOP_I' ? null : 0 };
      const result = apiModality === 'all'
        ? await fetchLiveTenders(query, undefined, 35, plat, apiModality)
        : await fetchTenderPages(query, apiModality, firstOffsets);
      if (request !== tenderRequest.current) return;
      const { tenders, source } = result;
      setRawTenders(tenders);
      setLoadedTenderSelection(`${plat}:${apiModality}`);
      if ('nextOffsets' in result) {
        pagination.current = { key, query, modality: apiModality, offsets: result.nextOffsets, batches: 1 };
        setPageOffsets(result.nextOffsets);
      }
      setTenderFeedSource(source);
      if (source === 'live') setLastSyncTime(new Date());
    } catch (err) {
      if (request !== tenderRequest.current) return;
      console.error('Error cargando licitaciones activas:', err);
      setRawTenders([]);
      setLoadedTenderSelection(`${plat}:${apiModality}`);
      setTenderFeedSource('unavailable');
    } finally {
      if (request === tenderRequest.current) {
        setIsLoadingTenders(false);
        setIsSearchingLive(false);
      }
    }
  }, [platformFilter, modalityFilter]);

  const loadMoreTenders = async () => {
    const current = pagination.current;
    if (!current || isLoadingMore || isLoadingTenders || isSearchingLive) return;
    const request = ++tenderRequest.current;
    pagination.current = { ...current, batches: current.batches + 1 };
    setIsLoadingMore(true);
    setPageError('');
    try {
      const result = await fetchTenderPages(current.query, current.modality, current.offsets);
      if (request !== tenderRequest.current) return;
      setRawTenders(previous => {
        const merged = new Map(previous.map(row => [row.secop_id, row]));
        for (const row of result.tenders) merged.set(row.secop_id, row);
        return [...merged.values()];
      });
      pagination.current = { ...current, offsets: result.nextOffsets, batches: current.batches + 1 };
      setPageOffsets(result.nextOffsets);
      setTenderFeedSource(result.source === 'unavailable' ? 'partial' : result.source);
      if (result.source !== 'live') setPageError('Una fuente no respondió. Puedes reintentar para continuar con los resultados pendientes.');
      else setLastSyncTime(new Date());
    } catch {
      if (request === tenderRequest.current) setPageError('No se pudo cargar la siguiente página. Reintenta en unos momentos.');
    } finally {
      if (request === tenderRequest.current) setIsLoadingMore(false);
    }
  };

  const hasMoreTenders = pageOffsets !== null && Object.values(pageOffsets).some(offset => offset !== null);

  // Carga inicial
  useEffect(() => {
    loadOfficialTenders(searchTerm || undefined, false, platformFilter, modalityFilter);
  }, [platformFilter, modalityFilter, loadOfficialTenders]);

  // Debounce para búsqueda en vivo contra la API oficial de SECOP I & II
  useEffect(() => {
    const timer = setTimeout(() => {
      if (searchTerm.trim().length >= 3) {
        recordUserSearch(searchTerm.trim(), accountId);
        setRecentSearches(getRecentSearches(accountId));
        loadOfficialTenders(searchTerm.trim(), true, platformFilter, modalityFilter);
      } else if (searchTerm.trim().length === 0 && activeSector === 'todos') {
        loadOfficialTenders(undefined, true, platformFilter, modalityFilter);
      }
    }, 600);

    return () => clearTimeout(timer);
  }, [searchTerm, activeSector, platformFilter, modalityFilter, loadOfficialTenders, company.nit]);

  useEffect(() => {
    if (isLoadingTenders || isSearchingLive || isLoadingMore || modalityFilter === 'saved') return;
    const delay = tenderFeedSource === 'live' ? 120_000 : 45_000;
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') {
        loadOfficialTenders(searchTerm.trim() || undefined, true, platformFilter, modalityFilter);
      }
    }, delay);
    const refreshOnVisible = () => {
      if (document.visibilityState === 'visible') {
        loadOfficialTenders(searchTerm.trim() || undefined, true, platformFilter, modalityFilter);
      }
    };
    document.addEventListener('visibilitychange', refreshOnVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshOnVisible);
    };
  }, [isLoadingTenders, isSearchingLive, isLoadingMore, tenderFeedSource, searchTerm, platformFilter, modalityFilter, loadOfficialTenders]);

  // Manejo de filtros rápidos por sector
  const handleSectorChange = (sector: string, searchKey?: string) => {
    setActiveSector(sector);
    setSearchTerm(searchKey || '');
    loadOfficialTenders(searchKey, true, platformFilter, modalityFilter);
  };

  // HELPER PARA EVALUACIÓN JERÁRQUICA UNSPSC (CLASE, FAMILIA, SEGMENTO Y AFINIDAD SECTORIAL)
  const evaluateUnspscCompatibility = useCallback((
    companyCodes: string[],
    requiredCodes: string[],
    tenderTitle: string = '',
    tenderDesc: string = ''
  ) => {
    const cleanNum = (c: string) => String(c || '').replace(/^V\d+\.?/i, '').replace(/[^0-9]/g, '').trim();
    const normCompany = (companyCodes || []).map(cleanNum).filter(Boolean);
    const normReq = (requiredCodes || []).map(cleanNum).filter(Boolean);
    const targetReq = normReq.length > 0 ? normReq : ['80101500'];

    const matchedCodes: string[] = [];
    const missingCodes: string[] = [];
    let matchDescription = '';
    let matchLevel: 'exact' | 'class' | 'family' | 'segment' | 'semantic' | 'none' = 'none';

    for (const req of targetReq) {
      let matched = false;

      // 1. Exacto
      for (const comp of normCompany) {
        if (comp === req) {
          matched = true;
          matchLevel = 'exact';
          matchDescription = `Coincidencia exacta en código UNSPSC (${req})`;
          matchedCodes.push(req);
          break;
        }
      }
      if (matched) continue;

      // 2. Clase RUP (primeros 6 dígitos - estándar Decreto 1082/2015)
      for (const comp of normCompany) {
        if (comp.length >= 6 && req.length >= 6 && comp.slice(0, 6) === req.slice(0, 6)) {
          matched = true;
          matchLevel = 'class';
          matchDescription = `Coincidencia de Clase RUP (${comp.slice(0, 6)}xx con ${req})`;
          matchedCodes.push(req);
          break;
        }
      }
      if (matched) continue;

      // 3. Familia RUP (primeros 4 dígitos - estándar Colombia Compra Eficiente)
      for (const comp of normCompany) {
        if (comp.length >= 4 && req.length >= 4 && comp.slice(0, 4) === req.slice(0, 4)) {
          matched = true;
          matchLevel = 'family';
          matchDescription = `Coincidencia de Familia RUP (${comp.slice(0, 4)}xxxx con ${req})`;
          matchedCodes.push(req);
          break;
        }
      }
      if (matched) continue;

      // 4. Segmento (primeros 2 dígitos)
      for (const comp of normCompany) {
        if (comp.length >= 2 && req.length >= 2 && comp.slice(0, 2) === req.slice(0, 2)) {
          matched = true;
          matchLevel = 'segment';
          matchDescription = `Coincidencia de Segmento (${comp.slice(0, 2)}xxxxxx con ${req})`;
          matchedCodes.push(req);
          break;
        }
      }
      if (matched) continue;

      // 5. Inferencia semántica por afinidad sectorial
      const context = `${tenderTitle} ${tenderDesc}`.toLowerCase();
      const hasTechAffinity = normCompany.some(c => c.startsWith('8111') || c.startsWith('4323') || c.startsWith('8010'));
      const isTechTender = context.includes('software') || context.includes('plataforma') || context.includes('tecnolog') || context.includes('sistemas') || context.includes('consultor') || context.includes('interventor') || context.includes('informát') || context.includes('ciberseguridad');

      if (hasTechAffinity && isTechTender) {
        matched = true;
        matchLevel = 'semantic';
        matchDescription = `Afinidad sectorial tecnológica con el objeto contractual`;
        matchedCodes.push(req);
        continue;
      }

      missingCodes.push(req);
    }

    const passes = matchedCodes.length > 0;
    let scoreDeduction = 0;
    let reasonText = '';

    if (passes) {
      if (matchLevel === 'exact' || matchLevel === 'class') {
        reasonText = `Acredita experiencia en clasificación UNSPSC requerida (${matchedCodes.join(', ')}).`;
        scoreDeduction = 0;
      } else if (matchLevel === 'family' || matchLevel === 'semantic') {
        reasonText = `Acredita experiencia en clasificación afín (${matchDescription}).`;
        scoreDeduction = 5;
      } else {
        reasonText = `Acredita afinidad en segmento general (${matchDescription}).`;
        scoreDeduction = 10;
      }
    } else {
      scoreDeduction = 20;
      reasonText = `No registras contratos en la clasificación UNSPSC requerida (${missingCodes.join(', ')}).`;
    }

    return {
      passes,
      scoreDeduction,
      matchedCodes,
      missingCodes,
      reasonText
    };
  }, []);

  // MOTOR DE MATCHING EN TIEMPO REAL CON PROCESOS REALES Y PERFIL RUP
  useEffect(() => {
    const liquidityRatio = company.current_liabilities > 0 
      ? company.current_assets / company.current_liabilities 
      : 0;
    
    const debtRatio = company.total_assets > 0 
      ? company.total_liabilities / company.total_assets 
      : 0;

    // Combinar licitaciones cargadas en vivo con cualquier licitación guardada
    const tendersToEvaluateMap = new Map<string, TenderDTO>();
    rawTenders.forEach(t => {
      const id = t.id || t.secop_id || t.process_number;
      if (id) tendersToEvaluateMap.set(id, t);
    });
    savedTendersList.forEach(t => {
      const id = t.id || t.secop_id || t.process_number;
      if (id && !tendersToEvaluateMap.has(id)) tendersToEvaluateMap.set(id, t);
    });
    const tendersToEvaluate = Array.from(tendersToEvaluateMap.values());

    const evaluated: EvaluatedTender[] = tendersToEvaluate.map(t => {
      const rupExempt = getRupExemptModality(t);
      const isMinima = rupExempt === 'minima_cuantia';
      const isDirect = rupExempt === 'contratacion_directa';
      const isWithoutRupRoute = company.onboarding_route === 'without_rup_minima_cuantia';

      const minLiquidity = t.min_liquidity_required ?? (isDirect ? 0 : t.budget_smmlv > 1000 ? 2.0 : 1.5);
      const maxDebt = t.max_debt_allowed ?? (isDirect ? 1 : 0.50);
      const minSmmlv = t.min_smmlv_required ?? (isDirect ? 0 : Number(Math.max(50, t.budget_smmlv * 0.7).toFixed(1)));
      const reqUnspsc = t.required_unspsc || t.unspsc_codes || ['80101500'];

      const unspscEval = evaluateUnspscCompatibility(
        company.unspsc_codes,
        reqUnspsc,
        t.title,
        t.description
      );

      let score = 100;
      const reasons: string[] = [];
      const risks: string[] = [];
      const missing_requirements: string[] = [];

      let liquidityPasses = true;
      let debtPasses = true;
      let experiencePasses = true;

      if (isMinima) {
        // RÉGIMEN ESPECIAL DE MÍNIMA CUANTÍA (Ley 1150 de 2007 Art. 6 Parágrafo 1, Decreto 1082 de 2015)
        reasons.push('Proceso de Mínima Cuantía: Exento legalmente de RUP (Ley 1150 de 2007, Art. 6 Parágrafo 1).');
        reasons.push('Habilitación simplificada: Capacidad jurídica (Cédula / Cámara), cumplimiento de especificaciones y menor precio ofertado.');
        if (company.declared_activity) {
          reasons.push(`Actividad declarada del proponente: ${company.declared_activity}`);
        }

        // Detección de inconsistencia si el pliego exige RUP en Mínima Cuantía
        const tenderText = `${t.title} ${t.description}`.toLowerCase();
        if (tenderText.includes('rup') || tenderText.includes('registro único de proponentes') || tenderText.includes('registro unico de proponentes')) {
          risks.push('Advertencia de Pliego: El proceso está clasificado como Mínima Cuantía pero su texto refiere RUP. Conforme a la Ley 1150/2007 Art. 6 Parágrafo 1, el RUP no es legalmente exigible en esta modalidad. Se recomienda formular observación para que la entidad ajuste los términos.');
        }

        // Afinidad técnica / UNSPSC
        if (unspscEval.passes) {
          reasons.push(unspscEval.reasonText);
          score -= unspscEval.scoreDeduction;
        } else {
          // En mínima cuantía la falta de código exacto no descalifica si el objeto es afín a la actividad declarada
          score -= 10;
          missing_requirements.push(`Clasificación UNSPSC sugerida: [${unspscEval.missingCodes.join(', ')}]. No registras coincidencia exacta, pero puedes acreditar capacidad técnica directa en la propuesta.`);
        }
      } else if (isDirect) {
        reasons.push('Contratación directa: el RUP no se exige. La entidad verifica los soportes que correspondan.');
        liquidityPasses = t.min_liquidity_required == null || liquidityRatio >= minLiquidity;
        debtPasses = t.max_debt_allowed == null || debtRatio <= maxDebt;
        experiencePasses = t.min_smmlv_required == null || company.smmlv_experience >= minSmmlv;
        if (!liquidityPasses) {
          score -= 35;
          missing_requirements.push('Acredita la liquidez solicitada con los soportes definidos por la entidad.');
        }
        if (!debtPasses) {
          score -= 25;
          missing_requirements.push('Verifica el tope de endeudamiento solicitado por la entidad.');
        }
        if (!experiencePasses) {
          score -= 30;
          missing_requirements.push('Acredita la experiencia solicitada mediante los soportes indicados por la entidad.');
        }
        if (!unspscEval.passes) reasons.push('Revisa la afinidad entre tu actividad y el objeto del proceso.');
      } else {
        // PROCESOS ORDINARIOS QUE EXIGEN RUP (Licitación Pública, Selección Abreviada, etc.)
        if (isWithoutRupRoute) {
          score -= 40;
          missing_requirements.push('Certificado RUP Vigente: Este proceso de cuantía ordinaria exige RUP obligatorio. Tu empresa está en ruta Mínima Cuantía (Sin RUP).');
          risks.push('No cuentas con RUP registrado para participar individualmente en esta modalidad. Para postularte debes tramitar el RUP en Cámara de Comercio o participar en Consorcio/Unión Temporal con un socio que aporte RUP.');
        }

        liquidityPasses = liquidityRatio >= minLiquidity;
        debtPasses = debtRatio <= maxDebt;
        experiencePasses = company.smmlv_experience >= minSmmlv;

        if (liquidityPasses) {
          reasons.push(`Índice de Liquidez (${liquidityRatio.toFixed(2)}) supera el mínimo exigido (${minLiquidity.toFixed(2)}).`);
        } else {
          score -= 35;
          const gap = minLiquidity - liquidityRatio;
          missing_requirements.push(`Índice de Liquidez: Tu liquidez actual es ${liquidityRatio.toFixed(2)}. Falta un margen de ${gap.toFixed(2)} para el mínimo de ${minLiquidity.toFixed(2)}.`);
          risks.push(`Capacidad financiera de liquidez corriente inferior a la solicitada.`);
        }

        if (debtPasses) {
          reasons.push(`Índice de Endeudamiento (${(debtRatio * 100).toFixed(1)}%) cumple el límite máximo (${(maxDebt * 100).toFixed(0)}%).`);
        } else {
          score -= 25;
          const gap = (debtRatio - maxDebt) * 100;
          missing_requirements.push(`Nivel de Endeudamiento: Tu endeudamiento es ${(debtRatio * 100).toFixed(1)}%. Supera el tope de ${(maxDebt * 100).toFixed(0)}% por un margen de ${gap.toFixed(1)}%.`);
          risks.push(`Endeudamiento total superior al porcentaje permitido por la entidad.`);
        }

        if (experiencePasses) {
          reasons.push(`Experiencia RUP acreditada (${company.smmlv_experience} SMMLV) cubre los ${minSmmlv} SMMLV exigidos.`);
        } else {
          score -= 30;
          const smmlvGap = minSmmlv - company.smmlv_experience;
          missing_requirements.push(`Experiencia RUP en SMMLV: Tienes ${company.smmlv_experience} SMMLV. Te faltan ${smmlvGap.toFixed(1)} SMMLV en contratos ejecutados para alcanzar los ${minSmmlv} SMMLV solicitados.`);
          risks.push(`Falta de experiencia cuantificada en SMMLV para esta cuantía.`);
        }

        if (unspscEval.passes) {
          reasons.push(unspscEval.reasonText);
          score -= unspscEval.scoreDeduction;
        } else {
          score -= 20;
          missing_requirements.push(`Códigos UNSPSC en RUP: No registras la clasificación ${unspscEval.missingCodes.join(', ')} requerida para este objeto contractual.`);
          risks.push('Sin clasificación UNSPSC coincidente en el certificado RUP.');
        }
      }

      score = Math.max(0, Math.min(100, Math.round(score)));

      let verdict: 'RECOMMENDED' | 'RISKY' | 'NOT_RECOMMENDED' = 'RECOMMENDED';
      let executive_summary = isMinima
        ? `Proceso de Mínima Cuantía en ${t.source_platform.replace('_', ' ')}. La empresa ${company.name} cuenta con perfil habilitado para presentar oferta sin requerir RUP.`
        : isDirect ? 'Proceso de contratación directa. Revisa los requisitos y el canal de participación definidos por la entidad.'
        : `La empresa ${company.name} cumple satisfactoriamente el 100% de los requisitos de habilitación para esta convocatoria abierta de ${t.source_platform.replace('_', ' ')}.`;
      let strategy_recommendation = isMinima
        ? 'Presentar oferta económica de menor valor y adjuntar anexo de especificaciones técnicas directamente en SECOP.'
        : 'Puedes postularte de forma individual directamente ante la entidad.';

      if (score >= 80) {
        verdict = 'RECOMMENDED';
      } else if (score >= 50) {
        verdict = 'RISKY';
        executive_summary = `La empresa ${company.name} tiene un Match Parcial del ${score}%. Cumple los indicadores base pero presenta ${missing_requirements.length} observación(es) en requisitos o afinidad.`;
        strategy_recommendation = isMinima 
          ? `Verificar términos de la invitación y precisar la clasificación técnica de los bienes/servicios ofertados.`
          : isDirect ? 'Verifica qué soportes solicita la entidad y acredita directamente tu experiencia y capacidad cuando corresponda.'
          : `Puedes postularte realizando una actualización de contratos en el RUP o sumando un socio menor en Unión Temporal.`;
      } else {
        verdict = 'NOT_RECOMMENDED';
        executive_summary = `La empresa ${company.name} presenta un Match Bajo (${score}%). Registra ${missing_requirements.length} brechas de habilitación frente al pliego.`;
        strategy_recommendation = isDirect
          ? 'Contrasta las brechas con la invitación y verifica cómo acreditar directamente los requisitos de la entidad.'
          : isWithoutRupRoute && !rupExempt
          ? `Este proceso exige RUP. Se recomienda participar en procesos de Mínima Cuantía o asociarse con un contratista que aporte RUP.`
          : `Se recomienda conformar una Unión Temporal o Consorcio con un socio estratégico que aporte la experiencia técnica o financiera faltante.`;
      }

      return {
        ...t,
        compatibility_score: score,
        verdict,
        financial_compliance: {
          liquidity: { 
            value: liquidityRatio, 
            required: minLiquidity, 
            passes: liquidityPasses,
            gap: Math.max(0, minLiquidity - liquidityRatio)
          },
          debt: { 
            value: debtRatio, 
            max_allowed: maxDebt, 
            passes: debtPasses,
            gap: Math.max(0, debtRatio - maxDebt)
          }
        },
        experience_compliance: {
          smmlv_accumulated: company.smmlv_experience,
          smmlv_required: minSmmlv,
          unspsc_matched: unspscEval.matchedCodes,
          unspsc_missing: unspscEval.missingCodes,
          passes: experiencePasses && unspscEval.passes,
          smmlv_gap: Math.max(0, minSmmlv - company.smmlv_experience)
        },
        executive_summary,
        reasons,
        risks,
        missing_requirements,
        strategy_recommendation,
        required_documents: isMinima ? [
          'Carta de Presentación y Aceptación de Términos (Invitación Pública)',
          company.proponent_type === 'natural' 
            ? 'Copia de Cédula de Ciudadanía del Proponente' 
            : 'Certificado de Existencia y Representación Legal (Cámara de Comercio)',
          'RUT actualizado y Certificación de Pago de Seguridad Social / Parafiscales',
          'Propuesta Económica (Formulario Oficial de Precios - Menor Valor)',
          'Acreditación de Cumplimiento de Especificaciones Técnicas Requeridas'
        ] : [
          'Carta de Presentación de la Oferta (Anexo N° 1)',
          ...(isDirect ? [] : ['Certificación RUP Vigente con Estados Financieros']),
          'Póliza de Seriedad de la Oferta expedida por Aseguradora',
          'Certificado de Pago de Aportes a Seguridad Social y Parafiscales',
          'Acreditación de Cumplimiento de Especificaciones Técnicas'
        ]
      };
    });

    evaluated.sort((a, b) => b.compatibility_score - a.compatibility_score);
    evaluatedTenderFeed.current = rawTenders;
    setEvaluatedTenders(evaluated);
    
    // Mantener la selección actual o asignar una ya evaluada / permitida por el plan
    if (evaluated.length > 0) {
      setSelectedTender(prev => {
        if (prev && prev.secop_id === linkedProcessId) return prev;
        if (prev) {
          const match = evaluated.find(e => e.id === prev.id);
          if (match) return match;
        }

        // Si prev no existe o no coincide con los filtros, buscar si hay alguna ya evaluada en este mes
        const currentUsage = getMonthlyEvaluationsUsage();
        const alreadyEvaluated = evaluated.find(e => currentUsage.evaluatedTenderIds.includes(e.id));
        if (alreadyEvaluated) return alreadyEvaluated;

        // Si ninguna está evaluada, verificar si el plan actual permite evaluar una nueva
        const check = canEvaluateTender(currentPlanId, evaluated[0].id);
        if (check.allowed) {
          recordTenderEvaluation(evaluated[0].id, currentPlanId);
          setEvalUsage(getMonthlyEvaluationsUsage());
          return evaluated[0];
        }

        // Si se agotó el límite de evaluaciones (5/5 en Free), no evaluar automáticamente
        return null;
      });
    } else {
      setSelectedTender(prev => prev && prev.secop_id === linkedProcessId ? prev : null);
    }

  }, [company, rawTenders, savedTendersList, evaluateUnspscCompatibility, currentPlanId, linkedProcessId]);

  const handleSelectTender = (tender: TenderDTO | EvaluatedTender) => {
    const tenderId = tender.id || tender.secop_id || tender.process_number;
    const check = canEvaluateTender(currentPlanId, tenderId);
    if (!check.allowed) {
      triggerPlanGate('evaluations_limit');
      return false;
    }
    recordTenderEvaluation(tenderId, currentPlanId);
    setEvalUsage(getMonthlyEvaluationsUsage());

    const evaluatedMatch = evaluatedTenders.find(e => (e.id || e.secop_id || e.process_number) === tenderId);
    if (evaluatedMatch) {
      setSelectedTender(evaluatedMatch);
    } else {
      setSelectedTender(tender as EvaluatedTender);
    }

    recordTenderView(tender, accountId);
    setRecentViews(getRecentViewedTenders(accountId));
    return true;
  };

  // Licitaciones personalizadas recomendadas para el usuario (Feed superior)
  const personalizedRecommendations = useMemo(() => {
    return getPersonalizedRecommendations(
      rawTenders,
      savedTendersList,
      recentSearches,
      recentViews,
      6
    );
  }, [rawTenders, savedTendersList, recentSearches, recentViews]);

  // Licitaciones similares a la convocatoria seleccionada (Inspector de detalle)
  const similarTendersForSelected = useMemo(() => {
    if (!selectedTender) return [];
    return findSimilarTenders(selectedTender, rawTenders, 8);
  }, [selectedTender, rawTenders]);

  useEffect(() => {
    const root = document.documentElement;
    if (isDarkMode) {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.add('light');
      root.classList.remove('dark');
    }
  }, [isDarkMode]);

  const toggleTheme = () => setIsDarkMode(prev => !prev);

  const handleSaveCompany = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUnspsc = (formCompany.unspsc_codes || [])
      .map(c => String(c || '').replace(/^V\d+\.?/i, '').replace(/[^0-9]/g, '').trim())
      .filter(Boolean);
    const cleaned = {
      ...formCompany,
      unspsc_codes: cleanUnspsc
    };
    setCompany(cleaned);
    setFormCompany(cleaned);
    storeCompanyProfile(cleaned);
    setShowCompanyModal(false);
  };

  const handleSendQuery = async (e?: React.FormEvent, directText?: string) => {
    if (e) e.preventDefault();
    if (!planLimits.hasRagAssistant) {
      triggerPlanGate('rag_assistant');
      return;
    }
    const messageToSend = (directText || queryMessage).trim();
    if (!messageToSend || isQuerying) return;

    setQueryHistory(prev => [...prev, { sender: 'user', text: messageToSend }]);
    setQueryMessage('');
    setIsQuerying(true);

    try {
      const response = await queryTenderAssistant({
        query: messageToSend,
        tender_id: selectedTender?.id,
        tender_data: selectedTender || undefined,
        company_profile: company,
        provider: 'google',
        model: 'gemini-1.5-pro'
      });

      setQueryHistory(prev => [
        ...prev,
        {
          sender: 'system',
          text: response.answer
        }
      ]);
    } catch (err) {
      setQueryHistory(prev => [
        ...prev,
        {
          sender: 'system',
          text: '### ⚠️ Error en la Consulta\nNo fue posible procesar la consulta en este momento. Por favor verifica los datos o intenta nuevamente.'
        }
      ]);
    } finally {
      setIsQuerying(false);
    }
  };

  // Scroll automático al último mensaje del asistente
  useEffect(() => {
    if (chatBottomRef.current) {
      chatBottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [queryHistory, isQuerying]);

  // Licitaciones pertenecientes a la plataforma y modalidad seleccionada (para contadores de KPIs y pestañas)
  // Licitaciones pertenecientes a la plataforma y modalidad seleccionada (para contadores de KPIs y pestañas)
  const browsingSavedTenders = modalityFilter === 'saved';
  const feedEvaluations = useMemo(() => {
    if (browsingSavedTenders) return evaluatedTenders;
    const capturedIds = new Set(rawTenders.map(t => t.id || t.secop_id || t.process_number));
    return evaluatedTenders.filter(t => capturedIds.has(t.id || t.secop_id || t.process_number));
  }, [browsingSavedTenders, evaluatedTenders, rawTenders]);

  const platformTenders = useMemo(() => {
    return feedEvaluations.filter(t => {
      if (modalityFilter === 'saved') {
        return Boolean(
          (t.id && savedTenderIds.has(String(t.id))) ||
          (t.secop_id && savedTenderIds.has(String(t.secop_id))) ||
          (t.process_number && savedTenderIds.has(String(t.process_number)))
        );
      }
      if (platformFilter !== 'all' && t.source_platform !== platformFilter) return false;
      if (modalityFilter === 'minima_cuantia') {
        const isMin = getRupExemptModality(t) === 'minima_cuantia';
        if (!isMin) return false;
      }
      return true;
    });
  }, [feedEvaluations, platformFilter, modalityFilter, savedTenderIds]);

  // FILTRADO DINÁMICO REACCIONANDO A PESTAÑAS, MODALIDAD, PLATAFORMA Y SECTOR
  const filteredTenders: EvaluatedTender[] = useMemo(() => {
    return feedEvaluations.filter(t => {
      // 1. Filtro de licitaciones guardadas
      if (modalityFilter === 'saved') {
        const isSaved = Boolean(
          (t.id && savedTenderIds.has(String(t.id))) ||
          (t.secop_id && savedTenderIds.has(String(t.secop_id))) ||
          (t.process_number && savedTenderIds.has(String(t.process_number)))
        );
        if (!isSaved) return false;
      } else {
        // 2. Filtro estricto de plataforma
        if (platformFilter !== 'all' && t.source_platform !== platformFilter) {
          return false;
        }
        // 3. Filtro de modalidad
        if (!matchesTenderModality(t, modalityFilter)) return false;
      }
      // 4. Filtro de sector si está seleccionado
      if (activeSector !== 'todos') {
        const textSector = `${t.title || ''} ${(t as any).category || (t as any).contract_type || ''} ${t.description || ''}`.toLowerCase();
        if (activeSector === 'tecnologia' && !textSector.includes('software') && !textSector.includes('tecnolog') && !textSector.includes('plataforma') && !textSector.includes('ti') && !textSector.includes('comput')) return false;
        if (activeSector === 'consultoria' && !textSector.includes('consultor') && !textSector.includes('interventor') && !textSector.includes('asesor') && !textSector.includes('estudio')) return false;
        if (activeSector === 'infraestructura' && !textSector.includes('obra') && !textSector.includes('construc') && !textSector.includes('vial') && !textSector.includes('tuberia') && !textSector.includes('acueducto')) return false;
        if (activeSector === 'suministros' && !textSector.includes('suministro') && !textSector.includes('compra') && !textSector.includes('dotacion') && !textSector.includes('material')) return false;
      }
      // 5. Filtro de porcentaje de compatibilidad
      const score = typeof t.compatibility_score === 'number' ? t.compatibility_score : 0;
      if (filterTab === 'high_match') return score >= 80;
      if (filterTab === 'partial_match') return score >= 50 && score < 80;
      if (filterTab === 'low_match') return score < 50;
      return true;
    });
  }, [feedEvaluations, filterTab, platformFilter, modalityFilter, activeSector, savedTenderIds]);

  // Lista ordenada de licitaciones según el selector de ordenamiento
  const sortedAndFilteredTenders = useMemo(() => {
    const list = [...filteredTenders];
    if (sortOption === 'recent') {
      list.sort((a, b) => new Date(b.publication_date || 0).getTime() - new Date(a.publication_date || 0).getTime());
    } else if (sortOption === 'match') {
      list.sort((a, b) => (b.compatibility_score || 0) - (a.compatibility_score || 0));
    } else if (sortOption === 'closing_asc') {
      list.sort((a, b) => new Date(a.closing_date || 0).getTime() - new Date(b.closing_date || 0).getTime());
    } else if (sortOption === 'budget_desc') {
      list.sort((a, b) => (b.budget_cop || 0) - (a.budget_cop || 0));
    } else if (sortOption === 'budget_asc') {
      list.sort((a, b) => (a.budget_cop || 0) - (b.budget_cop || 0));
    }
    return list;
  }, [filteredTenders, sortOption]);

  const handleFilterTabChange = (tab: 'all' | 'high_match' | 'partial_match' | 'low_match') => {
    setFilterTab(tab);
  };

  // Manejo de cambio de plataforma con filtrado limpio (el useEffect ejecuta la carga sin duplicados)
  const handlePlatformChange = (plat: 'all' | 'SECOP_I' | 'SECOP_II') => {
    if ((plat === 'SECOP_I' || plat === 'all') && !planLimits.hasRealtimeIngestion) {
      triggerPlanGate('realtime_secop');
      return;
    }
    setPlatformFilter(plat);
  };

  // Manejo de cambio de modalidad (el useEffect ejecuta la carga sin duplicados)
  const handleModalityChange = (mod: ModalityOption) => {
    setModalityFilter(mod);
  };

  const formLiquidity = formCompany.current_liabilities > 0 
    ? (formCompany.current_assets / formCompany.current_liabilities).toFixed(2)
    : '0.00';

  const formDebt = formCompany.total_assets > 0 
    ? ((formCompany.total_liabilities / formCompany.total_assets) * 100).toFixed(1)
    : '0.0';

  const draftKey = selectedTender ? JSON.stringify([userSession?.email, company.nit || company.name, selectedTender.source_platform, selectedTender.id]) : '';
  const selectedSubmission = draftKey ? submittedTenders[draftKey]
    ?? applicationsHistory.find(item => item.tenderId === selectedTender?.id) : null;
  const confirmOfferPrice = (price: number) => {
    if (!selectedTender || selectedSubmission || !isValidOfferPrice(price, selectedTender.budget_cop)) return;
    setConfirmedOfferPrices(previous => ({ ...previous, [draftKey]: price }));
  };
  const updateDossierAttachments = useCallback((update: (previous: Record<string, AttachedFileInfo>) => Record<string, AttachedFileInfo>) => {
    setDossierAttachmentsMap(previous => {
      const current = previous[draftKey] || {};
      const updated = update(current);
      return current === updated ? previous : { ...previous, [draftKey]: updated };
    });
  }, [draftKey]);

  const onboardingWizard = verifiedEmail && onboardingRoute && (
    <OnboardingWizard
      isOpen
      accountId={accountId}
      initialRoute={onboardingRoute}
      initialCompanyName={company.name}
      initialNit={company.nit}
      initialEmail={verifiedEmail}
      onClose={closeOnboarding}
      onComplete={completeOnboarding}
    />
  );

  if (currentView === 'privacy') {
    return (
      <div className={isDarkMode ? 'dark' : 'light'}>
        <PrivacyPage
          onBack={handleBackFromPrivacy}
          darkMode={isDarkMode}
          onToggleTheme={toggleTheme}
          onEnterDashboard={handleEnterDashboard}
          onOpenAuth={handleOpenAuth}
          onOpenTerms={handleOpenTerms}
        />

        {/* MODAL DE AUTENTICACIÓN SUPABASE */}
        <AuthModal
          isOpen={isAuthModalOpen}
          onClose={() => setIsAuthModalOpen(false)}
          onOpenTerms={handleOpenTerms}
          onOpenPrivacy={handleOpenPrivacy}
          initialTab={authInitialTab}
          onSuccess={onAuthenticated}
        />
      </div>
    );
  }

  if (currentView === 'terms') {
    return (
      <div className={isDarkMode ? 'dark' : 'light'}>
        <TermsPage
          onBack={handleBackFromTerms}
          darkMode={isDarkMode}
          onToggleTheme={toggleTheme}
          onEnterDashboard={handleEnterDashboard}
          onOpenAuth={handleOpenAuth}
          onOpenPrivacy={handleOpenPrivacy}
        />

        {/* MODAL DE AUTENTICACIÓN SUPABASE */}
        <AuthModal
          isOpen={isAuthModalOpen}
          onClose={() => setIsAuthModalOpen(false)}
          onOpenTerms={handleOpenTerms}
          onOpenPrivacy={handleOpenPrivacy}
          initialTab={authInitialTab}
          onSuccess={onAuthenticated}
        />
      </div>
    );
  }

  if (currentView === 'landing' || !account) {
    return (
      <div className={isDarkMode ? 'dark' : 'light'}>
        <LandingPage
          onEnterDashboard={handleEnterDashboard}
          onOpenAuth={handleOpenAuth}
          onOpenTerms={handleOpenTerms}
          onOpenPrivacy={handleOpenPrivacy}
          darkMode={isDarkMode}
          onToggleTheme={toggleTheme}
          userSession={userSession}
          onLogout={handleLogout}
        />

        {/* MODAL DE AUTENTICACIÓN SUPABASE */}
        <AuthModal
          isOpen={isAuthModalOpen}
          onClose={() => setIsAuthModalOpen(false)}
          onOpenTerms={handleOpenTerms}
          onOpenPrivacy={handleOpenPrivacy}
          initialTab={authInitialTab}
          onSuccess={onAuthenticated}
        />

        {onboardingWizard}

        {/* MODAL DE SUSCRIPCIONES Y PAGOS */}
        <SubscriptionModal
          isOpen={isSubModalOpen}
          onClose={() => setIsSubModalOpen(false)}
          currentPlanId={currentPlanId}
          userEmail={userSession?.email}
          organizationId={userSession?.organizationId}
          companyName={company.name}
          onPlanUpgraded={handlePlanUpgraded}
          testPlanAccess={testPlanAccess}
          testPlanError={testPlanError}
          onTestPlanChanged={handleTestPlanChanged}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-[#F5F8FC] dark:bg-[#0B1120] text-[#0B1739] dark:text-slate-100 font-sans antialiased transition-colors duration-200">
      
      {/* 1. BARRA LATERAL BLANCA CON NAVEGACIÓN COMPLETA (230px) */}
      <DashboardSidebar
        activeNav={activeSidebarNav}
        onNavigate={(key) => {
          if (key === 'landing') setCurrentView('landing');
          else if (key === 'favoritos') {
            setActiveSidebarNav('favoritos');
            handleModalityChange('saved');
          } else {
            setActiveSidebarNav(key);
            if (key === 'licitaciones' && modalityFilter === 'saved') {
              handleModalityChange('all');
            }
          }
        }}
        applicationsCount={applicationsHistory.length}
        savedCount={savedTendersList.length}
        vaultCount={vaultDocs.length}
        companyName={company.name}
        planName={planLimits.name}
        onOpenCompanyModal={() => {
          setFormCompany(company);
          setShowCompanyModal(true);
        }}
        onOpenSubModal={() => setIsSubModalOpen(true)}
        onOpenHistoryModal={() => setIsHistoryModalOpen(true)}
        onOpenContractsModal={() => setContractsView({})}
        onOpenVaultModal={() => setIsCompanyVaultOpen(true)}
        onOpenMarketIntelligence={() => setIsMarketIntelligenceOpen(true)}
        onOpenEmailAlerts={() => setIsEmailAlertsOpen(true)}
        onOpenSupportModal={() => setIsSupportModalOpen(true)}
        onOpenConsortiumSimulator={() => {
          if (!planLimits.hasAdvancedConsortium) {
            triggerPlanGate('advanced_consortium');
            return;
          }
          if (selectedTender) {
            setIsConsortiumModalOpen(true);
          } else if (evaluatedTenders.length > 0) {
            setSelectedTender(evaluatedTenders[0]);
            setIsConsortiumModalOpen(true);
          } else {
            triggerPlanGate('advanced_consortium');
          }
        }}
        hasAdvancedConsortium={planLimits.hasAdvancedConsortium}
        isDarkMode={isDarkMode}
        onToggleTheme={toggleTheme}
      />

      {/* 2. CONTENIDO PRINCIPAL */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-y-auto">
        
        {/* HERO PANORÁMICO EDGE-TO-EDGE QUE CUBRE EL NAVBAR Y LLEGA HASTA LAS ORILLAS */}
        <div className="relative w-full border-b border-[#E4EAF3] dark:border-slate-800/80 bg-gradient-to-r from-[#F5F8FC] via-[#EDF5FF] to-[#E8F3EE] dark:from-[#0B1120] dark:via-[#0e172e] dark:to-[#0B1728] overflow-hidden flex-shrink-0">
          
          {/* ILUSTRACIÓN PANORÁMICA DEL CAPITOLIO Y PAISAJE ADJUNTO POR EL USUARIO */}
          <div className="absolute right-0 top-0 bottom-0 pointer-events-none select-none flex items-end justify-end overflow-hidden z-10 w-full h-full">
            {/* Tag Flotante institucional al costado del Capitolio (como en la referencia) */}
            <div className="hidden xl:flex flex-col bg-white/95 dark:bg-slate-900/95 backdrop-blur-md px-4 py-2.5 rounded-2xl border border-white/80 dark:border-slate-700/60 shadow-xs z-30 select-none absolute right-[280px] lg:right-[300px] xl:right-[320px] top-[92px]">
              <span className="text-xs sm:text-[13px] font-bold text-emerald-800 dark:text-emerald-400 leading-tight">
                Contratación pública
              </span>
              <span className="text-[11px] sm:text-xs text-[#64748B] dark:text-slate-300 font-medium">
                más simple, más inteligente.
              </span>
            </div>

            <img
              src={capitolioHeroImg}
              alt="Capitolio Nacional de Colombia"
              className="h-full w-auto max-w-none object-contain object-right-bottom transition-opacity duration-300 opacity-100 dark:opacity-85"
              onError={(e) => {
                const target = e.currentTarget;
                if (!target.src.endsWith('/capitolio_colombia.webp')) {
                  target.src = '/capitolio_colombia.webp';
                }
              }}
            />
            <div className="absolute inset-0 dark:bg-slate-950/25 mix-blend-multiply pointer-events-none" />
          </div>

          {/* CONTENIDO INTERNO: TOPBAR + HEADER + FILTROS DE MODALIDAD */}
          <div className="relative z-20 flex flex-col">
            
            {/* 1. BARRA SUPERIOR INTEGRADA (FLOTANTE SOBRE EL FONDO) */}
            <DashboardTopBar
              searchTerm={searchTerm}
              onSearchChange={(val) => setSearchTerm(val)}
              onSearchSubmit={() => loadOfficialTenders(searchTerm || undefined, false, platformFilter, modalityFilter)}
              onSearchClear={() => {
                setSearchTerm('');
                loadOfficialTenders(undefined, true, platformFilter, modalityFilter);
              }}
              isSearchingLive={isSearchingLive}
              companyName={company.name}
              onOpenNotifications={() => setIsEmailAlertsOpen(true)}
              onOpenProfile={() => {
                setFormCompany(company);
                setShowCompanyModal(true);
              }}
              transparent={true}
            />

            {/* 2. TÍTULO, SUBTÍTULO Y TAG INSTITUCIONAL */}
            <div className="px-6 lg:px-8">
              <DashboardPageHeader />
            </div>

            {/* 3. FILTROS POR MODALIDAD EN LA BASE DEL HERO */}
            <div className="px-6 lg:px-8 pb-5 pt-1">
              <ModalityFiltersBar
                selectedModality={modalityFilter}
                onSelectModality={(m) => {
                  if (m === 'saved') {
                    setActiveSidebarNav('favoritos');
                  } else {
                    setActiveSidebarNav('licitaciones');
                  }
                  handleModalityChange(m);
                }}
                platformFilter={platformFilter}
                onPlatformChange={handlePlatformChange}
                matchFilter={filterTab}
                onMatchFilterChange={handleFilterTabChange}
                activeSector={activeSector}
                onSectorChange={(s) => handleSectorChange(s, s === 'todos' ? undefined : s)}
                onResetFilters={() => {
                  setFilterTab('all');
                  setPlatformFilter('all');
                  setActiveSector('todos');
                  setModalityFilter('all');
                  loadOfficialTenders(undefined, false, 'all', 'all');
                }}
                hasActiveAdvancedFilters={platformFilter !== 'all' || filterTab !== 'all' || activeSector !== 'todos'}
              />
            </div>

          </div>

        </div>

        {/* WORKSPACE PRINCIPAL (DEBAJO DEL HERO EDGE-TO-EDGE) */}
        <main className="flex-1 p-6 lg:p-8 max-w-[1600px] w-full mx-auto space-y-6">

          {linkedTender ? (
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">{linkedTender.process_number}</h2>
                <p className="text-sm text-slate-600 dark:text-slate-300">{linkedTender.entity_name} · {linkedTender.is_active ? linkedTender.status : 'Proceso cerrado'}</p>
              </div>
              <button type="button" className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800"
                onClick={() => {
                  if (handleSelectTender(linkedTender)) setIsDetailDrawerOpen(true);
                }}>
                Abrir expediente
              </button>
            </section>
          ) : linkedTenderMessage && <p role="status" className="text-sm text-slate-600 dark:text-slate-300">{linkedTenderMessage}</p>}

          {!isLoadingTenders && !browsingSavedTenders && tenderFeedSource === 'snapshot' && (
            <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              SECOP no está disponible. Mostramos la última captura real disponible. Los datos pueden estar desactualizados.
            </p>
          )}

          {!isLoadingTenders && !browsingSavedTenders && tenderFeedSource === 'partial' && (
            <p role="status" className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-900 dark:border-slate-800 dark:bg-slate-800/40 dark:text-slate-200">
              Una plataforma SECOP tarda en responder. Mostramos los resultados disponibles y volveremos a consultar automáticamente.
            </p>
          )}

          {/* BARRA DE RESULTADOS Y SELECTOR DE VISTA */}
          <ResultsControlBar
            totalResults={sortedAndFilteredTenders.length}
            isLoading={!browsingSavedTenders && (
              isLoadingTenders || isSearchingLive
              || loadedTenderSelection !== `${platformFilter}:${modalityFilter}`
              || evaluatedTenderFeed.current !== rawTenders
            )}
            unavailable={!browsingSavedTenders && tenderFeedSource === 'unavailable'}
            currentSort={sortOption}
            onSortChange={setSortOption}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
          />

          {/* CUADRÍCULA DE 3 COLUMNAS O VISTA LISTA */}
          {isLoadingTenders ? (
            <div className="p-16 border border-dashed border-[#E4EAF3] dark:border-slate-800 rounded-2xl text-center space-y-3 bg-white dark:bg-[#111827]">
              <Loader2 className="w-8 h-8 mx-auto text-[#0B5FFF] animate-spin" />
              <p className="text-sm font-bold text-[#0B1739] dark:text-slate-200">Consultando Convocatorias Activas en SECOP I & II...</p>
              <p className="text-xs text-[#64748B]">Filtrando exclusivamente procesos en presentación de ofertas</p>
            </div>
          ) : !browsingSavedTenders && tenderFeedSource === 'unavailable' ? (
            <div role="status" className="rounded-2xl border border-[#E4EAF3] bg-white p-12 text-center dark:border-slate-800 dark:bg-[#111827]">
              <p className="text-sm font-bold text-[#0B1739] dark:text-slate-200">SECOP no está disponible en este momento.</p>
              <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400">No hay una captura disponible para mostrar.</p>
              <button
                type="button"
                onClick={() => loadOfficialTenders(searchTerm.trim() || undefined)}
                className="mt-4 rounded-xl bg-[#0B5FFF] px-4 py-2 text-xs font-semibold text-white hover:bg-[#084BD6]"
              >
                Reintentar
              </button>
            </div>
          ) : sortedAndFilteredTenders.length > 0 ? (
            viewMode === 'grid' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                {sortedAndFilteredTenders.map((tender, index) => {
                  const isSaved = Boolean(
                    (tender.id && savedTenderIds.has(String(tender.id))) ||
                    (tender.secop_id && savedTenderIds.has(String(tender.secop_id))) ||
                    (tender.process_number && savedTenderIds.has(String(tender.process_number)))
                  );
                  return (
                    <TenderGridCard
                      key={`${tender.id || tender.process_number}-${index}`}
                      tender={tender}
                      isSaved={isSaved}
                      onToggleSave={handleToggleSaveTender}
                      onOpenDetail={(t) => {
                        handleSelectTender(t);
                        setIsDetailDrawerOpen(true);
                      }}
                      formatFriendlyDate={formatFriendlyDate}
                    />
                  );
                })}
              </div>
            ) : (
              /* VISTA DE LISTA COMPACTA */
              <div className="bg-white dark:bg-[#111827] rounded-2xl border border-[#E4EAF3] dark:border-slate-800 overflow-hidden divide-y divide-[#E4EAF3] dark:divide-slate-800 shadow-xs">
                {sortedAndFilteredTenders.map((tender, index) => {
                  const isSaved = Boolean(
                    (tender.id && savedTenderIds.has(String(tender.id))) ||
                    (tender.secop_id && savedTenderIds.has(String(tender.secop_id))) ||
                    (tender.process_number && savedTenderIds.has(String(tender.process_number)))
                  );
                  const score = typeof tender.compatibility_score === 'number' ? tender.compatibility_score : 75;
                  return (
                    <div 
                      key={`${tender.id || tender.process_number}-${index}`}
                      onClick={() => {
                        handleSelectTender(tender);
                        setIsDetailDrawerOpen(true);
                      }}
                      className="p-4 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/60 cursor-pointer transition-colors"
                    >
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap text-xs">
                          <span className="font-mono font-bold text-slate-600 dark:text-slate-300">
                            {tender.process_number}
                          </span>
                          <span className="px-2 py-0.2 rounded-md bg-blue-50 text-[#0B5FFF] font-bold text-[10px]">
                            {tender.source_platform}
                          </span>
                          <span className={`px-2 py-0.5 rounded-md font-bold text-[10px] ${
                            score >= 80 ? 'bg-emerald-50 text-emerald-700' : score >= 50 ? 'bg-amber-50 text-amber-700' : 'bg-rose-50 text-rose-700'
                          }`}>
                            {score}% Compatibilidad
                          </span>
                        </div>
                        <h4 className="text-sm font-semibold text-[#0B1739] dark:text-white line-clamp-1">
                          {formatProcurementTitle(tender.title)}
                        </h4>
                        <p className="text-xs text-[#64748B] flex items-center gap-2">
                          <span>{formatEntityName(tender.entity_name || (tender as any).entity || 'Entidad Oficial')}</span>
                          <span className="text-slate-300 dark:text-slate-600 font-light">—</span>
                          <span>Cierre: {formatFriendlyDate(tender.closing_date)}</span>
                        </p>
                      </div>

                      <div className="flex items-center gap-4 text-right flex-shrink-0">
                        <div>
                          <p className="text-xs font-bold text-[#0B5FFF]">
                            ${Math.round(tender.budget_cop || 0).toLocaleString('es-CO')}
                          </p>
                          <span className="text-[10px] text-slate-400 capitalize">{tender.contract_type || 'Licitación'}</span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleSaveTender(tender);
                          }}
                          className={`p-2 rounded-xl border transition-all ${
                            isSaved 
                              ? 'bg-amber-50 text-amber-500 border-amber-200' 
                              : 'text-slate-400 hover:text-slate-600 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          <Bookmark className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <div className="p-16 border border-dashed border-[#E4EAF3] dark:border-slate-800 rounded-2xl text-center space-y-4 bg-white dark:bg-[#111827]">
              <Search className="w-10 h-10 mx-auto text-slate-300 dark:text-slate-600" />
              <div className="space-y-1">
                <p className="text-sm font-bold text-[#0B1739] dark:text-slate-200">
                  {!browsingSavedTenders && tenderFeedSource === 'snapshot' ? 'No hay licitaciones activas en la captura para estos filtros' : tenderFeedSource === 'partial' ? 'Aguardando los resultados de la plataforma pendiente' : 'No se encontraron licitaciones activas'}
                </p>
                <p className="text-xs text-[#64748B]">Intenta ajustar tus términos de búsqueda o cambiar los filtros de modalidad</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setModalityFilter('all');
                  setActiveSector('todos');
                  setPlatformFilter('all');
                }}
                className="px-4 py-2 rounded-xl bg-[#0B5FFF] hover:bg-[#084BD6] text-white text-xs font-semibold shadow-xs"
              >
                Restablecer Filtros
              </button>
            </div>
          )}
          {!browsingSavedTenders && !isLoadingTenders && hasMoreTenders && (
            <div className="flex flex-col items-center gap-2 py-6">
              <p className="text-xs text-slate-500 dark:text-slate-400">{rawTenders.length} procesos cargados. Puedes seguir consultando las páginas disponibles.</p>
              {pageError && <p role="status" className="text-sm text-slate-600 dark:text-slate-300">{pageError}</p>}
              <button type="button" onClick={loadMoreTenders} disabled={isLoadingMore || isSearchingLive}
                className="flex items-center gap-2 rounded-xl border border-[#E4EAF3] bg-white px-5 py-2.5 text-sm font-semibold text-[#0B5FFF] hover:border-blue-300 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800">
                {isLoadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
                {isLoadingMore ? 'Consultando SECOP...' : 'Cargar más resultados'}
              </button>
            </div>
          )}
        </main>
      </div>

      {/* DRAWER LATERAL DE DETALLE DE LICITACIÓN (PROGRESSIVE DISCLOSURE) */}
      <TenderDetailDrawer
        isOpen={isDetailDrawerOpen}
        onClose={() => setIsDetailDrawerOpen(false)}
        tender={selectedTender}
        company={company}
        planLimits={planLimits}
        onTriggerPlanGate={triggerPlanGate}
        isSaved={Boolean(
          selectedTender && (
            (selectedTender.id && savedTenderIds.has(String(selectedTender.id))) ||
            (selectedTender.secop_id && savedTenderIds.has(String(selectedTender.secop_id))) ||
            (selectedTender.process_number && savedTenderIds.has(String(selectedTender.process_number)))
          )
        )}
        onToggleSave={(t) => handleToggleSaveTender(t)}
        onOpenDossier={() => setIsDossierModalOpen(true)}
        onOpenSubmissionWizard={() => setIsSubmissionWizardOpen(true)}
        onOpenHistory={() => setIsHistoryModalOpen(true)}
        onOpenConsortium={() => {
          if (!planLimits.hasAdvancedConsortium) {
            triggerPlanGate('advanced_consortium');
            return;
          }
          setIsConsortiumModalOpen(true);
        }}
        selectedSubmission={selectedSubmission}
        queryHistory={queryHistory}
        queryMessage={queryMessage}
        setQueryMessage={setQueryMessage}
        onSendQuery={handleSendQuery}
        isQuerying={isQuerying}
        chatBottomRef={chatBottomRef}
        similarTenders={similarTendersForSelected}
        onSelectSimilarTender={handleSelectTender}
        savedTenderIds={savedTenderIds}
        formatFriendlyDate={formatFriendlyDate}
        accountId={accountId}
        vaultDocs={vaultDocs}
        onOpenVault={() => setIsCompanyVaultOpen(true)}
      />

      {/* MODAL DE PREVISUALIZACIÓN Y DESCARGA REAL DEL EXPEDIENTE */}
      {selectedTender && (
        <DossierModal
          accountId={accountId}
          key={draftKey}
          isOpen={isDossierModalOpen}
          onClose={() => setIsDossierModalOpen(false)}
          company={company}
          tender={selectedTender}
          offerPrice={confirmedOfferPrices[draftKey] ?? null}
          onConfirmOfferPrice={confirmOfferPrice}
          offerPriceLocked={Boolean(selectedSubmission)}
          dossierDocs={dossierDocsMap[draftKey]}
          onDocListChange={(docs) => {
            setDossierDocsMap(prev => ({
              ...prev,
              [draftKey]: docs
            }));
          }}
          userAttachments={dossierAttachmentsMap[draftKey] || {}}
          vaultDocs={vaultDocs}
          onAttachmentsChange={updateDossierAttachments}
          onOpenVault={() => setIsCompanyVaultOpen(true)}
          onStartSubmission={selectedSubmission ? undefined : () => {
            setIsDossierModalOpen(false);
            setIsSubmissionWizardOpen(true);
          }}
        />
      )}

      {contractsView && (
        <ContractsModal
          key={userSession?.email}
          companyNit={company.nit}
          initialApplication={contractsView.application}
          vaultDocs={vaultDocs}
          vaultOpen={isCompanyVaultOpen}
          onOpenVault={() => setIsCompanyVaultOpen(true)}
          onClose={() => setContractsView(null)}
        />
      )}

      {/* MODAL BÓVEDA DOCUMENTAL EMPRESARIAL */}
      <CompanyVaultModal
        key={workspaceScope}
        accountId={accountId}
        isOpen={isCompanyVaultOpen}
        onClose={() => setIsCompanyVaultOpen(false)}
        company={company}
        tender={isDossierModalOpen ? selectedTender ?? undefined : undefined}
        initialView={contractsView ? 'documents' : 'checklist'}
        onSecopAccountChange={(has_secop_account) => {
          const updated = { ...company, has_secop_account };
          setCompany(updated);
          setFormCompany(previous => ({ ...previous, has_secop_account }));
          storeCompanyProfile(updated);
        }}
        documents={vaultDocs}
        workspaceError={workspaceError}
        onRetrySync={refreshWorkspace}
      />

      {/* MODAL ASISTENTE INTERACTIVO DE RADICACIÓN SECOP */}
      {selectedTender && (
        <SubmissionWizardModal
          accountId={accountId}
          key={draftKey + ':' + (userSession?.email ?? company.email ?? '')}
          isOpen={isSubmissionWizardOpen}
          onClose={() => setIsSubmissionWizardOpen(false)}
          company={company}
          tender={selectedTender}
          userEmail={userSession?.email || company.email}
          offerPrice={confirmedOfferPrices[draftKey] ?? null}
          onConfirmOfferPrice={confirmOfferPrice}
          dossierDocs={dossierDocsMap[draftKey]}
          userAttachments={dossierAttachmentsMap[draftKey] || {}}
          vaultDocs={vaultDocs}
          onAttachmentsChange={updateDossierAttachments}
          onSubmissionComplete={async (info) => {
            setSubmittedTenders(prev => ({
              ...prev,
              [draftKey]: {
                radicadoCode: info.radicadoCode,
                submittedAt: info.submittedAt
              }
            }));

            // Registrar automáticamente en el historial de postulaciones
            if (selectedTender && !getApplicationsHistory(company.nit, accountId).some(record =>
              record.tenderId === info.tenderId && record.radicadoCode === info.radicadoCode)) {
              try {
                await addApplicationRecord({
                  tenderId: selectedTender.id,
                  secopId: selectedTender.secop_id,
                  processNumber: selectedTender.process_number,
                  entityName: selectedTender.entity_name,
                  entityNit: selectedTender.entity_nit,
                  title: selectedTender.title,
                  sourcePlatform: selectedTender.source_platform,
                  budgetCop: selectedTender.budget_cop,
                  proposedValue: info.proposedValue,
                  radicadoCode: info.radicadoCode,
                  submittedAt: info.submittedAt,
                  receiptUrl: info.receiptUrl || undefined,
                  closingDate: selectedTender.closing_date,
                  department: selectedTender.department,
                  processUrl: selectedTender.process_url,
                  contractType: selectedTender.contract_type
                }, company.nit, accountId);
                if (activeWorkspace.current === workspaceScope) setApplicationsHistory(getApplicationsHistory(company.nit, accountId));
                void refreshWorkspace();
              } catch (error) {
                if (activeWorkspace.current === workspaceScope) {
                  setWorkspaceError(error instanceof Error ? error.message : 'No se pudo guardar el radicado.');
                }
              }
            }
          }}
        />
      )}

      {/* MODAL PARA AGREGAR O EDITAR LA EMPRESA Y SU CAPACIDAD RUP */}
      {showCompanyModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl max-w-2xl w-full p-6 space-y-5 overflow-y-auto max-h-[90vh]">
            
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Building2 className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">
                  Registrar / Editar Información de mi Empresa (RUP)
                </h3>
              </div>
              <button 
                onClick={() => setShowCompanyModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {verifiedEmail && (
              <button
                type="button"
                onClick={() => {
                  setShowCompanyModal(false);
                  setOnboardingRoute('without_rup');
                }}
                className="rounded-lg border border-blue-200 px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50 dark:border-blue-900 dark:text-blue-300 dark:hover:bg-blue-950"
              >
                Ficha del proponente para mínima cuantía
              </button>
            )}

            <form onSubmit={handleSaveCompany} className="space-y-4 text-xs">
              
              {/* DATOS GENERALES */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px]">
                    1. Información General & Usuarios
                  </h4>
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                    {currentPlanId === 'free' ? '1 Usuario Administrador' : currentPlanId === 'pyme' ? 'Hasta 3 Usuarios' : 'Usuarios Ilimitados'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Razón Social de la Empresa</label>
                    <input 
                      type="text" 
                      required
                      value={formCompany.name}
                      onChange={e => setFormCompany({...formCompany, name: e.target.value})}
                      placeholder="Ej: Inversiones y Desarrollos S.A.S."
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">NIT de la Empresa</label>
                    <input 
                      type="text" 
                      required
                      value={formCompany.nit}
                      onChange={e => setFormCompany({...formCompany, nit: e.target.value})}
                      placeholder="Ej: 900.123.456-7"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* DATOS FINANCIEROS PARA CÁLCULO DE RATIOS */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="flex items-center justify-between mb-2">
                  <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px]">
                    2. Estados Financieros RUP (Último Año)
                  </h4>
                  <div className="flex gap-2 text-[10px]">
                    <span className="px-2 py-0.5 bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 rounded-md font-semibold">
                      Liquidez: {formLiquidity}
                    </span>
                    <span className="px-2 py-0.5 bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 rounded-md font-semibold">
                      Endeudamiento: {formDebt}%
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Activo Corriente (COP)</label>
                    <input 
                      type="number" 
                      required
                      value={formCompany.current_assets}
                      onChange={e => setFormCompany({...formCompany, current_assets: Number(e.target.value)})}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Pasivo Corriente (COP)</label>
                    <input 
                      type="number" 
                      required
                      value={formCompany.current_liabilities}
                      onChange={e => setFormCompany({...formCompany, current_liabilities: Number(e.target.value)})}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Activo Total (COP)</label>
                    <input 
                      type="number" 
                      required
                      value={formCompany.total_assets}
                      onChange={e => setFormCompany({...formCompany, total_assets: Number(e.target.value)})}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Pasivo Total (COP)</label>
                    <input 
                      type="number" 
                      required
                      value={formCompany.total_liabilities}
                      onChange={e => setFormCompany({...formCompany, total_liabilities: Number(e.target.value)})}
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* CAPACIDAD TÉCNICA RUP Y UNSPSC */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px] mb-2">
                  3. Experiencia RUP y Códigos UNSPSC
                </h4>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Experiencia Sumada Acreditada (SMMLV)</label>
                    <input 
                      type="number" 
                      required
                      value={formCompany.smmlv_experience}
                      onChange={e => setFormCompany({...formCompany, smmlv_experience: Number(e.target.value)})}
                      placeholder="Ej: 950"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Códigos UNSPSC Acreditados (Separados por coma)</label>
                    <input 
                      type="text" 
                      required
                      value={formCompany.unspsc_codes.join(', ')}
                      onChange={e => setFormCompany({
                        ...formCompany, 
                        unspsc_codes: e.target.value.split(',').map(c => c.trim()).filter(Boolean)
                      })}
                      placeholder="Ej: 80101500, 81111500, 43230000"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* 4. REPRESENTACIÓN LEGAL Y DATOS DE NOTIFICACIÓN OFICIAL */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px] mb-2">
                  4. Representación Legal y Notificaciones Oficiales
                </h4>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Nombre del Representante Legal</label>
                    <input 
                      type="text" 
                      value={formCompany.legal_rep_name || ''}
                      onChange={e => setFormCompany({...formCompany, legal_rep_name: e.target.value})}
                      placeholder="Ej: Carlos Alberto Gómez Mendoza"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Cédula del Representante Legal (C.C.)</label>
                    <input 
                      type="text" 
                      value={formCompany.legal_rep_id || ''}
                      onChange={e => setFormCompany({...formCompany, legal_rep_id: e.target.value})}
                      placeholder="Ej: 1.018.456.789"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Correo Electrónico para Licitaciones</label>
                    <input 
                      type="email" 
                      value={formCompany.email || ''}
                      onChange={e => setFormCompany({...formCompany, email: e.target.value})}
                      placeholder="Ej: licitaciones@miempresa.com"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Teléfono / Celular de Notificación</label>
                    <input 
                      type="tel" 
                      value={formCompany.phone || ''}
                      onChange={e => setFormCompany({...formCompany, phone: e.target.value})}
                      placeholder="Ej: (+57) 310 123 4567"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Ciudad / Municipio Principal</label>
                    <input 
                      type="text" 
                      value={formCompany.city || ''}
                      onChange={e => setFormCompany({...formCompany, city: e.target.value})}
                      placeholder="Ej: Bogotá D.C."
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Dirección Comercial Sede Principal</label>
                    <input 
                      type="text" 
                      value={formCompany.address || ''}
                      onChange={e => setFormCompany({...formCompany, address: e.target.value})}
                      placeholder="Ej: Carrera 7 # 71-21 Torre B Of. 502"
                      className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* BOTONES ACCIÓN MODAL */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCompanyModal(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-medium hover:bg-slate-50 dark:hover:bg-slate-900"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Guardar y Re-evaluar</span>
                </button>
              </div>

            </form>
          </div>
        </div>
      )}

      {/* MODAL DE AUTENTICACIÓN SUPABASE */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        initialTab={authInitialTab}
        onSuccess={onAuthenticated}
      />

      {onboardingWizard}

      {/* MODAL DE SUSCRIPCIONES Y PAGOS WOMPI SAAS */}
      <SubscriptionModal
        isOpen={isSubModalOpen}
        onClose={() => setIsSubModalOpen(false)}
        currentPlanId={currentPlanId}
        userEmail={userSession?.email}
        organizationId={userSession?.organizationId}
        companyName={company.name}
        onPlanUpgraded={handlePlanUpgraded}
        testPlanAccess={testPlanAccess}
        testPlanError={testPlanError}
        onTestPlanChanged={handleTestPlanChanged}
      />

      {/* MODAL DE RESTRICCIÓN Y MEJORA DE PLAN (GATING) */}
      <PlanGateModal
        isOpen={isPlanGateOpen}
        onClose={() => setIsPlanGateOpen(false)}
        featureType={gateFeatureType}
        currentPlanId={currentPlanId}
        onOpenUpgradeModal={() => setIsSubModalOpen(true)}
      />

      {/* MODAL HISTORIAL DE POSTULACIONES Y SEGUIMIENTO EN TIEMPO REAL */}
      <ApplicationsHistoryModal
        accountId={accountId}
        key={JSON.stringify([company.nit, userSession?.email ?? company.email])}
        isOpen={isHistoryModalOpen}
        onClose={() => setIsHistoryModalOpen(false)}
        applications={applicationsHistory}
        workspaceError={workspaceError}
        onRetrySync={refreshWorkspace}
        onApplicationsChange={setApplicationsHistory}
        onOpenContract={application => {
          setIsHistoryModalOpen(false);
          setContractsView({ application });
        }}
        companyNit={company.nit}
        companyName={company.name}
        userEmail={userSession?.email || company.email}
      />

      {/* MODAL SIMULADOR Y ESTRUCTURADOR AVANZADO DE CONSORCIOS (PLAN ENTERPRISE) */}
      {selectedTender && planLimits.hasAdvancedConsortium && (
        <ConsortiumSimulatorModal
          isOpen={isConsortiumModalOpen}
          onClose={() => setIsConsortiumModalOpen(false)}
          tender={selectedTender as any}
          company={company}
          hasAdvancedConsortium={planLimits.hasAdvancedConsortium}
        />
      )}


      {/* MODAL INTELIGENCIA DE MERCADO & COMPETENCIA (SECOP II DATA) */}
      <MarketIntelligenceModal
        isOpen={isMarketIntelligenceOpen}
        onClose={() => setIsMarketIntelligenceOpen(false)}
        companyUnspsc={company.unspsc_codes}
        companyName={company.name}
      />

      {account && <EmailAlertsModal
        isOpen={isEmailAlertsOpen}
        onClose={() => setIsEmailAlertsOpen(false)}
        organizationId={userSession?.organizationId}
        canManage={userSession?.role === 'owner' || userSession?.role === 'admin'}
        accountId={account.id}
        accountEmail={account.email}
        profileCodes={company.unspsc_codes}
        profileDepartment={userSession?.department}
      />}

      {/* MODAL CENTRO DE AYUDA & SOPORTE TÉCNICO OFICIAL (EMOTIVAPROYECTOS@GMAIL.COM) */}
      <SupportHelpModal
        isOpen={isSupportModalOpen}
        onClose={() => setIsSupportModalOpen(false)}
        companyName={company.name}
        companyNit={company.nit}
        userEmail={company.email || userSession?.email}
      />

    </div>
  );
}
