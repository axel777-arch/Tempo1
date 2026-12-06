import type { User } from "@supabase/supabase-js";

export const ADMIN_ALLOWED_EMAILS = [
  "ezraambaw@gmail.com",
  "axelapr7@gmail.com",
] as const;

export const MAX_ADMIN_PASSCODE_ATTEMPTS = 3;
export const ADMIN_LOCKOUT_MS = 24 * 60 * 60 * 1000;

const EMAIL_OTP_VERIFIED_KEY = "tempo.auth.emailVerified.v1";
const CREDENTIALS_VERIFIED_KEY = "tempo.auth.credentialsVerified.v1";
const USER_CREDENTIALS_KEY = "tempo.auth.userCredentials.v1";
const CREDENTIAL_ATTEMPTS_KEY = "tempo.auth.credAttempts.v1";
const CREDENTIAL_LOCKOUT_KEY = "tempo.auth.credLockout.v1";
const ADMIN_PASSCODE_HASH_KEY = "tempo.admin.passcodeHash.v2";
const ADMIN_ATTEMPTS_KEY = "tempo.admin.attempts.v1";
const ADMIN_LOCKOUT_KEY = "tempo.admin.lockout.v1";
const ADMIN_DYNAMIC_ALLOWLIST_KEY = "tempo.admin.dynamicAllowlist.v1";

interface VerifiedEmailSessionRecord {
  userId: string;
  email: string;
  lastSignInAt: string;
  verifiedAt: number;
}

export interface StoredCredentialRecord {
  userId?: string;
  email?: string;
  username: string;
  passwordHash: string;
  avatarUrl?: string;
  createdAt?: string;
  updatedAt: string;
}

export function isValidUsername(username: string): boolean {
  const clean = username.trim();
  return /^[a-zA-Z0-9._-]{3,32}$/.test(clean);
}

export async function hashUserPassword(email: string, password: string): Promise<string> {
  return hashPasscode(`user:${normalizeEmail(email)}:${password}`);
}

export function getStoredUserCredentials(user: User | null): StoredCredentialRecord | null {
  if (!user?.email) return null;
  const normalized = normalizeEmail(user.email);
  const metaUsername =
    typeof user.user_metadata?.tempo_username === "string"
      ? user.user_metadata.tempo_username.trim()
      : "";
  const metaHash =
    typeof user.user_metadata?.tempo_password_hash === "string"
      ? user.user_metadata.tempo_password_hash.trim()
      : "";
  if (metaUsername && metaHash) {
    return {
      username: metaUsername,
      passwordHash: metaHash,
      updatedAt:
        typeof user.user_metadata?.tempo_credentials_updated_at === "string"
          ? user.user_metadata.tempo_credentials_updated_at
          : "",
    };
  }
  const map = readStorageJson<Record<string, StoredCredentialRecord>>(USER_CREDENTIALS_KEY, {});
  const local = map[normalized];
  if (local?.username && local?.passwordHash) {
    return local;
  }
  return null;
}

export function saveLocalUserCredentials(email: string, record: StoredCredentialRecord): void {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const map = readStorageJson<Record<string, StoredCredentialRecord>>(USER_CREDENTIALS_KEY, {});
  const prev = map[normalized];
  map[normalized] = {
    ...prev,
    ...record,
    email: normalized,
  };
  writeStorageJson(USER_CREDENTIALS_KEY, map);
}

export function findLocalCredentialsByIdentifier(
  identifier: string,
): { email: string; record: StoredCredentialRecord } | null {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return null;
  const map = readStorageJson<Record<string, StoredCredentialRecord>>(USER_CREDENTIALS_KEY, {});
  if (map[clean]) {
    return { email: clean, record: map[clean] };
  }
  for (const [email, record] of Object.entries(map)) {
    if (record.username?.trim().toLowerCase() === clean) {
      return { email, record };
    }
  }
  return null;
}

export function isLocalUsernameTaken(username: string, excludeEmail?: string | null): boolean {
  const clean = username.trim().toLowerCase();
  if (!clean) return false;
  const excluded = normalizeEmail(excludeEmail);
  const map = readStorageJson<Record<string, StoredCredentialRecord>>(USER_CREDENTIALS_KEY, {});
  for (const [email, record] of Object.entries(map)) {
    if (excluded && normalizeEmail(email) === excluded) continue;
    if (record.username?.trim().toLowerCase() === clean) return true;
  }
  return false;
}

export async function verifyUserCredentials(
  user: User,
  identifierInput: string,
  passwordInput: string,
): Promise<boolean> {
  const stored = getStoredUserCredentials(user);
  if (!stored || !user.email) return false;
  const cleanIdentifier = identifierInput.trim().toLowerCase();
  const matchesUsername = cleanIdentifier === stored.username.trim().toLowerCase();
  const matchesEmail = cleanIdentifier === normalizeEmail(user.email);
  if (!cleanIdentifier || (!matchesUsername && !matchesEmail)) {
    return false;
  }
  const candidateHash = await hashUserPassword(user.email, passwordInput);
  return candidateHash === stored.passwordHash;
}

export function getCredentialLockoutUntil(email?: string | null): number {
  const normalized = normalizeEmail(email);
  if (!normalized) return 0;
  const map = readStorageJson<Record<string, number>>(CREDENTIAL_LOCKOUT_KEY, {});
  const until = Number(map[normalized] ?? 0);
  if (!Number.isFinite(until) || until <= Date.now()) {
    if (map[normalized]) {
      delete map[normalized];
      writeStorageJson(CREDENTIAL_LOCKOUT_KEY, map);
    }
    return 0;
  }
  return until;
}

export function isCredentialLockedOut(email?: string | null): boolean {
  return getCredentialLockoutUntil(email) > Date.now();
}

export function getCredentialFailedAttempts(email?: string | null): number {
  const normalized = normalizeEmail(email);
  if (!normalized || isCredentialLockedOut(normalized)) return 0;
  const map = readStorageJson<Record<string, number>>(CREDENTIAL_ATTEMPTS_KEY, {});
  const count = Number(map[normalized] ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

export function clearCredentialFailedAttempts(email?: string | null): void {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const map = readStorageJson<Record<string, number>>(CREDENTIAL_ATTEMPTS_KEY, {});
  if (normalized in map) {
    delete map[normalized];
    writeStorageJson(CREDENTIAL_ATTEMPTS_KEY, map);
  }
}

export function recordFailedCredentialAttempt(email?: string | null): {
  attemptsUsed: number;
  attemptsRemaining: number;
  lockedUntil: number;
} {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    return { attemptsUsed: MAX_ADMIN_PASSCODE_ATTEMPTS, attemptsRemaining: 0, lockedUntil: Date.now() + ADMIN_LOCKOUT_MS };
  }
  const attemptsMap = readStorageJson<Record<string, number>>(CREDENTIAL_ATTEMPTS_KEY, {});
  const nextCount = (Number(attemptsMap[normalized] ?? 0) || 0) + 1;

  if (nextCount >= MAX_ADMIN_PASSCODE_ATTEMPTS) {
    delete attemptsMap[normalized];
    writeStorageJson(CREDENTIAL_ATTEMPTS_KEY, attemptsMap);

    const lockoutMap = readStorageJson<Record<string, number>>(CREDENTIAL_LOCKOUT_KEY, {});
    const lockedUntil = Date.now() + ADMIN_LOCKOUT_MS;
    lockoutMap[normalized] = lockedUntil;
    writeStorageJson(CREDENTIAL_LOCKOUT_KEY, lockoutMap);

    return { attemptsUsed: MAX_ADMIN_PASSCODE_ATTEMPTS, attemptsRemaining: 0, lockedUntil };
  }

  attemptsMap[normalized] = nextCount;
  writeStorageJson(CREDENTIAL_ATTEMPTS_KEY, attemptsMap);
  return {
    attemptsUsed: nextCount,
    attemptsRemaining: MAX_ADMIN_PASSCODE_ATTEMPTS - nextCount,
    lockedUntil: 0,
  };
}

export function isSessionCredentialsVerified(user: User | null): boolean {
  if (!user?.id || !user.email) return false;
  const record = readStorageJson<VerifiedEmailSessionRecord | null>(CREDENTIALS_VERIFIED_KEY, null);
  if (!record) return false;
  if (record.userId !== user.id || record.email !== normalizeEmail(user.email)) {
    return false;
  }
  const signInAt = user.last_sign_in_at ?? "";
  if (record.lastSignInAt === signInAt) return true;
  const parsedSignIn = Date.parse(signInAt);
  return Number.isFinite(parsedSignIn) && Math.abs(parsedSignIn - record.verifiedAt) < 20_000;
}

export function markSessionCredentialsVerified(user: User): void {
  if (!user.id || !user.email) return;
  const record: VerifiedEmailSessionRecord = {
    userId: user.id,
    email: normalizeEmail(user.email),
    lastSignInAt: user.last_sign_in_at ?? "",
    verifiedAt: Date.now(),
  };
  writeStorageJson(CREDENTIALS_VERIFIED_KEY, record);
}

export function clearSessionCredentialsVerified(): void {
  try {
    window.localStorage.removeItem(CREDENTIALS_VERIFIED_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function normalizeEmail(email?: string | null): string {
  return (email ?? "").trim().toLowerCase();
}

export function isCoreAdminEmail(email?: string | null): boolean {
  const normalized = normalizeEmail(email);
  return (ADMIN_ALLOWED_EMAILS as readonly string[]).includes(normalized);
}

export function getDynamicAdminEmails(): string[] {
  const raw = readStorageJson<string[]>(ADMIN_DYNAMIC_ALLOWLIST_KEY, []);
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map(item => normalizeEmail(item))
        .filter(item => item && !isCoreAdminEmail(item)),
    ),
  );
}

export function setDynamicAdminEmails(emails: string[]): string[] {
  const cleaned = Array.from(
    new Set(
      emails
        .map(item => normalizeEmail(item))
        .filter(item => item && !isCoreAdminEmail(item)),
    ),
  );
  writeStorageJson(ADMIN_DYNAMIC_ALLOWLIST_KEY, cleaned);
  return cleaned;
}

export function addDynamicAdminEmail(email: string): string[] {
  const normalized = normalizeEmail(email);
  if (!normalized || isCoreAdminEmail(normalized)) return getDynamicAdminEmails();
  return setDynamicAdminEmails([...getDynamicAdminEmails(), normalized]);
}

export function removeDynamicAdminEmail(email: string): string[] {
  const normalized = normalizeEmail(email);
  return setDynamicAdminEmails(getDynamicAdminEmails().filter(item => item !== normalized));
}

export function isAllowlistedAdminEmail(email?: string | null): boolean {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  if (isCoreAdminEmail(normalized)) return true;
  return getDynamicAdminEmails().includes(normalized);
}

export function isValidSixDigitCode(code: string): boolean {
  return /^\d{6}$/.test(code.trim());
}

function readStorageJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStorageJson<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export async function hashPasscode(code: string): Promise<string> {
  const normalized = code.trim();
  if (typeof crypto !== "undefined" && crypto.subtle && typeof TextEncoder !== "undefined") {
    const encoded = new TextEncoder().encode(`tempo-admin:${normalized}`);
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    return Array.from(new Uint8Array(digest))
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
  }
  // Fallback deterministic digest if WebCrypto SubtleCrypto is unavailable.
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i * 31), 0x01000193) >>> 0;
  }
  return `fb-${h1.toString(16).padStart(8, "0")}-${h2.toString(16).padStart(8, "0")}`;
}

function getEnvAdminPasscode(): string | null {
  const envCode = (import.meta.env.VITE_ADMIN_PASSCODE as string | undefined)?.trim() ?? "";
  return isValidSixDigitCode(envCode) ? envCode : null;
}

export function hasConfiguredAdminPasscode(): boolean {
  if (getEnvAdminPasscode()) return true;
  try {
    return Boolean(window.localStorage.getItem(ADMIN_PASSCODE_HASH_KEY));
  } catch {
    return false;
  }
}

export async function saveCustomAdminPasscode(code: string): Promise<void> {
  const clean = code.trim();
  if (!isValidSixDigitCode(clean)) {
    throw new Error("Admin passcode must be exactly 6 digits.");
  }
  const hashed = await hashPasscode(clean);
  window.localStorage.setItem(ADMIN_PASSCODE_HASH_KEY, hashed);
}

export async function verifyAdminPasscode(code: string): Promise<boolean> {
  const clean = code.trim();
  if (!isValidSixDigitCode(clean)) return false;

  let storedHash = "";
  try {
    storedHash = window.localStorage.getItem(ADMIN_PASSCODE_HASH_KEY) ?? "";
  } catch {
    storedHash = "";
  }

  if (storedHash) {
    const candidateHash = await hashPasscode(clean);
    return candidateHash === storedHash;
  }

  const envCode = getEnvAdminPasscode();
  if (envCode) {
    return clean === envCode;
  }

  return false;
}

export function getAdminLockoutUntil(email?: string | null): number {
  const normalized = normalizeEmail(email);
  if (!normalized) return 0;
  const map = readStorageJson<Record<string, number>>(ADMIN_LOCKOUT_KEY, {});
  const until = Number(map[normalized] ?? 0);
  if (!Number.isFinite(until) || until <= Date.now()) {
    if (map[normalized]) {
      delete map[normalized];
      writeStorageJson(ADMIN_LOCKOUT_KEY, map);
    }
    return 0;
  }
  return until;
}

export function isAdminLockedOut(email?: string | null): boolean {
  return getAdminLockoutUntil(email) > Date.now();
}

export function getAdminFailedAttempts(email?: string | null): number {
  const normalized = normalizeEmail(email);
  if (!normalized || isAdminLockedOut(normalized)) return 0;
  const map = readStorageJson<Record<string, number>>(ADMIN_ATTEMPTS_KEY, {});
  const count = Number(map[normalized] ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

export function clearAdminFailedAttempts(email?: string | null): void {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const map = readStorageJson<Record<string, number>>(ADMIN_ATTEMPTS_KEY, {});
  if (normalized in map) {
    delete map[normalized];
    writeStorageJson(ADMIN_ATTEMPTS_KEY, map);
  }
}

export function recordFailedAdminAttempt(email?: string | null): {
  attemptsUsed: number;
  attemptsRemaining: number;
  lockedUntil: number;
} {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    return { attemptsUsed: MAX_ADMIN_PASSCODE_ATTEMPTS, attemptsRemaining: 0, lockedUntil: Date.now() + ADMIN_LOCKOUT_MS };
  }
  const attemptsMap = readStorageJson<Record<string, number>>(ADMIN_ATTEMPTS_KEY, {});
  const nextCount = (Number(attemptsMap[normalized] ?? 0) || 0) + 1;

  if (nextCount >= MAX_ADMIN_PASSCODE_ATTEMPTS) {
    delete attemptsMap[normalized];
    writeStorageJson(ADMIN_ATTEMPTS_KEY, attemptsMap);

    const lockoutMap = readStorageJson<Record<string, number>>(ADMIN_LOCKOUT_KEY, {});
    const lockedUntil = Date.now() + ADMIN_LOCKOUT_MS;
    lockoutMap[normalized] = lockedUntil;
    writeStorageJson(ADMIN_LOCKOUT_KEY, lockoutMap);

    return { attemptsUsed: MAX_ADMIN_PASSCODE_ATTEMPTS, attemptsRemaining: 0, lockedUntil };
  }

  attemptsMap[normalized] = nextCount;
  writeStorageJson(ADMIN_ATTEMPTS_KEY, attemptsMap);

  return {
    attemptsUsed: nextCount,
    attemptsRemaining: MAX_ADMIN_PASSCODE_ATTEMPTS - nextCount,
    lockedUntil: 0,
  };
}

export function formatLockoutRemaining(untilMs: number): string {
  const remainingMs = Math.max(0, untilMs - Date.now());
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

export function isSessionEmailOtpVerified(user: User | null): boolean {
  if (!user?.id || !user.email) return false;
  const record = readStorageJson<VerifiedEmailSessionRecord | null>(EMAIL_OTP_VERIFIED_KEY, null);
  if (!record) return false;
  if (record.userId !== user.id || record.email !== normalizeEmail(user.email)) {
    return false;
  }
  const signInAt = user.last_sign_in_at ?? "";
  if (record.lastSignInAt === signInAt) return true;
  const parsedSignIn = Date.parse(signInAt);
  return Number.isFinite(parsedSignIn) && Math.abs(parsedSignIn - record.verifiedAt) < 20_000;
}

export function markSessionEmailOtpVerified(user: User): void {
  if (!user.id || !user.email) return;
  const record: VerifiedEmailSessionRecord = {
    userId: user.id,
    email: normalizeEmail(user.email),
    lastSignInAt: user.last_sign_in_at ?? "",
    verifiedAt: Date.now(),
  };
  writeStorageJson(EMAIL_OTP_VERIFIED_KEY, record);
}

export function clearSessionEmailOtpVerified(): void {
  try {
    window.localStorage.removeItem(EMAIL_OTP_VERIFIED_KEY);
  } catch {
    // Ignore storage errors.
  }
}
