import type { User } from "@supabase/supabase-js";
import { isSupabaseConfigured, supabase } from "./auth";
import {
  addDynamicAdminEmail,
  clearCredentialFailedAttempts,
  findLocalCredentialsByIdentifier,
  formatLockoutRemaining,
  getCredentialLockoutUntil,
  hashUserPassword,
  isAllowlistedAdminEmail,
  isCoreAdminEmail,
  isLocalUsernameTaken,
  isValidUsername,
  normalizeEmail,
  recordFailedCredentialAttempt,
  removeDynamicAdminEmail,
  saveLocalUserCredentials,
  setDynamicAdminEmails,
} from "./security";

export interface PostgresProfileRow {
  id: string;
  email: string;
  username: string;
  full_name: string;
  avatar_url: string;
  role: "admin" | "member";
  created_at: string;
  updated_at?: string;
}

export interface AdminAllowlistEntry {
  email: string;
  username: string;
  added_by: string;
  is_core: boolean;
  created_at: string;
}

export interface AdminDashboardSnapshot {
  totalUsers: number;
  totalRegistered: number;
  totalClients: number;
  active24h: number;
  profiles: PostgresProfileRow[];
  admins: AdminAllowlistEntry[];
  postgresReady: boolean;
}

const PASSWORD_SESSION_KEY = "tempo.auth.passwordProfileSession.v1";
const CLIENT_ID_KEY = "tempo.telemetry.clientId.v1";

function isSchemaMissingError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code ?? "";
  const msg = (error.message ?? "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42883" ||
    code === "PGRST202" ||
    code === "PGRST205" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

export function loadPasswordProfileSession(): User | null {
  try {
    const raw = window.localStorage.getItem(PASSWORD_SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
}

export function savePasswordProfileSession(user: User | null): void {
  try {
    if (!user) {
      window.localStorage.removeItem(PASSWORD_SESSION_KEY);
    } else {
      window.localStorage.setItem(PASSWORD_SESSION_KEY, JSON.stringify(user));
    }
  } catch {
    // Ignore storage errors.
  }
}

export function buildUserFromProfile(profile: PostgresProfileRow, passwordHash?: string): User {
  return {
    id: profile.id,
    app_metadata: { provider: "email", providers: ["email", "google"] },
    user_metadata: {
      full_name: profile.full_name || profile.username,
      tempo_username: profile.username,
      tempo_password_hash: passwordHash ?? "",
      avatar_url: profile.avatar_url || "",
    },
    aud: "authenticated",
    confirmation_sent_at: undefined,
    recovery_sent_at: undefined,
    email_change_sent_at: undefined,
    new_email: undefined,
    new_phone: undefined,
    invited_at: undefined,
    action_link: undefined,
    email: profile.email,
    phone: "",
    created_at: profile.created_at || new Date().toISOString(),
    confirmed_at: profile.created_at || new Date().toISOString(),
    email_confirmed_at: profile.created_at || new Date().toISOString(),
    phone_confirmed_at: undefined,
    last_sign_in_at: new Date().toISOString(),
    role: "authenticated",
    updated_at: new Date().toISOString(),
    identities: [],
    is_anonymous: false,
  } as User;
}

export async function checkUsernameAvailability(
  candidate: string,
  excludeUserId?: string | null,
  excludeEmail?: string | null,
): Promise<{ available: boolean; reason?: string; source: "postgres" | "local" }> {
  const clean = candidate.trim();
  if (!isValidUsername(clean)) {
    return {
      available: false,
      reason: "Username must be 3-32 characters (letters, numbers, ., _, or -).",
      source: "local",
    };
  }

  if (isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase.rpc("is_username_available", {
        candidate_username: clean,
        exclude_user_id: excludeUserId ?? null,
      });
      if (!error && typeof data === "boolean") {
        return data
          ? { available: true, source: "postgres" }
          : { available: false, reason: "That username is already taken.", source: "postgres" };
      }
      if (error && !isSchemaMissingError(error)) {
        // Ignore transient network errors and check table fallback below.
      } else {
        const tableRes = await supabase
          .from("profiles")
          .select("id")
          .ilike("username", clean)
          .limit(2);
        if (!tableRes.error && Array.isArray(tableRes.data)) {
          const conflict = tableRes.data.some(row => row.id !== excludeUserId);
          return conflict
            ? { available: false, reason: "That username is already taken.", source: "postgres" }
            : { available: true, source: "postgres" };
        }
      }
    } catch {
      // Fallback to local uniqueness check when offline.
    }
  }

  if (isLocalUsernameTaken(clean, excludeEmail)) {
    return { available: false, reason: "That username is already taken.", source: "local" };
  }
  return { available: true, source: "local" };
}

export async function syncProfileToPostgres(params: {
  user: User;
  username: string;
  fullName?: string;
  avatarUrl?: string;
  passwordHash?: string;
}): Promise<PostgresProfileRow | null> {
  const { user, username, fullName, avatarUrl, passwordHash } = params;
  if (!isSupabaseConfigured || !supabase || !user.email) return null;
  const cleanUsername = username.trim();

  try {
    const { data, error } = await supabase.rpc("upsert_my_profile", {
      p_username: cleanUsername || null,
      p_full_name: fullName ?? (cleanUsername || null),
      p_avatar_url: avatarUrl ?? null,
      p_password_hash: passwordHash ?? null,
    });
    if (!error && data) {
      return data as PostgresProfileRow;
    }
    if (error?.code === "23505" || /duplicate key|unique/i.test(error?.message ?? "")) {
      throw new Error("That username is already taken in PostgreSQL. Please pick a different one.");
    }
    if (error && !isSchemaMissingError(error)) {
      throw new Error(error.message);
    }

    // Fallback direct table upsert if RPC wasn't present but table exists.
    const direct = await supabase
      .from("profiles")
      .upsert(
        {
          id: user.id,
          email: normalizeEmail(user.email),
          username: cleanUsername || null,
          full_name: fullName ?? cleanUsername,
          avatar_url: avatarUrl ?? "",
          password_hash: passwordHash ?? "",
          role: isAllowlistedAdminEmail(user.email) ? "admin" : "member",
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      )
      .select("id, email, username, full_name, avatar_url, role, created_at")
      .single();

    if (direct.error) {
      if (direct.error.code === "23505" || /duplicate key|unique/i.test(direct.error.message)) {
        throw new Error("That username is already taken in PostgreSQL. Please pick a different one.");
      }
      if (!isSchemaMissingError(direct.error)) {
        throw new Error(direct.error.message);
      }
      return null;
    }
    return direct.data as PostgresProfileRow;
  } catch (error) {
    if (error instanceof Error && /already taken/i.test(error.message)) {
      throw error;
    }
    return null;
  }
}

export async function fetchMyPostgresProfile(user: User): Promise<PostgresProfileRow | null> {
  if (!isSupabaseConfigured || !supabase || !user.id) return null;
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("id, email, username, full_name, avatar_url, role, created_at")
      .eq("id", user.id)
      .maybeSingle();
    if (error || !data) return null;
    return data as PostgresProfileRow;
  } catch {
    return null;
  }
}

export async function loginWithEmailOrUsername(
  identifierInput: string,
  passwordInput: string,
): Promise<{ user: User; profile: PostgresProfileRow }> {
  const identifier = identifierInput.trim();
  if (!identifier || !passwordInput) {
    throw new Error("Enter your email or username and password.");
  }

  let resolvedEmail = identifier.includes("@") ? normalizeEmail(identifier) : "";

  if (!resolvedEmail && isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase.rpc("lookup_profile_email", { identifier });
      if (!error && typeof data === "string" && data.trim()) {
        resolvedEmail = normalizeEmail(data);
      }
    } catch {
      // Check local directory below.
    }
  }

  const localMatch = findLocalCredentialsByIdentifier(identifier);
  if (!resolvedEmail && localMatch) {
    resolvedEmail = normalizeEmail(localMatch.email);
  }

  const lockoutTarget = resolvedEmail || identifier.toLowerCase();
  const existingLockout = getCredentialLockoutUntil(lockoutTarget);
  if (existingLockout > 0) {
    throw new Error(
      `Account sign-in for ${lockoutTarget} is restricted for ${formatLockoutRemaining(existingLockout)} after 3 failed attempts.`,
    );
  }

  if (!resolvedEmail) {
    const fail = recordFailedCredentialAttempt(lockoutTarget);
    if (fail.lockedUntil > 0) {
      throw new Error(
        `3 incorrect attempts. Sign-in is restricted for ${formatLockoutRemaining(fail.lockedUntil)}.`,
      );
    }
    throw new Error(
      `No matching account found. ${fail.attemptsRemaining} attempt${fail.attemptsRemaining === 1 ? "" : "s"} remaining before 24-hour lockout.`,
    );
  }

  const emailLockout = getCredentialLockoutUntil(resolvedEmail);
  if (emailLockout > 0) {
    throw new Error(
      `Account sign-in for ${resolvedEmail} is restricted for ${formatLockoutRemaining(emailLockout)} after 3 failed attempts.`,
    );
  }

  const passwordHash = await hashUserPassword(resolvedEmail, passwordInput);

  let matchedProfile: PostgresProfileRow | null = null;
  if (isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase.rpc("verify_profile_login", {
        identifier: resolvedEmail,
        candidate_password_hash: passwordHash,
      });
      if (!error && data && typeof data === "object") {
        matchedProfile = data as PostgresProfileRow;
      }
    } catch {
      // Fallback to local credential verification below.
    }
  }

  if (!matchedProfile && localMatch && localMatch.record.passwordHash === passwordHash) {
    matchedProfile = {
      id: localMatch.record.userId || `local-${resolvedEmail}`,
      email: resolvedEmail,
      username: localMatch.record.username,
      full_name: localMatch.record.username,
      avatar_url: localMatch.record.avatarUrl || "",
      role: isAllowlistedAdminEmail(resolvedEmail) ? "admin" : "member",
      created_at: localMatch.record.createdAt || new Date().toISOString(),
    };
  }

  if (!matchedProfile) {
    const fail = recordFailedCredentialAttempt(resolvedEmail);
    if (fail.lockedUntil > 0) {
      throw new Error(
        `3 incorrect attempts for ${resolvedEmail}. Account sign-in restricted for ${formatLockoutRemaining(fail.lockedUntil)}.`,
      );
    }
    throw new Error(
      `Incorrect password for ${resolvedEmail}. ${fail.attemptsRemaining} attempt${fail.attemptsRemaining === 1 ? "" : "s"} remaining before 24-hour lockout.`,
    );
  }

  clearCredentialFailedAttempts(resolvedEmail);
  saveLocalUserCredentials(resolvedEmail, {
    userId: matchedProfile.id,
    email: resolvedEmail,
    username: matchedProfile.username,
    passwordHash,
    avatarUrl: matchedProfile.avatar_url,
    createdAt: matchedProfile.created_at,
    updatedAt: new Date().toISOString(),
  });

  const user = buildUserFromProfile(matchedProfile, passwordHash);
  savePasswordProfileSession(user);
  return { user, profile: matchedProfile };
}

export async function prepareAvatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please select an image file (PNG, JPG, WebP, or GIF).");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Could not read selected image."));
      element.src = objectUrl;
    });
    const size = 160;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Image processing unavailable.");
    const minSide = Math.min(img.width, img.height);
    const sx = Math.max(0, (img.width - minSide) / 2);
    const sy = Math.max(0, (img.height - minSide) / 2);
    ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
    return canvas.toDataURL("image/jpeg", 0.84);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function uploadOrEncodeAvatar(file: File, userId?: string | null): Promise<string> {
  const dataUrl = await prepareAvatarDataUrl(file);
  if (!isSupabaseConfigured || !supabase || !userId) {
    return dataUrl;
  }
  try {
    const response = await fetch(dataUrl);
    const blob = await response.blob();
    const path = `${userId}/avatar.jpg`;
    const { error } = await supabase.storage
      .from("avatars")
      .upload(path, blob, { upsert: true, contentType: "image/jpeg" });
    if (error) return dataUrl;
    const { data } = supabase.storage.from("avatars").getPublicUrl(path);
    return data?.publicUrl ? `${data.publicUrl}?v=${Date.now()}` : dataUrl;
  } catch {
    return dataUrl;
  }
}

export function getOrCreateClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const next =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `client-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    window.localStorage.setItem(CLIENT_ID_KEY, next);
    return next;
  } catch {
    return "anon-client";
  }
}

export async function sendAppHeartbeat(
  runtime: "electron" | "web",
  email?: string | null,
  username?: string | null,
): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;
  try {
    await supabase.rpc("record_app_heartbeat", {
      p_client_id: getOrCreateClientId(),
      p_runtime: runtime,
      p_app_version: "1.5.0",
      p_email: normalizeEmail(email),
      p_username: (username ?? "").trim(),
    });
  } catch {
    // Heartbeat telemetry is best-effort.
  }
}

export async function refreshAdminAllowlistFromPostgres(): Promise<AdminAllowlistEntry[]> {
  if (!isSupabaseConfigured || !supabase) return [];
  try {
    const { data, error } = await supabase.rpc("get_admin_allowlist");
    if (error || !Array.isArray(data)) return [];
    const entries = data as AdminAllowlistEntry[];
    setDynamicAdminEmails(entries.filter(item => !isCoreAdminEmail(item.email)).map(item => item.email));
    return entries;
  } catch {
    return [];
  }
}

export async function fetchAdminDashboardSnapshot(callerEmail: string): Promise<AdminDashboardSnapshot | null> {
  if (!isSupabaseConfigured || !supabase || !callerEmail) return null;
  try {
    const { data, error } = await supabase.rpc("admin_get_dashboard_snapshot", {
      p_caller_email: normalizeEmail(callerEmail),
    });
    if (!error && data && typeof data === "object") {
      const payload = data as {
        total_users?: number;
        total_registered?: number;
        total_clients?: number;
        active_24h?: number;
        profiles?: PostgresProfileRow[];
        admins?: AdminAllowlistEntry[];
      };
      const admins = Array.isArray(payload.admins) ? payload.admins : [];
      setDynamicAdminEmails(admins.filter(item => !isCoreAdminEmail(item.email)).map(item => item.email));
      return {
        totalUsers: Number(payload.total_users ?? 0),
        totalRegistered: Number(payload.total_registered ?? 0),
        totalClients: Number(payload.total_clients ?? 0),
        active24h: Number(payload.active_24h ?? 0),
        profiles: Array.isArray(payload.profiles) ? payload.profiles : [],
        admins,
        postgresReady: true,
      };
    }

    if (error && !isSchemaMissingError(error)) {
      return null;
    }

    // Partial fallback if only profiles table exists without admin RPCs yet.
    const { data: rows, count, error: tableErr } = await supabase
      .from("profiles")
      .select("id, email, username, full_name, avatar_url, role, created_at, updated_at", { count: "exact" })
      .limit(500);
    if (tableErr) return null;
    const profiles = (Array.isArray(rows) ? rows : []) as PostgresProfileRow[];
    return {
      totalUsers: typeof count === "number" ? Math.max(count, profiles.length) : profiles.length,
      totalRegistered: typeof count === "number" ? Math.max(count, profiles.length) : profiles.length,
      totalClients: 0,
      active24h: profiles.length,
      profiles,
      admins: [],
      postgresReady: false,
    };
  } catch {
    return null;
  }
}

export async function addVerifiedAdminViaPostgres(
  callerEmail: string,
  identifier: string,
): Promise<{ email: string; username: string }> {
  const cleanIdent = identifier.trim();
  if (!cleanIdent) throw new Error("Enter an email address or verified username.");
  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase.rpc("admin_add_verified_admin", {
      p_caller_email: normalizeEmail(callerEmail),
      p_identifier: cleanIdent,
    });
    if (!error && data && typeof data === "object") {
      const row = data as { email: string; username?: string };
      addDynamicAdminEmail(row.email);
      return { email: row.email, username: row.username ?? "" };
    }
    if (error && !isSchemaMissingError(error)) {
      throw new Error(error.message);
    }
  }
  const localMatch = findLocalCredentialsByIdentifier(cleanIdent);
  const resolvedEmail = localMatch?.email || (cleanIdent.includes("@") ? normalizeEmail(cleanIdent) : "");
  if (!resolvedEmail) {
    throw new Error("Enter a valid email address or an existing registered username.");
  }
  addDynamicAdminEmail(resolvedEmail);
  return { email: resolvedEmail, username: localMatch?.record.username ?? "" };
}

export async function removeVerifiedAdminViaPostgres(
  callerEmail: string,
  targetEmail: string,
): Promise<void> {
  const target = normalizeEmail(targetEmail);
  if (isCoreAdminEmail(target)) {
    throw new Error("Core admin accounts (ezraambaw@gmail.com and axelapr7@gmail.com) cannot be removed.");
  }
  if (isSupabaseConfigured && supabase) {
    const { error } = await supabase.rpc("admin_remove_admin", {
      p_caller_email: normalizeEmail(callerEmail),
      p_target_email: target,
    });
    if (error && !isSchemaMissingError(error)) {
      throw new Error(error.message);
    }
  }
  removeDynamicAdminEmail(target);
}

export async function createUserViaPostgresAdmin(params: {
  callerEmail: string;
  username: string;
  email: string;
  role: "member" | "admin";
}): Promise<PostgresProfileRow | null> {
  const { callerEmail, username, email, role } = params;
  const cleanUser = username.trim();
  const cleanEmail = normalizeEmail(email);
  const availability = await checkUsernameAvailability(cleanUser, null, cleanEmail);
  if (!availability.available) {
    throw new Error(availability.reason || "That username is already taken.");
  }

  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase.rpc("admin_create_user", {
      p_caller_email: normalizeEmail(callerEmail),
      p_username: cleanUser,
      p_email: cleanEmail,
      p_role: role,
    });
    if (!error && data && typeof data === "object") {
      if (role === "admin") addDynamicAdminEmail(cleanEmail);
      return data as PostgresProfileRow;
    }
    if (error && !isSchemaMissingError(error)) {
      if (error.code === "23505" || /duplicate key|unique/i.test(error.message)) {
        throw new Error("That username or email is already registered.");
      }
      throw new Error(error.message);
    }
  }

  if (role === "admin") addDynamicAdminEmail(cleanEmail);
  return null;
}
