import { createClient } from "@supabase/supabase-js";
import { isDesktopRuntime } from "./webBridge";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim() ||
  import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
const supabaseConfig = supabaseUrl && supabaseKey ? { url: supabaseUrl, key: supabaseKey } : null;

export const isSupabaseConfigured = supabaseConfig !== null;
export const supabase = supabaseConfig
  ? createClient(supabaseConfig.url, supabaseConfig.key, {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: !isDesktopRuntime,
        flowType: "pkce",
        persistSession: true,
        storage: {
          getItem: (key: string) =>
            isDesktopRuntime ? window.tempo.getAuthStorageItem(key) : window.localStorage.getItem(key),
          setItem: (key: string, value: string) =>
            isDesktopRuntime ? window.tempo.setAuthStorageItem(key, value) : window.localStorage.setItem(key, value),
          removeItem: (key: string) =>
            isDesktopRuntime ? window.tempo.removeAuthStorageItem(key) : window.localStorage.removeItem(key),
        },
      },
    })
  : null;

export const authRedirectUri = isDesktopRuntime
  ? "tempo://auth/callback"
  : typeof window !== "undefined"
    ? window.location.origin
    : "https://localhost";
