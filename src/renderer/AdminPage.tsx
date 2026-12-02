import { useEffect, useMemo, useState } from "react";
import type { User } from "@supabase/supabase-js";
import {
  Activity, ArrowDown, Check, Lock, Megaphone, Plus, Search, Shield, ShieldCheck,
  Trash2, Unlock, UserCheck, UserPlus, Users, UserX,
} from "lucide-react";
import type { AppSettings, TaskStats } from "../shared/types";
import { isSupabaseConfigured, supabase } from "./auth";
import { GlassSelect } from "./GlassPickers";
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
const ADMIN_PIN_KEY = "tempo.admin.pin.v1";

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
    name: profileName.trim() || localExisting?.name || "Workspace Owner",
    email: localExisting?.email || "local@device",
    provider: "local",
    role: "admin",
    status: localExisting?.status ?? "active",
    createdAt: localExisting?.createdAt ?? now,
    lastSeenAt: now,
  });

  if (accountUser) {
    const existing = map.get(accountUser.id);
    map.set(accountUser.id, {
      id: accountUser.id,
      name:
        (accountUser.user_metadata?.full_name as string | undefined)?.trim() ||
        accountUser.email?.split("@")[0] ||
        existing?.name ||
        "Google User",
      email: accountUser.email || existing?.email || "unknown",
      provider: "google",
      role: existing?.role ?? "member",
      status: existing?.status ?? "active",
      createdAt: accountUser.created_at || existing?.createdAt || now,
      lastSeenAt: now,
    });
  }

  const next = Array.from(map.values());
  saveDirectory(next);
  return next;
}

export function AdminPage({
  settings,
  stats,
  accountUser,
  announcement,
  onAnnouncementChange,
  onNotify,
}: {
  settings: AppSettings;
  stats: TaskStats;
  accountUser: User | null;
  announcement: string;
  onAnnouncementChange: (next: string) => void;
  onNotify: (message: string) => void;
}) {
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
  const [storedPin, setStoredPin] = useState(() => window.localStorage.getItem(ADMIN_PIN_KEY) ?? "");
  const [pinDraft, setPinDraft] = useState("");
  const [unlocked, setUnlocked] = useState(() => !(window.localStorage.getItem(ADMIN_PIN_KEY) ?? ""));
  const [pinInput, setPinInput] = useState("");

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
    const now = new Date().toISOString();
    const id = `user-${Date.now()}`;
    updateUserList(prev => [
      {
        id,
        name,
        email,
        provider: "local",
        role: newRole,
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
    const nextRole = user.role === "admin" ? "member" : "admin";
    updateUserList(prev => prev.map(item => (item.id === user.id ? { ...item, role: nextRole } : item)));
    onNotify(`${user.name} is now ${nextRole}.`);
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

  const savePin = (event: React.FormEvent) => {
    event.preventDefault();
    const clean = pinDraft.trim();
    if (clean && clean.length < 4) {
      onNotify("Passcode must be at least 4 characters.");
      return;
    }
    if (clean) {
      window.localStorage.setItem(ADMIN_PIN_KEY, clean);
      setStoredPin(clean);
      setPinDraft("");
      onNotify("Admin passcode saved.");
    } else {
      window.localStorage.removeItem(ADMIN_PIN_KEY);
      setStoredPin("");
      setPinDraft("");
      onNotify("Admin passcode removed.");
    }
  };

  if (!unlocked) {
    return (
      <section className="content-page admin-page">
        <div className="admin-lock-card">
          <div className="settings-icon"><Lock size={20} /></div>
          <div className="eyebrow">ADMIN ACCESS PROTECTED</div>
          <h2>Unlock Admin Console</h2>
          <p>Enter your workspace admin passcode to inspect user counts and manage access.</p>
          <form
            className="admin-lock-form"
            onSubmit={event => {
              event.preventDefault();
              if (pinInput === storedPin) {
                setUnlocked(true);
                setPinInput("");
              } else {
                onNotify("Incorrect admin passcode.");
              }
            }}
          >
            <input
              type="password"
              value={pinInput}
              onChange={event => setPinInput(event.target.value)}
              placeholder="Enter passcode"
              aria-label="Admin passcode"
              autoFocus
            />
            <button className="primary-button" type="submit"><Unlock size={15} />Unlock</button>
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
          {storedPin && (
            <button className="secondary-button" onClick={() => setUnlocked(false)}>
              <Lock size={14} />Lock console
            </button>
          )}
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
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => toggleRole(user)}
                      title={user.role === "admin" ? "Demote to member" : "Promote to admin"}
                    >
                      <Shield size={13} />{user.role === "admin" ? "Demote" : "Make admin"}
                    </button>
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
                  <span className="admin-owner-tag">Primary owner</span>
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

        <form className="admin-panel" onSubmit={savePin}>
          <div className="admin-panel-head">
            <div>
              <h3><Lock size={15} /> Console passcode</h3>
              <p>{storedPin ? "Passcode protection is enabled." : "Set an optional passcode to lock the Admin Console."}</p>
            </div>
          </div>
          <div className="admin-inline-form">
            <input
              type="password"
              value={pinDraft}
              onChange={event => setPinDraft(event.target.value)}
              placeholder={storedPin ? "New passcode (blank removes)" : "Create 4+ char passcode"}
              maxLength={32}
            />
            <button type="submit" className="primary-button">Save PIN</button>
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
