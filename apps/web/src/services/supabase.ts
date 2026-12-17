/**
 * Supabase Client & Auth Helper Service
 * Con soporte resiliente de sesión local contra límites de tasa de envío de correo (rate limits)
 */

import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || 'https://mvqonmcecxucwrjpmvex.supabase.co';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im12cW9ubWNlY3h1Y3dyanBtdmV4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYwNDQzNzQsImV4cCI6MjEwMTYyMDM3NH0.Y1nzNtyBgP51uIWhfpSXT0Dz6bYQqUYWj0eNwuI9aKg';

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

// Retirar ambos respaldos de versiones anteriores, incluso en equipos compartidos.
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('licitia_auth_local_users');
    localStorage.removeItem('licitia_auth_active_session');
  }
} catch {
  // El acceso al almacenamiento puede estar deshabilitado.
}

export async function signInWithEmail(email: string, password: string) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signUpWithEmail(email: string, password: string, companyName: string, nit: string) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { company_name: companyName, nit }, emailRedirectTo: window.location.origin },
  });
  if (error) throw error;
  return data;
}

export function setPendingProponentOnboarding(userId: string, pending: boolean): void {
  const key = 'licitia_onboarding_pending:' + userId;
  try {
    if (pending) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    // La ficha también está disponible en la configuración de la cuenta.
  }
}

export function hasPendingProponentOnboarding(userId: string): boolean {
  try {
    return localStorage.getItem('licitia_onboarding_pending:' + userId) === '1';
  } catch {
    return false;
  }
}

export async function sendMagicLink(email: string) {
  const { data, error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      emailRedirectTo: window.location.origin
    }
  });
  if (error) throw error;
  return data;
}

export async function signInWithGoogle() {
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
      queryParams: {
        access_type: 'offline',
        prompt: 'consent'
      }
    }
  });
  if (error) throw error;
  return data;
}

export async function getCurrentUser() {
  const { data: { user }, error } = await supabase.auth.getUser();
  return error || !user || user.is_anonymous ? null : user;
}

export async function apiAuthorization(): Promise<{ Authorization: string }> {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error || !session?.access_token || session.user.is_anonymous) {
    throw new Error('Inicia sesión para continuar.');
  }
  return { Authorization: `Bearer ${session.access_token}` };
}

export async function signOutUser() {
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}


export interface UserProfile {
  id: string;
  auth_user_id: string;
  organization_id: string;
  first_name: string;
  last_name: string;
  email: string;
  role: string;
  created_at: string;
  organization?: {
    id: string;
    nit: string;
    name: string;
    email: string;
    phone?: string;
    city?: string;
    department?: string;
    economic_sector?: string;
  };
}

/**
 * Obtiene el perfil público del usuario desde 'public.users' y su organización
 */
export async function getUserProfile(authUserId: string): Promise<UserProfile | null> {
  try {
    const { data, error } = await supabase
      .from('users')
      .select(`
        id,
        auth_user_id,
        organization_id,
        first_name,
        last_name,
        email,
        role,
        created_at,
        organizations (
          id,
          nit,
          name,
          email,
          phone,
          city,
          department,
          economic_sector
        )
      `)
      .eq('auth_user_id', authUserId)
      .maybeSingle();

    if (error) {
      console.warn('Advertencia al consultar public.users:', error.message);
      return null;
    }

    if (!data) return null;

    return {
      id: data.id,
      auth_user_id: data.auth_user_id,
      organization_id: data.organization_id,
      first_name: data.first_name,
      last_name: data.last_name,
      email: data.email,
      role: data.role,
      created_at: data.created_at,
      organization: (data as any).organizations || undefined
    };
  } catch (err) {
    console.warn('Error fetching user profile:', err);
    return null;
  }
}
