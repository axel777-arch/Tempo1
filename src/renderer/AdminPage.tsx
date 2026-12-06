import { useCallback, useEffect, useMemo, useState } from "react";
import type { User } from "@supabase/supabase-js";
import {
  Activity, ArrowDown, Check, Lock, Megaphone, Plus, RefreshCw, Search, Shield, ShieldCheck,
  Trash2, Unlock, UserCheck, UserPlus, Users, UserX,
} from "lucide-react";
import type { AppSettings, TaskStats } from "../shared/types";
import { isSupabaseConfigured } from "./auth";
import { GlassSelect } from "./GlassPickers";
import {
  addVerifiedAdminViaPostgres,
  createUserViaPostgresAdmin,
  fetchAdminDashboardSnapshot,
  removeVerifiedAdminViaPostgres,
  type AdminAllowlistEntry,
  type AdminDashboardSnapshot,
} from "./profileDb";
import {
  ADMIN_ALLOWED_EMAILS,
  clearAdminFailedAttempts,
  formatLockoutRemaining,
  getAdminFailedAttempts,
  getAdminLockoutUntil,
  getDynamicAdminEmails,
  hasConfiguredAdminPasscode,
  isAllowlistedAdminEmail,
  isCoreAdminEmail,
  isValidSixDigitCode,
  isValidUsername,
  MAX_ADMIN_PASSCODE_ATTEMPTS,
  normalizeEmail,
  recordFailedAdminAttempt,
  saveCustomAdminPasscode,
  verifyAdminPasscode,
} from "./security";
import { isDesktopRuntime } from "./webBridge";

export interface AdminUserRecord {
  id: string;
  name: string;
  username?: string;
  avatarUrl?: string;
  email: string;
  provider: "local" | "google";
  role: "admin" | "member";
  status: "active" | "suspended";
  createdAt: string;
  lastSeenAt: string;
}

const DIRECTORY_KEY = "tempo.admin.directory.v1";
const ANNOUNCEMENT_KEY = "tempo.admin.announcement.v1";

function loadDirectory(): AdminUserRecord[] {
  try {
    const raw = window.localStorage.getItem(DIRECTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDirectory(users: AdminUserRecord[]): void {
  try {
    window.localStorage.setItem(DIRECTORY_KEY, JSON.stringify(users));
  } catch {
    // Ignore storage quota issues.
  }
}

export function loadAdminAnnouncement(): string {
  try {
    return window.localStorage.getItem(ANNOUNCEMENT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function syncCurrentUserToDirectory(
  profileName: string,
  accountUser: User | null,
): AdminUserRecord[] {
  const now = new Date().toISOString();
  const list = loadDirectory();
  const map = new Map(list.map(u => [u.id, u]));

  const localExisting = map.get("local-owner");
  map.set("local-owner", {
    id: "local-owner",
    name: profileName.trim() || localExisting?.name || "Local Workspace",
    email: localExisting?.email || "local@device",
    provider: "local",
    role: "member",
    status: localExisting?.status ?? "active",
    createdAt: localExisting?.createdAt ?? now,
    lastSeenAt: now,
  });

  if (accountUser) {
    const existing = map.get(accountUser.id);
    const email = accountUser.email || existing?.email || "unknown";
    const metaUsername =
      typeof accountUser.user_metadata?.tempo_username === "string"
        ? accountUser.user_metadata.tempo_username.trim()
        : "";
    map.set(accountUser.id, {
      id: accountUser.id,
      name:
        metaUsername ||
        (accountUser.user_metadata?.full_name as string | undefined)?.trim() ||
        accountUser.email?.split("@")[0] ||
        existing?.name ||
        "Google User",
      username: metaUsername || existing?.username,
      avatarUrl:
        (accountUser.user_metadata?.avatar_url as string | undefined)?.trim() ||
        existing?.avatarUrl,
      email,
      provider: "google",
      role: isAllowlistedAdminEmail(email) ? "admin" : "member",
      status: existing?.status ?? "active",
      createdAt: accountUser.created_at || existing?.createdAt || now,
      lastSeenAt: now,
    });
  }

  const next = Array.from(map.values()).map(item => ({
    ...item,
    role: (isAllowlistedAdminEmail(item.email) ? "admin" : "member") as "admin" | "member",
  }));
  saveDirectory(next);
  return next;
}

export function AdminPage({
  settings,
  stats,
  accountUser,
  announcement,
  unlocked,
  onUnlockedChange,
  onAllowlistChanged,
  onLockout,
  onAnnouncementChange,
  onNotify,
}: {
  settings: AppSettings;
  stats: TaskStats;
  accountUser: User | null;
  announcement: string;
  unlocked: boolean;
  onUnlockedChange: (next: boolean) => void;
  onAllowlistChanged?: () => void;
  onLockout: (untilMs: number) => void;
  onAnnouncementChange: (next: string) => void;
  onNotify: (message: string) => void;
}) {
  const adminEmail = normalizeEmail(accountUser?.email);
  const isAuthorizedAdmin = isAllowlistedAdminEmail(adminEmail);
  const [users, setUsers] = useState<AdminUserRecord[]>(() =>
    syncCurrentUserToDirectory(settings.profileName, accountUser),
  );
  const [snapshot, setSnapshot] = useState<AdminDashboardSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "active" | "admin" | "google" | "suspended">("all");
  const [addingUser, setAddingUser] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");
  const [adminInviteInput, setAdminInviteInput] = useState("");
  const [adminActionBusy, setAdminActionBusy] = useState(false);
  const [announcementDraft, setAnnouncementDraft] = useState(announcement);
  const [passcodeConfigured, setPasscodeConfigured] = useState(() => hasConfiguredAdminPasscode());
  const [pinDraft, setPinDraft] = useState("");
  const [pinInput, setPinInput] = useState("");
  const [setupPinConfirm, setSetupPinConfirm] = useState("");
  const [pinError, setPinError] = useState("");
  const [pinBusy, setPinBusy] = useState(false);
  const [failedAttempts, setFailedAttempts] = useState(() => getAdminFailedAttempts(adminEmail));

  useEffect(() => {
    setAnnouncementDraft(announcement);
  }, [announcement]);

  useEffect(() => {
    setUsers(syncCurrentUserToDirectory(settings.profileName, accountUser));
  }, [settings.profileName, accountUser]);

  const refreshDashboard = useCallback(async (notifyOnDone = false) => {
    if (!adminEmail || !isSupabaseConfigured) return;
    setRefreshing(true);
    try {
      const nextSnap = await fetchAdminDashboardSnapshot(adminEmail);
      if (!nextSnap) {
        if (notifyOnDone) onNotify("Run supabase/schema.sql in Supabase SQL Editor for live Postgres user counts.");
        return;
      }
      setSnapshot(nextSnap);
      onAllowlistChanged?.();
      if (nextSnap.profiles.length > 0) {
        setUsers(prev => {
          const merged = new Map(prev.map(item => [item.id, item]));
          const now = new Date().toISOString();
          for (const row of nextSnap.profiles) {
            if (!row.id) continue;
            const existing = merged.get(row.id);
            const email = row.email || existing?.email || "—";
            merged.set(row.id, {
              id: row.id,
              name: row.username?.trim() || row.full_name?.trim() || existing?.name || email.split("@")[0] || "User",
              username: row.username?.trim() || existing?.username,
              avatarUrl: row.avatar_url?.trim() || existing?.avatarUrl,
              email,
              provider: "google",
              role: isAllowlistedAdminEmail(email) || row.role === "admin" ? "admin" : "member",
              status: existing?.status ?? "active",
              createdAt: row.created_at || existing?.createdAt || now,
              lastSeenAt: row.updated_at || existing?.lastSeenAt || row.created_at || now,
            });
          }
          const next = Array.from(merged.values());
          saveDirectory(next);
          return next;
        });
      }
      if (notifyOnDone) onNotify("Live user counts refreshed from PostgreSQL.");
    } finally {
      setRefreshing(false);
    }
  }, [adminEmail, onAllowlistChanged, onNotify]);

  useEffect(() => {
    if (unlocked && isAuthorizedAdmin) {
      void refreshDashboard(false);
    }
  }, [unlocked, isAuthorizedAdmin, refreshDashboard]);

  const adminAllowlistEntries = useMemo<AdminAllowlistEntry[]>(() => {
    if (snapshot?.admins?.length) return snapshot.admins;
    const dynamic = getDynamicAdminEmails();
    const list: AdminAllowlistEntry[] = ADMIN_ALLOWED_EMAILS.map(email => ({
      email,
      username: users.find(u => normalizeEmail(u.email) === email)?.username || "",
      added_by: "system",
      is_core: true,
      created_at: "",
    }));
    for (const email of dynamic) {
      if (!list.some(item => item.email === email)) {
        list.push({
          email,
          username: users.find(u => normalizeEmail(u.email) === email)?.username || "",
          added_by: adminEmail,
          is_core: false,
          created_at: "",
        });
      }
    }
    return list;
  }, [snapshot?.admins, users, adminEmail]);

  const metrics = useMemo(() => {
    const total = snapshot ? Math.max(snapshot.totalUsers, users.length) : users.length;
    const registered = snapshot ? Math.max(snapshot.totalRegistered, users.filter(u => u.id !== "local-owner").length) : users.filter(u => u.id !== "local-owner").length;
    const clients = snapshot?.totalClients ?? 0;
    const active24h = snapshot?.active24h ?? users.filter(u => u.status === "active").length;
    const googleUsers = users.filter(u => u.provider === "google").length;
    const admins = Math.max(adminAllowlistEntries.length, users.filter(u => u.role === "admin").length);
    const suspended = users.filter(u => u.status === "suspended").length;
    return { total, registered, clients, active24h, googleUsers, admins, suspended };
  }, [users, snapshot, adminAllowlistEntries.length]);

  const filteredUsers = useMemo(() => {
    const query = search.trim().toLowerCase();
    return users.filter(user => {
      const matchesText =
        !query ||
        `${user.name} ${user.email} ${user.role} ${user.provider}`.toLowerCase().includes(query);
      const matchesFilter =
        roleFilter === "all" ||
        (roleFilter === "active" && user.status === "active") ||
        (roleFilter === "admin" && user.role === "admin") ||
        (roleFilter === "google" && user.provider === "google") ||
        (roleFilter === "suspended" && user.status === "suspended");
      return matchesText && matchesFilter;
    });
  }, [users, search, roleFilter]);

  const updateUserList = (updater: (prev: AdminUserRecord[]) => AdminUserRecord[]) => {
    setUsers(prev => {
      const next = updater(prev);
      saveDirectory(next);
      return next;
    });
  };

  const addUser = async (event: React.FormEvent) => {
    event.preventDefault();
    const username = newName.trim();
    const email = normalizeEmail(newEmail);
    if (!username || !email) return;
    if (!isValidUsername(username)) {
      onNotify("Username must be 3-32 characters (letters, numbers, ., _, or -).");
      return;
    }
    setAdminActionBusy(true);
    try {
      const created = await createUserViaPostgresAdmin({
        callerEmail: adminEmail,
        username,
        email,
        role: newRole,
      });
      const now = new Date().toISOString();
      const id = created?.id || `user-${Date.now()}`;
      updateUserList(prev => [
        {
          id,
          name: username,
          username,
          email,
          provider: "local",
          role: newRole === "admin" || isAllowlistedAdminEmail(email) ? "admin" : "member",
          status: "active",
          createdAt: created?.created_at || now,
          lastSeenAt: now,
        },
        ...prev.filter(item => normalizeEmail(item.email) !== email),
      ]);
      setNewName("");
      setNewEmail("");
      setNewRole("member");
      setAddingUser(false);
      onAllowlistChanged?.();
      void refreshDashboard(false);
      onNotify(newRole === "admin" ? `Added @${username} as a verified admin.` : `Added user @${username}.`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Could not add user.");
    } finally {
      setAdminActionBusy(false);
    }
  };

  const addVerifiedAdmin = async (event: React.FormEvent) => {
    event.preventDefault();
    const identifier = adminInviteInput.trim();
    if (!identifier) return;
    setAdminActionBusy(true);
    try {
      const added = await addVerifiedAdminViaPostgres(adminEmail, identifier);
      setAdminInviteInput("");
      updateUserList(prev =>
        prev.map(item => (normalizeEmail(item.email) === added.email ? { ...item, role: "admin" } : item)),
      );
      onAllowlistChanged?.();
      void refreshDashboard(false);
      onNotify(`Granted Admin access to ${added.username ? `@${added.username} (${added.email})` : added.email}.`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Could not add verified admin.");
    } finally {
      setAdminActionBusy(false);
    }
  };

  const revokeVerifiedAdmin = async (targetEmail: string) => {
    setAdminActionBusy(true);
    try {
      await removeVerifiedAdminViaPostgres(adminEmail, targetEmail);
      updateUserList(prev =>
        prev.map(item => (normalizeEmail(item.email) === normalizeEmail(targetEmail) ? { ...item, role: "member" } : item)),
      );
      onAllowlistChanged?.();
      void refreshDashboard(false);
      onNotify(`Removed Admin access for ${targetEmail}.`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Could not remove admin.");
    } finally {
      setAdminActionBusy(false);
    }
  };

  const toggleRole = async (user: AdminUserRecord) => {
    if (user.id === "local-owner") return;
    if (isCoreAdminEmail(user.email)) {
      onNotify(`${user.email} is a core founder Admin account and cannot be demoted.`);
      return;
    }
    if (user.role === "admin") {
      await revokeVerifiedAdmin(user.email);
    } else {
      setAdminActionBusy(true);
      try {
        await addVerifiedAdminViaPostgres(adminEmail, user.email);
        updateUserList(prev => prev.map(item => (item.id === user.id ? { ...item, role: "admin" } : item)));
        onAllowlistChanged?.();
        void refreshDashboard(false);
        onNotify(`Promoted ${user.username ? `@${user.username}` : user.email} to verified Admin.`);
      } catch (error) {
        onNotify(error instanceof Error ? error.message : "Could not promote user.");
      } finally {
        setAdminActionBusy(false);
      }
    }
  };

  const toggleStatus = (user: AdminUserRecord) => {
    if (user.id === "local-owner") return;
    const nextStatus = user.status === "active" ? "suspended" : "active";
    updateUserList(prev => prev.map(item => (item.id === user.id ? { ...item, status: nextStatus } : item)));
    onNotify(`${user.name} ${nextStatus === "suspended" ? "suspended" : "reactivated"}.`);
  };

  const removeUser = (user: AdminUserRecord) => {
    if (user.id === "local-owner") return;
    updateUserList(prev => prev.filter(item => item.id !== user.id));
    onNotify(`Removed ${user.name} from directory.`);
  };

  const exportAdminReport = () => {
    const report = {
      generatedAt: new Date().toISOString(),
      runtime: isDesktopRuntime ? "electron" : "web",
      supabaseConfigured: isSupabaseConfigured,
      metrics,
      taskStats: stats,
      users,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `tempo-admin-report-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    onNotify("Admin report exported.");
  };

  const saveAnnouncement = (event: React.FormEvent) => {
    event.preventDefault();
    const value = announcementDraft.trim();
    window.localStorage.setItem(ANNOUNCEMENT_KEY, value);
    onAnnouncementChange(value);
    onNotify(value ? "Workspace announcement published." : "Workspace announcement cleared.");
  };

  const savePin = async (event: React.FormEvent) => {
    event.preventDefault();
    const clean = pinDraft.replace(/\D/g, "");
    if (!isValidSixDigitCode(clean)) {
      onNotify("Admin passcode must be exactly 6 digits.");
      return;
    }
    try {
      await saveCustomAdminPasscode(clean);
      setPasscodeConfigured(true);
      setPinDraft("");
      onNotify("6-digit admin passcode updated.");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Could not save admin passcode.");
    }
  };

  if (!isAuthorizedAdmin) {
    return (
      <section className="content-page admin-page">
        <div className="admin-lock-card">
          <div className="settings-icon"><Lock size={20} /></div>
          <div className="eyebrow">RESTRICTED ACCESS</div>
          <h2>Admin access unavailable</h2>
          <p>Only authorized admin accounts can access the workspace Admin Console.</p>
        </div>
      </section>
    );
  }

  const activeLockoutUntil = getAdminLockoutUntil(adminEmail);
  if (activeLockoutUntil > 0) {
    return (
      <section className="content-page admin-page">
        <div className="admin-lock-card">
          <div className="settings-icon"><Lock size={20} /></div>
          <div className="eyebrow">24-HOUR ADMIN RESTRICTION</div>
          <h2>Admin login restricted</h2>
          <p>
            Admin console access for {adminEmail} is locked for {formatLockoutRemaining(activeLockoutUntil)} after 3
            incorrect passcode attempts. Continue using TEMPO as a normal user.
          </p>
        </div>
      </section>
    );
  }

  if (!unlocked) {
    const attemptsRemaining = Math.max(0, MAX_ADMIN_PASSCODE_ATTEMPTS - failedAttempts);

    if (!passcodeConfigured) {
      return (
        <section className="content-page admin-page">
          <div className="admin-lock-card">
            <div className="settings-icon"><Lock size={20} /></div>
            <div className="eyebrow">ADMIN SECURITY SETUP · {adminEmail.toUpperCase()}</div>
            <h2>Create 6-digit Admin Passcode</h2>
            <p>
              Set your 6-digit numeric passcode to protect Admin Console access. Future logins enforce a 3-attempt
              limit before a 24-hour admin restriction.
            </p>
            <form
              className="admin-lock-stack"
              onSubmit={event => {
                event.preventDefault();
                void (async () => {
                  const clean = pinInput.replace(/\D/g, "").slice(0, 6);
                  const cleanConfirm = setupPinConfirm.replace(/\D/g, "").slice(0, 6);
                  if (!isValidSixDigitCode(clean)) {
                    setPinError("Passcode must be exactly 6 digits.");
                    return;
                  }
                  if (clean !== cleanConfirm) {
                    setPinError("The two 6-digit passcodes do not match.");
                    return;
                  }
                  setPinBusy(true);
                  try {
                    await saveCustomAdminPasscode(clean);
                    clearAdminFailedAttempts(adminEmail);
                    setPasscodeConfigured(true);
                    setPinError("");
                    setPinInput("");
                    setSetupPinConfirm("");
                    onUnlockedChange(true);
                    onNotify("6-digit admin passcode created.");
                  } catch (error) {
                    setPinError(error instanceof Error ? error.message : "Could not save passcode.");
                  } finally {
                    setPinBusy(false);
                  }
                })();
              }}
            >
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={pinInput}
                onChange={event => setPinInput(event.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="Enter 6-digit passcode"
                aria-label="New 6-digit admin passcode"
                autoFocus
              />
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={setupPinConfirm}
                onChange={event => setSetupPinConfirm(event.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="Confirm 6-digit passcode"
                aria-label="Confirm 6-digit admin passcode"
              />
              {pinError && <small className="admin-lock-error">{pinError}</small>}
              <button className="primary-button" type="submit" disabled={pinBusy}>
                <Unlock size={15} />{pinBusy ? "Saving..." : "Save & Unlock"}
              </button>
            </form>
          </div>
        </section>
      );
    }

    return (
      <section className="content-page admin-page">
        <div className="admin-lock-card">
          <div className="settings-icon"><Lock size={20} /></div>
          <div className="eyebrow">ADMIN ACCESS PROTECTED · {attemptsRemaining} ATTEMPTS LEFT</div>
          <h2>Enter 6-digit Admin Passcode</h2>
          <p>
            Verified admin session for <strong>{adminEmail}</strong>. Enter your 6-digit numeric passcode ({attemptsRemaining} of{" "}
            {MAX_ADMIN_PASSCODE_ATTEMPTS} attempts remaining before a 24-hour restriction).
          </p>
          <form
            className="admin-lock-stack"
            onSubmit={event => {
              event.preventDefault();
              void (async () => {
                const clean = pinInput.replace(/\D/g, "").slice(0, 6);
                if (!isValidSixDigitCode(clean)) {
                  setPinError("Enter all 6 numeric digits.");
                  return;
                }
                setPinBusy(true);
                try {
                  const ok = await verifyAdminPasscode(clean);
                  if (ok) {
                    clearAdminFailedAttempts(adminEmail);
                    setFailedAttempts(0);
                    setPinError("");
                    setPinInput("");
                    onUnlockedChange(true);
                  } else {
                    const result = recordFailedAdminAttempt(adminEmail);
                    setFailedAttempts(result.attemptsUsed);
                    setPinInput("");
                    if (result.lockedUntil > 0) {
                      setPinError("");
                      onLockout(result.lockedUntil);
                    } else {
                      const msg = `Incorrect 6-digit passcode. ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? "" : "s"} remaining.`;
                      setPinError(msg);
                      onNotify(msg);
                    }
                  }
                } finally {
                  setPinBusy(false);
                }
              })();
            }}
          >
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={pinInput}
              onChange={event => setPinInput(event.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="6-digit passcode"
              aria-label="6-digit admin passcode"
              autoFocus
            />
            {pinError && <small className="admin-lock-error">{pinError}</small>}
            <button className="primary-button" type="submit" disabled={pinBusy || pinInput.length !== 6}>
              <Unlock size={15} />{pinBusy ? "Checking..." : "Unlock Admin"}
            </button>
          </form>
        </div>
      </section>
    );
  }

  return (
    <section className="content-page admin-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">WORKSPACE ADMINISTRATION</div>
          <h1>Admin Console</h1>
          <p>Monitor registered users, manage workspace roles, publish announcements, and inspect runtime health.</p>
        </div>
        <div className="admin-head-actions">
          <button className="secondary-button" disabled={refreshing} onClick={() => void refreshDashboard(true)}>
            <RefreshCw size={14} />{refreshing ? "Refreshing..." : "Refresh counts"}
          </button>
          <button className="secondary-button" onClick={() => onUnlockedChange(false)}>
            <Lock size={14} />Lock console
          </button>
          <button className="secondary-button" onClick={exportAdminReport}>
            <ArrowDown size={14} />Export report
          </button>
          <button className="primary-button" onClick={() => setAddingUser(v => !v)}>
            <UserPlus size={15} />Add user / admin
          </button>
        </div>
      </div>

      <div className="stats-grid admin-kpi-grid">
        <StatTile
          label="TOTAL APP USERS"
          value={metrics.total}
          detail={`${metrics.registered} registered · ${metrics.clients} installs`}
          icon={Users}
        />
        <StatTile
          label="ACTIVE (24H)"
          value={metrics.active24h}
          detail={snapshot?.postgresReady ? "Live PostgreSQL telemetry" : "Run schema.sql for live metrics"}
          icon={UserCheck}
        />
        <StatTile
          label="VERIFIED ACCOUNTS"
          value={metrics.googleUsers}
          detail={isSupabaseConfigured ? "Google + Credentials synced" : "Local directory"}
          icon={ShieldCheck}
        />
        <StatTile
          label="VERIFIED ADMINS"
          value={metrics.admins}
          detail={`${ADMIN_ALLOWED_EMAILS.length} core + ${Math.max(0, adminAllowlistEntries.length - ADMIN_ALLOWED_EMAILS.length)} added`}
          icon={Activity}
        />
      </div>

      {addingUser && (
        <form className="admin-panel admin-add-form" onSubmit={event => void addUser(event)}>
          <div className="admin-panel-head">
            <div>
              <h3>Add user or verified admin</h3>
              <p>Usernames are checked unique across PostgreSQL. Choose Admin to grant Admin Console access.</p>
            </div>
          </div>
          <div className="admin-add-fields">
            <label className="form-field">
              <span>Username</span>
              <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="alex.tempo" maxLength={32} required />
            </label>
            <label className="form-field">
              <span>Email</span>
              <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="alex@gmail.com" required />
            </label>
            <div className="form-field">
              <span>Role</span>
              <GlassSelect
                value={newRole}
                ariaLabel="User role"
                options={[
                  { value: "member", label: "Normal User" },
                  { value: "admin", label: "Verified Admin" },
                ]}
                onChange={value => setNewRole(value as "member" | "admin")}
              />
            </div>
            <div className="admin-add-submit">
              <button type="button" className="secondary-button" onClick={() => setAddingUser(false)}>Cancel</button>
              <button type="submit" className="primary-button" disabled={adminActionBusy}><Plus size={14} />{adminActionBusy ? "Saving..." : "Save user"}</button>
            </div>
          </div>
        </form>
      )}

      <section className="admin-panel">
        <div className="admin-panel-head">
          <div>
            <h3><ShieldCheck size={15} /> Verified Admin Access</h3>
            <p>Starts strictly with ezraambaw@gmail.com and axelapr7@gmail.com. Add other verified admins by email or username anytime.</p>
          </div>
        </div>
        <form className="admin-inline-form" onSubmit={event => void addVerifiedAdmin(event)}>
          <input
            value={adminInviteInput}
            onChange={event => setAdminInviteInput(event.target.value)}
            placeholder="Add verified admin by email (user@gmail.com) or username..."
          />
          <button type="submit" className="primary-button" disabled={adminActionBusy || !adminInviteInput.trim()}>
            <UserPlus size={14} />Add admin
          </button>
        </form>
        <div className="admin-allowlist-chips">
          {adminAllowlistEntries.map(entry => (
            <div className="admin-allowlist-chip" key={entry.email}>
              <span>
                <strong>{entry.username ? `@${entry.username}` : entry.email}</strong>
                {entry.username ? ` · ${entry.email}` : ""}
              </span>
              {entry.is_core ? (
                <em className="admin-badge admin">Core Admin</em>
              ) : (
                <button
                  type="button"
                  className="icon-button small"
                  title={`Remove admin access for ${entry.email}`}
                  disabled={adminActionBusy}
                  onClick={() => void revokeVerifiedAdmin(entry.email)}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="admin-panel">
        <div className="admin-panel-head">
          <div>
            <h3>User directory ({filteredUsers.length})</h3>
            <p>
              {snapshot?.postgresReady
                ? "Live PostgreSQL profiles & active client telemetry."
                : "Tracks local workspace accounts and authenticated sessions."}
            </p>
          </div>
          <div className="admin-filter-pills">
            {(["all", "active", "admin", "google", "suspended"] as const).map(item => (
              <button
                key={item}
                type="button"
                className={roleFilter === item ? "selected" : ""}
                onClick={() => setRoleFilter(item)}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <label className="search-field admin-search">
          <Search size={15} />
          <input
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder="Search users by name, email, role, or provider…"
          />
        </label>

        <div className="admin-user-list">
          {filteredUsers.length ? filteredUsers.map(user => (
            <div className="admin-user-row" key={user.id}>
              <div className="admin-user-avatar">
                {user.avatarUrl ? (
                  <img src={user.avatarUrl} alt={user.name} />
                ) : (
                  user.name.charAt(0).toUpperCase() || "U"
                )}
              </div>
              <div className="admin-user-info">
                <div className="admin-user-title">
                  <strong>{user.username ? `@${user.username}` : user.name}</strong>
                  <span className={`admin-badge ${user.role}`}>{user.role}</span>
                  <span className={`admin-badge ${user.provider}`}>{user.provider}</span>
                  {user.status === "suspended" && <span className="admin-badge suspended">suspended</span>}
                </div>
                <small>{user.email} · Last active {new Date(user.lastSeenAt).toLocaleDateString()}</small>
              </div>
              <div className="admin-user-actions">
                {user.id !== "local-owner" ? (
                  <>
                    {isCoreAdminEmail(user.email) ? (
                      <span className="admin-owner-tag">Core Admin</span>
                    ) : (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={adminActionBusy}
                        onClick={() => void toggleRole(user)}
                        title={user.role === "admin" ? "Revoke verified Admin access" : "Grant verified Admin access"}
                      >
                        <Shield size={13} />{user.role === "admin" ? "Revoke admin" : "Make admin"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => toggleStatus(user)}
                      title={user.status === "active" ? "Suspend user" : "Activate user"}
                    >
                      {user.status === "active" ? <><UserX size={13} />Suspend</> : <><UserCheck size={13} />Activate</>}
                    </button>
                    <button
                      type="button"
                      className="icon-button small"
                      aria-label={`Remove ${user.name}`}
                      onClick={() => removeUser(user)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </>
                ) : (
                  <span className="admin-owner-tag">Local workspace</span>
                )}
              </div>
            </div>
          )) : (
            <div className="completed-section-empty">No users match this filter.</div>
          )}
        </div>
      </section>

      <div className="admin-bottom-grid">
        <form className="admin-panel" onSubmit={saveAnnouncement}>
          <div className="admin-panel-head">
            <div>
              <h3><Megaphone size={15} /> Global announcement</h3>
              <p>Broadcast a pinned banner message inside the workspace.</p>
            </div>
          </div>
          <div className="admin-inline-form">
            <input
              value={announcementDraft}
              onChange={event => setAnnouncementDraft(event.target.value)}
              placeholder="e.g. Scheduled maintenance tonight at 11 PM"
              maxLength={140}
            />
            <button type="submit" className="primary-button"><Check size={14} />Publish</button>
            {announcement && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setAnnouncementDraft("");
                  window.localStorage.removeItem(ANNOUNCEMENT_KEY);
                  onAnnouncementChange("");
                  onNotify("Announcement cleared.");
                }}
              >
                Clear
              </button>
            )}
          </div>
        </form>

        <form className="admin-panel" onSubmit={event => void savePin(event)}>
          <div className="admin-panel-head">
            <div>
              <h3><Lock size={15} /> 6-digit Admin Passcode</h3>
              <p>Required on every admin login (3 attempts max, 24-hour lockout on failure). Allowlisted: ezraambaw@gmail.com, axelapr7@gmail.com.</p>
            </div>
          </div>
          <div className="admin-inline-form">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={pinDraft}
              onChange={event => setPinDraft(event.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="New 6-digit numeric passcode"
            />
            <button type="submit" className="primary-button">Update 6-digit code</button>
          </div>
        </form>
      </div>

      <section className="admin-panel admin-diagnostics">
        <div className="admin-panel-head">
          <div>
            <h3>Environment diagnostics</h3>
            <p>Live build, storage, and authentication telemetry.</p>
          </div>
        </div>
        <div className="admin-diag-grid">
          <div><span>Runtime</span><strong>{isDesktopRuntime ? "Electron Desktop" : "Web / Browser"}</strong></div>
          <div><span>Storage engine</span><strong>{isDesktopRuntime ? "SQLite (Local)" : "Browser LocalStorage"}</strong></div>
          <div><span>Auth provider</span><strong>{isSupabaseConfigured ? "Supabase OAuth" : "Local Profile"}</strong></div>
          <div><span>App release</span><strong>TEMPO v1.5.0</strong></div>
        </div>
      </section>
    </section>
  );
}

function StatTile({
  label,
  value,
  detail,
  icon: Icon,
}: {
  label: string;
  value: number | string;
  detail: string;
  icon: typeof Users;
}) {
  return (
    <div className="stat-card">
      <div className="stat-card-top"><span>{label}</span><Icon size={15} /></div>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}
