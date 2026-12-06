import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { User } from "@supabase/supabase-js";
import {
  Activity, ArrowDown, ArrowRight, ArrowUp, Bell, CalendarDays, Camera, Check, CheckCheck,
  ChevronDown, ChevronLeft, ChevronRight, Circle, Clock3, Command, Eye, EyeOff, FolderKanban, ListTodo,
  MoreHorizontal, Palette, Pause, Pencil, Pin, Play, Plus, Search, Settings2,
  Shield, ShieldCheck, Square, Target, Trash2, TrendingUp, UserRound, X,
} from "lucide-react";
import type {
  AppSettings, FocusSession, MiniTimerAction, MiniTimerState, Priority, Recurrence,
  ReminderPayload, SubtaskInput, Task, TaskActivity, TaskInput, TaskStats, TaskStatus,
} from "../shared/types";
import { AdminPage, loadAdminAnnouncement, syncCurrentUserToDirectory } from "./AdminPage";
import { AuthSecurityModal } from "./AuthSecurityModal";
import { authRedirectUri, isSupabaseConfigured, supabase } from "./auth";
import { GlassDateTimePicker, GlassSelect } from "./GlassPickers";
import { PrivacyPolicyPage } from "./PrivacyPolicyPage";
import {
  checkUsernameAvailability,
  fetchMyPostgresProfile,
  loadPasswordProfileSession,
  loginWithEmailOrUsername,
  refreshAdminAllowlistFromPostgres,
  savePasswordProfileSession,
  sendAppHeartbeat,
  syncProfileToPostgres,
  uploadOrEncodeAvatar,
} from "./profileDb";
import {
  clearCredentialFailedAttempts,
  clearSessionCredentialsVerified,
  clearSessionEmailOtpVerified,
  formatLockoutRemaining,
  getAdminLockoutUntil,
  getCredentialLockoutUntil,
  getStoredUserCredentials,
  hashUserPassword,
  isAllowlistedAdminEmail,
  isSessionCredentialsVerified,
  isSessionEmailOtpVerified,
  isValidUsername,
  markSessionCredentialsVerified,
  markSessionEmailOtpVerified,
  recordFailedCredentialAttempt,
  saveLocalUserCredentials,
  verifyUserCredentials,
} from "./security";
import { isDesktopRuntime } from "./webBridge";

type Page = "dashboard" | "calendar" | "tasks" | "projects" | "focus" | "profile" | "admin" | "privacy";
type ProfileTab = "account" | "statistics" | "settings";
type CalendarView = "month" | "week" | "day";
type AnalysisPeriod = 7 | 30 | 90;

const priorityOrder: Priority[] = ["low", "normal", "high", "critical"];
const emptyStats: TaskStats = {
  total: 0, completed: 0, active: 0, overdue: 0,
  completedToday: 0, completedThisWeek: 0, completionRate: 0, averageCompletionMins: null,
};
const emptySettings: AppSettings = {
  profileName: "", profileAvatar: "", sidebarPinned: false, appearanceMode: "dark", appearancePalette: "midnight",
  launchOnStartup: true, startMinimized: false, minimizeToTray: true, hourlyReminders: true,
  interfaceScale: 1.1,
  focusDurationMins: 25,
  reminderFrequencyMins: 60, reminderStartHour: 8, reminderEndHour: 21, deadlineReminders: true,
  scheduledReminders: true, overdueReminders: true, dailyPlanning: true, endOfDaySummary: true,
  endOfDayHour: 20,
  automaticPrioritization: true, defaultPriority: "normal", defaultDurationMins: 30,
  quietStartHour: 22, quietEndHour: 7,
};

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function toLocalInput(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${dayKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
function fromLocalInput(value: string): string | null {
  return value ? new Date(value).toISOString() : null;
}
function dateLabel(date: Date, options?: Intl.DateTimeFormatOptions): string {
  return date.toLocaleDateString(undefined, options ?? { weekday: "long", month: "long", day: "numeric" });
}
function statusLabel(status: TaskStatus): string {
  return status === "in_progress" ? "In progress" : status === "postponed" ? "Postponed" : status;
}
function isOverdue(task: Task): boolean {
  return Boolean(task.deadlineAt && task.status !== "completed" && Date.parse(task.deadlineAt) < Date.now());
}
function formatClock(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = totalSeconds % 60;
  return `${hours ? `${hours}:` : ""}${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export default function App() {
  const queryParams = new URLSearchParams(window.location.search);
  const isPopup = queryParams.has("popup");
  const isTimerOverlay = queryParams.has("timer");
  const [page, setPage] = useState<Page>(() =>
    window.location.pathname === "/privacy" || window.location.hash === "#privacy" ? "privacy" : "dashboard",
  );
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activity, setActivity] = useState<TaskActivity[]>([]);
  const [stats, setStats] = useState<TaskStats>(emptyStats);
  const [settings, setSettings] = useState<AppSettings>(emptySettings);
  const [accountUser, setAccountUser] = useState<User | null>(null);
  const [emailOtpVerified, setEmailOtpVerified] = useState(false);
  const [credentialsVerified, setCredentialsVerified] = useState(false);
  const [authError, setAuthError] = useState("");
  const [otpSending, setOtpSending] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpCooldownSecs, setOtpCooldownSecs] = useState(0);
  const [adminUnlocked, setAdminUnlocked] = useState(false);
  const [adminLockoutUntil, setAdminLockoutUntil] = useState(0);
  const [authBusy, setAuthBusy] = useState(false);
  const processingAuthCallback = useRef(false);
  const otpRequestedForKeyRef = useRef("");
  const [busy, setBusy] = useState(false);
  const [modalTask, setModalTask] = useState<Task | null | undefined>(undefined);
  const [draftScheduledAt, setDraftScheduledAt] = useState<string | null>(null);
  const [draftProject, setDraftProject] = useState("");
  const [profileTab, setProfileTab] = useState<ProfileTab>("account");
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [calendarView, setCalendarView] = useState<CalendarView>("month");
  const [selectedDate, setSelectedDate] = useState(() => new Date());
  const [calendarCursor, setCalendarCursor] = useState(() => new Date());
  const [notice, setNotice] = useState("");
  const [reminder, setReminder] = useState<ReminderPayload | null>(null);
  const [focusRunning, setFocusRunning] = useState(false);
  const [focusPaused, setFocusPaused] = useState(false);
  const [focusSeconds, setFocusSeconds] = useState(25 * 60);
  const [focusTargetSeconds, setFocusTargetSeconds] = useState(25 * 60);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const [focusSessions, setFocusSessions] = useState<FocusSession[]>([]);
  const [taskTimers, setTaskTimers] = useState<Record<string, number>>({});
  const [expiredTaskPrompt, setExpiredTaskPrompt] = useState<Task | null>(null);
  const notifiedTaskTimers = useRef(new Set<string>());
  const [islandOpen, setIslandOpen] = useState(false);
  const [circleMenuOpen, setCircleMenuOpen] = useState(false);
  const [scrolledPast, setScrolledPast] = useState(false);
  const [announcement, setAnnouncement] = useState(() => loadAdminAnnouncement());
  const [allowlistRevision, setAllowlistRevision] = useState(0);
  const [confirmPrompt, setConfirmPrompt] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  } | null>(null);
  const islandRef = useRef<HTMLDivElement>(null);

  const isAccountFullyVerified = Boolean(accountUser && emailOtpVerified && credentialsVerified);
  const verifiedAccountUser = isAccountFullyVerified ? accountUser : null;
  const canSeeAdmin = Boolean(
    allowlistRevision >= 0 &&
      verifiedAccountUser &&
      isAllowlistedAdminEmail(verifiedAccountUser.email) &&
      !(adminLockoutUntil > Date.now()),
  );

  useEffect(() => {
    void refreshAdminAllowlistFromPostgres().then(list => {
      if (list.length) setAllowlistRevision(n => n + 1);
    });
  }, [verifiedAccountUser?.email]);

  useEffect(() => {
    if (isPopup || isTimerOverlay) return;
    void sendAppHeartbeat(
      isDesktopRuntime ? "electron" : "web",
      verifiedAccountUser?.email,
      settings.profileName,
    );
  }, [isPopup, isTimerOverlay, verifiedAccountUser?.email, settings.profileName]);

  useEffect(() => {
    syncCurrentUserToDirectory(settings.profileName, verifiedAccountUser);
  }, [settings.profileName, verifiedAccountUser]);

  useEffect(() => {
    if (page === "admin" && !canSeeAdmin) {
      setPage("dashboard");
    }
  }, [page, canSeeAdmin]);

  useEffect(() => {
    if (adminLockoutUntil <= Date.now()) return;
    const waitMs = Math.max(1000, adminLockoutUntil - Date.now() + 250);
    const timer = window.setTimeout(() => {
      setAdminLockoutUntil(getAdminLockoutUntil(accountUser?.email));
    }, Math.min(waitMs, 60_000));
    return () => window.clearTimeout(timer);
  }, [adminLockoutUntil, accountUser?.email]);

  useEffect(() => {
    if (otpCooldownSecs <= 0) return;
    const timer = window.setInterval(() => {
      setOtpCooldownSecs(value => (value <= 1 ? 0 : value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [otpCooldownSecs]);

  useEffect(() => {
    const onScroll = () => {
      const top = window.scrollY || document.documentElement.scrollTop || 0;
      setScrolledPast(top > 8);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [nextTasks, nextStats, nextSettings, nextActivity] = await Promise.all([
        window.tempo.listTasks(), window.tempo.getStats(), window.tempo.getSettings(), window.tempo.getTaskActivity(),
      ]);
      setTasks(nextTasks);
      setStats(nextStats);
      setSettings(nextSettings);
      setActivity(nextActivity);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to load your local task data.");
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const client = supabase;
    if (!client) return;
    let active = true;
    const showAuthError = (error: unknown) => {
      const msg = error instanceof Error ? error.message : "Unable to complete Google sign-in.";
      if (active) {
        setAuthError(msg);
        setNotice(msg);
      }
    };
    const applySessionUser = (user: User | null) => {
      if (!active) return;
      if (!user) {
        setAccountUser(null);
        setEmailOtpVerified(false);
        setCredentialsVerified(false);
        setAdminUnlocked(false);
        setAdminLockoutUntil(0);
        setOtpSent(false);
        otpRequestedForKeyRef.current = "";
        return;
      }
      const credLockout = getCredentialLockoutUntil(user.email);
      if (credLockout > 0) {
        const msg = `Account login for ${user.email} is restricted for ${formatLockoutRemaining(credLockout)} after 3 failed attempts. Using TEMPO locally.`;
        setAuthError(msg);
        setNotice(msg);
        clearSessionEmailOtpVerified();
        clearSessionCredentialsVerified();
        setAccountUser(null);
        setEmailOtpVerified(false);
        setCredentialsVerified(false);
        setAdminUnlocked(false);
        void client.auth.signOut();
        return;
      }
      setAccountUser(user);
      setEmailOtpVerified(isSessionEmailOtpVerified(user));
      setCredentialsVerified(isSessionCredentialsVerified(user));
      setAdminLockoutUntil(getAdminLockoutUntil(user.email));
    };
    const processWebOAuthUrl = async () => {
      if (isDesktopRuntime) return;
      const currentUrl = new URL(window.location.href);
      const hashParams = new URLSearchParams(currentUrl.hash.replace(/^#/, ""));
      const providerError =
        currentUrl.searchParams.get("error_description") ||
        currentUrl.searchParams.get("error") ||
        hashParams.get("error_description") ||
        hashParams.get("error");
      const authCode = currentUrl.searchParams.get("code");

      if (providerError) {
        const cleaned = new URL(window.location.href);
        cleaned.searchParams.delete("error");
        cleaned.searchParams.delete("error_description");
        cleaned.searchParams.delete("error_code");
        cleaned.hash = "";
        window.history.replaceState({}, document.title, `${cleaned.pathname}${cleaned.search}`);
        setAuthError(providerError);
        setNotice(providerError);
        setPage("profile");
        return;
      }

      if (authCode) {
        const { data: existingSession } = await client.auth.getSession();
        if (!existingSession.session) {
          const { error } = await client.auth.exchangeCodeForSession(authCode);
          if (error && !/code verifier|already/i.test(error.message)) {
            setAuthError(error.message);
            setNotice(error.message);
          }
        }
        const cleaned = new URL(window.location.href);
        cleaned.searchParams.delete("code");
        window.history.replaceState({}, document.title, `${cleaned.pathname}${cleaned.search}${cleaned.hash}`);
      }
    };
    const processPendingCallback = async () => {
      if (processingAuthCallback.current) return;
      const callbackUrl = await window.tempo.takeAuthCallback();
      if (!callbackUrl || !active) return;
      processingAuthCallback.current = true;
      try {
        const callback = new URL(callbackUrl);
        if (callback.protocol !== "tempo:" || callback.hostname !== "auth" || callback.pathname !== "/callback") {
          throw new Error("TEMPO received an unexpected sign-in callback.");
        }
        const providerError = callback.searchParams.get("error_description") || callback.searchParams.get("error");
        if (providerError) throw new Error(providerError);
        const code = callback.searchParams.get("code");
        if (!code) throw new Error("Google sign-in did not return an authorization code.");
        const { error } = await client.auth.exchangeCodeForSession(code);
        if (error) throw error;
        if (active) setNotice("Google verified. Complete email code & password verification.");
      } catch (error) {
        showAuthError(error);
      } finally {
        processingAuthCallback.current = false;
      }
    };
    const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
      applySessionUser(session?.user ?? null);
    });
    const unsubscribe = window.tempo.onAuthCallbackAvailable(() => {
      void processPendingCallback().catch(showAuthError);
    });
    void processWebOAuthUrl()
      .then(() => client.auth.getSession())
      .then(({ data, error }) => {
        if (error) throw error;
        if (data.session?.user) {
          applySessionUser(data.session.user);
        } else {
          const passwordUser = loadPasswordProfileSession();
          if (passwordUser && getCredentialLockoutUntil(passwordUser.email) === 0) {
            setAccountUser(passwordUser);
            setEmailOtpVerified(true);
            setCredentialsVerified(true);
            setAdminLockoutUntil(getAdminLockoutUntil(passwordUser.email));
          } else {
            applySessionUser(null);
          }
        }
      })
      .catch(showAuthError);
    void processPendingCallback().catch(showAuthError);
    return () => {
      active = false;
      unsubscribe();
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (isSupabaseConfigured) return;
    const passwordUser = loadPasswordProfileSession();
    if (passwordUser && getCredentialLockoutUntil(passwordUser.email) === 0) {
      setAccountUser(passwordUser);
      setEmailOtpVerified(true);
      setCredentialsVerified(true);
      setAdminLockoutUntil(getAdminLockoutUntil(passwordUser.email));
    }
  }, []);
  useEffect(() => {
    document.documentElement.dataset.themeMode = settings.appearanceMode;
    document.documentElement.dataset.themePalette = settings.appearancePalette;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = settings.appearanceMode === "light" ? "#eef2f6" : "#0b0d12";
  }, [settings.appearanceMode, settings.appearancePalette]);
  useEffect(() => {
    if (!islandOpen && !circleMenuOpen) return;
    const closeOnClick = (event: MouseEvent) => {
      if (islandRef.current && !islandRef.current.contains(event.target as Node)) {
        setIslandOpen(false);
        setCircleMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", closeOnClick);
    return () => document.removeEventListener("mousedown", closeOnClick);
  }, [islandOpen, circleMenuOpen]);
  useEffect(() => {
    if (!isPopup) return;
    document.body.classList.add("popup-body");
    document.documentElement.classList.add("popup-body");
    return () => {
      document.body.classList.remove("popup-body");
      document.documentElement.classList.remove("popup-body");
    };
  }, [isPopup]);
  useEffect(() => {
    const timer = window.setInterval(() => { void refresh(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    void window.tempo.listFocusSessions().then(setFocusSessions).catch(error => {
      setNotice(error instanceof Error ? error.message : "Could not load focus session history.");
    });
  }, []);
  useEffect(() => {
    const updateTaskTimers = () => {
      const next: Record<string, number> = {};
      for (const task of tasks) {
        if (task.status !== "in_progress") continue;
        const elapsed = task.startedAt
          ? Math.max(0, Math.floor((Date.now() - Date.parse(task.startedAt)) / 1000))
          : 0;
        const remaining = Math.max(0, task.durationMins * 60 - task.timerSeconds - elapsed);
        next[task.id] = remaining;
        if (remaining === 0 && task.startedAt && !notifiedTaskTimers.current.has(task.id)) {
          notifiedTaskTimers.current.add(task.id);
          setExpiredTaskPrompt(task);
          setNotice(`${task.title} timer is finished. Are you done?`);
        }
      }
      setTaskTimers(next);
      setExpiredTaskPrompt(current =>
        current && (current.status === "completed" || next[current.id] === undefined) ? null : current,
      );
    };
    updateTaskTimers();
    const timer = window.setInterval(updateTaskTimers, 1000);
    return () => window.clearInterval(timer);
  }, [tasks]);
  useEffect(() => {
    if (!focusRunning || focusPaused) return;
    const timer = window.setInterval(() => {
      setFocusSeconds(value => {
        if (value <= 1) {
          window.clearInterval(timer);
          setFocusRunning(false);
          setFocusPaused(false);
          void window.tempo.recordFocusSession(focusTaskId, focusTargetSeconds, true)
            .then(session => setFocusSessions(items => [session, ...items]))
            .catch(error => setNotice(error instanceof Error ? error.message : "Could not save focus session."));
          setNotice("Focus session complete.");
          return focusTargetSeconds;
        }
        return value - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [focusRunning, focusPaused, focusTaskId, focusTargetSeconds]);
  useEffect(() => {
    return window.tempo.onReminder(setReminder);
  }, []);
  useEffect(() => {
    return window.tempo.onUpdateAvailable(version => {
      setNotice(`TEMPO ${version} is ready and will install after the app closes.`);
    });
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmPrompt(null);
        setModalTask(undefined);
        setDraftScheduledAt(null);
        setReminder(null);
        setIslandOpen(false);
        setCircleMenuOpen(false);
        if (isPopup) window.tempo.dismissWindow();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        setDraftScheduledAt(null);
        setModalTask(null);
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPage("tasks");
        window.setTimeout(() => document.getElementById("task-search")?.focus(), 0);
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && ["1", "2", "3", "4", "5", "6", "7", "8"].includes(event.key)) {
        if (event.key === "7" && !canSeeAdmin) return;
        event.preventDefault();
        if (event.key === "8") {
          setProfileTab("settings");
          setPage("profile");
          return;
        }
        if (event.key === "6") {
          setProfileTab("account");
          setPage("profile");
          return;
        }
        const shortcutPages: Record<string, Page> = {
          "1": "dashboard",
          "2": "calendar",
          "3": "tasks",
          "4": "projects",
          "5": "focus",
          "7": "admin",
        };
        const next = shortcutPages[event.key];
        if (next) {
          if (next === "projects") setSelectedProject(null);
          setPage(next);
        }
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        setPage("dashboard");
        window.setTimeout(() => document.getElementById("quick-add")?.focus(), 0);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isPopup, canSeeAdmin]);

  const activeTasks = useMemo(() => tasks.filter(task => task.status !== "completed"), [tasks]);
  const completedTasks = useMemo(() => tasks.filter(task => task.status === "completed"), [tasks]);
  const projectNames = useMemo(() => Array.from(new Set(
    tasks.map(task => task.project.trim()).filter(Boolean),
  )).sort((left, right) => left.localeCompare(right)), [tasks]);
  const dueToday = useMemo(() => tasks.filter(task =>
    (task.scheduledAt && dayKey(new Date(task.scheduledAt)) === dayKey(new Date())) ||
    (task.deadlineAt && dayKey(new Date(task.deadlineAt)) === dayKey(new Date()))), [tasks]);

  const updateStatus = async (id: string, status: TaskStatus) => {
    setBusy(true);
    try {
      await window.tempo.setTaskStatus(id, status);
      if (status === "completed") {
        notifiedTaskTimers.current.delete(id);
        setExpiredTaskPrompt(current => current?.id === id ? null : current);
      }
      await refresh();
    }
    catch (error) { setNotice(error instanceof Error ? error.message : "Could not update task."); }
    finally { setBusy(false); }
  };
  const saveTask = async (input: TaskInput, task?: Task) => {
    setBusy(true);
    try {
      if (task) await window.tempo.updateTask(task.id, input);
      else await window.tempo.createTask(input);
      setModalTask(undefined);
      setDraftScheduledAt(null);
      setDraftProject("");
      setNotice(task ? "Changes saved." : "Task added to your list.");
      await refresh();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not save task."); }
    finally { setBusy(false); }
  };
  const deleteTask = async (task: Task) => {
    setConfirmPrompt({
      title: "Delete task?",
      message: `Delete “${task.title}”? This cannot be undone.`,
      confirmLabel: "Delete task",
      danger: true,
      onConfirm: async () => {
        try { await window.tempo.deleteTask(task.id); setNotice("Task deleted."); await refresh(); }
        catch (error) { setNotice(error instanceof Error ? error.message : "Could not delete task."); }
      },
    });
  };
  const quickAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!quickTitle.trim()) return;
    await saveTask({ title: quickTitle, priority: settings.defaultPriority, durationMins: settings.defaultDurationMins });
    setQuickTitle("");
  };
  const updateSettings = async (patch: Partial<AppSettings>) => {
    try { setSettings(await window.tempo.updateSettings(patch)); setNotice("Preferences saved."); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Could not save preferences."); }
  };
  const dataAction = async (action: "export" | "import" | "backup" | "restore" | "clear") => {
    if (action === "clear") {
      setConfirmPrompt({
        title: "Clear all task data?",
        message: "Delete all tasks and notification history from this device? This cannot be undone.",
        confirmLabel: "Clear all data",
        danger: true,
        onConfirm: async () => {
          try {
            await window.tempo.clearData();
            setNotice("Local task data cleared.");
            await refresh();
          } catch (error) { setNotice(error instanceof Error ? error.message : "The data operation failed."); }
        },
      });
      return;
    }
    if (action === "restore") {
      setConfirmPrompt({
        title: "Restore backup?",
        message: "Replace your current TEMPO data with the selected backup?",
        confirmLabel: "Choose backup",
        onConfirm: async () => {
          try {
            if (await window.tempo.restoreBackup()) { setNotice("Backup restored."); await refresh(); }
          } catch (error) { setNotice(error instanceof Error ? error.message : "The data operation failed."); }
        },
      });
      return;
    }
    try {
      if (action === "export") {
        const saved = await window.tempo.exportTasks();
        if (saved) setNotice("Tasks exported.");
      } else if (action === "import") {
        const count = await window.tempo.importTasks();
        if (count) { setNotice(`Imported ${count} task${count === 1 ? "" : "s"}.`); await refresh(); }
      } else if (action === "backup") {
        if (await window.tempo.createBackup()) setNotice("Local backup created.");
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : "The data operation failed."); }
  };

  const signInWithGoogle = async () => {
    if (!supabase) return;
    setAuthError("");
    savePasswordProfileSession(null);
    clearSessionEmailOtpVerified();
    clearSessionCredentialsVerified();
    setEmailOtpVerified(false);
    setCredentialsVerified(false);
    setAdminUnlocked(false);
    setOtpSent(false);
    otpRequestedForKeyRef.current = "";
    try {
      window.sessionStorage.removeItem("tempo.otpSentKey");
    } catch {
      // Ignore storage errors.
    }
    setAuthBusy(true);
    try {
      if (isDesktopRuntime) {
        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo: authRedirectUri,
            skipBrowserRedirect: true,
            queryParams: { prompt: "select_account" },
          },
        });
        if (error) throw error;
        if (!data.url) throw new Error("Supabase did not return a Google sign-in URL.");
        await window.tempo.openAuthUrl(data.url);
        setNotice("Continue signing in in your browser.");
      } else {
        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo: authRedirectUri,
            queryParams: { prompt: "select_account" },
          },
        });
        if (error) throw error;
        if (data?.url) {
          window.location.assign(data.url);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unable to start Google sign-in.";
      setAuthError(msg);
      setNotice(msg);
    } finally {
      setAuthBusy(false);
    }
  };

  const signOut = async () => {
    setAuthBusy(true);
    try {
      savePasswordProfileSession(null);
      clearSessionEmailOtpVerified();
      clearSessionCredentialsVerified();
      setAccountUser(null);
      setEmailOtpVerified(false);
      setCredentialsVerified(false);
      setAdminUnlocked(false);
      setOtpSent(false);
      otpRequestedForKeyRef.current = "";
      try {
        window.sessionStorage.removeItem("tempo.otpSentKey");
      } catch {
        // Ignore storage errors.
      }
      if (supabase) {
        const { error } = await supabase.auth.signOut();
        if (error) throw error;
      }
      setNotice("Signed out. Your local tasks are unchanged.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to sign out.");
    } finally {
      setAuthBusy(false);
    }
  };

  const sendEmailOtpCode = useCallback(async () => {
    if (!supabase || !accountUser?.email) return;
    setOtpSending(true);
    setAuthError("");
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: accountUser.email,
        options: { shouldCreateUser: true },
      });
      if (error) {
        const match = /after (\d+) second/i.exec(error.message);
        if (match) {
          setOtpCooldownSecs(Number(match[1]));
          setOtpSent(true);
        }
        throw error;
      }
      setOtpSent(true);
      setOtpCooldownSecs(60);
      setNotice(`6-digit verification code sent to ${accountUser.email}.`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unable to send 6-digit verification email.";
      setAuthError(msg);
    } finally {
      setOtpSending(false);
    }
  }, [accountUser]);

  useEffect(() => {
    if (!supabase || !accountUser?.email || emailOtpVerified || isPopup || isTimerOverlay) return;
    const key = `${accountUser.id}:${accountUser.last_sign_in_at ?? ""}`;
    if (otpRequestedForKeyRef.current === key) return;
    try {
      if (window.sessionStorage.getItem("tempo.otpSentKey") === key) {
        otpRequestedForKeyRef.current = key;
        setOtpSent(true);
        return;
      }
      window.sessionStorage.setItem("tempo.otpSentKey", key);
    } catch {
      // Ignore storage errors.
    }
    otpRequestedForKeyRef.current = key;
    void sendEmailOtpCode();
  }, [accountUser, emailOtpVerified, isPopup, isTimerOverlay, sendEmailOtpCode]);

  const verifyEmailOtpCode = async (code: string) => {
    if (!supabase || !accountUser?.email) throw new Error("No Google email session found.");
    const { data, error } = await supabase.auth.verifyOtp({
      email: accountUser.email,
      token: code,
      type: "email",
    });
    if (error) throw error;
    const verifiedUser = data.user ?? accountUser;
    markSessionEmailOtpVerified(verifiedUser);
    setAccountUser(verifiedUser);
    setEmailOtpVerified(true);
    setAuthError("");
    setNotice("Email verified. Next, complete your username & password.");
  };

  const createAccountCredentials = async (username: string, password: string) => {
    if (!supabase || !accountUser?.email) throw new Error("No verified Google session.");
    const cleanUser = username.trim();
    const availability = await checkUsernameAvailability(cleanUser, accountUser.id, accountUser.email);
    if (!availability.available) {
      throw new Error(availability.reason || "That username is already taken.");
    }
    const passwordHash = await hashUserPassword(accountUser.email, password);
    const updatedAt = new Date().toISOString();
    const avatarUrl = settings.profileAvatar || (accountUser.user_metadata?.avatar_url as string | undefined) || "";
    const { data, error } = await supabase.auth.updateUser({
      data: {
        tempo_username: cleanUser,
        tempo_password_hash: passwordHash,
        tempo_credentials_updated_at: updatedAt,
        avatar_url: avatarUrl,
      },
    });
    if (error) throw error;
    const updatedUser = data.user ?? accountUser;
    await syncProfileToPostgres({
      user: updatedUser,
      username: cleanUser,
      fullName: cleanUser,
      avatarUrl,
      passwordHash,
    });
    saveLocalUserCredentials(accountUser.email, {
      userId: updatedUser.id,
      email: accountUser.email,
      username: cleanUser,
      passwordHash,
      avatarUrl,
      createdAt: updatedUser.created_at,
      updatedAt,
    });
    markSessionEmailOtpVerified(updatedUser);
    markSessionCredentialsVerified(updatedUser);
    setAccountUser(updatedUser);
    setEmailOtpVerified(true);
    setCredentialsVerified(true);
    setAuthError("");
    const patch: Partial<AppSettings> = { profileName: cleanUser };
    if (avatarUrl && !settings.profileAvatar) patch.profileAvatar = avatarUrl;
    void updateSettings(patch);
    setNotice(`Account secured as @${cleanUser}.`);
  };

  const verifyAccountCredentials = async (usernameInput: string, passwordInput: string) => {
    if (!accountUser?.email) throw new Error("No verified Google session.");
    const ok = await verifyUserCredentials(accountUser, usernameInput, passwordInput);
    if (ok) {
      clearCredentialFailedAttempts(accountUser.email);
      markSessionCredentialsVerified(accountUser);
      setCredentialsVerified(true);
      setAuthError("");
      setAdminLockoutUntil(getAdminLockoutUntil(accountUser.email));
      const pgProfile = await fetchMyPostgresProfile(accountUser);
      const linkedUsername =
        pgProfile?.username ||
        (typeof accountUser.user_metadata?.tempo_username === "string"
          ? accountUser.user_metadata.tempo_username.trim()
          : "");
      const linkedAvatar =
        pgProfile?.avatar_url ||
        (typeof accountUser.user_metadata?.avatar_url === "string" ? accountUser.user_metadata.avatar_url : "");
      const patch: Partial<AppSettings> = {};
      if (linkedUsername && linkedUsername !== settings.profileName) patch.profileName = linkedUsername;
      if (linkedAvatar && linkedAvatar !== settings.profileAvatar) patch.profileAvatar = linkedAvatar;
      if (Object.keys(patch).length) void updateSettings(patch);
      setNotice("Google account and credentials verified.");
      return;
    }
    const result = recordFailedCredentialAttempt(accountUser.email);
    if (result.lockedUntil > 0) {
      const lockoutMsg = `Too many failed username/password attempts. Login for ${accountUser.email} is restricted for ${formatLockoutRemaining(result.lockedUntil)}; using TEMPO as a local user.`;
      await signOut();
      setAuthError(lockoutMsg);
      setNotice(lockoutMsg);
      return;
    }
    throw new Error(
      `Incorrect username/email or password. ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? "" : "s"} remaining before 24-hour lockout.`,
    );
  };

  const signInWithIdentifier = async (identifier: string, password: string) => {
    setAuthError("");
    setAuthBusy(true);
    try {
      const { user, profile } = await loginWithEmailOrUsername(identifier, password);
      markSessionEmailOtpVerified(user);
      markSessionCredentialsVerified(user);
      setAccountUser(user);
      setEmailOtpVerified(true);
      setCredentialsVerified(true);
      setAdminUnlocked(false);
      setAdminLockoutUntil(getAdminLockoutUntil(user.email));
      const patch: Partial<AppSettings> = {};
      if (profile.username) patch.profileName = profile.username;
      if (profile.avatar_url) patch.profileAvatar = profile.avatar_url;
      if (Object.keys(patch).length) void updateSettings(patch);
      setNotice(`Signed in as @${profile.username || profile.email}.`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not sign in.";
      setAuthError(msg);
      throw error;
    } finally {
      setAuthBusy(false);
    }
  };

  const updateProfileIdentity = async (nextName: string): Promise<boolean> => {
    const clean = nextName.trim();
    if (!clean) {
      setNotice("Username cannot be empty.");
      return false;
    }
    if (verifiedAccountUser?.email) {
      if (!isValidUsername(clean)) {
        setNotice("Username must be 3-32 characters (letters, numbers, ., _, or -).");
        return false;
      }
      const check = await checkUsernameAvailability(clean, verifiedAccountUser.id, verifiedAccountUser.email);
      if (!check.available) {
        setNotice(check.reason || "That username is already taken.");
        return false;
      }
      try {
        if (supabase) {
          const { data: sessionData } = await supabase.auth.getSession();
          if (sessionData.session) {
            const { data } = await supabase.auth.updateUser({
              data: { tempo_username: clean, full_name: clean },
            });
            if (data.user) setAccountUser(data.user);
          }
        }
        await syncProfileToPostgres({
          user: verifiedAccountUser,
          username: clean,
          fullName: clean,
          avatarUrl: settings.profileAvatar,
        });
        const existingCreds = getStoredUserCredentials(verifiedAccountUser);
        if (existingCreds) {
          saveLocalUserCredentials(verifiedAccountUser.email, {
            ...existingCreds,
            username: clean,
            updatedAt: new Date().toISOString(),
          });
        }
        if (loadPasswordProfileSession()) {
          savePasswordProfileSession({
            ...verifiedAccountUser,
            user_metadata: {
              ...verifiedAccountUser.user_metadata,
              tempo_username: clean,
              full_name: clean,
            },
          });
        }
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Could not update username in PostgreSQL.");
        return false;
      }
    }
    await updateSettings({ profileName: clean });
    return true;
  };

  const updateProfileAvatar = async (file: File | null) => {
    try {
      const nextAvatar = file ? await uploadOrEncodeAvatar(file, verifiedAccountUser?.id) : "";
      await updateSettings({ profileAvatar: nextAvatar });
      if (verifiedAccountUser?.email) {
        if (supabase) {
          const { data: sessionData } = await supabase.auth.getSession();
          if (sessionData.session) {
            const { data } = await supabase.auth.updateUser({
              data: { avatar_url: nextAvatar },
            });
            if (data.user) setAccountUser(data.user);
          }
        }
        const existingCreds = getStoredUserCredentials(verifiedAccountUser);
        await syncProfileToPostgres({
          user: verifiedAccountUser,
          username: existingCreds?.username || settings.profileName,
          avatarUrl: nextAvatar,
        });
        if (existingCreds) {
          saveLocalUserCredentials(verifiedAccountUser.email, {
            ...existingCreds,
            avatarUrl: nextAvatar,
            updatedAt: new Date().toISOString(),
          });
        }
        if (loadPasswordProfileSession()) {
          savePasswordProfileSession({
            ...verifiedAccountUser,
            user_metadata: {
              ...verifiedAccountUser.user_metadata,
              avatar_url: nextAvatar,
            },
          });
        }
      }
      setNotice(nextAvatar ? "Profile picture updated." : "Profile picture removed.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update profile picture.");
    }
  };
  const postpone = async (task: Task) => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const next = new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 9);
    try {
      await window.tempo.updateTask(task.id, {
        title: task.title, description: task.description, priority: task.priority,
        deadlineAt: task.deadlineAt, scheduledAt: next.toISOString(), durationMins: task.durationMins,
        category: task.category, project: task.project, tags: task.tags,
        recurrence: task.recurrence, recurrenceIntervalDays: task.recurrenceIntervalDays,
        reminderAt: task.reminderAt,
      });
      await window.tempo.setTaskStatus(task.id, "postponed");
      setNotice("Moved to tomorrow at 9:00 AM.");
      await refresh();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not reschedule task."); }
  };
  const moveTask = async (id: string, direction: -1 | 1) => {
    const ordered = activeTasks.map(task => task.id);
    const current = ordered.indexOf(id);
    const target = current + direction;
    if (current < 0 || target < 0 || target >= ordered.length) return;
    [ordered[current], ordered[target]] = [ordered[target], ordered[current]];
    try { await window.tempo.reorderTasks(ordered); await refresh(); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Could not reorder tasks."); }
  };
  const openNewTask = (scheduledAt: string | null = null, project = "") => {
    setDraftScheduledAt(scheduledAt);
    setDraftProject(project);
    setModalTask(null);
  };
  const moveTaskDate = async (task: Task, kind: "scheduled" | "deadline", date: Date) => {
    const source = kind === "scheduled" ? task.scheduledAt : task.deadlineAt;
    const original = source ? new Date(source) : new Date(date.getFullYear(), date.getMonth(), date.getDate(), 9);
    original.setFullYear(date.getFullYear(), date.getMonth(), date.getDate());
    const scheduledAt = kind === "scheduled" ? original.toISOString() : task.scheduledAt;
    const deadlineAt = kind === "deadline" ? original.toISOString() : task.deadlineAt;
    try {
      await window.tempo.updateTask(task.id, {
        title: task.title, description: task.description, priority: task.priority,
        scheduledAt, deadlineAt, durationMins: task.durationMins, category: task.category,
        project: task.project, tags: task.tags,
        recurrence: task.recurrence, recurrenceIntervalDays: task.recurrenceIntervalDays,
        reminderAt: task.reminderAt,
      });
      setNotice(kind === "scheduled" ? "Work session moved." : "Deadline moved.");
      await refresh();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not move calendar item."); }
  };

  const startFocus = (durationMins = settings.focusDurationMins, taskId: string | null = activeTasks[0]?.id ?? null) => {
    const targetSeconds = durationMins * 60;
    setFocusTaskId(taskId);
    setFocusTargetSeconds(targetSeconds);
    setFocusSeconds(targetSeconds);
    setFocusPaused(false);
    setFocusRunning(true);
  };
  const pauseFocus = () => setFocusPaused(true);
  const resumeFocus = () => setFocusPaused(false);
  const stopFocus = async () => {
    const elapsed = focusTargetSeconds - focusSeconds;
    setFocusRunning(false);
    setFocusPaused(false);
    setFocusSeconds(focusTargetSeconds);
    if (elapsed > 0) {
      try {
        const session = await window.tempo.recordFocusSession(focusTaskId, elapsed, false);
        setFocusSessions(items => [session, ...items]);
        setNotice("Focus session saved.");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Could not save focus session.");
      }
    }
  };
  const pauseTaskTimer = async (id: string) => {
    setBusy(true);
    try {
      await window.tempo.pauseTaskTimer(id);
      await refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not pause task timer.");
    } finally {
      setBusy(false);
    }
  };
  const terminateTaskTimer = async (id: string) => {
    setCircleMenuOpen(false);
    await updateStatus(id, "pending");
  };

  const timedTask = useMemo(
    () => tasks.find(task => task.status === "in_progress" && Boolean(task.startedAt))
      ?? tasks.find(task => task.status === "in_progress"),
    [tasks],
  );

  useEffect(() => {
    if (isPopup || isTimerOverlay) return;
    if (timedTask) {
      const remainingSeconds = taskTimers[timedTask.id] ?? Math.max(0, timedTask.durationMins * 60 - timedTask.timerSeconds);
      const state: MiniTimerState = {
        kind: "task",
        title: timedTask.title,
        remainingSeconds,
        running: Boolean(timedTask.startedAt),
        taskId: timedTask.id,
        updatedAt: Date.now(),
      };
      void window.tempo.syncMiniTimer(state);
      return;
    }
    if (focusRunning) {
      const linked = tasks.find(item => item.id === focusTaskId);
      const state: MiniTimerState = {
        kind: "focus",
        title: linked?.title ?? "Focus session",
        remainingSeconds: focusSeconds,
        running: !focusPaused,
        taskId: focusTaskId,
        updatedAt: Date.now(),
      };
      void window.tempo.syncMiniTimer(state);
      return;
    }
    void window.tempo.syncMiniTimer(null);
  }, [isPopup, isTimerOverlay, timedTask, taskTimers, focusRunning, focusPaused, focusSeconds, focusTaskId, tasks]);

  useEffect(() => {
    if (isPopup || isTimerOverlay) return;
    return window.tempo.onMiniTimerAction((action: MiniTimerAction) => {
      if (action.type === "pause") {
        if (timedTask) void pauseTaskTimer(timedTask.id);
        else if (focusRunning) setFocusPaused(true);
      } else if (action.type === "resume") {
        if (timedTask) void updateStatus(timedTask.id, "in_progress");
        else if (focusRunning) setFocusPaused(false);
      } else if (action.type === "terminate") {
        if (timedTask) void terminateTaskTimer(timedTask.id);
        else if (focusRunning) void stopFocus();
      }
    });
  });

  if (isPopup) {
    return <ReminderCard reminder={reminder} onDismiss={() => window.tempo.dismissWindow()}
      onOpen={() => window.tempo.openMain()} interfaceScale={settings.interfaceScale}
      onSnooze={() => { void window.tempo.snoozeReminder(); window.tempo.dismissWindow(); }} />;
  }
  if (isTimerOverlay) {
    return <FloatingTimerPill interfaceScale={settings.interfaceScale} />;
  }

  const pages: { id: Page; label: string; icon: typeof Target; shortcut: string; badge?: number }[] = [
    { id: "dashboard", label: "Dashboard", icon: Target, shortcut: "1" },
    { id: "calendar", label: "Calendar", icon: CalendarDays, shortcut: "2" },
    { id: "tasks", label: "My Tasks", icon: ListTodo, shortcut: "3", badge: activeTasks.length || undefined },
    { id: "projects", label: "Projects", icon: FolderKanban, shortcut: "4", badge: projectNames.length || undefined },
    { id: "focus", label: "Focus", icon: Clock3, shortcut: "5" },
    ...(canSeeAdmin ? [{ id: "admin" as Page, label: "Admin", icon: ShieldCheck, shortcut: "7" }] : []),
  ];
  const pageTitle = {
    dashboard: "Dashboard",
    calendar: "Calendar",
    tasks: "My Tasks",
    projects: selectedProject || "Projects",
    focus: "Focus",
    profile: profileTab === "statistics" ? "Statistics" : profileTab === "settings" ? "Settings" : "Profile",
    admin: "Admin",
    privacy: "Privacy Policy",
  }[page];
  const dueDone = dueToday.filter(t => t.status === "completed").length;
  const duePct = dueToday.length ? Math.round((dueDone / dueToday.length) * 100) : 0;
  const activeTimerExists = Boolean(timedTask || focusRunning);
  const activeTimerPaused = timedTask ? !timedTask.startedAt : focusPaused;
  const navigatePage = (nextPage: Page, event?: React.MouseEvent<HTMLButtonElement>) => {
    if (nextPage === "projects") setSelectedProject(null);
    if (nextPage === "profile") setProfileTab("account");
    setPage(nextPage);
    event?.currentTarget.blur();
  };

  return (
    <div
      className={`app-shell${page === "dashboard" ? " idraft-home-shell" : ""}`}
      style={{ zoom: settings.interfaceScale, ["--ui-scale" as string]: String(settings.interfaceScale) }}
    >
      <div className={`sidebar-slot${settings.sidebarPinned ? " is-pinned" : ""}`}>
        <aside className={`sidebar${settings.sidebarPinned ? " sidebar-pinned" : ""}`}>
          <div className="sidebar-inner">
            <div className="brand">
              <div className="brand-identity">
                <div className="brand-mark"><Clock3 size={16} strokeWidth={2} /></div>
                <div className="brand-identity-text">
                  <strong>TEMPO</strong>
                  <small>LOCAL STUDIO</small>
                </div>
              </div>
              {page !== "dashboard" && (
                <button
                  className={`sidebar-pin${settings.sidebarPinned ? " selected" : ""}`}
                  onClick={event => { event.currentTarget.blur(); void updateSettings({ sidebarPinned: !settings.sidebarPinned }); }}
                  aria-label={settings.sidebarPinned ? "Unpin sidebar" : "Pin sidebar"}
                  aria-pressed={settings.sidebarPinned}
                  title={settings.sidebarPinned ? "Unpin sidebar" : "Pin sidebar"}
                >
                  <Pin size={14} />
                </button>
              )}
            </div>

            <div className="side-label">WORKSPACE</div>
            <nav className="nav-list" aria-label="Main navigation">
              {pages.map(item => (
                <button
                  key={item.id}
                  className={`nav-item${page === item.id ? " active" : ""}`}
                  onClick={event => navigatePage(item.id, event)}
                  title={`${item.label} (Ctrl+${item.shortcut})`}
                >
                  <item.icon size={17} strokeWidth={1.85} />
                  <span>{item.label}</span>
                  {item.badge !== undefined && <em className="nav-count">{item.badge}</em>}
                  <kbd>Ctrl+{item.shortcut}</kbd>
                </button>
              ))}
            </nav>

            <div className="sidebar-bottom">
              <div className="sidebar-progress">
                <div className="progress-caption">
                  <span>TODAY&apos;S TEMPO</span>
                  <span>{dueDone}/{dueToday.length || 0}</span>
                </div>
                <div className="progress-track"><span style={{ width: `${duePct}%` }} /></div>
                <small>{dueToday.length ? `${dueToday.length - dueDone} remaining today` : "A clear day ahead"}</small>
              </div>
              <button className={`nav-item${page === "profile" ? " active" : ""}`} onClick={event => navigatePage("profile", event)} title="Profile, Statistics & Settings (Ctrl+6)">
                {settings.profileAvatar ? (
                  <img className="nav-avatar-thumb" src={settings.profileAvatar} alt="" />
                ) : (
                  <UserRound size={17} strokeWidth={1.85} />
                )}
                <span>Profile</span>
                <kbd>Ctrl+6</kbd>
              </button>
              <div className="offline-indicator">
                <span className="status-dot" />Local first <span className="offline-label">· Offline ready</span>
              </div>
            </div>
          </div>
        </aside>
      </div>

      <main className="main-area">
        <header className="topbar">
          {page === "dashboard" ? (
            <div className={`dashboard-greeting${scrolledPast ? " is-scrolled-past" : ""}`}>
              <h1>Hi, {settings.profileName.trim().split(/\s+/)[0] || "there"}!</h1>
              <span>{dateLabel(new Date(), { weekday: "long", month: "long", day: "numeric" })}</span>
            </div>
          ) : (
            <div className="top-context">
              <span className="top-view-pill">{pageTitle}</span>
              <span className="top-date-text">{dateLabel(new Date(), { weekday: "short", month: "short", day: "numeric" })}</span>
            </div>
          )}
          <div ref={islandRef} className={`focus-island-wrap${islandOpen || circleMenuOpen ? " is-open" : ""}`}>
            <div className={`focus-island${activeTimerExists && !activeTimerPaused ? " is-running" : ""}${activeTimerPaused ? " is-paused" : ""}${notice ? " has-notice" : ""}`}>
              <button
                type="button"
                className={`focus-island-indicator${activeTimerExists ? " is-interactive" : ""}`}
                aria-label={activeTimerExists ? "Timer controls (pause or terminate)" : "Dynamic Island"}
                aria-expanded={circleMenuOpen}
                onClick={() => {
                  if (activeTimerExists) {
                    setIslandOpen(false);
                    setCircleMenuOpen(open => !open);
                  } else {
                    setIslandOpen(open => !open);
                  }
                }}
                title={activeTimerExists ? "Pause or terminate timer" : "Quick actions"}
              >
                <i /><i /><i />
              </button>
              <button
                type="button"
                className="focus-island-main"
                onClick={() => {
                  setCircleMenuOpen(false);
                  if (timedTask) setPage("tasks");
                  else if (focusRunning) setPage("focus");
                  else startFocus();
                }}
                title={timedTask ? `Open ${timedTask.title}` : focusRunning ? "Open active focus session" : `Start ${settings.focusDurationMins}m focus session`}
              >
                <span className="focus-island-copy">
                  <span>{notice ? "STATUS" : timedTask ? (timedTask.startedAt ? "TASK TIMER" : "TIMER PAUSED") : focusRunning ? (focusPaused ? "FOCUS PAUSED" : "FOCUS SESSION") : "READY TO FOCUS"}</span>
                  <strong>{notice ? notice : timedTask ? `${formatClock(taskTimers[timedTask.id] ?? 0)} · ${timedTask.title}` : focusRunning ? formatClock(focusSeconds) : `${settings.focusDurationMins} MIN BLOCK`}</strong>
                </span>
                <span className="focus-island-state">{activeTimerExists ? (activeTimerPaused ? "PAUSED" : "LIVE") : "START"}</span>
              </button>
              <button
                type="button"
                className="focus-island-expand"
                aria-label="Toggle quick actions hub"
                aria-expanded={islandOpen}
                onClick={() => { setCircleMenuOpen(false); setIslandOpen(open => !open); }}
              >
                <ChevronDown size={14} />
              </button>
            </div>

            {circleMenuOpen && activeTimerExists && (
              <div className="focus-circle-menu" role="menu" aria-label="Active timer controls">
                <div className="focus-circle-menu-head">
                  <span>{timedTask ? "TASK TIMER" : "FOCUS TIMER"}</span>
                  <strong>{timedTask ? timedTask.title : "Deep Work"}</strong>
                </div>
                <div className="focus-circle-menu-actions">
                  {activeTimerPaused ? (
                    <button
                      type="button"
                      onClick={() => {
                        setCircleMenuOpen(false);
                        if (timedTask) void updateStatus(timedTask.id, "in_progress");
                        else resumeFocus();
                      }}
                    >
                      <Play size={14} />Resume
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setCircleMenuOpen(false);
                        if (timedTask) void pauseTaskTimer(timedTask.id);
                        else pauseFocus();
                      }}
                    >
                      <Pause size={14} />Pause
                    </button>
                  )}
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      if (timedTask) void terminateTaskTimer(timedTask.id);
                      else { setCircleMenuOpen(false); void stopFocus(); }
                    }}
                  >
                    <Square size={13} />Terminate
                  </button>
                </div>
              </div>
            )}

            {islandOpen && (
              <div className="focus-island-drawer" role="region" aria-label="Dynamic Island quick hub">
                <div className="island-drawer-stats">
                  <span><strong>{activeTasks.length}</strong> Active</span>
                  <span><strong>{dueToday.length}</strong> Today</span>
                  <span><strong>{stats.overdue}</strong> Overdue</span>
                </div>
                <div className="island-drawer-actions">
                  <button type="button" onClick={() => { setIslandOpen(false); openNewTask(); }}>
                    <Plus size={14} />New task
                  </button>
                  <button type="button" onClick={() => { setIslandOpen(false); if (focusRunning) setPage("focus"); else { startFocus(); setPage("focus"); } }}>
                    <Play size={14} />{focusRunning ? "Open focus" : `Focus ${settings.focusDurationMins}m`}
                  </button>
                  <button type="button" onClick={() => { setIslandOpen(false); setPage("calendar"); }}>
                    <CalendarDays size={14} />Planner
                  </button>
                  <button type="button" onClick={() => { setIslandOpen(false); setProfileTab("settings"); setPage("profile"); }}>
                    <Palette size={14} />Themes
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="top-actions">
            <button
              className="search-trigger"
              aria-label="Search tasks"
              onClick={() => { setPage("tasks"); window.setTimeout(() => document.getElementById("task-search")?.focus(), 0); }}
            >
              <Search size={14} />
              <span>Search tasks…</span>
              <kbd>Ctrl+K</kbd>
            </button>
            <button
              className="date-chip"
              onClick={() => { setPage("calendar"); setSelectedDate(new Date()); setCalendarCursor(new Date()); }}
              title="Open today in Planner"
            >
              <CalendarDays size={14} />
              <span>Today</span>
            </button>
            <button className="primary-button top-new-btn" onClick={() => openNewTask()}>
              <Plus size={15} />
              <span>Create</span>
            </button>
            <button
              className="top-icon-button"
              aria-label="Reminder settings"
              title="Reminder settings"
              onClick={() => { setProfileTab("settings"); setPage("profile"); }}
            >
              <Bell size={15} />
            </button>
            <button className="avatar" aria-label="Open profile" onClick={() => { setProfileTab("account"); setPage("profile"); }}>
              {settings.profileAvatar ? (
                <img src={settings.profileAvatar} alt={settings.profileName || "Profile"} />
              ) : (
                settings.profileName.trim().charAt(0).toUpperCase() || "T"
              )}
            </button>
          </div>
        </header>

        <div className="page-scroll">
          {announcement && (
            <div className="admin-banner" role="status">
              <ShieldCheck size={15} />
              <span>{announcement}</span>
            </div>
          )}
          {page === "dashboard" && (
            <Dashboard
              profileName={settings.profileName}
              allTasks={tasks}
              activeTasks={activeTasks}
              completedTasks={completedTasks}
              stats={stats}
              activity={activity}
              dueToday={dueToday}
              defaultPriority={settings.defaultPriority}
              defaultDurationMins={settings.defaultDurationMins}
              quickTitle={quickTitle}
              setQuickTitle={setQuickTitle}
              quickAdd={quickAdd}
              busy={busy}
              onStatus={updateStatus}
              onPauseTask={pauseTaskTimer}
              onEdit={task => setModalTask(task)}
              onDelete={deleteTask}
              onMove={moveTask}
              onPostpone={postpone}
              onStartTask={task => { void updateStatus(task.id, "in_progress"); }}
              onCalendar={() => setPage("calendar")}
              onInsights={() => { setProfileTab("statistics"); setPage("profile"); }}
              onCreate={() => openNewTask()}
              onOpenTasks={() => setPage("tasks")}
              onExport={() => { void dataAction("export"); }}
            />
          )}
          {page === "calendar" && (
            <CalendarPage
              tasks={tasks}
              view={calendarView}
              setView={setCalendarView}
              cursor={calendarCursor}
              setCursor={setCalendarCursor}
              selected={selectedDate}
              setSelected={setSelectedDate}
              onCreate={() => {
                const date = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate(), 9);
                openNewTask(date.toISOString());
              }}
              onEdit={task => setModalTask(task)}
              onMoveDate={moveTaskDate}
            />
          )}
          {page === "tasks" && (
            <AllTasks
              tasks={tasks}
              search={search}
              setSearch={setSearch}
              filter={filter}
              setFilter={setFilter}
              onCreate={() => openNewTask()}
              onEdit={task => setModalTask(task)}
              onStatus={updateStatus}
              onPauseTask={pauseTaskTimer}
              onDelete={deleteTask}
              onStartTask={task => { void updateStatus(task.id, "in_progress"); }}
            />
          )}
          {page === "projects" && (
            <ProjectsPage
              projectNames={projectNames}
              tasks={tasks}
              selectedProject={selectedProject}
              onSelectProject={setSelectedProject}
              onCreateTask={projectName => openNewTask(null, projectName)}
              onEdit={task => setModalTask(task)}
              onStatus={updateStatus}
              onPauseTask={pauseTaskTimer}
              onDelete={deleteTask}
              onPostpone={postpone}
              onStartTask={task => { void updateStatus(task.id, "in_progress"); }}
            />
          )}
          {page === "focus" && (
            <FocusPage
              duration={settings.focusDurationMins}
              tasks={activeTasks}
              taskId={focusTaskId}
              running={focusRunning}
              paused={focusPaused}
              seconds={focusSeconds}
              targetSeconds={focusTargetSeconds}
              sessions={focusSessions}
              onDurationChange={duration => { void updateSettings({ focusDurationMins: duration }); }}
              onTaskChange={setFocusTaskId}
              onStart={duration => startFocus(duration, focusTaskId)}
              onPause={pauseFocus}
              onResume={resumeFocus}
              onStop={() => { void stopFocus(); }}
            />
          )}
          {page === "profile" && (
            <ProfilePage
              tab={profileTab}
              onTabChange={setProfileTab}
              settings={settings}
              stats={stats}
              activity={activity}
              focusSessions={focusSessions}
              onChange={updateSettings}
              onDataAction={dataAction}
              onUpdateProfileName={updateProfileIdentity}
              onUpdateAvatar={updateProfileAvatar}
              user={verifiedAccountUser}
              pendingEmail={accountUser && !isAccountFullyVerified ? accountUser.email ?? null : null}
              authConfigured={isSupabaseConfigured}
              authBusy={authBusy}
              authError={authError}
              onGoogleSignIn={signInWithGoogle}
              onPasswordSignIn={signInWithIdentifier}
              onSignOut={signOut}
              onOpenPrivacy={() => setPage("privacy")}
            />
          )}
          {page === "privacy" && <PrivacyPolicyPage onBack={() => setPage("profile")} />}
          {page === "admin" && canSeeAdmin && (
            <AdminPage
              settings={settings}
              stats={stats}
              accountUser={verifiedAccountUser}
              announcement={announcement}
              unlocked={adminUnlocked}
              onUnlockedChange={setAdminUnlocked}
              onAllowlistChanged={() => setAllowlistRevision(n => n + 1)}
              onLockout={untilMs => {
                setAdminLockoutUntil(untilMs);
                setAdminUnlocked(false);
                setPage("dashboard");
                setNotice(
                  `3 incorrect admin passcode attempts. Admin login is restricted for ${formatLockoutRemaining(untilMs)}; using TEMPO as a normal user.`,
                );
              }}
              onAnnouncementChange={setAnnouncement}
              onNotify={setNotice}
            />
          )}
        </div>
      </main>

      {focusRunning && page !== "focus" && (
        <div className="focus-dock">
          <button className="focus-dock-info" onClick={() => setPage("focus")} title="Open Focus studio">
            <span className="focus-start-dot" />
            <div>
              <div className="eyebrow">IN FOCUS</div>
              <strong>{formatClock(focusSeconds)}</strong>
            </div>
          </button>
          <button className="secondary-button" onClick={() => void stopFocus()}><X size={14} />End</button>
        </div>
      )}

      {modalTask !== undefined && (
        <TaskModal
          task={modalTask ?? undefined}
          allTasks={tasks}
          defaultPriority={settings.defaultPriority}
          defaultDuration={settings.defaultDurationMins}
          defaultScheduledAt={draftScheduledAt}
          defaultProject={draftProject}
          interfaceScale={settings.interfaceScale}
          onClose={() => { setModalTask(undefined); setDraftScheduledAt(null); setDraftProject(""); }}
          onSave={input => saveTask(input, modalTask ?? undefined)}
          busy={busy}
        />
      )}
      {confirmPrompt && (
        <ConfirmModal
          title={confirmPrompt.title}
          message={confirmPrompt.message}
          confirmLabel={confirmPrompt.confirmLabel}
          danger={confirmPrompt.danger}
          interfaceScale={settings.interfaceScale}
          onCancel={() => setConfirmPrompt(null)}
          onConfirm={() => {
            const action = confirmPrompt.onConfirm;
            setConfirmPrompt(null);
            void action();
          }}
        />
      )}
      {accountUser && !isAccountFullyVerified && (
        <AuthSecurityModal
          user={accountUser}
          emailVerified={emailOtpVerified}
          defaultUsername={settings.profileName}
          otpSending={otpSending}
          otpCooldownSecs={otpCooldownSecs}
          otpSent={otpSent}
          authError={authError}
          interfaceScale={settings.interfaceScale}
          onSendOtp={sendEmailOtpCode}
          onVerifyOtp={verifyEmailOtpCode}
          onCreateCredentials={createAccountCredentials}
          onVerifyCredentials={verifyAccountCredentials}
          onSignOut={signOut}
        />
      )}
      {expiredTaskPrompt && expiredTaskPrompt.status !== "completed" && (
        <div className="task-complete-prompt" role="alert">
          <div className="task-complete-prompt-icon"><Clock3 size={16} /></div>
          <div>
            <strong>Time is up: {expiredTaskPrompt.title}</strong>
            <span>Have you finished this task?</span>
          </div>
          <button className="primary-button" onClick={() => void updateStatus(expiredTaskPrompt.id, "completed")}>
            <Check size={14} />Finished
          </button>
          <button className="secondary-button" onClick={() => setExpiredTaskPrompt(null)}>Not yet</button>
        </div>
      )}
      {notice && (
        <div className="toast">
          <Check size={15} />
          <span>{notice}</span>
          <button onClick={() => setNotice("")} aria-label="Dismiss notification"><X size={14} /></button>
        </div>
      )}
    </div>
  );
}

function Dashboard(props: {
  profileName: string;
  allTasks: Task[];
  activeTasks: Task[]; completedTasks: Task[]; dueToday: Task[];
  stats: TaskStats; activity: TaskActivity[];
  defaultPriority: Priority; defaultDurationMins: number;
  quickTitle: string; setQuickTitle: (value: string) => void; quickAdd: (event: React.FormEvent) => void;
  busy: boolean; onStatus: (id: string, status: TaskStatus) => void; onPauseTask: (id: string) => void;
  onEdit: (task: Task) => void; onMove: (id: string, direction: -1 | 1) => void;
  onDelete: (task: Task) => void; onPostpone: (task: Task) => void;
  onStartTask: (task: Task) => void;
  onCalendar: () => void; onCreate: () => void; onOpenTasks: () => void;
  onInsights: () => void; onExport: () => void;
}) {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const monthTasks = props.allTasks.filter(task => {
    const created = new Date(task.createdAt);
    return created >= monthStart && created < nextMonthStart;
  });
  const monthActivity = props.activity.filter(item => {
    const occurred = new Date(item.occurredAt);
    return occurred >= monthStart && occurred < nextMonthStart;
  });
  const monthCreated = monthActivity.filter(item => item.event === "created").length;
  const monthCompleted = monthActivity.filter(item => item.event === "completed").length;
  const monthCompletion = monthTasks.length
    ? Math.round(monthTasks.filter(task => task.status === "completed").length / monthTasks.length * 100)
    : 0;
  const monthScheduled = monthTasks.length
    ? Math.round(monthTasks.filter(task => task.scheduledAt).length / monthTasks.length * 100)
    : 0;
  const monthActive = monthTasks.length
    ? Math.round(monthTasks.filter(task => task.status !== "completed").length / monthTasks.length * 100)
    : 0;

  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  const weekDays = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(weekStart);
    day.setDate(weekStart.getDate() + index);
    const key = dayKey(day);
    return {
      date: day,
      key,
      created: props.activity.filter(item => item.event === "created" && dayKey(new Date(item.occurredAt)) === key).length,
      completed: props.activity.filter(item => item.event === "completed" && dayKey(new Date(item.occurredAt)) === key).length,
    };
  });
  const maxWeeklyValue = Math.max(1, ...weekDays.flatMap(day => [day.created, day.completed]));
  const completedPoints = chartPoints(weekDays.map(day => day.completed), maxWeeklyValue);
  const createdPoints = chartPoints(weekDays.map(day => day.created), maxWeeklyValue);
  const completedPath = chartPath(completedPoints);
  const createdPath = chartPath(createdPoints);
  const completedArea = completedPoints.length
    ? `${completedPath} L 285 100 L 15 100 Z`
    : "";
  const projects = new Map<string, Task[]>();
  for (const task of props.allTasks) {
    const project = task.project.trim();
    if (project) projects.set(project, [...(projects.get(project) ?? []), task]);
  }

  const weekdayLabels = weekDays.map(day => day.date.toLocaleDateString(undefined, { weekday: "narrow" }));
  const monthlyRingValues = [
    { label: "Completed", value: monthCompletion, radius: 50, color: "completed" },
    { label: "Scheduled", value: monthScheduled, radius: 41, color: "scheduled" },
    { label: "Active", value: monthActive, radius: 32, color: "active" },
  ];

  return (
    <section className="dashboard-page idraft-dashboard">
      <section className="idraft-overview-grid" aria-label="Task analytics overview">
        <article className="idraft-panel idraft-overall-card">
          <div>
            <div className="idraft-card-heading">
              <h2>Overall information</h2>
              <button className="idraft-quiet-button" onClick={props.onInsights} aria-label="Open task statistics">
                <TrendingUp size={15} />
              </button>
            </div>
            <div className="idraft-overall-metrics">
              <div><strong>{props.stats.completed}</strong><span>Tasks completed<br />all time</span></div>
              <div><strong>{props.stats.active}</strong><span>Open tasks<br />to work on</span></div>
            </div>
            <div className="idraft-dark-track"><span style={{ width: `${props.stats.completionRate}%` }} /></div>
          </div>
          <div className="idraft-dark-substats">
            <div><Target size={15} /><strong>{projects.size}</strong><span>Projects</span></div>
            <div><Activity size={15} /><strong>{props.activeTasks.length}</strong><span>Active</span></div>
            <div><CheckCheck size={15} /><strong>{props.completedTasks.length}</strong><span>Completed</span></div>
          </div>
        </article>

        <article className="idraft-panel idraft-weekly-card">
          <div>
            <div className="idraft-card-heading">
              <h2>Weekly progress</h2>
              <button className="idraft-quiet-button" onClick={props.onInsights} aria-label="Open weekly statistics">
                <TrendingUp size={15} />
              </button>
            </div>
            <div className="idraft-chart-legend">
              <span><i className="completed" />Completed</span>
              <span><i className="created" />Created</span>
            </div>
          </div>
          <div className="idraft-week-chart" role="img" aria-label="Daily tasks completed and created this week">
            <svg viewBox="0 0 300 110" preserveAspectRatio="none">
              <defs>
                <linearGradient id="tempo-weekly-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="currentColor" stopOpacity=".16" />
                  <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
                </linearGradient>
              </defs>
              <g className="idraft-chart-guides">
                {weekDays.map((day, index) => (
                  <line key={day.key} x1={15 + index * 45} y1="18" x2={15 + index * 45} y2="100" />
                ))}
              </g>
              {completedPoints.length > 0 && <path d={completedArea} className="idraft-chart-area" fill="url(#tempo-weekly-area)" />}
              <path d={createdPath} className="idraft-chart-line created" />
              <path d={completedPath} className="idraft-chart-line completed" />
              {completedPoints.map((point, index) => (
                index === (now.getDay() + 6) % 7 ? (
                  <circle key={weekDays[index].key} cx={point.x} cy={point.y} r="3.5" className="idraft-chart-marker" />
                ) : null
              ))}
            </svg>
          </div>
          <div className="idraft-week-labels">
            {weekDays.map((day, index) => (
              <span key={day.key} className={day.key === dayKey(now) ? "today" : ""}>{weekdayLabels[index]}</span>
            ))}
          </div>
        </article>

        <article className="idraft-panel idraft-month-card">
          <div className="idraft-card-heading">
            <div>
              <h2>Month progress</h2>
              <p>{monthCompleted} completed · {monthCreated} created this month</p>
            </div>
            <button className="idraft-quiet-button" onClick={props.onInsights} aria-label="Open monthly statistics">
              <TrendingUp size={15} />
            </button>
          </div>
          <div className="idraft-month-visual">
            <ul>
              {monthlyRingValues.map(item => (
                <li key={item.label}><i className={item.color} />{item.label}<strong>{item.value}%</strong></li>
              ))}
            </ul>
            <div className="idraft-month-rings" role="img" aria-label={`${monthCompletion}% monthly task completion`}>
              <svg viewBox="0 0 120 120">
                <g transform="rotate(-90 60 60)">
                  {monthlyRingValues.map(item => {
                    const circumference = 2 * Math.PI * item.radius;
                    return (
                      <g key={item.label}>
                        <circle className="idraft-ring-track" cx="60" cy="60" r={item.radius} />
                        <circle
                          className={`idraft-ring-progress ${item.color}`}
                          cx="60" cy="60" r={item.radius}
                          strokeDasharray={circumference}
                          strokeDashoffset={circumference * (1 - item.value / 100)}
                        />
                      </g>
                    );
                  })}
                </g>
              </svg>
              <div><strong>{monthCompletion}%</strong><span>complete</span></div>
            </div>
          </div>
          <div className="idraft-month-actions">
            <button className="idraft-round-action" onClick={props.onInsights} aria-label="Open statistics">
              <TrendingUp size={15} />
            </button>
            <button className="idraft-export-action" onClick={props.onExport}>
              Export tasks <ArrowRight size={14} />
            </button>
          </div>
        </article>
      </section>

      <section className="idraft-middle-grid">
        <section className="idraft-in-process">
          <div className="idraft-section-heading">
            <h2>Tasks in process <span>({props.activeTasks.length})</span></h2>
            <button className="idraft-text-action" onClick={props.onOpenTasks}>Open archive <ArrowRight size={14} /></button>
          </div>
          <form className="quick-add idraft-quick-add" onSubmit={props.quickAdd}>
            <span className="quick-add-icon"><Plus size={16} /></span>
            <input
              id="quick-add"
              value={props.quickTitle}
              onChange={event => props.setQuickTitle(event.target.value)}
              placeholder="Capture a task and press Enter…"
              aria-label="Quick add task"
            />
            <div className="quick-defaults">
              <span className="quick-chip">{props.defaultPriority}</span>
              <span className="quick-chip">{props.defaultDurationMins}m</span>
            </div>
            <button className="quick-submit" type="submit" disabled={!props.quickTitle.trim() || props.busy}>Add</button>
          </form>
          {props.activeTasks.length ? (
            <div className="idraft-task-grid">
              {props.activeTasks.slice(0, 6).map((task, index) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  index={index}
                  onStatus={props.onStatus}
                  onPauseTask={props.onPauseTask}
                  onEdit={props.onEdit}
                  onDelete={props.onDelete}
                  onPostpone={props.onPostpone}
                  onMove={props.onMove}
                  onStartTask={props.onStartTask}
                />
              ))}
            </div>
          ) : (
            <div className="idraft-task-empty">
              <EmptyState onCreate={props.onCreate} />
            </div>
          )}
        </section>
      </section>
    </section>
  );
}

function chartPoints(values: number[], max: number): { x: number; y: number }[] {
  return values.map((value, index) => ({
    x: 15 + index * 45,
    y: 92 - (value / max) * 64,
  }));
}

function chartPath(points: { x: number; y: number }[]): string {
  if (!points.length) return "";
  return points.reduce((path, point, index) => {
    if (index === 0) return `M ${point.x} ${point.y}`;
    const previous = points[index - 1];
    const middle = (previous.x + point.x) / 2;
    return `${path} C ${middle} ${previous.y}, ${middle} ${point.y}, ${point.x} ${point.y}`;
  }, "");
}

function completionCountLabel(count: number): string {
  if (count <= 0) return "Not done";
  if (count === 1) return "Done once";
  if (count === 2) return "Done twice";
  return `Done ${count}x`;
}

function TaskCard({ task, index, onStatus, onPauseTask, onEdit, onDelete, onPostpone, onMove, onStartTask }: {
  task: Task; index: number; onStatus: (id: string, status: TaskStatus) => void;
  onPauseTask: (id: string) => void;
  onEdit: (task: Task) => void; onDelete: (task: Task) => void; onPostpone: (task: Task) => void;
  onMove?: (id: string, direction: -1 | 1) => void;
  onStartTask: (task: Task) => void;
}) {
  const [menu, setMenu] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const overdue = isOverdue(task);
  const inProgress = task.status === "in_progress";
  const isTicking = inProgress && Boolean(task.startedAt);
  const doneSubtasks = task.subtasks.filter(item => item.completed).length;

  useLayoutEffect(() => {
    if (!menu || !menuBtnRef.current) return;
    const updatePosition = () => {
      if (!menuBtnRef.current) return;
      const rect = menuBtnRef.current.getBoundingClientRect();
      const menuWidth = 176;
      const menuHeight = 128;
      const margin = 12;
      const left = Math.max(margin, Math.min(window.innerWidth - menuWidth - margin, rect.right - menuWidth));
      const openAbove = window.innerHeight - rect.bottom < menuHeight + margin && rect.top > menuHeight + margin;
      const top = openAbove ? Math.max(margin, rect.top - menuHeight - 6) : Math.min(window.innerHeight - menuHeight - margin, rect.bottom + 6);
      setMenuPos({ top, left });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);

  return (
    <article className={`task-card priority-${task.priority}${overdue ? " is-overdue" : ""}${inProgress ? " is-active" : ""}`}>
      <button
        className={`complete-toggle priority-${task.priority}`}
        aria-label="Mark complete"
        title="Mark complete"
        onClick={() => onStatus(task.id, "completed")}
      >
        <Circle size={18} strokeWidth={2} />
      </button>

      <div className="task-main">
        <div className="task-title-row">
          <button className="task-title" onClick={() => onEdit(task)}>{task.title}</button>
          {inProgress ? (
            <span className={`status-tag in_progress${!isTicking ? " is-paused" : ""}`}>
              {isTicking ? "In progress" : "In progress · Paused"}
            </span>
          ) : (
            <span className={`status-tag ${task.status}${task.completionCount > 0 ? " is-done-count" : " is-not-done"}`}>
              {completionCountLabel(task.completionCount)}
            </span>
          )}
          {overdue && (
            <span className="status-tag is-overdue">Overdue</span>
          )}
        </div>

        {task.description && <p className="task-description">{task.description}</p>}

        <div className="task-meta">
          <span className="priority-badge">
            <span className={`priority-dot ${task.priority}`} />
            <span className="priority-label">{task.priority}</span>
          </span>
          {task.deadlineAt && (
            <span className={overdue ? "meta-overdue" : ""}>
              <Clock3 size={12} />{overdue ? "Overdue" : "Due"} {dateLabel(new Date(task.deadlineAt), { month: "short", day: "numeric" })}
            </span>
          )}
          {task.scheduledAt && (
            <span>
              <CalendarDays size={12} />{dateLabel(new Date(task.scheduledAt), { month: "short", day: "numeric" })} · {new Date(task.scheduledAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
          <span><Clock3 size={12} />{task.durationMins}m</span>
          {task.category && <span className="category-tag">{task.category}</span>}
          {task.project && <span className="project-tag">{task.project}</span>}
          {task.tags.map(tag => <span className="tag-chip" key={tag}>#{tag}</span>)}
          {task.subtasks.length > 0 && (
            <span className="subtask-pill" title={`${doneSubtasks} of ${task.subtasks.length} subtasks complete`}>
              <span className="subtask-bar"><i style={{ width: `${Math.round((doneSubtasks / task.subtasks.length) * 100)}%` }} /></span>
              {doneSubtasks}/{task.subtasks.length}
            </span>
          )}
        </div>
      </div>

      <div className="task-actions">
        {onMove && (
          <div className="order-actions">
            <button title="Move up" aria-label="Move task up" disabled={index === 0} onClick={() => onMove(task.id, -1)}>
              <ArrowUp size={12} />
            </button>
            <button title="Move down" aria-label="Move task down" onClick={() => onMove(task.id, 1)}>
              <ArrowDown size={12} />
            </button>
          </div>
        )}
        {isTicking ? (
          <button className="start-icon is-playing" title="Pause task timer" aria-label="Pause task timer" onClick={() => onPauseTask(task.id)}>
            <Pause size={13} />
          </button>
        ) : (
          <button
            className={`start-icon${inProgress ? " is-paused" : ""}`}
            title={inProgress ? "Resume task timer" : "Start task timer"}
            aria-label={inProgress ? "Resume task timer" : "Start task timer"}
            onClick={() => onStartTask(task)}
          >
            <Play size={13} />
          </button>
        )}
        <div className="task-menu-wrap">
          <button ref={menuBtnRef} className="icon-button small" aria-label="More task actions" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            <MoreHorizontal size={16} />
          </button>
          {menu && createPortal(
            <>
              <button className="menu-dismiss" onClick={() => setMenu(false)} aria-label="Close menu" />
              <div className="task-menu task-menu-portal" style={{ top: menuPos.top, left: menuPos.left }}>
                <button onClick={() => { onEdit(task); setMenu(false); }}><Pencil size={13} />Edit details</button>
                <button onClick={() => { onPostpone(task); setMenu(false); }}><ArrowRight size={13} />Move to tomorrow</button>
                <button onClick={() => { onDelete(task); setMenu(false); }} className="delete-action"><Trash2 size={13} />Delete task</button>
              </div>
            </>,
            document.body,
          )}
        </div>
      </div>
    </article>
  );
}

function CompletedTaskRow({ task, onStatus, onEdit, onDelete }: {
  task: Task; onStatus: (id: string, status: TaskStatus) => void;
  onEdit: (task: Task) => void; onDelete: (task: Task) => void;
}) {
  return (
    <article className="completed-task-row">
      <button className="completed-check" onClick={() => onStatus(task.id, "pending")} aria-label="Move task back to active" title="Move back to active">
        <Check size={12} strokeWidth={2.5} />
      </button>
      <button className="completed-task-title" onClick={() => onEdit(task)}>{task.title}</button>
      {task.completionCount > 0 && (
        <span className="status-tag is-done-count">{completionCountLabel(task.completionCount)}</span>
      )}
      <span className="completed-task-date">
        {task.completedAt ? dateLabel(new Date(task.completedAt), { month: "short", day: "numeric" }) : "Today"}
      </span>
      <div className="completed-row-actions">
        <button className="icon-button small" onClick={() => onEdit(task)} aria-label="Edit task"><Pencil size={13} /></button>
        <button className="icon-button small" onClick={() => onDelete(task)} aria-label="Delete task"><Trash2 size={13} /></button>
      </div>
    </article>
  );
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="empty-state">
      <div className="empty-mark"><Target size={22} /></div>
      <h3>A calm space to begin.</h3>
      <p>Your stream is clear. Add one meaningful task you&apos;d like to move forward today.</p>
      <button className="outline-button" onClick={onCreate}><Plus size={15} />Create your first task</button>
    </div>
  );
}

function CalendarPage({ tasks, view, setView, cursor, setCursor, selected, setSelected, onCreate, onEdit, onMoveDate }: {
  tasks: Task[]; view: CalendarView; setView: (view: CalendarView) => void;
  cursor: Date; setCursor: (date: Date) => void; selected: Date; setSelected: (date: Date) => void;
  onCreate: () => void; onEdit: (task: Task) => void;
  onMoveDate: (task: Task, kind: "scheduled" | "deadline", date: Date) => void;
}) {
  const monthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const gridStart = new Date(monthStart);
  gridStart.setDate(1 - ((monthStart.getDay() + 6) % 7));
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + index);
    return date;
  });
  const shiftCursor = (amount: number) => {
    const next = new Date(cursor);
    if (view === "month") next.setMonth(next.getMonth() + amount);
    else if (view === "week") next.setDate(next.getDate() + amount * 7);
    else next.setDate(next.getDate() + amount);
    setCursor(next);
  };
  const eventsForDay = (date: Date) => tasks.flatMap(task => {
    const entries: { task: Task; kind: "scheduled" | "deadline" }[] = [];
    if (task.scheduledAt && dayKey(new Date(task.scheduledAt)) === dayKey(date)) entries.push({ task, kind: "scheduled" });
    if (task.deadlineAt && dayKey(new Date(task.deadlineAt)) === dayKey(date)) entries.push({ task, kind: "deadline" });
    return entries;
  });
  const selectedTasks = eventsForDay(selected).sort((a, b) =>
    (a.kind === "scheduled" ? a.task.scheduledAt ?? "" : a.task.deadlineAt ?? "").localeCompare(
      b.kind === "scheduled" ? b.task.scheduledAt ?? "" : b.task.deadlineAt ?? "",
    ),
  );
  const unscheduled = tasks.filter(task => task.status !== "completed" && !task.scheduledAt && !task.deadlineAt);
  const agendaStart = new Date();
  agendaStart.setHours(0, 0, 0, 0);
  const agendaEnd = new Date(agendaStart);
  agendaEnd.setDate(agendaEnd.getDate() + 30);
  const agendaEntries = tasks
    .filter(task => task.status !== "completed")
    .flatMap(task => [
      ...(task.scheduledAt ? [{ task, kind: "scheduled" as const, at: new Date(task.scheduledAt) }] : []),
      ...(task.deadlineAt ? [{ task, kind: "deadline" as const, at: new Date(task.deadlineAt) }] : []),
    ])
    .filter(entry => entry.at >= agendaStart && entry.at < agendaEnd);
  const agendaGroups = Array.from(agendaEntries.reduce((groups, entry) => {
    const key = dayKey(entry.at);
    const group = groups.get(key) ?? { date: new Date(entry.at.getFullYear(), entry.at.getMonth(), entry.at.getDate()), entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
    return groups;
  }, new Map<string, { date: Date; entries: typeof agendaEntries }>()).values())
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  agendaGroups.forEach(group => group.entries.sort((a, b) => a.at.getTime() - b.at.getTime()));

  const visibleDays = view === "month" ? days : [selected];
  const label = view === "month"
    ? cursor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
    : view === "day"
      ? dateLabel(selected)
      : `Week of ${dateLabel(new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - ((cursor.getDay() + 6) % 7)), { month: "short", day: "numeric" })}`;
  const daysToRender = view === "week"
    ? Array.from({ length: 7 }, (_, i) => { const date = new Date(cursor); date.setDate(date.getDate() - ((date.getDay() + 6) % 7) + i); return date; })
    : visibleDays;

  return (
    <section className="content-page calendar-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">TIME &amp; COMMITMENTS</div>
          <h1>Planner</h1>
          <p>Drag tasks across days to reshape your week; sessions and deadlines stay distinct.</p>
        </div>
        <button className="primary-button" onClick={onCreate}><Plus size={16} />New task</button>
      </div>

      <div className="calendar-toolbar">
        <div className="calendar-nav">
          <button className="icon-button" onClick={() => shiftCursor(-1)} aria-label="Previous period"><ChevronLeft size={17} /></button>
          <button className="today-button" onClick={() => { setCursor(new Date()); setSelected(new Date()); }}>Today</button>
          <button className="icon-button" onClick={() => shiftCursor(1)} aria-label="Next period"><ChevronRight size={17} /></button>
          <strong>{label}</strong>
        </div>
        <div className="calendar-toolbar-right">
          <div className="calendar-legend">
            <span><i className="legend-dot scheduled-dot" />Session</span>
            <span><i className="legend-dot deadline-dot" />Deadline</span>
          </div>
          <div className="segmented-control">
            {(["month", "week", "day"] as const).map(item => (
              <button key={item} className={view === item ? "selected" : ""} onClick={() => setView(item)}>{item}</button>
            ))}
          </div>
        </div>
      </div>

      {view !== "day" ? (
        <div className="planner-split">
          <div className={`calendar-grid ${view === "week" ? "week-view" : ""}`}>
            {["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].map(day => <div key={day} className="weekday-cell">{day}</div>)}
            {daysToRender.map(date => (
              <button
                key={dayKey(date)}
                className={`day-cell ${date.getMonth() !== cursor.getMonth() && view === "month" ? "outside" : ""} ${dayKey(date) === dayKey(selected) ? "selected" : ""} ${dayKey(date) === dayKey(new Date()) ? "today" : ""}`}
                onClick={() => { setSelected(date); if (view === "month" && date.getMonth() !== cursor.getMonth()) setCursor(date); }}
                onDragOver={event => event.preventDefault()}
                onDrop={event => {
                  event.preventDefault();
                  const [taskId, kind] = (event.dataTransfer.getData("text/plain") || "").split("|");
                  const task = tasks.find(item => item.id === taskId);
                  if (task && (kind === "scheduled" || kind === "deadline")) onMoveDate(task, kind, date);
                }}
              >
                <span className="day-number">{date.getDate()}</span>
                {eventsForDay(date).slice(0, view === "month" ? 2 : 6).map(({ task, kind }) => (
                  <span
                    key={`${task.id}:${kind}`}
                    draggable
                    onDragStart={event => event.dataTransfer.setData("text/plain", `${task.id}|${kind}`)}
                    className={`calendar-event ${kind === "deadline" ? "deadline-event" : ""}`}
                    onClick={event => { event.stopPropagation(); onEdit(task); }}
                  >
                    {kind === "scheduled" ? <small>{new Date(task.scheduledAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small> : <small>DUE</small>}
                    {task.title}
                  </span>
                ))}
                {eventsForDay(date).length > (view === "month" ? 2 : 6) && (
                  <span className="more-events">+{eventsForDay(date).length - (view === "month" ? 2 : 6)} more</span>
                )}
              </button>
            ))}
          </div>

          <aside className="planner-inspector">
            <div className="day-agenda inspector-card">
              <div className="day-agenda-header">
                <div className="day-big">{String(selected.getDate()).padStart(2, "0")}</div>
                <div>
                  <strong>{dateLabel(selected, { weekday: "long" })}</strong>
                  <span>{dateLabel(selected, { month: "short", year: "numeric" })}</span>
                </div>
                <button className="icon-button small" onClick={onCreate} title="Schedule on this day" aria-label="Add to day"><Plus size={15} /></button>
              </div>
              {selectedTasks.length ? (
                <div className="inspector-list">
                  {selectedTasks.map(({ task, kind }) => (
                    <button className="day-task-row" key={`${task.id}:${kind}`} onClick={() => onEdit(task)}>
                      <span className={`day-task-marker ${kind}`} />
                      <span className="day-task-name">
                        {task.title}
                        <small>{kind === "scheduled" ? `${new Date(task.scheduledAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${task.durationMins}m` : "Deadline"}</small>
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="agenda-empty">Nothing placed on this day yet.</div>
              )}
            </div>

            {unscheduled.length > 0 && (
              <div className="unscheduled-box">
                <div className="eyebrow">UNSCHEDULED BACKLOG <span>{unscheduled.length}</span></div>
                <p className="unscheduled-hint">Drag onto a day or click to schedule.</p>
                <div className="unscheduled-chips">
                  {unscheduled.slice(0, 8).map(task => (
                    <button
                      key={task.id}
                      draggable
                      onDragStart={event => event.dataTransfer.setData("text/plain", `${task.id}|scheduled`)}
                      onClick={() => onEdit(task)}
                    >
                      <span>{task.title}</span>
                      <Pencil size={12} />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </aside>
        </div>
      ) : (
        <div className="day-agenda">
          <div className="day-agenda-header">
            <div className="day-big">{String(selected.getDate()).padStart(2, "0")}</div>
            <div>
              <strong>{dateLabel(selected, { weekday: "long" })}</strong>
              <span>{dateLabel(selected, { month: "long", year: "numeric" })}</span>
            </div>
            <button className="text-button" onClick={onCreate}><Plus size={15} />Add to day</button>
          </div>
          {selectedTasks.length ? (
            selectedTasks.map(({ task, kind }) => (
              <button className="day-task-row" key={`${task.id}:${kind}`} onClick={() => onEdit(task)}>
                <span className="day-task-time">{kind === "scheduled" ? new Date(task.scheduledAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "DEADLINE"}</span>
                <span className={`day-task-marker ${kind}`} />
                <span className="day-task-name">{task.title}<small>{kind === "scheduled" ? `${task.durationMins} min planned` : "Task deadline"}</small></span>
                <ArrowRight size={15} />
              </button>
            ))
          ) : (
            <div className="agenda-empty">No tasks scheduled for this date.</div>
          )}
        </div>
      )}

      <section className="calendar-agenda">
        <div className="calendar-agenda-heading">
          <div>
            <div className="eyebrow">THE NEXT 30 DAYS</div>
            <h2>Upcoming agenda</h2>
          </div>
          <span className="count-pill">{agendaEntries.length} item{agendaEntries.length === 1 ? "" : "s"}</span>
        </div>
        {agendaGroups.length ? (
          <div className="calendar-agenda-list">
            {agendaGroups.map(group => (
              <div className="calendar-agenda-day" key={dayKey(group.date)}>
                <button className="calendar-agenda-date" onClick={() => { setSelected(group.date); setCursor(group.date); }} aria-label={`Show ${dateLabel(group.date)} in calendar`}>
                  <strong>{dateLabel(group.date, { month: "short", day: "numeric" })}</strong>
                  <span>{dateLabel(group.date, { weekday: "long" })}</span>
                </button>
                <div className="calendar-agenda-events">
                  {group.entries.map(({ task, kind, at }) => (
                    <button className="calendar-agenda-event" key={`${task.id}:${kind}`} onClick={() => onEdit(task)}>
                      <span className="calendar-agenda-time">{kind === "scheduled" ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "DEADLINE"}</span>
                      <span className="calendar-agenda-task">
                        {task.title}
                        <small>{kind === "scheduled" ? `Scheduled work · ${task.durationMins} min` : "Task deadline"}</small>
                      </span>
                      <ChevronRight size={15} />
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="calendar-agenda-empty">No scheduled tasks or deadlines in the next 30 days.</div>
        )}
      </section>
    </section>
  );
}

function AllTasks({ tasks, search, setSearch, filter, setFilter, onCreate, onEdit, onStatus, onPauseTask, onDelete, onStartTask }: {
  tasks: Task[]; search: string; setSearch: (value: string) => void; filter: string;
  setFilter: (value: string) => void; onCreate: () => void; onEdit: (task: Task) => void;
  onStatus: (id: string, status: TaskStatus) => void; onPauseTask: (id: string) => void;
  onDelete: (task: Task) => void;
  onStartTask: (task: Task) => void;
}) {
  const todayStr = dayKey(new Date());
  const counts = {
    all: tasks.length,
    active: tasks.filter(t => t.status !== "completed").length,
    today: tasks.filter(t => (t.scheduledAt && dayKey(new Date(t.scheduledAt)) === todayStr) || (t.deadlineAt && dayKey(new Date(t.deadlineAt)) === todayStr)).length,
    overdue: tasks.filter(isOverdue).length,
    completed: tasks.filter(t => t.status === "completed").length,
  };
  const filtered = tasks.filter(task => {
    const matchesText = `${task.title} ${task.description} ${task.category} ${task.project} ${task.tags.join(" ")}`.toLowerCase().includes(search.toLowerCase());
    const matchesFilter = filter === "all"
      || (filter === "active" && task.status !== "completed")
      || (filter === "completed" && task.status === "completed")
      || (filter === "overdue" && isOverdue(task))
      || (filter === "today" && ((task.scheduledAt && dayKey(new Date(task.scheduledAt)) === todayStr) ||
        (task.deadlineAt && dayKey(new Date(task.deadlineAt)) === todayStr)));
    return matchesText && matchesFilter;
  });
  const activeFiltered = filtered.filter(task => task.status !== "completed");
  const completedFiltered = filtered.filter(task => task.status === "completed");

  return (
    <section className="content-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">COMPLETE ARCHIVE</div>
          <h1>Task library</h1>
          <p>Every active commitment and completed milestone, searchable in one place.</p>
        </div>
        <button className="primary-button" onClick={onCreate}><Plus size={16} />New task</button>
      </div>

      <div className="task-filters">
        <label className="search-field">
          <Search size={16} />
          <input id="task-search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search title, notes, project, category, or tags…" />
          {search && <button type="button" className="icon-button small" onClick={() => setSearch("")} aria-label="Clear search"><X size={14} /></button>}
          <kbd>Ctrl+K</kbd>
        </label>
        <div className="filter-tabs">
          {([
            ["all", "All", counts.all],
            ["active", "Active", counts.active],
            ["today", "Today", counts.today],
            ["overdue", "Overdue", counts.overdue],
            ["completed", "Completed", counts.completed],
          ] as const).map(([key, label, count]) => (
            <button key={key} className={filter === key ? "selected" : ""} onClick={() => setFilter(key)}>
              <span>{label}</span>
              <em>{count}</em>
            </button>
          ))}
        </div>
      </div>

      <div className="all-task-list">
        {filtered.length ? (
          <>
            {filter !== "completed" && (
              <section className="task-list-section">
                <div className="task-list-section-heading"><h2>Active</h2><span className="count-pill">{activeFiltered.length}</span></div>
                {activeFiltered.length ? (
                  <div className="task-list">
                    {activeFiltered.map((task, index) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        index={index}
                        onStatus={onStatus}
                        onPauseTask={onPauseTask}
                        onEdit={onEdit}
                        onDelete={onDelete}
                        onPostpone={item => onStatus(item.id, "postponed")}
                        onStartTask={onStartTask}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="completed-section-empty">No active tasks match this view.</div>
                )}
              </section>
            )}
            {filter !== "active" && (
              <section className="task-list-section">
                <div className="task-list-section-heading"><h2>Completed</h2><span className="count-pill">{completedFiltered.length}</span></div>
                {completedFiltered.length ? (
                  <div className="completed-task-list">
                    {completedFiltered.map(task => (
                      <CompletedTaskRow key={task.id} task={task} onStatus={onStatus} onEdit={onEdit} onDelete={onDelete} />
                    ))}
                  </div>
                ) : (
                  <div className="completed-section-empty">Completed tasks will appear here. Click their circle to move them back to active.</div>
                )}
              </section>
            )}
          </>
        ) : (
          <div className="empty-state compact">
            <div className="empty-mark"><Search size={20} /></div>
            <h3>No matching tasks.</h3>
            <p>Try a different search or filter, or add a new task.</p>
            <button className="outline-button" onClick={onCreate}><Plus size={15} />Add a task</button>
          </div>
        )}
      </div>
    </section>
  );
}

function ProjectsPage({
  projectNames,
  tasks,
  selectedProject,
  onSelectProject,
  onCreateTask,
  onEdit,
  onStatus,
  onPauseTask,
  onDelete,
  onPostpone,
  onStartTask,
}: {
  projectNames: string[];
  tasks: Task[];
  selectedProject: string | null;
  onSelectProject: (name: string | null) => void;
  onCreateTask: (projectName: string) => void;
  onEdit: (task: Task) => void;
  onStatus: (id: string, status: TaskStatus) => void;
  onPauseTask: (id: string) => void;
  onDelete: (task: Task) => void;
  onPostpone: (task: Task) => void;
  onStartTask: (task: Task) => void;
}) {
  const projectTasks = useMemo(
    () => (selectedProject ? tasks.filter(task => task.project.trim() === selectedProject) : []),
    [tasks, selectedProject],
  );
  const activeProjectTasks = projectTasks.filter(task => task.status !== "completed");
  const completedProjectTasks = projectTasks.filter(task => task.status === "completed");

  if (selectedProject) {
    return (
      <section className="content-page projects-page">
        <div className="page-heading">
          <div>
            <button type="button" className="text-button project-back-btn" onClick={() => onSelectProject(null)}>
              <ChevronLeft size={15} />All projects
            </button>
            <h1>{selectedProject}</h1>
            <p>{projectTasks.length ? `${activeProjectTasks.length} active · ${completedProjectTasks.length} completed` : "No tasks in this project yet."}</p>
          </div>
          <button type="button" className="primary-button" onClick={() => onCreateTask(selectedProject)}>
            <Plus size={15} />Add task
          </button>
        </div>

        <div className="task-lists">
          {projectTasks.length ? (
            <>
              <section className="task-list-section">
                <div className="task-list-section-heading"><h2>Active</h2><span className="count-pill">{activeProjectTasks.length}</span></div>
                {activeProjectTasks.length ? (
                  <div className="task-grid">
                    {activeProjectTasks.map((task, index) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        index={index}
                        onStatus={onStatus}
                        onPauseTask={onPauseTask}
                        onEdit={onEdit}
                        onDelete={onDelete}
                        onPostpone={onPostpone}
                        onStartTask={onStartTask}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="completed-section-empty">All tasks in {selectedProject} are completed.</div>
                )}
              </section>

              {completedProjectTasks.length > 0 && (
                <section className="task-list-section">
                  <div className="task-list-section-heading"><h2>Completed</h2><span className="count-pill">{completedProjectTasks.length}</span></div>
                  <div className="completed-task-list">
                    {completedProjectTasks.map(task => (
                      <CompletedTaskRow key={task.id} task={task} onStatus={onStatus} onEdit={onEdit} onDelete={onDelete} />
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : (
            <div className="empty-state compact">
              <div className="empty-mark"><FolderKanban size={20} /></div>
              <h3>No tasks in {selectedProject}.</h3>
              <p>Add a task assigned to this project to track it here.</p>
              <button type="button" className="outline-button" onClick={() => onCreateTask(selectedProject)}>
                <Plus size={15} />Add task
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="content-page projects-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">WORKSPACE PROJECTS</div>
          <h1>Projects</h1>
          <p>Select a project to view and manage its tasks.</p>
        </div>
        <button type="button" className="primary-button" onClick={() => onCreateTask("")}>
          <Plus size={15} />New task
        </button>
      </div>

      {projectNames.length ? (
        <div className="projects-name-grid">
          {projectNames.map(projectName => (
            <button
              key={projectName}
              type="button"
              className="project-name-card"
              onClick={() => onSelectProject(projectName)}
            >
              <span className="project-dot" />
              <strong>{projectName}</strong>
              <ChevronRight size={15} />
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-state compact">
          <div className="empty-mark"><FolderKanban size={20} /></div>
          <h3>No projects yet.</h3>
          <p>Add a project name to any task and it will appear here.</p>
          <button type="button" className="outline-button" onClick={() => onCreateTask("")}>
            <Plus size={15} />Create task with project
          </button>
        </div>
      )}
    </section>
  );
}

function Analysis({ stats, activity, focusSessions, embedded = false }: {
  stats: TaskStats; activity: TaskActivity[]; focusSessions: FocusSession[]; embedded?: boolean;
}) {
  const [period, setPeriod] = useState<AnalysisPeriod>(30);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - period + 1);
  const inPeriod = activity.filter(entry => entry.event === "completed" &&
    Date.parse(entry.occurredAt) >= start.getTime() && Date.parse(entry.occurredAt) <= Date.now());
  const focusInPeriod = focusSessions.filter(session => Date.parse(session.endedAt) >= start.getTime() && Date.parse(session.endedAt) <= Date.now());
  const focusMinutes = Math.round(focusInPeriod.reduce((total, session) => total + session.durationSeconds, 0) / 60);
  const bucketCount = period === 7 ? 7 : Math.ceil(period / 7);
  const completionBuckets = Array.from({ length: bucketCount }, (_, index) => {
    const bucketStart = start.getTime() + index * 7 * 86_400_000;
    const bucketEnd = Math.min(start.getTime() + (index + 1) * 7 * 86_400_000, Date.now() + 1);
    const count = inPeriod.filter(entry => Date.parse(entry.occurredAt) >= bucketStart && Date.parse(entry.occurredAt) < bucketEnd).length;
    return { label: period === 7 ? new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date(bucketStart)) : `Wk ${index + 1}`, count };
  });
  const maxBucket = Math.max(1, ...completionBuckets.map(bucket => bucket.count));
  const weekdayCounts = Array.from({ length: 7 }, (_, day) => ({
    label: new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date(2024, 0, day + 7)),
    count: inPeriod.filter(entry => new Date(entry.occurredAt).getDay() === day).length,
  }));
  const hourlyCounts = Array.from({ length: 24 }, (_, hour) => ({
    hour, count: inPeriod.filter(entry => new Date(entry.occurredAt).getHours() === hour).length,
  }));
  const maxHour = Math.max(1, ...hourlyCounts.map(item => item.count));
  const categoryCounts = Array.from(inPeriod.reduce((counts, entry) => {
    const category = entry.category?.trim() || "Uncategorized";
    counts.set(category, (counts.get(category) ?? 0) + 1);
    return counts;
  }, new Map<string, number>()).entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  const historySpan = inPeriod.length
    ? Math.floor((Date.now() - Math.min(...inPeriod.map(entry => Date.parse(entry.occurredAt)))) / 86_400_000)
    : 0;
  const enoughHistory = inPeriod.length >= 20 && historySpan >= 14 &&
    weekdayCounts.filter(day => day.count > 0).length >= 4;
  const topWeekday = [...weekdayCounts].sort((a, b) => b.count - a.count)[0];
  const createdInPeriod = activity.filter(entry => entry.event === "created" &&
    Date.parse(entry.occurredAt) >= start.getTime() && Date.parse(entry.occurredAt) <= Date.now()).length;
  const peakHour = hourlyCounts.reduce((best, item) => item.count > best.count ? item : best, hourlyCounts[0]);

  return (
    <section className={embedded ? "stats-page embedded-section" : "content-page stats-page"}>
      <div className="page-heading">
        <div>
          <div className="eyebrow">A MOMENT TO REFLECT</div>
          {embedded ? <h2>Statistics &amp; Insights</h2> : <h1>Insights</h1>}
          <p>Patterns derived solely from the task completions and focus sessions you&apos;ve recorded locally.</p>
        </div>
        <div className="period-picker" aria-label="Analysis period">
          {([7, 30, 90] as AnalysisPeriod[]).map(days => (
            <button key={days} className={period === days ? "selected" : ""} onClick={() => setPeriod(days)}>{days} days</button>
          ))}
        </div>
      </div>

      <div className="analysis-section-heading">
        <div><div className="eyebrow">OVERVIEW</div><h2>Productivity summary</h2></div>
        <span>Last {period} days</span>
      </div>

      <div className="stats-grid">
        <StatCard label="COMPLETED · ALL TIME" value={stats.completed} detail="Unique tasks with completion history" icon={CheckCheck} />
        <StatCard label={`COMPLETED · ${period} DAYS`} value={inPeriod.length} detail={`${stats.completedToday} completed today`} icon={Target} />
        <StatCard label="COMPLETION RATE" value={`${stats.completionRate}%`} detail="All-time completed vs. total" icon={TrendingUp} />
        <StatCard label={`CREATED · ${period} DAYS`} value={createdInPeriod} detail="New tasks recorded" icon={ListTodo} />
        <StatCard label="OVERDUE NOW" value={stats.overdue} detail={stats.overdue ? "Active tasks past deadline" : "All deadlines clear"} icon={Clock3} />
        <StatCard label="AVG. TURNAROUND" value={stats.averageCompletionMins === null ? "—" : stats.averageCompletionMins >= 60 ? `${Math.floor(stats.averageCompletionMins / 60)}h ${stats.averageCompletionMins % 60}m` : `${stats.averageCompletionMins}m`} detail={stats.averageCompletionMins === null ? "Needs a timed task run" : "Active task timer runtime"} icon={TrendingUp} />
        <StatCard label={`FOCUS SESSIONS · ${period}D`} value={focusInPeriod.length} detail={`${focusInPeriod.filter(session => session.completed).length} finished`} icon={Clock3} />
        <StatCard label={`FOCUS TIME · ${period}D`} value={focusMinutes >= 60 ? `${Math.floor(focusMinutes / 60)}h ${focusMinutes % 60}m` : `${focusMinutes}m`} detail="Logged in Focus studio" icon={Target} />
      </div>

      <section className="analysis-card trend-card">
        <div className="analysis-card-title">
          <div><h3>Completion trend</h3><p>Task completion events grouped across the selected period.</p></div>
          <span className="count-pill">{inPeriod.length} completions</span>
        </div>
        <div className="trend-chart">
          {completionBuckets.map(bucket => (
            <div className="trend-column" key={bucket.label}>
              <strong>{bucket.count}</strong>
              <div className="trend-bar-track">
                <span style={{ height: `${Math.max(bucket.count ? 8 : 0, bucket.count / maxBucket * 100)}%` }} />
              </div>
              <small>{bucket.label}</small>
            </div>
          ))}
        </div>
      </section>

      <div className="analysis-section-heading advanced-heading">
        <div><div className="eyebrow">DEEPER PATTERNS</div><h2>Rhythm &amp; distribution</h2></div>
        <span>Based on recorded task events</span>
      </div>

      <div className="analysis-grid">
        <section className="analysis-card">
          <div className="analysis-card-title"><div><h3>Completion times</h3><p>Local hour when tasks were marked complete.</p></div><Activity size={17} /></div>
          <div className="hour-chart" role="img" aria-label="Task completions by hour of day">
            {hourlyCounts.map(item => (
              <div className="hour-column" key={item.hour} title={`${String(item.hour).padStart(2, "0")}:00 — ${item.count} completed`}>
                <span style={{ height: `${item.count ? Math.max(8, item.count / maxHour * 100) : 0}%` }} />
                <small>{item.hour % 6 === 0 ? String(item.hour).padStart(2, "0") : ""}</small>
              </div>
            ))}
          </div>
          <p className="chart-caption">
            {inPeriod.length ? `Peak completion hour: ${String(peakHour.hour).padStart(2, "0")}:00` : "Completions will appear here as you use TEMPO."} · Measures completion timestamps, not screen time.
          </p>
        </section>

        <section className="analysis-card">
          <div className="analysis-card-title"><div><h3>Task categories</h3><p>Category breakdown across completed tasks.</p></div><ListTodo size={17} /></div>
          {categoryCounts.length ? (
            <div className="category-chart">
              {categoryCounts.map(item => (
                <div className="category-row" key={item.category}>
                  <span title={item.category}>{item.category}</span>
                  <div className="category-track"><i style={{ width: `${item.count / categoryCounts[0].count * 100}%` }} /></div>
                  <b>{item.count}</b>
                </div>
              ))}
            </div>
          ) : (
            <div className="analysis-empty">Add categories to tasks to see completion patterns here.</div>
          )}
          <p className="chart-caption">Category labels reflect each task&apos;s current category.</p>
        </section>

        <section className="analysis-card weekday-card">
          <div className="analysis-card-title">
            <div><h3>Completions by weekday</h3><p>{enoughHistory ? `Most completions: ${topWeekday.label}` : "Early signal · more history needed for a reliable pattern."}</p></div>
            <CalendarDays size={17} />
          </div>
          <div className="weekday-chart">
            {weekdayCounts.map(day => (
              <div key={day.label} className={enoughHistory && topWeekday.label === day.label ? "is-peak" : ""}>
                <span>{day.label}</span>
                <b>{day.count}</b>
              </div>
            ))}
          </div>
          <p className="chart-caption">
            {enoughHistory ? `${inPeriod.length} completions across ${historySpan} days. Counts are descriptive, not a forecast.` : "A weekday trend highlights after 20 completions across 14 days and four weekdays."}
          </p>
        </section>

        <section className="analysis-card data-note-card">
          <div className="analysis-card-title"><div><h3>Privacy &amp; data</h3><p>What TEMPO measures—and what it doesn&apos;t.</p></div><Shield size={17} /></div>
          <p>TEMPO uses task creation and completion timestamps stored in your local SQLite database. Completion-hour charts reflect when you mark a task done, never keystrokes, screenshots, or activity in other apps.</p>
          <p>Historical planned-time comparisons are not shown because schedule edits are not snapshotted at completion.</p>
        </section>
      </div>

      <section className="proposal-card">
        <div>
          <div className="eyebrow">COMING LATER</div>
          <h3>Weekly Schedule Proposal</h3>
          <p>Personalized weekly scheduling based on your recorded task patterns is in development.</p>
        </div>
        <span>Under Development</span>
      </section>
    </section>
  );
}

function StatCard({ label, value, detail, icon: Icon }: { label: string; value: number | string; detail: string; icon: typeof Target }) {
  return (
    <div className="stat-card">
      <div className="stat-card-top"><span>{label}</span><Icon size={15} /></div>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}

function FocusPage({ duration, tasks, taskId, running, paused, seconds, targetSeconds, sessions, onDurationChange, onTaskChange, onStart, onPause, onResume, onStop }: {
  duration: number;
  tasks: Task[];
  taskId: string | null;
  running: boolean;
  paused: boolean;
  seconds: number;
  targetSeconds: number;
  sessions: FocusSession[];
  onDurationChange: (duration: number) => void;
  onTaskChange: (taskId: string | null) => void;
  onStart: (duration: number) => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const [durationDraft, setDurationDraft] = useState(String(duration));
  useEffect(() => setDurationDraft(String(duration)), [duration]);
  const selectedDuration = Number(durationDraft);
  const validDuration = Number.isInteger(selectedDuration) && selectedDuration >= 1 && selectedDuration <= 180;
  const shownSeconds = running ? seconds : duration * 60;
  const timerLabel = formatClock(shownSeconds);
  const progress = running && targetSeconds > 0 ? Math.min(100, Math.max(0, (targetSeconds - seconds) / targetSeconds * 100)) : 0;
  const ringRadius = 112;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference - (progress / 100) * ringCircumference;
  const saveDuration = () => {
    if (validDuration && selectedDuration !== duration) onDurationChange(selectedDuration);
    else setDurationDraft(String(duration));
  };
  const linkedTask = tasks.find(item => item.id === taskId);
  const recentSessions = sessions.slice(0, 6);
  const totalFocusMins = Math.round(sessions.reduce((sum, s) => sum + s.durationSeconds, 0) / 60);

  return (
    <section className="content-page focus-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">DEEP WORK CHRONOGRAPH</div>
          <h1>Focus</h1>
          <p>Set an intentional block up to 3 hours and stay with one thing at a time.</p>
        </div>
      </div>

      <div className="focus-layout">
        <section className={`focus-session-card${running ? " is-running" : ""}`}>
          <div className="focus-card-top">
            <span className={`focus-pulse${running && !paused ? " active" : ""}`} />
            <span>{running ? (paused ? "SESSION PAUSED" : "SESSION IN PROGRESS") : "READY WHEN YOU ARE"}</span>
          </div>

          <div className="focus-dial">
            <svg width="260" height="260" viewBox="0 0 260 260" className="focus-dial-svg" aria-hidden="true">
              <circle cx="130" cy="130" r={ringRadius} strokeWidth="6" className="focus-dial-track" />
              <circle
                cx="130"
                cy="130"
                r={ringRadius}
                strokeWidth="6"
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringOffset}
                className="focus-dial-fill"
              />
            </svg>
            <div className="focus-dial-center">
              <div className={`focus-clock${running ? " is-running" : ""}`} aria-live="polite">{timerLabel}</div>
              <p className="focus-session-caption">
                {linkedTask ? linkedTask.title : running ? "Stay with one thing." : "Unlinked deep work"}
              </p>
            </div>
          </div>

          <div className="focus-presets" role="group" aria-label="Preset session lengths">
            {[15, 25, 45, 60, 90].map(preset => (
              <button
                key={preset}
                type="button"
                disabled={running}
                className={duration === preset ? "selected" : ""}
                onClick={() => onDurationChange(preset)}
              >
                {preset}m
              </button>
            ))}
          </div>

          <div className="focus-controls">
            <label className="form-field">
              <span>Custom length <small>1–180 MIN</small></span>
              <input
                type="number"
                min={1}
                max={180}
                step={1}
                value={durationDraft}
                disabled={running}
                onChange={event => setDurationDraft(event.target.value)}
                onBlur={saveDuration}
                onKeyDown={event => {
                  if (event.key === "Enter") { event.preventDefault(); saveDuration(); event.currentTarget.blur(); }
                  if (event.key === "Escape") { setDurationDraft(String(duration)); event.currentTarget.blur(); }
                }}
                aria-label="Focus session length in minutes"
              />
            </label>
            <label className="form-field">
              <span>Linked task <small>OPTIONAL</small></span>
              <GlassSelect
                value={taskId ?? ""}
                disabled={running}
                ariaLabel="Linked task"
                options={[
                  { value: "", label: "No task linked" },
                  ...tasks.map(task => ({ value: task.id, label: task.title })),
                ]}
                onChange={value => onTaskChange(value || null)}
              />
            </label>
          </div>

          {running ? (
            <div className="focus-running-actions">
              {paused ? (
                <button className="primary-button focus-session-action" onClick={onResume}><Play size={15} fill="currentColor" />Resume</button>
              ) : (
                <button className="secondary-button focus-session-action" onClick={onPause}><Pause size={15} />Pause</button>
              )}
              <button className="secondary-button focus-session-action" onClick={onStop}><Square size={14} />End session</button>
            </div>
          ) : (
            <button className="primary-button focus-session-action" disabled={!validDuration} onClick={() => onStart(selectedDuration)}>
              <Play size={15} fill="currentColor" />Start focus session
            </button>
          )}
        </section>

        <aside className="focus-side-panel">
          <div className="focus-side-heading">
            <div>
              <div className="eyebrow">YOUR PRACTICE</div>
              <h2>Session log</h2>
            </div>
            <span className="count-pill">{totalFocusMins}m total</span>
          </div>
          {recentSessions.length ? (
            <div className="focus-history-list">
              {recentSessions.map(session => {
                const task = tasks.find(item => item.id === session.taskId);
                const totalMinutes = Math.round(session.durationSeconds / 60);
                return (
                  <div className="focus-history-item" key={session.id}>
                    <span className={`focus-history-status${session.completed ? " complete" : ""}`}><Check size={12} /></span>
                    <span className="focus-history-title">
                      {task?.title ?? "Focus session"}
                      <small>{new Date(session.endedAt).toLocaleDateString()} · {session.completed ? "Completed" : "Ended early"}</small>
                    </span>
                    <strong>{totalMinutes}m</strong>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="focus-history-empty">Your recorded focus sessions will appear here after your first block.</div>
          )}
        </aside>
      </div>
    </section>
  );
}

function SettingsPage({ settings, onChange, onDataAction, embedded = false }: {
  settings: AppSettings; onChange: (patch: Partial<AppSettings>) => void;
  onDataAction: (action: "export" | "import" | "backup" | "restore" | "clear") => void;
  embedded?: boolean;
}) {
  const palettes = settings.appearanceMode === "light"
    ? [
      { id: "neutral", label: "Neutral" },
      { id: "forest", label: "Forest" },
      { id: "ocean", label: "Ocean" },
      { id: "lavender", label: "Lavender" },
      { id: "sand", label: "Sand" },
    ]
    : [
      { id: "midnight", label: "Midnight" },
      { id: "forest-night", label: "Forest Night" },
      { id: "ocean-depth", label: "Ocean Depth" },
      { id: "violet-night", label: "Violet Night" },
      { id: "ember", label: "Ember" },
    ];

  return (
    <section className={embedded ? "settings-page embedded-section" : "content-page settings-page"}>
      <div className="page-heading">
        <div>
          <div className="eyebrow">PREFERENCES</div>
          {embedded ? <h2>Studio Settings</h2> : <h1>Settings</h1>}
          <p>Tailor TEMPO&apos;s atmosphere, rhythm, and reminders on this device.</p>
        </div>
      </div>

      <div className="settings-layout">
        <div className="settings-section">
          <div className="settings-section-title">
            <div className="settings-icon"><Palette size={17} /></div>
            <div><h2>Appearance</h2><p>Choose a light or dark studio palette for the workspace.</p></div>
          </div>
          <div className="appearance-mode">
            {(["light", "dark"] as const).map(mode => (
              <button
                key={mode}
                className={settings.appearanceMode === mode ? "selected" : ""}
                onClick={() => onChange({ appearanceMode: mode, appearancePalette: mode === "light" ? "neutral" : "midnight" })}
              >
                {mode === "light" ? "Light studio" : "Dark studio"}
              </button>
            ))}
          </div>
          <div className="palette-grid">
            {palettes.map(palette => (
              <button
                key={palette.id}
                className={`palette-option ${settings.appearancePalette === palette.id ? "selected" : ""}`}
                onClick={() => onChange({ appearancePalette: palette.id as AppSettings["appearancePalette"] })}
              >
                <span className={`palette-swatch ${palette.id}`} aria-hidden="true">
                  <i className="swatch-rail" />
                  <i className="swatch-canvas">
                    <b className="swatch-pill" />
                    <b className="swatch-line" />
                  </i>
                </span>
                <strong>{palette.label}</strong>
              </button>
            ))}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">
            <div className="settings-icon"><Settings2 size={17} /></div>
            <div><h2>General</h2><p>How TEMPO behaves on Windows.</p></div>
          </div>
          <SettingRow title="Launch when I sign in" description="Open TEMPO automatically when Windows starts.">
            <Toggle checked={settings.launchOnStartup} onChange={value => onChange({ launchOnStartup: value })} />
          </SettingRow>
          <SettingRow title="Start minimized" description="Keep the main window tucked in the tray when launched.">
            <Toggle checked={settings.startMinimized} onChange={value => onChange({ startMinimized: value })} />
          </SettingRow>
          <SettingRow title="Close to system tray" description="Closing the window keeps background reminders active.">
            <Toggle checked={settings.minimizeToTray} onChange={value => onChange({ minimizeToTray: value })} />
          </SettingRow>
          <SettingRow title="Interface scale" description="Adjust typography and controls across TEMPO.">
            <div className="scale-control">
              <input
                type="range"
                min="0.9"
                max="1.3"
                step="0.05"
                value={settings.interfaceScale}
                aria-label="Interface size"
                onChange={event => onChange({ interfaceScale: Number(event.target.value) })}
              />
              <output>{Math.round(settings.interfaceScale * 100)}%</output>
            </div>
          </SettingRow>
          <SettingRow title="Automatic prioritization" description="Order active tasks by deadline, schedule, and priority.">
            <Toggle checked={settings.automaticPrioritization} onChange={value => onChange({ automaticPrioritization: value })} />
          </SettingRow>
          <SettingRow title="Default task priority" description="Applied to quick-captured tasks.">
            <GlassSelect
              value={settings.defaultPriority}
              ariaLabel="Default task priority"
              options={priorityOrder.map(priority => ({
                value: priority,
                label: priority.charAt(0).toUpperCase() + priority.slice(1),
              }))}
              onChange={value => onChange({ defaultPriority: value as Priority })}
            />
          </SettingRow>
          <SettingRow title="Default task duration" description="Starting estimate for quick-captured tasks.">
            <GlassSelect
              value={String(settings.defaultDurationMins)}
              ariaLabel="Default task duration"
              options={[15, 30, 45, 60, 90, 120].map(value => ({
                value: String(value),
                label: `${value} minutes`,
              }))}
              onChange={value => onChange({ defaultDurationMins: Number(value) })}
            />
          </SettingRow>
          <SettingRow title="Focus timer duration" description="Default session length from 1 to 180 minutes.">
            <FocusDurationInput value={settings.focusDurationMins} onChange={value => onChange({ focusDurationMins: value })} />
          </SettingRow>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">
            <div className="settings-icon"><Bell size={17} /></div>
            <div><h2>Reminders</h2><p>Gentle nudges, never noise.</p></div>
          </div>
          <SettingRow title="Hourly focus reminder" description="A gentle prompt with your current highest-priority task.">
            <Toggle checked={settings.hourlyReminders} onChange={value => onChange({ hourlyReminders: value })} />
          </SettingRow>
          <SettingRow title="Reminder frequency" description="How often the focus reminder appears.">
            <GlassSelect
              value={String(settings.reminderFrequencyMins)}
              ariaLabel="Reminder frequency"
              options={[30, 60, 90, 120].map(value => ({
                value: String(value),
                label: value === 60 ? "Every hour" : `Every ${value} minutes`,
              }))}
              onChange={value => onChange({ reminderFrequencyMins: Number(value) })}
            />
          </SettingRow>
          <SettingRow title="Active reminder hours" description="Hourly nudges are only shown during this window.">
            <div className="hour-range">
              <GlassSelect
                className="compact"
                value={String(settings.reminderStartHour)}
                ariaLabel="Active reminder start hour"
                options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }))}
                onChange={value => onChange({ reminderStartHour: Number(value) })}
              />
              <span>to</span>
              <GlassSelect
                className="compact"
                value={String(settings.reminderEndHour)}
                ariaLabel="Active reminder end hour"
                options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }))}
                onChange={value => onChange({ reminderEndHour: Number(value) })}
              />
            </div>
          </SettingRow>
          <SettingRow title="Upcoming deadline reminders" description="Prioritized alerts as a due time approaches.">
            <Toggle checked={settings.deadlineReminders} onChange={value => onChange({ deadlineReminders: value })} />
          </SettingRow>
          <SettingRow title="Scheduled task reminders" description="A heads-up before a planned work session.">
            <Toggle checked={settings.scheduledReminders} onChange={value => onChange({ scheduledReminders: value })} />
          </SettingRow>
          <SettingRow title="Overdue reminders" description="A daily nudge if an unfinished task passes its deadline.">
            <Toggle checked={settings.overdueReminders} onChange={value => onChange({ overdueReminders: value })} />
          </SettingRow>
          <SettingRow title="Daily planning reminder" description="A brief overview when you start your day.">
            <Toggle checked={settings.dailyPlanning} onChange={value => onChange({ dailyPlanning: value })} />
          </SettingRow>
          <SettingRow title="End-of-day summary" description="A quiet look at what&apos;s done and what&apos;s next.">
            <Toggle checked={settings.endOfDaySummary} onChange={value => onChange({ endOfDaySummary: value })} />
          </SettingRow>
          <SettingRow title="End-of-day summary time" description="When TEMPO sends your daily wrap-up.">
            <GlassSelect
              className="compact"
              value={String(settings.endOfDayHour)}
              ariaLabel="End-of-day summary time"
              options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }))}
              onChange={value => onChange({ endOfDayHour: Number(value) })}
            />
          </SettingRow>
          <SettingRow title="Quiet hours" description="Suppress scheduled notifications during these hours.">
            <div className="hour-range">
              <GlassSelect
                className="compact"
                value={String(settings.quietStartHour)}
                ariaLabel="Quiet hours start"
                options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }))}
                onChange={value => onChange({ quietStartHour: Number(value) })}
              />
              <span>to</span>
              <GlassSelect
                className="compact"
                value={String(settings.quietEndHour)}
                ariaLabel="Quiet hours end"
                options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }))}
                onChange={value => onChange({ quietEndHour: Number(value) })}
              />
            </div>
          </SettingRow>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">
            <div className="settings-icon"><ListTodo size={17} /></div>
            <div><h2>Local data</h2><p>Export, import, or safeguard your local SQLite database.</p></div>
          </div>
          <div className="data-actions">
            <button onClick={() => onDataAction("export")}>Export tasks <ArrowDown size={14} /></button>
            <button onClick={() => onDataAction("import")}>Import tasks <ArrowUp size={14} /></button>
            <button onClick={() => onDataAction("backup")}>Create backup <CheckCheck size={14} /></button>
            <button onClick={() => onDataAction("restore")}>Restore backup <ArrowRight size={14} /></button>
            <button className="danger-outline" onClick={() => onDataAction("clear")}>Clear task data <Trash2 size={14} /></button>
          </div>
        </div>

        <div className="settings-footer">
          <span>Tasks stay in your Windows app data; an online account is optional.</span>
          <span className="shortcut-hint"><Command size={13} /> Ctrl+N new · Ctrl+K search · Esc close</span>
        </div>
      </div>
    </section>
  );
}

function ProfilePage({
  tab,
  onTabChange,
  settings,
  stats,
  activity,
  focusSessions,
  onChange,
  onDataAction,
  onUpdateProfileName,
  onUpdateAvatar,
  user,
  pendingEmail,
  authConfigured,
  authBusy,
  authError,
  onGoogleSignIn,
  onPasswordSignIn,
  onSignOut,
  onOpenPrivacy,
}: {
  tab: ProfileTab;
  onTabChange: (tab: ProfileTab) => void;
  settings: AppSettings;
  stats: TaskStats;
  activity: TaskActivity[];
  focusSessions: FocusSession[];
  onChange: (patch: Partial<AppSettings>) => void;
  onDataAction: (action: "export" | "import" | "backup" | "restore" | "clear") => void;
  onUpdateProfileName: (name: string) => Promise<boolean>;
  onUpdateAvatar: (file: File | null) => Promise<void>;
  user: User | null;
  pendingEmail: string | null;
  authConfigured: boolean;
  authBusy: boolean;
  authError: string;
  onGoogleSignIn: () => void;
  onPasswordSignIn: (identifier: string, password: string) => Promise<void>;
  onSignOut: () => void;
  onOpenPrivacy: () => void;
}) {
  const [name, setName] = useState(settings.profileName);
  const [nameBusy, setNameBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [loginIdentifier, setLoginIdentifier] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [showLoginPw, setShowLoginPw] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setName(settings.profileName), [settings.profileName]);
  const storedCreds = getStoredUserCredentials(user);
  const activeAvatar =
    settings.profileAvatar ||
    (typeof user?.user_metadata?.avatar_url === "string" ? user.user_metadata.avatar_url : "");

  const handleAvatarChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setAvatarBusy(true);
    try {
      await onUpdateAvatar(file);
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleSaveUsername = async (event: React.FormEvent) => {
    event.preventDefault();
    setNameBusy(true);
    try {
      await onUpdateProfileName(name);
    } finally {
      setNameBusy(false);
    }
  };

  const handlePasswordLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoginError("");
    setLoginBusy(true);
    try {
      await onPasswordSignIn(loginIdentifier, loginPassword);
      setLoginIdentifier("");
      setLoginPassword("");
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "Could not sign in.");
      setLoginPassword("");
    } finally {
      setLoginBusy(false);
    }
  };

  return (
    <section className="content-page profile-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">IDENTITY, INSIGHTS &amp; STUDIO</div>
          <h1>Profile</h1>
          <p>Manage your username, avatar, sign-in account, statistics, and preferences.</p>
        </div>
        <div className="profile-tabs" role="tablist" aria-label="Profile sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "account"}
            className={tab === "account" ? "selected" : ""}
            onClick={() => onTabChange("account")}
          >
            <UserRound size={14} />Account
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "statistics"}
            className={tab === "statistics" ? "selected" : ""}
            onClick={() => onTabChange("statistics")}
          >
            <TrendingUp size={14} />Statistics
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "settings"}
            className={tab === "settings" ? "selected" : ""}
            onClick={() => onTabChange("settings")}
          >
            <Settings2 size={14} />Settings
          </button>
        </div>
      </div>

      {tab === "statistics" ? (
        <Analysis stats={stats} activity={activity} focusSessions={focusSessions} embedded />
      ) : tab === "settings" ? (
        <SettingsPage settings={settings} onChange={onChange} onDataAction={onDataAction} embedded />
      ) : (
        <>
          <div className="profile-cards-grid">
            <section className="profile-card">
              <div className="profile-identity">
                <button
                  type="button"
                  className="profile-avatar profile-avatar-picker"
                  onClick={() => avatarInputRef.current?.click()}
                  disabled={avatarBusy}
                  title="Choose profile picture"
                >
                  {activeAvatar ? (
                    <img src={activeAvatar} alt={settings.profileName || "Profile picture"} />
                  ) : (
                    settings.profileName.trim().charAt(0).toUpperCase() || "T"
                  )}
                  <span className="profile-avatar-overlay"><Camera size={14} /></span>
                </button>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={event => void handleAvatarChange(event)}
                />
                <div>
                  <span className="eyebrow">{user ? "LINKED USERNAME" : "STARTING USERNAME"}</span>
                  <h2>{settings.profileName.trim() || "Pick a username"}</h2>
                  <p>
                    {user
                      ? "Linked to your account & checked unique in PostgreSQL."
                      : "Links automatically when you connect your account."}
                  </p>
                </div>
                <span className={`local-badge${activeAvatar ? " connected-badge" : ""}`}>
                  <span className="status-dot" />{user ? "Synced" : "Local"}
                </span>
              </div>

              <div className="profile-avatar-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={avatarBusy}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  <Camera size={14} />{avatarBusy ? "Uploading..." : activeAvatar ? "Change photo" : "Choose photo"}
                </button>
                {activeAvatar && (
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={avatarBusy}
                    onClick={() => void onUpdateAvatar(null)}
                  >
                    Remove photo
                  </button>
                )}
              </div>

              <form className="profile-form" onSubmit={event => void handleSaveUsername(event)}>
                <label className="form-field">
                  <span>Username</span>
                  <input maxLength={32} value={name} onChange={event => setName(event.target.value)} placeholder="e.g. ezra.tempo" />
                </label>
                <button className="primary-button" disabled={nameBusy || name.trim() === settings.profileName}>
                  {nameBusy ? "Checking..." : name.trim() === settings.profileName ? "Saved" : "Save username"}
                </button>
              </form>
            </section>

            <section className="profile-card profile-account-card">
              <div className="profile-identity">
                <div className="profile-avatar">
                  {activeAvatar && user ? (
                    <img src={activeAvatar} alt={user.email || "Account avatar"} />
                  ) : (
                    (user?.email || pendingEmail || "G").charAt(0).toUpperCase()
                  )}
                </div>
                <div>
                  <span className="eyebrow">{user ? "VERIFIED ACCOUNT" : pendingEmail ? "VERIFICATION PENDING" : "SIGN IN"}</span>
                  <h2>{storedCreds?.username ? `@${storedCreds.username}` : user?.user_metadata?.full_name || user?.email || pendingEmail || "Connect Account"}</h2>
                  <p>
                    {user
                      ? "Sign in anytime with Google, Email, or Username."
                      : pendingEmail
                        ? "Complete 6-digit email code & credentials to finish signing in."
                        : "Use Google (with 6-digit email OTP) or your Username / Email."}
                  </p>
                </div>
                <span className={`local-badge${user ? " connected-badge" : ""}`}>
                  <span className="status-dot" />{user ? "Verified" : pendingEmail ? "Pending" : "Signed out"}
                </span>
              </div>

              {(loginError || authError) && (
                <div className="profile-auth-error" role="alert">{loginError || authError}</div>
              )}

              {user ? (
                <div className="profile-auth-controls">
                  <div className="profile-readonly">
                    <span>Signed in as</span>
                    <strong>{user.email || "Unavailable"}</strong>
                    <small>
                      {storedCreds?.username ? `@${storedCreds.username} · ` : ""}Created {new Date(user.created_at).toLocaleDateString()}
                    </small>
                  </div>
                  <button className="profile-auth-button" disabled={authBusy} onClick={onSignOut}>
                    {authBusy ? "Please wait..." : "Sign out"}
                  </button>
                </div>
              ) : (
                <div className="profile-signin-stack">
                  <form className="profile-password-login" onSubmit={event => void handlePasswordLogin(event)}>
                    <div className="profile-login-inputs">
                      <label className="form-field">
                        <span>Email or username</span>
                        <input
                          type="text"
                          value={loginIdentifier}
                          onChange={event => setLoginIdentifier(event.target.value)}
                          placeholder="email@gmail.com or username"
                          required
                        />
                      </label>
                      <label className="form-field">
                        <span>Password</span>
                        <div className="password-input-wrap">
                          <input
                            type={showLoginPw ? "text" : "password"}
                            value={loginPassword}
                            onChange={event => setLoginPassword(event.target.value)}
                            placeholder="Your password"
                            required
                          />
                          <button
                            type="button"
                            className="password-toggle-btn"
                            aria-label={showLoginPw ? "Hide password" : "Show password"}
                            onClick={() => setShowLoginPw(v => !v)}
                          >
                            {showLoginPw ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>
                      </label>
                    </div>
                    <button type="submit" className="secondary-button profile-pw-submit" disabled={loginBusy || authBusy}>
                      {loginBusy ? "Signing in..." : "Sign in with Email / Username"}
                    </button>
                  </form>

                  <div className="profile-auth-divider"><span>OR</span></div>

                  {!authConfigured ? (
                    <p className="profile-auth-help">
                      {isDesktopRuntime
                        ? <>Add <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> to <code>.env.local</code>, then restart.</>
                        : <>Add <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> in Vercel Environment Variables and add <code>{authRedirectUri}</code> to Supabase Redirect URLs.</>}
                    </p>
                  ) : (
                    <button className="primary-button profile-google-button" disabled={authBusy || loginBusy} onClick={onGoogleSignIn}>
                      {authBusy ? "Opening Google..." : "Continue with Google"}
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>

          <div className="profile-summary">
            <div className="analysis-section-heading"><div><div className="eyebrow">YOUR ACTIVITY</div><h2>Workspace summary</h2></div></div>
            <div className="stats-grid">
              <StatCard label="TASKS CREATED" value={stats.total} detail="Stored in this workspace" icon={ListTodo} />
              <StatCard label="TASKS COMPLETED" value={stats.completed} detail="Recorded in task history" icon={CheckCheck} />
              <StatCard label="ACTIVE TASKS" value={stats.active} detail="Ready or in progress" icon={Target} />
            </div>
          </div>

          <div className="profile-privacy">
            <Shield size={18} />
            <div>
              <strong>Private by design</strong>
              <p>Usernames and account details are stored in PostgreSQL; your local tasks remain on this device.</p>
              <a
                href={isDesktopRuntime ? "#privacy" : "/privacy"}
                className="profile-privacy-link"
                onClick={event => {
                  event.preventDefault();
                  onOpenPrivacy();
                }}
              >
                Privacy Policy
              </a>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function SettingRow({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return <div className="setting-row"><div><strong>{title}</strong><span>{description}</span></div>{children}</div>;
}

function FocusDurationInput({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const save = () => {
    const minutes = Number(draft);
    if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 180) {
      if (minutes !== value) onChange(minutes);
    } else setDraft(String(value));
  };
  return (
    <div className="focus-duration-control">
      <input
        className="focus-duration-input"
        type="number"
        min={1}
        max={180}
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); save(); event.currentTarget.blur(); }
          if (event.key === "Escape") { setDraft(String(value)); event.currentTarget.blur(); }
        }}
        aria-label="Focus timer duration in minutes"
      />
      <span>minutes</span>
    </div>
  );
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return <button role="switch" aria-checked={checked} className={`toggle ${checked ? "on" : ""}`} onClick={() => onChange(!checked)}><span /></button>;
}

function ConfirmModal({
  title,
  message,
  confirmLabel,
  danger = false,
  interfaceScale,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  interfaceScale: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return createPortal(
    <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="task-modal confirm-modal" style={{ zoom: interfaceScale }} role="alertdialog" aria-modal="true" aria-labelledby="confirm-modal-title">
        <div className="modal-head">
          <div>
            <div className="eyebrow">CONFIRM ACTION</div>
            <h2 id="confirm-modal-title">{title}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onCancel} aria-label="Close dialog"><X size={18} /></button>
        </div>
        <p className="confirm-modal-message">{message}</p>
        <div className="modal-footer">
          <span />
          <div>
            <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
            <button
              type="button"
              className={danger ? "primary-button danger-confirm" : "primary-button"}
              onClick={onConfirm}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function TaskModal({ task, allTasks, defaultPriority, defaultDuration, defaultScheduledAt, defaultProject = "", interfaceScale, onClose, onSave, busy }: {
  task?: Task; allTasks: Task[]; defaultPriority: Priority; defaultDuration: number; defaultScheduledAt: string | null; defaultProject?: string; interfaceScale: number; onClose: () => void;
  onSave: (input: TaskInput) => void; busy: boolean;
}) {
  const [title, setTitle] = useState(task?.title ?? "");
  const [description, setDescription] = useState(task?.description ?? "");
  const [priority, setPriority] = useState<Priority>(task?.priority ?? defaultPriority);
  const [deadline, setDeadline] = useState(toLocalInput(task?.deadlineAt));
  const [scheduled, setScheduled] = useState(toLocalInput(task?.scheduledAt ?? defaultScheduledAt));
  const [duration, setDuration] = useState(task?.durationMins ?? defaultDuration);
  const [category, setCategory] = useState(task?.category ?? "");
  const [reminder, setReminder] = useState(toLocalInput(task?.reminderAt));
  const [project, setProject] = useState(task?.project ?? defaultProject);
  const [tags, setTags] = useState(task?.tags.join(", ") ?? "");
  const [recurrence, setRecurrence] = useState<Recurrence>(task?.recurrence ?? "none");
  const [recurrenceDays, setRecurrenceDays] = useState(task?.recurrenceIntervalDays ?? 7);
  const [subtasks, setSubtasks] = useState<SubtaskInput[]>(task?.subtasks.map(item => ({ id: item.id, title: item.title, completed: item.completed })) ?? []);
  const [dependencies, setDependencies] = useState(task?.dependencies ?? []);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => titleInputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    onSave({
      title, description, priority, deadlineAt: fromLocalInput(deadline), scheduledAt: fromLocalInput(scheduled),
      durationMins: duration, category, project: project.trim(), tags: tags.split(",").map(tag => tag.trim()).filter(Boolean),
      recurrence, recurrenceIntervalDays: recurrence === "custom" ? recurrenceDays : 1,
      subtasks: subtasks.filter(item => item.title.trim()),
      dependencies,
      reminderAt: fromLocalInput(reminder),
    });
  };

  return createPortal(
    <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="task-modal" style={{ zoom: interfaceScale }} onSubmit={submit}>
        <div className="modal-head">
          <div>
            <div className="eyebrow">{task ? "REFINE COMMITMENT" : "NEW COMMITMENT"}</div>
            <h2>{task ? "Edit task" : "Create a task"}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close dialog"><X size={18} /></button>
        </div>

        <div className="form-field full">
          <label htmlFor="task-modal-title"><span>Task title <b>*</b></span></label>
          <input
            ref={titleInputRef}
            id="task-modal-title"
            maxLength={200}
            required
            value={title}
            onChange={event => setTitle(event.target.value)}
            placeholder="What needs your attention?"
          />
        </div>

        <div className="form-field full">
          <label htmlFor="task-modal-notes"><span>Notes <small>OPTIONAL</small></span></label>
          <textarea
            id="task-modal-notes"
            rows={3}
            maxLength={5000}
            value={description}
            onChange={event => setDescription(event.target.value)}
            placeholder="Add context, links, or next steps…"
          />
        </div>

        <div className="modal-section-label">Timing &amp; Priority</div>
        <div className="form-field full">
          <span>Priority</span>
          <div className="priority-selector" role="radiogroup" aria-label="Priority">
            {priorityOrder.map(item => (
              <button
                key={item}
                type="button"
                role="radio"
                aria-checked={priority === item}
                className={`priority-option ${item}${priority === item ? " selected" : ""}`}
                onClick={() => setPriority(item)}
              >
                <span className={`priority-dot ${item}`} />
                <span>{item}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="form-grid">
          <div className="form-field">
            <span>Estimated time</span>
            <GlassSelect
              value={String(duration)}
              ariaLabel="Estimated time"
              options={[15, 30, 45, 60, 90, 120, 180, 240].map(item => ({
                value: String(item),
                label: item < 60 ? `${item} minutes` : `${item / 60} ${item === 60 ? "hour" : "hours"}`,
              }))}
              onChange={value => setDuration(Number(value))}
            />
          </div>
          <div className="form-field">
            <span>Custom reminder <small>OPTIONAL</small></span>
            <GlassDateTimePicker value={reminder} onChange={setReminder} placeholder="Set reminder time" ariaLabel="Custom reminder" />
          </div>
          <div className="form-field">
            <span>Work session <small>OPTIONAL</small></span>
            <GlassDateTimePicker value={scheduled} onChange={setScheduled} placeholder="Schedule session" ariaLabel="Work session" />
          </div>
          <div className="form-field">
            <span>Deadline <small>OPTIONAL</small></span>
            <GlassDateTimePicker value={deadline} onChange={setDeadline} placeholder="Set deadline" ariaLabel="Deadline" />
          </div>
        </div>

        <div className="modal-section-label">Organization &amp; Repeat</div>
        <div className="form-grid advanced-task-grid">
          <label className="form-field">
            <span>Category <small>OPTIONAL</small></span>
            <input maxLength={80} value={category} onChange={event => setCategory(event.target.value)} placeholder="e.g. Personal" />
          </label>
          <label className="form-field">
            <span>Project <small>OPTIONAL</small></span>
            <input maxLength={80} value={project} onChange={event => setProject(event.target.value)} placeholder="e.g. University" />
          </label>
          <label className="form-field">
            <span>Tags <small>COMMA SEPARATED</small></span>
            <input maxLength={240} value={tags} onChange={event => setTags(event.target.value)} placeholder="study, urgent" />
          </label>
          <div className="form-field">
            <span>Repeat</span>
            <GlassSelect
              value={recurrence}
              ariaLabel="Repeat"
              options={["none", "daily", "weekly", "monthly", "custom"].map(item => ({
                value: item,
                label: item === "none" ? "Does not repeat" : item.charAt(0).toUpperCase() + item.slice(1),
              }))}
              onChange={value => setRecurrence(value as Recurrence)}
            />
          </div>
          {recurrence === "custom" && (
            <label className="form-field">
              <span>Repeat every (days)</span>
              <input type="number" min={1} max={365} value={recurrenceDays} onChange={event => setRecurrenceDays(Number(event.target.value))} />
            </label>
          )}
        </div>

        <div className="modal-section-label">Checklist &amp; Dependencies</div>
        <div className="form-field full">
          <span>Subtasks <small>OPTIONAL</small></span>
          <div className="subtask-editor">
            {subtasks.map((subtask, index) => (
              <div className="subtask-edit-row" key={subtask.id ?? index}>
                <input
                  value={subtask.title}
                  onChange={event => setSubtasks(items => items.map((item, itemIndex) => itemIndex === index ? { ...item, title: event.target.value } : item))}
                  placeholder="Checklist item"
                />
                <button
                  type="button"
                  className="icon-button small"
                  onClick={() => setSubtasks(items => items.filter((_, itemIndex) => itemIndex !== index))}
                  aria-label="Remove subtask"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            <button type="button" className="text-button" onClick={() => setSubtasks(items => [...items, { title: "", completed: false }])}>
              <Plus size={14} />Add subtask
            </button>
          </div>
        </div>

        {allTasks.some(item => item.id !== task?.id) && (
          <div className="form-field full">
            <span>Blocked by <small>OPTIONAL</small></span>
            <div className="dependency-list">
              {allTasks.filter(item => item.id !== task?.id).map(item => (
                <label key={item.id}>
                  <input
                    type="checkbox"
                    checked={dependencies.includes(item.id)}
                    onChange={event => setDependencies(items => event.target.checked ? [...items, item.id] : items.filter(id => id !== item.id))}
                  />
                  <span>{item.title}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="modal-footer">
          <span>Only the title is required.</span>
          <div>
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button className="primary-button" disabled={busy || !title.trim()} type="submit">
              {busy ? "Saving…" : task ? "Save changes" : <><Plus size={15} />Create task</>}
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function ReminderCard({ reminder, onDismiss, onOpen, onSnooze, interfaceScale }: {
  reminder: ReminderPayload | null; onDismiss: () => void; onOpen: () => void; onSnooze: () => void;
  interfaceScale: number;
}) {
  const [payload, setPayload] = useState(reminder);
  const [sequence, setSequence] = useState(0);
  const [exiting, setExiting] = useState(false);
  useEffect(() => setPayload(reminder), [reminder]);
  useEffect(() => window.tempo.onReminder(value => {
    setPayload(value);
    setSequence(current => current + 1);
    setExiting(false);
  }), []);
  useEffect(() => window.tempo.onReminderHide(() => setExiting(true)), []);
  useEffect(() => {
    const element = document.querySelector<HTMLElement>(".popup-window");
    if (!element) return;
    const resize = () => window.tempo.resizeReminder(element.getBoundingClientRect().height);
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, [interfaceScale, payload]);

  return (
    <div key={sequence} className={`popup-window${exiting ? " exiting" : ""}`} style={{ width: `${100 / interfaceScale}vw`, zoom: interfaceScale }}>
      <div className="popup-head">
        <div className="popup-brand"><span className="popup-mark"><Clock3 size={13} /></span><span>TEMPO <i>·</i> A MOMENT TO RESET</span></div>
        <button onClick={onDismiss} aria-label="Dismiss reminder"><X size={15} /></button>
      </div>
      <div className="popup-content">
        <div className="popup-title">{payload?.title ?? "Take a breath. Find your next step."}</div>
        <div className="popup-message">{payload?.message ?? "A little progress is still progress."}</div>
      </div>
      <div className="popup-actions">
        {payload?.task && (
          <button className="popup-task-action" onClick={() => { onOpen(); window.tempo.setTaskStatus(payload.task!.id, "in_progress"); }}>
            Start task <ArrowRight size={13} />
          </button>
        )}
        <button className="popup-snooze" title="Snooze for 10 minutes" aria-label="Snooze for 10 minutes" onClick={onSnooze}><Pause size={13} /></button>
        <button className="popup-open" onClick={onOpen}>Open studio <ArrowRight size={13} /></button>
      </div>
      <div className="popup-progress" key={sequence}><span /></div>
    </div>
  );
}

function FloatingTimerPill({ interfaceScale }: { interfaceScale: number }) {
  const [timerState, setTimerState] = useState<MiniTimerState | null>(null);
  const [tick, setTick] = useState(() => Date.now());

  useEffect(() => {
    document.body.classList.add("floating-timer-body");
    document.documentElement.classList.add("floating-timer-body");
    return () => {
      document.body.classList.remove("floating-timer-body");
      document.documentElement.classList.remove("floating-timer-body");
    };
  }, []);

  useEffect(() => window.tempo.onMiniTimer(next => {
    setTimerState(next);
    setTick(Date.now());
  }), []);

  useEffect(() => {
    if (!timerState || !timerState.running) return;
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [timerState]);

  if (!timerState) return null;

  const elapsedSinceSync = !timerState.running
    ? 0
    : Math.max(0, Math.floor((tick - timerState.updatedAt) / 1000));
  const remaining = Math.max(0, timerState.remainingSeconds - elapsedSinceSync);

  return (
    <div
      className="floating-timer-wrap"
      style={{ width: `${100 / interfaceScale}vw`, height: `${100 / interfaceScale}vh`, zoom: interfaceScale }}
    >
      <div className={`focus-island floating-timer-pill${timerState.running ? " is-running" : " is-paused"}`}>
        <button
          type="button"
          className="focus-island-indicator is-interactive"
          title={!timerState.running ? "Resume timer" : "Pause timer"}
          aria-label={!timerState.running ? "Resume timer" : "Pause timer"}
          onClick={() => void window.tempo.sendMiniTimerAction({
            type: !timerState.running ? "resume" : "pause",
            kind: timerState.kind,
            taskId: timerState.taskId,
          })}
        >
          <i /><i /><i />
        </button>
        <button
          type="button"
          className="focus-island-main"
          title="Restore TEMPO window"
          onClick={() => void window.tempo.sendMiniTimerAction({ type: "open" })}
        >
          <span className="focus-island-copy">
            <span>{!timerState.running ? "PAUSED" : timerState.kind === "task" ? "TASK TIMER" : "FOCUS SESSION"}</span>
            <strong>{formatClock(remaining)} · {timerState.title}</strong>
          </span>
        </button>
        <button
          type="button"
          className="floating-timer-btn"
          title={!timerState.running ? "Resume" : "Pause"}
          aria-label={!timerState.running ? "Resume" : "Pause"}
          onClick={() => void window.tempo.sendMiniTimerAction({
            type: !timerState.running ? "resume" : "pause",
            kind: timerState.kind,
            taskId: timerState.taskId,
          })}
        >
          {!timerState.running ? <Play size={12} /> : <Pause size={12} />}
        </button>
        <button
          type="button"
          className="floating-timer-btn danger"
          title="Terminate timer"
          aria-label="Terminate timer"
          onClick={() => void window.tempo.sendMiniTimerAction({
            type: "terminate",
            kind: timerState.kind,
            taskId: timerState.taskId,
          })}
        >
          <Square size={11} />
        </button>
      </div>
    </div>
  );
}
