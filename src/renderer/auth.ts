import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim() ||
  import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
const supabaseConfig = supabaseUrl && supabaseKey ? { url: supabaseUrl, key: supabaseKey } : null;

export const isSupabaseConfigured = supabaseConfig !== null;
export const supabase = supabaseConfig
  ? createClient(supabaseConfig.url, supabaseConfig.key, {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: "pkce",
        persistSession: true,
        storage: {
          getItem: (key: string) => window.tempo.getAuthStorageItem(key),
          setItem: (key: string, value: string) => window.tempo.setAuthStorageItem(key, value),
          removeItem: (key: string) => window.tempo.removeAuthStorageItem(key),
        },
      },
    })
  : null;

export const authRedirectUri = "tempo://auth/callback";
