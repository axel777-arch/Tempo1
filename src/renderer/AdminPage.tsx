import { useEffect, useMemo, useState } from "react";
import type { User } from "@supabase/supabase-js";
import {
  Activity, ArrowDown, Check, Lock, Megaphone, Plus, Search, Shield, ShieldCheck,
  Trash2, Unlock, UserCheck, UserPlus, Users, UserX,
} from "lucide-react";
import type { AppSettings, TaskStats } from "../shared/types";
import { isSupabaseConfigured, supabase } from "./auth";
import { GlassSelect } from "./GlassPickers";
import {
  clearAdminFailedAttempts,
  formatLockoutRemaining,
  getAdminFailedAttempts,
  getAdminLockoutUntil,
  hasConfiguredAdminPasscode,
  isAllowlistedAdminEmail,
  isValidSixDigitCode,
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
  onLockout: (untilMs: number) => void;
  onAnnouncementChange: (next: string) => void;
  onNotify: (message: string) => void;
}) {
  const adminEmail = normalizeEmail(accountUser?.email);
  const isAuthorizedAdmin = isAllowlistedAdminEmail(adminEmail);
  const [users, setUsers] = useState<AdminUserRecord[]>(() =>
    syncCurrentUserToDirectory(settings.profileName, accountUser),
  );
  const [supabaseCount, setSupabaseCount] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "active" | "admin" | "google" | "suspended">("all");
  const [addingUser, setAddingUser] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");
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

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) return;
    let active = true;
    void (async () => {
      try {
        const { data, count, error } = await supabase
          .from("profiles")
          .select("id, full_name, email, role, created_at", { count: "exact" })
          .limit(200);
        if (!active || error) return;
        if (typeof count === "number") setSupabaseCount(count);
        if (Array.isArray(data) && data.length > 0) {
          setUsers(prev => {
            const merged = new Map(prev.map(item => [item.id, item]));
            const now = new Date().toISOString();
            for (const row of data as {
              id?: string;
              full_name?: string;
              email?: string;
              role?: string;
              created_at?: string;
            }[]) {
              if (!row.id) continue;
              const existing = merged.get(row.id);
              merged.set(row.id, {
                id: row.id,
                name: row.full_name?.trim() || existing?.name || row.email?.split("@")[0] || "User",
                email: row.email || existing?.email || "—",
                provider: "google",
                role: row.role === "admin" ? "admin" : existing?.role ?? "member",
                status: existing?.status ?? "active",
                createdAt: row.created_at || existing?.createdAt || now,
                lastSeenAt: existing?.lastSeenAt || row.created_at || now,
              });
            }
            const next = Array.from(merged.values());
            saveDirectory(next);
            return next;
          });
        }
      } catch {
        // Optional remote profiles table may not exist; keep local + auth directory.
      }
    })();
    return () => {
      active = false;
    };
  }, [accountUser]);

  const metrics = useMemo(() => {
    const total = supabaseCount !== null ? Math.max(supabaseCount, users.length) : users.length;
    const active = users.filter(u => u.status === "active").length;
    const googleUsers = users.filter(u => u.provider === "google").length;
    const admins = users.filter(u => u.role === "admin").length;
    const suspended = users.filter(u => u.status === "suspended").length;
    return { total, active, googleUsers, admins, suspended };
  }, [users, supabaseCount]);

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

  const addUser = (event: React.FormEvent) => {
    event.preventDefault();
    const name = newName.trim();
    const email = newEmail.trim();
    if (!name || !email) return;
    if (newRole === "admin" && !isAllowlistedAdminEmail(email)) {
      onNotify("Admin role is restricted exclusively to allowlisted admin emails.");
      return;
    }
    const now = new Date().toISOString();
    const id = `user-${Date.now()}`;
    updateUserList(prev => [
      {
        id,
        name,
        email,
        provider: "local",
        role: isAllowlistedAdminEmail(email) ? "admin" : "member",
        status: "active",
        createdAt: now,
        lastSeenAt: now,
      },
      ...prev,
    ]);
    setNewName("");
    setNewEmail("");
    setNewRole("member");
    setAddingUser(false);
    onNotify(`Added user ${name}.`);
  };

  const toggleRole = (user: AdminUserRecord) => {
    if (user.id === "local-owner") return;
    if (!isAllowlistedAdminEmail(user.email)) {
      onNotify("Only ezraambaw@gmail.com and axelapr7@gmail.com can hold Admin access.");
      return;
    }
    onNotify(`${user.email} is permanently allowlisted as Admin.`);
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
          <button className="secondary-button" onClick={() => onUnlockedChange(false)}>
            <Lock size={14} />Lock console
          </button>
          <button className="secondary-button" onClick={exportAdminReport}>
            <ArrowDown size={14} />Export report
          </button>
          <button className="primary-button" onClick={() => setAddingUser(v => !v)}>
            <UserPlus size={15} />Add user
          </button>
        </div>
      </div>

      <div className="stats-grid admin-kpi-grid">
        <StatTile label="TOTAL USERS" value={metrics.total} detail={`${metrics.admins} admin${metrics.admins === 1 ? "" : "s"}`} icon={Users} />
        <StatTile label="ACTIVE ACCOUNTS" value={metrics.active} detail={metrics.suspended ? `${metrics.suspended} suspended` : "All active"} icon={UserCheck} />
        <StatTile label="GOOGLE VERIFIED" value={metrics.googleUsers} detail={isSupabaseConfigured ? "Supabase auth active" : "Local directory"} icon={ShieldCheck} />
        <StatTile label="TASKS MANAGED" value={stats.total} detail={`${stats.completed} completed (${stats.completionRate}%)`} icon={Activity} />
      </div>

      {addingUser && (
        <form className="admin-panel admin-add-form" onSubmit={addUser}>
          <div className="admin-panel-head">
            <div>
              <h3>Add workspace user</h3>
              <p>Register a collaborator or member into the workspace directory.</p>
            </div>
          </div>
          <div className="admin-add-fields">
            <label className="form-field">
              <span>Name</span>
              <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="Alex Rivera" required />
            </label>
            <label className="form-field">
              <span>Email</span>
              <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="alex@team.com" required />
            </label>
            <div className="form-field">
              <span>Role</span>
              <GlassSelect
                value={newRole}
                ariaLabel="User role"
                options={[
                  { value: "member", label: "Member" },
                  { value: "admin", label: "Admin" },
                ]}
                onChange={value => setNewRole(value as "member" | "admin")}
              />
            </div>
            <div className="admin-add-submit">
              <button type="button" className="secondary-button" onClick={() => setAddingUser(false)}>Cancel</button>
              <button type="submit" className="primary-button"><Plus size={14} />Save user</button>
            </div>
          </div>
        </form>
      )}

      <section className="admin-panel">
        <div className="admin-panel-head">
          <div>
            <h3>User directory ({filteredUsers.length})</h3>
            <p>
              {supabaseCount !== null
                ? "Synced with Supabase profiles and active local sessions."
                : "Tracks local workspace accounts and authenticated Google sessions."}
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
              <div className="admin-user-avatar">{user.name.charAt(0).toUpperCase() || "U"}</div>
              <div className="admin-user-info">
                <div className="admin-user-title">
                  <strong>{user.name}</strong>
                  <span className={`admin-badge ${user.role}`}>{user.role}</span>
                  <span className={`admin-badge ${user.provider}`}>{user.provider}</span>
                  {user.status === "suspended" && <span className="admin-badge suspended">suspended</span>}
                </div>
                <small>{user.email} · Last active {new Date(user.lastSeenAt).toLocaleDateString()}</small>
              </div>
              <div className="admin-user-actions">
                {user.id !== "local-owner" ? (
                  <>
                    {isAllowlistedAdminEmail(user.email) ? (
                      <span className="admin-owner-tag">Allowlisted Admin</span>
                    ) : (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => toggleRole(user)}
                        title="Admin role is restricted to the 2 allowlisted emails"
                      >
                        <Shield size={13} />Member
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
