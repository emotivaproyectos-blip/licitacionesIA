import { API_BASE_URL } from './api';
import { apiAuthorization } from './supabase';

export interface Plan {
  id: 'free' | 'pyme' | 'enterprise';
  name: string;
  priceMonthlyCOP: number;
  priceYearlyCOP: number;
  description: string;
  features: string[];
  recommended?: boolean;
  highlightBadge?: string;
  isEnterprise?: boolean;
}

export const SAAS_PLANS: Plan[] = [
  {
    id: 'free',
    name: 'Plan Explorador RUP',
    priceMonthlyCOP: 0,
    priceYearlyCOP: 0,
    description: 'Para contratistas que inician y desean probar la compatibilidad de sus primeras licitaciones.',
    features: [
      'Hasta 5 evaluaciones de licitaciones por mes',
      '1 Usuario administrador (1 Razón Social)',
      'Buscador SECOP I, II y Datos Abiertos básico',
      'Diagnóstico financiero preliminar (Liquidez y Deuda)',
      'Acceso a información básica de convocatorias'
    ]
  },
  {
    id: 'pyme',
    name: 'Plan Pyme Contratista',
    priceMonthlyCOP: 290000,
    priceYearlyCOP: 2784000, // 20% descuento
    description: 'Para empresas contratistas que postulan de forma individual en procesos SECOP I y II.',
    recommended: true,
    highlightBadge: 'MÁS POPULAR',
    features: [
      'Evaluaciones de compatibilidad ILIMITADAS',
      'Hasta 3 usuarios de equipo (1 Razón Social / NIT)',
      'Ingesta y sincronización en tiempo real SECOP I, II y Datos Abiertos',
      'Matriz Financiera & Diagnóstico exacto de brechas RUP',
      'Checklist automatizado de requisitos habilitantes y causales de rechazo',
      'Asistente RAG conversacional sobre pliegos (Gemini 1.5 Pro)',
      'Generación de Expediente de Postulación en 1 Clic (Anexo N° 1)',
      'Radicación Asistida con Comprobante Oficial SECOP'
    ]
  },
  {
    id: 'enterprise',
    name: 'Plan Enterprise Consorcios',
    priceMonthlyCOP: 690000,
    priceYearlyCOP: 6624000, // 20% descuento
    description: 'Para proponentes plurales, consorcios, uniones temporales y holdings corporativos de ingeniería.',
    highlightBadge: 'MÁXIMA CAPACIDAD',
    isEnterprise: true,
    features: [
      'TODO lo incluido en el Plan Pyme Contratista',
      'Simulador Avanzado de Consorcios y Uniones Temporales (Ley 80 / Art. 7)',
      'Generador oficial de Minuta Legal de Constitución lista para firma',
      'Matriz de Habilitación Combinada (Suma de SMMLV, Liquidez y UNSPSC)',
      'Múltiples Razones Sociales y NITs ILIMITADOS (Holdings y filiales)',
      'Usuarios y puestos de trabajo ILIMITADOS sin restricciones',
      'Vigilancia Activa 24/7 de Adendas, Modificaciones y Respuestas SECOP',
      'Motor IA Prioritario de Auditoría Profunda para pliegos extensos (+300 págs)',
      'Soporte Jurídico/Técnico Prioritario 24/7 y SLA 99.9% garantizado'
    ]
  }
];

interface WompiConfiguration {
  environment: 'sandbox' | 'production';
  checkout_available: boolean;
}

interface WompiSignature {
  environment: WompiConfiguration['environment'];
  public_key: string;
  signature: string;
  reference: string;
  amount_in_cents: number;
  currency: 'COP';
}

interface WompiTransaction {
  status: string;
  id?: string;
  status_message?: string;
}

interface CheckoutReceipt {
  status: 'approved' | 'pending' | 'declined';
  transactionId?: string;
  reference: string;
  message?: string;
}

interface WidgetOptions {
  currency: 'COP';
  amountInCents: number;
  reference: string;
  publicKey: string;
  signature: { integrity: string };
  customerData: { email: string; fullName?: string };
}

type Widget = new (options: WidgetOptions) => {
  open(callback: (result?: { transaction?: WompiTransaction }) => void): void;
};
const widgetConstructor = () => (window as Window & { WidgetCheckout?: Widget }).WidgetCheckout;
let widgetLoading: Promise<Widget> | undefined;

function loadWidget(): Promise<Widget> {
  const loaded = widgetConstructor();
  if (loaded) return Promise.resolve(loaded);
  widgetLoading ??= new Promise<Widget>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.wompi.co/widget.js';
    script.async = true;
    const failed = () => {
      clearTimeout(timeout);
      script.remove();
      widgetLoading = undefined;
      reject(new Error('No se pudo abrir el checkout oficial de Wompi. Intenta nuevamente.'));
    };
    const timeout = window.setTimeout(failed, 10_000);
    script.onload = () => {
      const widget = widgetConstructor();
      if (!widget) return failed();
      clearTimeout(timeout);
      resolve(widget);
    };
    script.onerror = failed;
    document.head.appendChild(script);
  });
  return widgetLoading;
}

export async function fetchWompiConfiguration(): Promise<WompiConfiguration> {
  const response = await fetch(API_BASE_URL + '/api/v1/payments/wompi/config', {
    signal: AbortSignal.timeout(8_000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('No se pudo consultar el estado de Wompi.');
  return response.json();
}

export async function initiateWompiCheckout(
  plan: Plan,
  isYearly: boolean,
  userEmail: string,
  organizationId: string,
  companyName: string | undefined,
  environment: WompiConfiguration['environment'],
): Promise<CheckoutReceipt> {
  const amount = (isYearly ? plan.priceYearlyCOP : plan.priceMonthlyCOP) * 100;
  const organization = organizationId.replace(/-/g, '');
  const nonce = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const reference = ['LICITIA', plan.id.toUpperCase(), organization, nonce].join('-');
  const response = await fetch(API_BASE_URL + '/api/v1/payments/wompi/integrity-signature', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...await apiAuthorization() },
    body: JSON.stringify({
      reference,
      amount_in_cents: amount,
      currency: 'COP',
      plan_id: plan.id,
      billing_cycle: isYearly ? 'yearly' : 'monthly',
      organization_id: organizationId,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new Error(typeof detail === 'string' ? detail : 'No fue posible iniciar el pago con Wompi.');
  }

  const signed: WompiSignature = await response.json();
  const expectedPrefix = environment === 'sandbox' ? 'pub_test_' : 'pub_prod_';
  if (signed.environment !== environment || typeof signed.public_key !== 'string'
    || !signed.public_key.startsWith(expectedPrefix) || signed.reference !== reference
    || signed.amount_in_cents !== amount || signed.currency !== 'COP'
    || !/^[a-f0-9]{64}$/i.test(signed.signature)) {
    throw new Error('Wompi devolvió una configuración de pago inválida.');
  }

  const Checkout = await loadWidget();
  return new Promise(resolve => {
    const checkout = new Checkout({
      currency: signed.currency,
      amountInCents: signed.amount_in_cents,
      reference: signed.reference,
      publicKey: signed.public_key,
      signature: { integrity: signed.signature },
      customerData: { email: userEmail, fullName: companyName || undefined },
    });
    checkout.open(result => {
      const transaction = result?.transaction;
      const status = transaction?.status === 'APPROVED' ? 'approved'
        : transaction?.status === 'PENDING' ? 'pending' : 'declined';
      if (status !== 'declined' && transaction?.id) {
        resolve({ status, transactionId: transaction.id, reference });
      } else {
        resolve({ status: 'declined', reference,
          message: transaction?.status_message || 'El pago no se completó.' });
      }
    });
  });
}

interface ActiveSubscription {
  plan_id: Plan['id'];
  wompi_transaction_id: string | null;
  wompi_reference: string | null;
}

export interface TestPlanAccess {
  available: boolean;
  plan_id: Plan['id'] | null;
}

async function requestTestPlan(planId?: Plan['id']): Promise<TestPlanAccess> {
  const authorization = await apiAuthorization();
  const response = await fetch(API_BASE_URL + '/api/v1/payments/test-plan', {
    headers: planId ? { ...authorization, 'Content-Type': 'application/json' } : authorization,
    method: planId ? 'POST' : 'GET',
    body: planId ? JSON.stringify({ plan_id: planId }) : undefined,
    signal: AbortSignal.timeout(12_000),
    cache: 'no-store',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.detail === 'string' ? error.detail : 'No se pudo consultar o activar el plan de prueba.');
  }
  return response.json();
}

export function fetchTestPlanAccess(): Promise<TestPlanAccess> {
  return requestTestPlan();
}

export function activateTestPlan(planId: Plan['id']): Promise<TestPlanAccess> {
  return requestTestPlan(planId);
}

export async function fetchOrganizationSubscription(organizationId: string): Promise<ActiveSubscription | null> {
  const response = await fetch(API_BASE_URL + '/api/v1/payments/subscription/' + encodeURIComponent(organizationId), {
    headers: await apiAuthorization(),
    signal: AbortSignal.timeout(12_000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('No se pudo confirmar la suscripción.');
  const data = await response.json();
  return data.is_active && data.status === 'active' ? data : null;
}

export async function waitForWompiSubscription(
  organizationId: string,
  planId: Plan['id'],
  receipt: CheckoutReceipt,
): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const subscription = await fetchOrganizationSubscription(organizationId).catch(() => null);
    if (subscription?.plan_id === planId
      && subscription.wompi_reference === receipt.reference
      && subscription.wompi_transaction_id === receipt.transactionId) return true;
    if (attempt < 7) await new Promise(resolve => window.setTimeout(resolve, 2_000));
  }
  return false;
}
