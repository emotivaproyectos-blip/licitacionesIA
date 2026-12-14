import { supabase } from './supabase';

export interface DigestPreferences {
  recipient_user_id: string;
  enabled: boolean;
  departments: string[];
  unspsc_codes: string[];
}

export interface DigestResult {
  digest_date: string;
  status: 'pending' | 'sent' | 'no_matches' | 'failed';
  match_count: number;
  sent_at: string | null;
}

export async function loadDigestSettings(organizationId: string) {
  const [preferences, history] = await Promise.all([
    supabase.from('licitia_alert_preferences')
      .select('recipient_user_id, enabled, departments, unspsc_codes').eq('organization_id', organizationId).maybeSingle(),
    supabase.from('licitia_alert_deliveries')
      .select('digest_date, status, match_count, sent_at').eq('organization_id', organizationId)
      .order('digest_date', { ascending: false }).limit(10),
  ]);
  if (preferences.error || history.error) throw preferences.error ?? history.error;
  return { preferences: preferences.data as DigestPreferences | null, history: history.data as DigestResult[] };
}

export async function saveDigestSettings(organizationId: string, preferences: DigestPreferences) {
  const { error } = await supabase.from('licitia_alert_preferences')
    .upsert({ organization_id: organizationId, ...preferences }, { onConflict: 'organization_id' });
  if (error) throw error;
}
