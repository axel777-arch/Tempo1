import type {
  AppSettings,
  FocusSession,
  Priority,
  Recurrence,
  Subtask,
  SubtaskInput,
  Task,
  TaskActivity,
  TaskInput,
  TaskStats,
  TaskStatus,
  TempoApi,
} from "../shared/types";

const STORAGE_KEYS = {
  tasks: "tempo.web.tasks.v1",
  activity: "tempo.web.activity.v1",
  focus: "tempo.web.focus.v1",
  settings: "tempo.web.settings.v1",
};

const defaultSettings: AppSettings = {
  profileName: "",
  profileAvatar: "",
  sidebarPinned: false,
  appearanceMode: "dark",
  appearancePalette: "midnight",
  launchOnStartup: true,
  startMinimized: false,
  minimizeToTray: true,
  interfaceScale: 1.05,
  hourlyReminders: true,
  reminderFrequencyMins: 60,
  reminderStartHour: 8,
  reminderEndHour: 21,
  deadlineReminders: true,
  scheduledReminders: true,
  overdueReminders: true,
  dailyPlanning: true,
  endOfDaySummary: true,
  endOfDayHour: 20,
  automaticPrioritization: true,
  defaultPriority: "normal",
  defaultDurationMins: 30,
  focusDurationMins: 25,
  quietStartHour: 22,
  quietEndHour: 7,
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in restricted browsing modes.
  }
}

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tempo-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function dayKeyLocal(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function priorityScore(task: Task, now: number): number {
  const urgencyScore = { low: 0, normal: 40, high: 80, critical: 120 }[task.priority];
  let deadlineScore = 0;
  if (task.deadlineAt) {
    const untilDeadlineHours = (Date.parse(task.deadlineAt) - now) / 3_600_000;
    if (untilDeadlineHours < 0) {
      deadlineScore = 90 + Math.min(80, Math.abs(untilDeadlineHours) * 2);
    } else if (untilDeadlineHours <= 24) {
      deadlineScore = 55 + (24 - untilDeadlineHours);
    } else if (untilDeadlineHours <= 168) {
      deadlineScore = 25 + ((168 - untilDeadlineHours) / 144) * 30;
    } else {
      deadlineScore = Math.max(4, 25 - (untilDeadlineHours - 168) / 72);
    }
  }
  const untilScheduledHours = task.scheduledAt ? (Date.parse(task.scheduledAt) - now) / 3_600_000 : Infinity;
  return urgencyScore + deadlineScore +
    (untilScheduledHours < 24 && untilScheduledHours > -2 ? 10 : 0) +
    (task.status === "in_progress" ? 12 : 0) +
    Math.min(8, task.postponeCount * 2);
}

function activeRunElapsedSeconds(task: Task, nowMs = Date.now()): number {
  if (task.status !== "in_progress" || !task.startedAt) return 0;
  const startedMs = Date.parse(task.startedAt);
  if (!Number.isFinite(startedMs) || startedMs > nowMs) return 0;
  return Math.floor((nowMs - startedMs) / 1000);
}

function syncTaskMetrics(tasks: Task[], activity: TaskActivity[]): Task[] {
  const today = dayKeyLocal(new Date());
  const counts = new Map<string, number>();
  const doneTodayIds = new Set<string>();
  for (const item of activity) {
    if (item.event !== "completed") continue;
    counts.set(item.taskId, (counts.get(item.taskId) ?? 0) + 1);
    if (dayKeyLocal(new Date(item.occurredAt)) === today) doneTodayIds.add(item.taskId);
  }
  return tasks.map(task => ({
    ...task,
    completionCount: counts.get(task.id) ?? task.completionCount ?? 0,
    completedToday: doneTodayIds.has(task.id) || Boolean(task.completedAt && dayKeyLocal(new Date(task.completedAt)) === today),
  }));
}

function normalizeSubtasks(subtasks?: SubtaskInput[]): Subtask[] {
  if (!subtasks) return [];
  return subtasks
    .filter(item => item.title.trim())
    .map(item => ({
      id: item.id || makeId(),
      title: item.title.trim(),
      completed: Boolean(item.completed),
    }));
}

function buildWebBridge(): TempoApi {
  const getRawTasks = (): Task[] => {
    const activity = readJson<TaskActivity[]>(STORAGE_KEYS.activity, []);
    return syncTaskMetrics(readJson<Task[]>(STORAGE_KEYS.tasks, []), activity);
  };
  const saveTasks = (tasks: Task[]) => writeJson(STORAGE_KEYS.tasks, tasks);
  const getActivity = (): TaskActivity[] => readJson<TaskActivity[]>(STORAGE_KEYS.activity, []);
  const saveActivity = (items: TaskActivity[]) => writeJson(STORAGE_KEYS.activity, items);
  const getSettingsSync = (): AppSettings => ({
    ...defaultSettings,
    ...readJson<Partial<AppSettings>>(STORAGE_KEYS.settings, {}),
  });

  const listTasksSorted = (): Task[] => {
    const tasks = getRawTasks();
    const settings = getSettingsSync();
    if (!settings.automaticPrioritization) {
      const active = tasks
        .filter(t => t.status !== "completed")
        .sort((a, b) => (a.manualOrder ?? Number.MAX_SAFE_INTEGER) - (b.manualOrder ?? Number.MAX_SAFE_INTEGER) || a.createdAt.localeCompare(b.createdAt));
      return active.concat(tasks.filter(t => t.status === "completed"));
    }
    const now = Date.now();
    return [...tasks].sort((a, b) => {
      if (a.status === "completed" && b.status !== "completed") return 1;
      if (b.status === "completed" && a.status !== "completed") return -1;
      if (a.manualOrder !== null || b.manualOrder !== null) {
        return (a.manualOrder ?? Number.MAX_SAFE_INTEGER) - (b.manualOrder ?? Number.MAX_SAFE_INTEGER);
      }
      return priorityScore(b, now) - priorityScore(a, now);
    });
  };

  return {
    async listTasks() {
      return listTasksSorted();
    },

    async createTask(input: TaskInput) {
      const title = input.title?.trim();
      if (!title) throw new Error("Task title is required.");
      const now = new Date().toISOString();
      const task: Task = {
        id: makeId(),
        title,
        description: input.description?.trim() ?? "",
        priority: (input.priority ?? "normal") as Priority,
        deadlineAt: input.deadlineAt ?? null,
        scheduledAt: input.scheduledAt ?? null,
        durationMins: input.durationMins ?? 30,
        category: input.category?.trim() ?? "",
        recurrence: (input.recurrence ?? "none") as Recurrence,
        recurrenceIntervalDays: input.recurrenceIntervalDays ?? 1,
        project: input.project?.trim() ?? "",
        tags: (input.tags ?? []).map(t => t.trim()).filter(Boolean),
        subtasks: normalizeSubtasks(input.subtasks),
        dependencies: input.dependencies ?? [],
        status: "pending",
        completedToday: false,
        reminderAt: input.reminderAt ?? null,
        createdAt: now,
        completedAt: null,
        startedAt: null,
        timerSeconds: 0,
        completionCount: 0,
        postponeCount: 0,
        manualOrder: null,
      };
      const tasks = getRawTasks();
      saveTasks([task, ...tasks]);
      const activity = getActivity();
      saveActivity([
        {
          taskId: task.id,
          title: task.title,
          category: task.category,
          priority: task.priority,
          scheduledAt: task.scheduledAt,
          deadlineAt: task.deadlineAt,
          event: "created",
          occurredAt: now,
        },
        ...activity,
      ]);
      return task;
    },

    async updateTask(id: string, input: TaskInput) {
      const tasks = getRawTasks();
      const existing = tasks.find(t => t.id === id);
      if (!existing) throw new Error("Task not found.");
      const updated: Task = {
        ...existing,
        title: input.title?.trim() || existing.title,
        description: input.description !== undefined ? input.description.trim() : existing.description,
        priority: (input.priority ?? existing.priority) as Priority,
        deadlineAt: input.deadlineAt !== undefined ? input.deadlineAt : existing.deadlineAt,
        scheduledAt: input.scheduledAt !== undefined ? input.scheduledAt : existing.scheduledAt,
        durationMins: input.durationMins ?? existing.durationMins,
        category: input.category !== undefined ? input.category.trim() : existing.category,
        project: input.project !== undefined ? input.project.trim() : existing.project,
        tags: input.tags !== undefined ? input.tags.map(t => t.trim()).filter(Boolean) : existing.tags,
        recurrence: (input.recurrence ?? existing.recurrence) as Recurrence,
        recurrenceIntervalDays: input.recurrenceIntervalDays ?? existing.recurrenceIntervalDays,
        subtasks: input.subtasks !== undefined ? normalizeSubtasks(input.subtasks) : existing.subtasks,
        dependencies: input.dependencies ?? existing.dependencies,
        reminderAt: input.reminderAt !== undefined ? input.reminderAt : existing.reminderAt,
      };
      saveTasks(tasks.map(t => (t.id === id ? updated : t)));
      return updated;
    },

    async setTaskStatus(id: string, status: TaskStatus) {
      const tasks = getRawTasks();
      const existing = tasks.find(t => t.id === id);
      if (!existing) throw new Error("Task not found.");
      const now = new Date().toISOString();
      const elapsed = activeRunElapsedSeconds(existing);
      let nextTimerSeconds = existing.timerSeconds + elapsed;
      if (status === "in_progress" && existing.status !== "in_progress" && nextTimerSeconds >= existing.durationMins * 60) {
        nextTimerSeconds = 0;
      }
      const next: Task = {
        ...existing,
        status,
        completedAt: status === "completed" ? now : null,
        startedAt: status === "in_progress" ? now : null,
        timerSeconds: nextTimerSeconds,
        manualOrder: null,
        completionCount: status === "completed" ? existing.completionCount + 1 : existing.completionCount,
        completedToday: status === "completed" ? true : existing.completedToday,
      };
      saveTasks(tasks.map(t => (t.id === id ? next : t)));
      if (status === "completed") {
        const activity = getActivity();
        saveActivity([
          {
            taskId: existing.id,
            title: existing.title,
            category: existing.category,
            priority: existing.priority,
            scheduledAt: existing.scheduledAt,
            deadlineAt: existing.deadlineAt,
            event: "completed",
            occurredAt: now,
          },
          ...activity,
        ]);
      }
      return next;
    },

    async pauseTaskTimer(id: string) {
      const tasks = getRawTasks();
      const existing = tasks.find(t => t.id === id);
      if (!existing) throw new Error("Task not found.");
      const elapsed = activeRunElapsedSeconds(existing);
      const updated: Task = {
        ...existing,
        startedAt: null,
        timerSeconds: existing.timerSeconds + elapsed,
      };
      saveTasks(tasks.map(t => (t.id === id ? updated : t)));
      return updated;
    },

    async deleteTask(id: string) {
      saveTasks(getRawTasks().filter(t => t.id !== id));
    },

    async reorderTasks(ids: string[]) {
      const orderMap = new Map(ids.map((id, index) => [id, index]));
      saveTasks(getRawTasks().map(t => (orderMap.has(t.id) ? { ...t, manualOrder: orderMap.get(t.id)! } : t)));
    },

    async replaceSubtasks(taskId: string, subtasks: SubtaskInput[]) {
      const normalized = normalizeSubtasks(subtasks);
      saveTasks(getRawTasks().map(t => (t.id === taskId ? { ...t, subtasks: normalized } : t)));
      return normalized;
    },

    async setTaskDependencies(taskId: string, dependencies: string[]) {
      saveTasks(getRawTasks().map(t => (t.id === taskId ? { ...t, dependencies } : t)));
    },

    async recordFocusSession(taskId: string | null, durationSeconds: number, completed: boolean) {
      const now = Date.now();
      const session: FocusSession = {
        id: makeId(),
        taskId,
        startedAt: new Date(now - durationSeconds * 1000).toISOString(),
        endedAt: new Date(now).toISOString(),
        durationSeconds,
        completed,
      };
      const existing = readJson<FocusSession[]>(STORAGE_KEYS.focus, []);
      writeJson(STORAGE_KEYS.focus, [session, ...existing]);
      return session;
    },

    async listFocusSessions() {
      return readJson<FocusSession[]>(STORAGE_KEYS.focus, []);
    },

    async exportTasks() {
      const payload = {
        exportedAt: new Date().toISOString(),
        tasks: getRawTasks(),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `tempo-tasks-${dayKeyLocal(new Date())}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      return true;
    },

    async importTasks() {
      return new Promise<number>((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "application/json,.json";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(0);
            return;
          }
          try {
            const parsed = JSON.parse(await file.text()) as { tasks?: Task[] } | Task[];
            const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.tasks) ? parsed.tasks : [];
            const current = getRawTasks();
            const existingIds = new Set(current.map(t => t.id));
            const additions = list.filter(t => t && typeof t.title === "string" && !existingIds.has(t.id));
            saveTasks([...additions, ...current]);
            resolve(additions.length);
          } catch (error) {
            reject(error);
          }
        };
        input.click();
      });
    },

    async createBackup() {
      const payload = {
        version: "1.5.0",
        backedUpAt: new Date().toISOString(),
        tasks: getRawTasks(),
        activity: getActivity(),
        focus: readJson<FocusSession[]>(STORAGE_KEYS.focus, []),
        settings: getSettingsSync(),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `tempo-backup-${dayKeyLocal(new Date())}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      return true;
    },

    async restoreBackup() {
      return new Promise<boolean>((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "application/json,.json";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(false);
            return;
          }
          try {
            const parsed = JSON.parse(await file.text()) as {
              tasks?: Task[];
              activity?: TaskActivity[];
              focus?: FocusSession[];
              settings?: Partial<AppSettings>;
            };
            if (Array.isArray(parsed.tasks)) saveTasks(parsed.tasks);
            if (Array.isArray(parsed.activity)) saveActivity(parsed.activity);
            if (Array.isArray(parsed.focus)) writeJson(STORAGE_KEYS.focus, parsed.focus);
            if (parsed.settings) writeJson(STORAGE_KEYS.settings, { ...defaultSettings, ...parsed.settings });
            resolve(true);
          } catch (error) {
            reject(error);
          }
        };
        input.click();
      });
    },

    async clearData() {
      window.localStorage.removeItem(STORAGE_KEYS.tasks);
      window.localStorage.removeItem(STORAGE_KEYS.activity);
      window.localStorage.removeItem(STORAGE_KEYS.focus);
    },

    async getSettings() {
      return getSettingsSync();
    },

    async updateSettings(patch: Partial<AppSettings>) {
      const next = { ...getSettingsSync(), ...patch };
      writeJson(STORAGE_KEYS.settings, next);
      return next;
    },

    async getStats(): Promise<TaskStats> {
      const tasks = getRawTasks();
      const now = new Date();
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const startOfWeek = startOfDay - ((now.getDay() + 6) % 7) * 86_400_000;
      const completed = tasks.filter(t => t.status === "completed");
      const active = tasks.filter(t => t.status !== "completed");
      const overdue = active.filter(t => t.deadlineAt && Date.parse(t.deadlineAt) < now.getTime()).length;
      const completedToday = tasks.filter(t => t.completedToday).length;
      const completedThisWeek = completed.filter(t => t.completedAt && Date.parse(t.completedAt) >= startOfWeek).length;
      const timedSeconds = tasks
        .map(t => t.timerSeconds + activeRunElapsedSeconds(t, now.getTime()))
        .filter(sec => sec > 0);
      const averageCompletionMins = timedSeconds.length
        ? Math.round(timedSeconds.reduce((a, b) => a + b, 0) / timedSeconds.length / 60)
        : null;
      return {
        total: tasks.length,
        completed: completed.length,
        active: active.length,
        overdue,
        completedToday,
        completedThisWeek,
        completionRate: tasks.length ? Math.round((completed.length / tasks.length) * 100) : 0,
        averageCompletionMins,
      };
    },

    async getTaskActivity() {
      return getActivity();
    },

    async getAuthStorageItem(key: string) {
      return window.localStorage.getItem(key);
    },

    async setAuthStorageItem(key: string, value: string) {
      window.localStorage.setItem(key, value);
    },

    async removeAuthStorageItem(key: string) {
      window.localStorage.removeItem(key);
    },

    async openAuthUrl(url: string) {
      window.location.assign(url);
    },

    async takeAuthCallback() {
      return null;
    },

    onAuthCallbackAvailable() {
      return () => undefined;
    },

    onUpdateAvailable() {
      return () => undefined;
    },

    async snoozeReminder() {},
    resizeReminder() {},
    dismissWindow() {},
    openMain() {},

    onReminder() {
      return () => undefined;
    },

    onReminderHide() {
      return () => undefined;
    },

    syncMiniTimer() {},

    onMiniTimer() {
      return () => undefined;
    },

    sendMiniTimerAction() {},

    onMiniTimerAction() {
      return () => undefined;
    },
  };
}

export const isDesktopRuntime = typeof window !== "undefined" && typeof window.tempo !== "undefined";

export function installWebTempoBridge(): void {
  if (typeof window !== "undefined" && !window.tempo) {
    window.tempo = buildWebBridge();
  }
}
