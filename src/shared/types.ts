export type Priority = "low" | "normal" | "high" | "critical";
export type TaskStatus = "pending" | "in_progress" | "completed" | "postponed";
export type Recurrence = "none" | "daily" | "weekly" | "monthly" | "custom";

export interface Task {
  id: string;
  title: string;
  description: string;
  priority: Priority;
  deadlineAt: string | null;
  scheduledAt: string | null;
  durationMins: number;
  category: string;
  recurrence: Recurrence;
  recurrenceIntervalDays: number;
  project: string;
  tags: string[];
  subtasks: Subtask[];
  dependencies: string[];
  status: TaskStatus;
  completedToday: boolean;
  reminderAt: string | null;
  createdAt: string;
  completedAt: string | null;
  startedAt: string | null;
  timerSeconds: number;
  completionCount: number;
  postponeCount: number;
  manualOrder: number | null;
}

export interface MiniTimerState {
  kind: "task" | "focus";
  taskId: string | null;
  title: string;
  remainingSeconds: number;
  running: boolean;
  updatedAt: number;
}

export interface MiniTimerAction {
  type: "pause" | "resume" | "terminate" | "open";
  taskId?: string | null;
  kind?: "task" | "focus";
}

export interface TaskInput {
  title: string;
  description?: string;
  priority?: Priority;
  deadlineAt?: string | null;
  scheduledAt?: string | null;
  durationMins?: number;
  category?: string;
  recurrence?: Recurrence;
  recurrenceIntervalDays?: number;
  project?: string;
  tags?: string[];
  subtasks?: SubtaskInput[];
  dependencies?: string[];
  reminderAt?: string | null;
}

export interface Subtask {
  id: string;
  title: string;
  completed: boolean;
}

export interface SubtaskInput {
  id?: string;
  title: string;
  completed?: boolean;
}

export interface FocusSession {
  id: string;
  taskId: string | null;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  completed: boolean;
}

export interface AppSettings {
  profileName: string;
  profileAvatar: string;
  sidebarPinned: boolean;
  appearanceMode: "light" | "dark";
  appearancePalette: "neutral" | "forest" | "ocean" | "lavender" | "sand" |
    "midnight" | "forest-night" | "ocean-depth" | "violet-night" | "ember";
  launchOnStartup: boolean;
  startMinimized: boolean;
  minimizeToTray: boolean;
  interfaceScale: number;
  hourlyReminders: boolean;
  reminderFrequencyMins: number;
  reminderStartHour: number;
  reminderEndHour: number;
  deadlineReminders: boolean;
  scheduledReminders: boolean;
  overdueReminders: boolean;
  dailyPlanning: boolean;
  endOfDaySummary: boolean;
  endOfDayHour: number;
  automaticPrioritization: boolean;
  defaultPriority: Priority;
  defaultDurationMins: number;
  focusDurationMins: number;
  quietStartHour: number;
  quietEndHour: number;
}

export interface TaskStats {
  total: number;
  completed: number;
  active: number;
  overdue: number;
  completedToday: number;
  completedThisWeek: number;
  completionRate: number;
  averageCompletionMins: number | null;
}

export interface TaskActivity {
  taskId: string;
  title: string;
  category: string;
  priority: Priority;
  scheduledAt: string | null;
  deadlineAt: string | null;
  event: "created" | "completed";
  occurredAt: string;
}

export interface ReminderPayload {
  title: string;
  message: string;
  task?: Task;
  kind: "hourly" | "deadline" | "overdue" | "scheduled" | "planning" | "summary" | "missed" | "risk";
}

export interface TempoApi {
  listTasks(): Promise<Task[]>;
  createTask(input: TaskInput): Promise<Task>;
  updateTask(id: string, input: TaskInput): Promise<Task>;
  setTaskStatus(id: string, status: TaskStatus): Promise<Task>;
  pauseTaskTimer(id: string): Promise<Task>;
  deleteTask(id: string): Promise<void>;
  reorderTasks(ids: string[]): Promise<void>;
  replaceSubtasks(taskId: string, subtasks: SubtaskInput[]): Promise<Subtask[]>;
  setTaskDependencies(taskId: string, dependencies: string[]): Promise<void>;
  recordFocusSession(taskId: string | null, durationSeconds: number, completed: boolean): Promise<FocusSession>;
  listFocusSessions(): Promise<FocusSession[]>;
  exportTasks(): Promise<boolean>;
  importTasks(): Promise<number>;
  createBackup(): Promise<boolean>;
  restoreBackup(): Promise<boolean>;
  clearData(): Promise<void>;
  getSettings(): Promise<AppSettings>;
  updateSettings(settings: Partial<AppSettings>): Promise<AppSettings>;
  getStats(): Promise<TaskStats>;
  getTaskActivity(): Promise<TaskActivity[]>;
  getAuthStorageItem(key: string): Promise<string | null>;
  setAuthStorageItem(key: string, value: string): Promise<void>;
  removeAuthStorageItem(key: string): Promise<void>;
  openAuthUrl(url: string): Promise<void>;
  takeAuthCallback(): Promise<string | null>;
  onAuthCallbackAvailable(callback: () => void): () => void;
  onUpdateAvailable(callback: (version: string) => void): () => void;
  snoozeReminder(): Promise<void>;
  resizeReminder(height: number): void;
  dismissWindow(): void;
  openMain(): void;
  onReminder(callback: (reminder: ReminderPayload) => void): () => void;
  onReminderHide(callback: () => void): () => void;
  syncMiniTimer(state: MiniTimerState | null): void;
  onMiniTimer(callback: (state: MiniTimerState | null) => void): () => void;
  sendMiniTimerAction(action: MiniTimerAction): void;
  onMiniTimerAction(callback: (action: MiniTimerAction) => void): () => void;
}

declare global {
  interface Window {
    tempo: TempoApi;
  }
}
