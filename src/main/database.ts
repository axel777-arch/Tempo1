import { app } from "electron";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import initSqlJs from "sql.js";
import type {
  AppSettings, FocusSession, Priority, Recurrence, SubtaskInput, Task, TaskActivity,
  TaskInput, TaskStats, TaskStatus,
} from "../shared/types";

type SqlJsStatic = Awaited<ReturnType<typeof initSqlJs>>;
type SqlJsConnection = InstanceType<SqlJsStatic["Database"]>;
type SqlJsStatement = ReturnType<SqlJsConnection["prepare"]>;
type SqlBindParams = Parameters<SqlJsStatement["bind"]>[0];
type SqlValue = string | number | boolean | null | Uint8Array;
type SqlParameters = SqlValue | Record<string, SqlValue>;

const defaults: AppSettings = {
  profileName: "",
  profileAvatar: "",
  sidebarPinned: false,
  appearanceMode: "dark",
  appearancePalette: "midnight",
  launchOnStartup: true,
  startMinimized: false,
  minimizeToTray: true,
  interfaceScale: 1.1,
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

const sleepWaitBuffer = typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms: number): void {
  if (sleepWaitBuffer) {
    try {
      Atomics.wait(sleepWaitBuffer, 0, 0, ms);
      return;
    } catch {
      // Fallback to short spin below.
    }
  }
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // Brief synchronous wait.
  }
}

function isWindowsLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function writeFileAtomicallyOrInPlace(targetPath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, bytes);

  // Remove stale fixed-name .tmp from older versions if unlocked.
  try {
    const legacyTmp = `${targetPath}.tmp`;
    if (existsSync(legacyTmp)) unlinkSync(legacyTmp);
  } catch {
    // Ignore stale temp cleanup issues.
  }

  let lastError: unknown = null;
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(temporaryPath, targetPath);
        return;
      } catch (error) {
        lastError = error;
        if (!isWindowsLockError(error)) break;
        try {
          if (existsSync(targetPath)) chmodSync(targetPath, 0o666);
        } catch {
          // Ignore attribute reset failures.
        }
        if (attempt < 5) sleepSync(15 * (attempt + 1));
      }
    }

    // Fallback when Windows Defender / indexer blocks MoveFileEx rename onto targetPath:
    // overwrite targetPath in-place with retries.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        writeFileSync(targetPath, bytes);
        return;
      } catch (error) {
        lastError = error;
        if (!isWindowsLockError(error)) break;
        if (attempt < 3) sleepSync(20 * (attempt + 1));
      }
    }
    throw lastError;
  } finally {
    try {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

class SqlStatement {
  constructor(
    private readonly statement: SqlJsStatement,
    private readonly connection: SqlJsConnection,
    private readonly persist: () => void,
  ) {}

  run(...parameters: SqlParameters[]): { changes: number } {
    const [first, ...rest] = parameters;
    const values = first !== null && typeof first === "object" && !ArrayBuffer.isView(first)
      ? Object.fromEntries(Object.entries(first).map(([key, value]) => [key.startsWith("@") ? key : `@${key}`, value]))
      : parameters.length > 0 ? [first, ...rest] : null;
    try {
      this.statement.run(values as SqlBindParams);
      const result = { changes: this.connection.getRowsModified() };
      this.persist();
      return result;
    } finally {
      this.statement.reset();
    }
  }

  get(...parameters: SqlParameters[]): Record<string, unknown> | undefined {
    const [first, ...rest] = parameters;
    const values = first !== null && typeof first === "object" && !ArrayBuffer.isView(first)
      ? Object.fromEntries(Object.entries(first).map(([key, value]) => [key.startsWith("@") ? key : `@${key}`, value]))
      : parameters.length > 0 ? [first, ...rest] : null;
    try {
      this.statement.bind(values as SqlBindParams);
      return this.statement.step() ? this.statement.getAsObject() : undefined;
    } finally {
      this.statement.reset();
    }
  }

  all(...parameters: SqlParameters[]): Record<string, unknown>[] {
    const [first, ...rest] = parameters;
    const values = first !== null && typeof first === "object" && !ArrayBuffer.isView(first)
      ? Object.fromEntries(Object.entries(first).map(([key, value]) => [key.startsWith("@") ? key : `@${key}`, value]))
      : parameters.length > 0 ? [first, ...rest] : null;
    const results: Record<string, unknown>[] = [];
    try {
      this.statement.bind(values as SqlBindParams);
      while (this.statement.step()) results.push(this.statement.getAsObject());
      return results;
    } finally {
      this.statement.reset();
    }
  }
}

class SqlDatabase {
  private transactionDepth = 0;

  constructor(
    private readonly connection: SqlJsConnection,
    private readonly path: string,
    private readonly persistOnClose = true,
  ) {}

  get open(): boolean { return true; }
  exec(sql: string): void {
    this.connection.exec(sql);
    this.persistIfOutsideTransaction();
  }
  prepare(sql: string): SqlStatement {
    return new SqlStatement(this.connection.prepare(sql), this.connection, () => this.persistIfOutsideTransaction());
  }
  pragma(sql: string): Record<string, unknown>[] { return this.prepare(`PRAGMA ${sql}`).all(); }
  backup(path: string): Promise<number> {
    writeFileSync(path, this.connection.export());
    return Promise.resolve(0);
  }
  close(): void {
    if (this.persistOnClose) this.persist();
    this.connection.close();
  }

  transaction<TArgs extends unknown[], TResult>(operation: (...args: TArgs) => TResult): (...args: TArgs) => TResult {
    return (...args) => {
      const isOuterTransaction = this.transactionDepth === 0;
      const savepoint = `tempo_tx_${this.transactionDepth}`;
      this.exec(isOuterTransaction ? "BEGIN" : `SAVEPOINT ${savepoint}`);
      this.transactionDepth++;
      let committed = false;
      try {
        const result = operation(...args);
        this.exec(isOuterTransaction ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`);
        committed = true;
        return result;
      } catch (error) {
        if (isOuterTransaction) this.exec("ROLLBACK");
        else {
          this.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
        throw error;
      } finally {
        this.transactionDepth--;
        if (isOuterTransaction && committed) this.persist();
      }
    };
  }

  private persistIfOutsideTransaction(): void {
    if (this.transactionDepth === 0 && this.persistOnClose) this.persist();
  }

  private persist(): void {
    writeFileAtomicallyOrInPlace(this.path, this.connection.export());
  }
}

let db: SqlDatabase;
let databasePath: string;
let sqlJs: SqlJsStatic | undefined;

export async function initializeSqlJs(): Promise<void> {
  sqlJs = await initSqlJs({
    locateFile: filename => join(__dirname, "../../node_modules/sql.js/dist", filename),
  });
}

export function initializeDatabase(): void {
  if (!sqlJs) throw new Error("SQLite is not initialized.");
  databasePath = join(app.getPath("userData"), "taskline.sqlite");
  const connection = existsSync(databasePath)
    ? new sqlJs.Database(readFileSync(databasePath))
    : new sqlJs.Database();
  db = new SqlDatabase(connection, databasePath);
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      deadline_at TEXT,
      scheduled_at TEXT,
      duration_mins INTEGER NOT NULL DEFAULT 30,
      category TEXT NOT NULL DEFAULT '',
      recurrence TEXT NOT NULL DEFAULT 'none',
      recurrence_interval_days INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      reminder_at TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      started_at TEXT,
      timer_seconds INTEGER NOT NULL DEFAULT 0,
      postpone_count INTEGER NOT NULL DEFAULT 0,
      manual_order INTEGER,
      project TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS task_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      event TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      task_id TEXT,
      sent_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, title TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0, manual_order INTEGER,
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS task_dependencies (
      task_id TEXT NOT NULL, depends_on_id TEXT NOT NULL,
      PRIMARY KEY(task_id, depends_on_id),
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      FOREIGN KEY(depends_on_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS focus_sessions (
      id TEXT PRIMARY KEY, task_id TEXT, started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS tasks_status_deadline ON tasks(status, deadline_at);
    CREATE INDEX IF NOT EXISTS tasks_status_completed_at ON tasks(status, completed_at);
    CREATE INDEX IF NOT EXISTS tasks_scheduled_at ON tasks(scheduled_at);
    CREATE INDEX IF NOT EXISTS notifications_sent_at ON notification_history(sent_at);
    CREATE INDEX IF NOT EXISTS task_history_event_time ON task_history(event, occurred_at);
  `);
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (!taskColumns.some(column => column.name === "recurrence")) {
    db.exec("ALTER TABLE tasks ADD COLUMN recurrence TEXT NOT NULL DEFAULT 'none'");
  }
  if (!taskColumns.some(column => column.name === "recurrence_interval_days")) {
    db.exec("ALTER TABLE tasks ADD COLUMN recurrence_interval_days INTEGER NOT NULL DEFAULT 1");
  }
  if (!taskColumns.some(column => column.name === "project")) {
    db.exec("ALTER TABLE tasks ADD COLUMN project TEXT NOT NULL DEFAULT ''");
  }
  if (!taskColumns.some(column => column.name === "tags")) {
    db.exec("ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }
  if (!taskColumns.some(column => column.name === "timer_seconds")) {
    db.exec("ALTER TABLE tasks ADD COLUMN timer_seconds INTEGER NOT NULL DEFAULT 0");
  }
  db.prepare(`
    DELETE FROM tasks
    WHERE id IN (
      SELECT child.id
      FROM tasks AS child
      JOIN tasks AS parent ON parent.id != child.id
      JOIN task_history AS completion
        ON completion.task_id = parent.id
        AND completion.event = 'completed'
        AND completion.occurred_at = child.created_at
      WHERE parent.recurrence != 'none'
        AND child.recurrence = parent.recurrence
        AND child.recurrence_interval_days = parent.recurrence_interval_days
        AND child.title = parent.title
        AND child.description = parent.description
        AND child.priority = parent.priority
        AND child.duration_mins = parent.duration_mins
        AND child.category = parent.category
        AND child.status = 'pending'
        AND child.started_at IS NULL
        AND child.postpone_count = 0
    )
  `).run();
  const insertSetting = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(defaults)) {
    insertSetting.run(key, JSON.stringify(value));
  }
  refreshDailyTasks();
}

function localDayRange(now: Date): [string, string] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return [start.toISOString(), end.toISOString()];
}

function completedTaskIdsForDay(start: string, end: string): Set<string> {
  const rows = db.prepare(`
    SELECT task_id AS id FROM task_history
    WHERE event = 'completed' AND occurred_at >= ? AND occurred_at < ?
    UNION
    SELECT id FROM tasks WHERE completed_at >= ? AND completed_at < ?
  `).all(start, end, start, end) as { id: string }[];
  return new Set(rows.map(row => row.id));
}

function refreshDailyTasks(now = new Date()): void {
  const [start] = localDayRange(now);
  const stale = db.prepare(`
    SELECT id FROM tasks
    WHERE status = 'completed'
      AND (
        completed_at < ?
        OR (
          completed_at IS NULL
          AND EXISTS (
            SELECT 1 FROM task_history
            WHERE task_history.task_id = tasks.id
              AND task_history.event = 'completed'
              AND task_history.occurred_at < ?
          )
        )
      )
  `).all(start, start) as { id: string }[];
  if (!stale.length) return;

  db.transaction(() => {
    const resetTask = db.prepare("UPDATE tasks SET status = 'pending', manual_order = NULL WHERE id = ?");
    const recordReset = db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, 'daily_reset', ?)");
    const resetAt = now.toISOString();
    for (const task of stale) {
      resetTask.run(task.id);
      recordReset.run(task.id, resetAt);
    }
  })();
}

function rowToTask(row: Record<string, unknown>, completedToday: boolean): Task {
  const id = String(row.id);
  let tags: string[] = [];
  try { tags = JSON.parse(String(row.tags ?? "[]")); }
  catch { tags = []; }
  return {
    id,
    title: String(row.title),
    description: String(row.description ?? ""),
    priority: row.priority as Priority,
    deadlineAt: row.deadline_at as string | null,
    scheduledAt: row.scheduled_at as string | null,
    durationMins: Number(row.duration_mins),
    category: String(row.category ?? ""),
    project: String(row.project ?? ""),
    tags,
    subtasks: db.prepare("SELECT id, title, completed FROM subtasks WHERE task_id = ? ORDER BY manual_order, rowid")
      .all(id).map(item => ({
        id: String((item as { id: string }).id),
        title: String((item as { title: string }).title),
        completed: Boolean((item as { completed: number }).completed),
      })),
    dependencies: (db.prepare("SELECT depends_on_id FROM task_dependencies WHERE task_id = ?")
      .all(id) as { depends_on_id: string }[]).map(item => item.depends_on_id),
    recurrence: (row.recurrence ?? "none") as Recurrence,
    recurrenceIntervalDays: Number(row.recurrence_interval_days ?? 1),
    status: row.status as TaskStatus,
    completedToday,
    reminderAt: row.reminder_at as string | null,
    createdAt: String(row.created_at),
    completedAt: row.completed_at as string | null,
    startedAt: row.started_at as string | null,
    timerSeconds: Number(row.timer_seconds ?? 0),
    completionCount: Number(
      (db.prepare("SELECT COUNT(*) AS count FROM task_history WHERE task_id = ? AND event = 'completed'").get(id) as { count: number }).count,
    ),
    postponeCount: Number(row.postpone_count),
    manualOrder: row.manual_order === null ? null : Number(row.manual_order),
  };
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

export function listTasks(): Task[] {
  const now = new Date();
  refreshDailyTasks(now);
  const [start, end] = localDayRange(now);
  const completedToday = completedTaskIdsForDay(start, end);
  const tasks = (db.prepare("SELECT * FROM tasks").all() as Record<string, unknown>[]).map(row =>
    rowToTask(row, completedToday.has(String(row.id))));
  if (!getSettings().automaticPrioritization) {
    const active = tasks.filter(task => task.status !== "completed")
      .sort((a, b) => (a.manualOrder ?? Number.MAX_SAFE_INTEGER) - (b.manualOrder ?? Number.MAX_SAFE_INTEGER) ||
        a.createdAt.localeCompare(b.createdAt));
    return active.concat(tasks.filter(task => task.status === "completed"));
  }
  return tasks.sort((a, b) => {
    if (a.status === "completed" && b.status !== "completed") return 1;
    if (b.status === "completed" && a.status !== "completed") return -1;
    if (a.manualOrder !== null || b.manualOrder !== null) {
      return (a.manualOrder ?? Number.MAX_SAFE_INTEGER) - (b.manualOrder ?? Number.MAX_SAFE_INTEGER);
    }
    return priorityScore(b, Date.now()) - priorityScore(a, Date.now());
  });
}

function validateInput(input: TaskInput): TaskInput {
  const title = input.title?.trim();
  if (!title || title.length > 200) throw new Error("Task title must be between 1 and 200 characters.");
  if (input.description && input.description.length > 5000) throw new Error("Description is too long.");
  if (input.category && input.category.length > 80) throw new Error("Category is too long.");
  if (input.project && input.project.length > 80) throw new Error("Project name is too long.");
  if (input.tags?.some(tag => typeof tag !== "string" || tag.length > 40)) throw new Error("Tags must be 40 characters or fewer.");
  if (input.subtasks?.some(item => !item.title.trim() || item.title.length > 200)) {
    throw new Error("Subtask titles must be between 1 and 200 characters.");
  }
  if (input.priority && !["low", "normal", "high", "critical"].includes(input.priority)) {
    throw new Error("Invalid task priority.");
  }
  if (input.recurrence && !["none", "daily", "weekly", "monthly", "custom"].includes(input.recurrence)) {
    throw new Error("Invalid recurrence setting.");
  }
  if (input.recurrenceIntervalDays !== undefined &&
      (!Number.isInteger(input.recurrenceIntervalDays) || input.recurrenceIntervalDays < 1 || input.recurrenceIntervalDays > 365)) {
    throw new Error("Custom recurrence must be between 1 and 365 days.");
  }
  for (const date of [input.deadlineAt, input.scheduledAt, input.reminderAt]) {
    if (date !== undefined && date !== null && (typeof date !== "string" || !Number.isFinite(Date.parse(date)))) {
      throw new Error("Task dates must be valid date and time values.");
    }
  }
  if (input.durationMins !== undefined && (!Number.isInteger(input.durationMins) || input.durationMins < 1 || input.durationMins > 10080)) {
    throw new Error("Duration must be between 1 minute and 7 days.");
  }
  return { ...input, title };
}

export function createTask(input: TaskInput): Task {
  const clean = validateInput(input);
  return db.transaction(() => {
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, priority, deadline_at, scheduled_at, duration_mins, category,
        project, tags, recurrence, recurrence_interval_days, reminder_at, created_at)
      VALUES (@id, @title, @description, @priority, @deadlineAt, @scheduledAt, @durationMins, @category,
        @project, @tags, @recurrence, @recurrenceIntervalDays, @reminderAt, @createdAt)
    `).run({
      id, title: clean.title, description: clean.description ?? "", priority: clean.priority ?? "normal",
      deadlineAt: clean.deadlineAt ?? null, scheduledAt: clean.scheduledAt ?? null,
      durationMins: clean.durationMins ?? 30, category: clean.category ?? "",
      project: clean.project ?? "", tags: JSON.stringify(clean.tags ?? []),
      recurrence: clean.recurrence ?? "none",
      recurrenceIntervalDays: clean.recurrenceIntervalDays ?? 1,
      reminderAt: clean.reminderAt ?? null, createdAt: now,
    });
    replaceSubtasks(id, clean.subtasks ?? []);
    setTaskDependencies(id, clean.dependencies ?? []);
    db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, 'created', ?)").run(id, now);
    return getTask(id);
  })();
}

export function updateTask(id: string, input: TaskInput): Task {
  const clean = validateInput(input);
  const existing = getTask(id);
  return db.transaction(() => {
    const updatedSchedule = clean.scheduledAt === undefined ? existing.scheduledAt : clean.scheduledAt;
    db.prepare(`
      UPDATE tasks SET title = @title, description = @description, priority = @priority,
        deadline_at = @deadlineAt, scheduled_at = @scheduledAt, duration_mins = @durationMins,
        category = @category, recurrence = @recurrence, recurrence_interval_days = @recurrenceIntervalDays,
        project = @project, tags = @tags,
        reminder_at = @reminderAt,
        postpone_count = postpone_count + CASE WHEN @scheduledAt IS NOT scheduled_at THEN 1 ELSE 0 END,
        manual_order = NULL
      WHERE id = @id
    `).run({
      id, title: clean.title, description: clean.description ?? existing.description,
      priority: clean.priority ?? existing.priority,
      deadlineAt: clean.deadlineAt === undefined ? existing.deadlineAt : clean.deadlineAt,
      scheduledAt: updatedSchedule,
      durationMins: clean.durationMins ?? existing.durationMins,
      category: clean.category ?? existing.category,
      project: clean.project ?? existing.project,
      tags: JSON.stringify(clean.tags ?? existing.tags),
      recurrence: clean.recurrence ?? existing.recurrence,
      recurrenceIntervalDays: clean.recurrenceIntervalDays ?? existing.recurrenceIntervalDays,
      reminderAt: clean.reminderAt === undefined ? existing.reminderAt : clean.reminderAt,
    });
    if (clean.subtasks !== undefined) replaceSubtasks(id, clean.subtasks);
    if (clean.dependencies !== undefined) setTaskDependencies(id, clean.dependencies);
    if (updatedSchedule !== existing.scheduledAt) {
      db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, 'rescheduled', ?)").run(id, new Date().toISOString());
    }
    return getTask(id);
  })();
}

function activeRunElapsedSeconds(task: Task, nowMs: number): number {
  if (task.status !== "in_progress" || !task.startedAt) return 0;
  const rawElapsed = Math.max(0, Math.floor((nowMs - Date.parse(task.startedAt)) / 1000));
  const remainingBudget = Math.max(0, task.durationMins * 60 - task.timerSeconds);
  return Math.min(remainingBudget, rawElapsed);
}

export function pauseTaskTimer(id: string): Task {
  return db.transaction(() => {
    const existing = getTask(id);
    if (existing.status !== "in_progress" || !existing.startedAt) return existing;
    const elapsed = activeRunElapsedSeconds(existing, Date.now());
    const nextTimerSeconds = existing.timerSeconds + elapsed;
    db.prepare("UPDATE tasks SET timer_seconds = ?, started_at = NULL WHERE id = ?")
      .run(nextTimerSeconds, id);
    return getTask(id);
  })();
}

export function setTaskStatus(id: string, status: TaskStatus): Task {
  if (!["pending", "in_progress", "completed", "postponed"].includes(status)) throw new Error("Invalid task status.");
  return db.transaction(() => {
    const existing = getTask(id);
    if (status === "completed" && existing.status === "completed") return existing;
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const elapsed = activeRunElapsedSeconds(existing, nowDate.getTime());
    let nextTimerSeconds = existing.timerSeconds + elapsed;
    if (status === "in_progress" && existing.status !== "in_progress" && nextTimerSeconds >= existing.durationMins * 60) {
      nextTimerSeconds = 0;
    }
    db.prepare(`
      UPDATE tasks SET status = ?, completed_at = ?,
        started_at = ?,
        timer_seconds = ?,
        manual_order = NULL WHERE id = ?
    `).run(
      status,
      status === "completed" ? now : null,
      status === "in_progress" ? now : null,
      nextTimerSeconds,
      id,
    );
    db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, ?, ?)").run(id, status, now);
    if (status === "completed" && existing.recurrence !== "none") createNextRecurrence(existing, now);
    return getTask(id);
  })();
}

function createNextRecurrence(task: Task, completedAt: string): void {
  const nextDate = new Date(completedAt);
  if (task.recurrence === "daily") nextDate.setDate(nextDate.getDate() + 1);
  else if (task.recurrence === "weekly") nextDate.setDate(nextDate.getDate() + 7);
  else if (task.recurrence === "monthly") nextDate.setMonth(nextDate.getMonth() + 1);
  else if (task.recurrence === "custom") nextDate.setDate(nextDate.getDate() + task.recurrenceIntervalDays);
  const days = Math.max(1, Math.round((nextDate.getTime() - Date.parse(completedAt)) / 86_400_000));
  const advance = (value: string | null) => {
    if (!value) return null;
    const date = new Date(value);
    date.setDate(date.getDate() + days);
    return date.toISOString();
  };
  const next = {
    id: randomUUID(),
    title: task.title,
    description: task.description,
    priority: task.priority,
    deadlineAt: advance(task.deadlineAt),
    scheduledAt: advance(task.scheduledAt),
    durationMins: task.durationMins,
    category: task.category,
    project: task.project,
    tags: task.tags,
    recurrence: task.recurrence,
    recurrenceIntervalDays: task.recurrenceIntervalDays,
    reminderAt: advance(task.reminderAt),
    createdAt: completedAt,
  };
  db.prepare(`
    INSERT INTO tasks (id, title, description, priority, deadline_at, scheduled_at, duration_mins,
      category, project, tags, recurrence, recurrence_interval_days, reminder_at, created_at)
    VALUES (@id, @title, @description, @priority, @deadlineAt, @scheduledAt, @durationMins,
      @category, @project, @tags, @recurrence, @recurrenceIntervalDays, @reminderAt, @createdAt)
  `).run({ ...next, tags: JSON.stringify(next.tags) });
  replaceSubtasks(next.id, task.subtasks);
  setTaskDependencies(next.id, task.dependencies);
  db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, 'created', ?)")
    .run(next.id, completedAt);
}

export function reorderTasks(ids: string[]): void {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) {
    throw new Error("Task ordering must contain unique task IDs.");
  }
  const update = db.prepare("UPDATE tasks SET manual_order = ? WHERE id = ?");
  db.transaction((taskIds: string[]) => taskIds.forEach((id, index) => update.run(index, id)))(ids);
}

export function replaceSubtasks(taskId: string, subtasks: SubtaskInput[]): Task["subtasks"] {
  if (!Array.isArray(subtasks) || subtasks.some(item => !item.title.trim() || item.title.length > 200)) {
    throw new Error("Subtask titles must be between 1 and 200 characters.");
  }
  const rows = subtasks.map((item, index) => ({
    id: item.id || randomUUID(), title: item.title.trim(), completed: item.completed ? 1 : 0, order: index,
  }));
  db.transaction(() => {
    db.prepare("DELETE FROM subtasks WHERE task_id = ?").run(taskId);
    const insert = db.prepare("INSERT INTO subtasks (id, task_id, title, completed, manual_order) VALUES (?, ?, ?, ?, ?)");
    rows.forEach(item => insert.run(item.id, taskId, item.title, item.completed, item.order));
  })();
  return rows.map(({ id, title, completed }) => ({ id, title, completed: Boolean(completed) }));
}

export function setTaskDependencies(taskId: string, dependencies: string[]): void {
  if (!Array.isArray(dependencies) || dependencies.some(id => typeof id !== "string" || id === taskId)) {
    throw new Error("Task dependencies are invalid.");
  }
  db.transaction(() => {
    db.prepare("DELETE FROM task_dependencies WHERE task_id = ?").run(taskId);
    const insert = db.prepare("INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)");
    dependencies.forEach(id => insert.run(taskId, id));
  })();
}

export function recordFocusSession(taskId: string | null, durationSeconds: number, completed: boolean): FocusSession {
  if (!Number.isInteger(durationSeconds) || durationSeconds < 0) throw new Error("Focus duration is invalid.");
  const endedAt = new Date();
  const session: FocusSession = {
    id: randomUUID(),
    taskId,
    startedAt: new Date(endedAt.getTime() - durationSeconds * 1000).toISOString(),
    endedAt: endedAt.toISOString(),
    durationSeconds,
    completed,
  };
  db.prepare(`
    INSERT INTO focus_sessions (id, task_id, started_at, ended_at, duration_seconds, completed)
    VALUES (@id, @taskId, @startedAt, @endedAt, @durationSeconds, @completed)
  `).run({ ...session, completed: completed ? 1 : 0 });
  return session;
}

export function listFocusSessions(): FocusSession[] {
  return (db.prepare("SELECT * FROM focus_sessions ORDER BY started_at DESC").all() as Record<string, unknown>[])
    .map(row => ({
      id: String(row.id),
      taskId: row.task_id === null ? null : String(row.task_id),
      startedAt: String(row.started_at),
      endedAt: String(row.ended_at),
      durationSeconds: Number(row.duration_seconds),
      completed: Boolean(row.completed),
    }));
}

export function getTaskActivity(): TaskActivity[] {
  return (db.prepare(`
    SELECT history.task_id, tasks.title, tasks.category, tasks.priority, tasks.scheduled_at,
      tasks.deadline_at, history.event, history.occurred_at
    FROM task_history AS history
    JOIN tasks ON tasks.id = history.task_id
    WHERE history.event IN ('created', 'completed')
    ORDER BY history.occurred_at DESC
  `).all() as Record<string, unknown>[]).map(row => ({
    taskId: String(row.task_id),
    title: String(row.title),
    category: String(row.category ?? ""),
    priority: row.priority as Priority,
    scheduledAt: row.scheduled_at as string | null,
    deadlineAt: row.deadline_at as string | null,
    event: row.event as TaskActivity["event"],
    occurredAt: String(row.occurred_at),
  }));
}

export function exportTaskData(): Task[] {
  const now = new Date();
  refreshDailyTasks(now);
  const [start, end] = localDayRange(now);
  const completedToday = completedTaskIdsForDay(start, end);
  return (db.prepare("SELECT * FROM tasks ORDER BY created_at").all() as Record<string, unknown>[])
    .map(row => rowToTask(row, completedToday.has(String(row.id))));
}

export function importTaskData(value: unknown): number {
  const rows = Array.isArray(value) ? value
    : value && typeof value === "object" && "tasks" in value && Array.isArray(value.tasks) ? value.tasks
      : null;
  if (!rows) throw new Error("The selected file does not contain a TASKLINE task list.");
  const clean = rows.map((row: unknown) => {
    if (!row || typeof row !== "object" || typeof (row as { title?: unknown }).title !== "string") {
      throw new Error("The selected file contains an invalid task.");
    }
    const task = row as Partial<Task> & TaskInput;
    const input = validateInput(task);
    const status = task.status && ["pending", "in_progress", "completed", "postponed"].includes(task.status)
      ? task.status : "pending";
    const validDate = (date: string | null | undefined, fallback: string | null): string | null =>
      date && Number.isFinite(Date.parse(date)) ? date : fallback;
    return {
      input,
      status,
      createdAt: validDate(task.createdAt, new Date().toISOString())!,
      completedAt: status === "completed" ? validDate(task.completedAt, new Date().toISOString()) : null,
      startedAt: validDate(task.startedAt, null),
      postponeCount: Number.isInteger(task.postponeCount) && (task.postponeCount ?? 0) >= 0 ? task.postponeCount! : 0,
      manualOrder: Number.isInteger(task.manualOrder) ? task.manualOrder : null,
      subtasks: task.subtasks ?? [],
      dependencies: task.dependencies ?? [],
    };
  });
  const insert = db.prepare(`
    INSERT INTO tasks (id, title, description, priority, deadline_at, scheduled_at, duration_mins,
      category, project, tags, recurrence, recurrence_interval_days, status, reminder_at, created_at,
      completed_at, started_at, postpone_count, manual_order)
    VALUES (@id, @title, @description, @priority, @deadlineAt, @scheduledAt, @durationMins,
      @category, @project, @tags, @recurrence, @recurrenceIntervalDays, @status, @reminderAt,
      @createdAt, @completedAt, @startedAt, @postponeCount, @manualOrder)
  `);
  const history = db.prepare("INSERT INTO task_history (task_id, event, occurred_at) VALUES (?, ?, ?)");
  const insertAll = db.transaction((items: typeof clean) => {
    for (const item of items) {
      const id = randomUUID();
      const now = new Date().toISOString();
      insert.run({
        id, title: item.input.title, description: item.input.description ?? "",
        priority: item.input.priority ?? "normal", deadlineAt: item.input.deadlineAt ?? null,
        scheduledAt: item.input.scheduledAt ?? null, durationMins: item.input.durationMins ?? 30,
        category: item.input.category ?? "", recurrence: item.input.recurrence ?? "none",
        project: item.input.project ?? "", tags: JSON.stringify(item.input.tags ?? []),
        recurrenceIntervalDays: item.input.recurrenceIntervalDays ?? 1,
        status: item.status, reminderAt: item.input.reminderAt ?? null, createdAt: item.createdAt,
        completedAt: item.completedAt, startedAt: item.startedAt, postponeCount: item.postponeCount,
        manualOrder: item.manualOrder ?? null,
      });
      history.run(id, "imported", now);
      if (item.status === "completed" && item.completedAt) history.run(id, "completed", item.completedAt);
      replaceSubtasks(id, item.subtasks);
      setTaskDependencies(id, item.dependencies);
    }
  });
  insertAll(clean);
  return clean.length;
}

export async function createDatabaseBackup(path: string): Promise<void> {
  await db.backup(path);
}

export function restoreDatabaseBackup(path: string): void {
  if (!sqlJs) throw new Error("SQLite is not initialized.");
  if (path === databasePath) throw new Error("Choose a backup file instead of the active database.");
  const backup = new SqlDatabase(new sqlJs.Database(readFileSync(path)), path, false);
  try {
    const integrity = backup.pragma("integrity_check") as { integrity_check: string }[];
    if (integrity[0]?.integrity_check !== "ok") throw new Error("The selected backup is damaged.");
    backup.prepare("SELECT id, title FROM tasks LIMIT 1").get();
  } finally {
    backup.close();
  }
  db.close();
  try {
    writeFileAtomicallyOrInPlace(databasePath, readFileSync(path));
  } catch (error) {
    try {
      copyFileSync(path, databasePath);
    } catch {
      initializeDatabase();
      throw error;
    }
  }
  initializeDatabase();
}

export function clearTaskData(): void {
  db.transaction(() => {
    db.prepare("DELETE FROM task_history").run();
    db.prepare("DELETE FROM tasks").run();
    db.prepare("DELETE FROM notification_history").run();
  })();
}

export function deleteTask(id: string): void {
  const result = db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  if (result.changes === 0) throw new Error("Task not found.");
}

export function getTask(id: string): Task {
  const now = new Date();
  refreshDailyTasks(now);
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error("Task not found.");
  const [start, end] = localDayRange(now);
  return rowToTask(row, completedTaskIdsForDay(start, end).has(id));
}

export function getSettings(): AppSettings {
  const rows = db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  return { ...defaults, ...Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)])) } as AppSettings;
}

export function updateSettings(update: Partial<AppSettings>): AppSettings {
  const allowed = Object.keys(defaults) as (keyof AppSettings)[];
  const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const updates: [keyof AppSettings, unknown][] = [];
  for (const [key, value] of Object.entries(update)) {
    if (!allowed.includes(key as keyof AppSettings)) throw new Error(`Unknown setting: ${key}.`);
    const setting = key as keyof AppSettings;
    if (typeof value !== typeof defaults[setting]) throw new Error(`Invalid value for setting: ${key}.`);
    if (setting === "defaultPriority" && !["low", "normal", "high", "critical"].includes(String(value))) {
      throw new Error("Invalid default task priority.");
    }
    if (setting.endsWith("Hour") && (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 23)) {
      throw new Error("Hours must be whole numbers between 0 and 23.");
    }
    if (setting === "reminderFrequencyMins" && ![30, 60, 90, 120].includes(Number(value))) {
      throw new Error("Choose a supported reminder frequency.");
    }
    if (setting === "defaultDurationMins" && (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 10080)) {
      throw new Error("Default duration must be between 1 minute and 7 days.");
    }
    if (setting === "interfaceScale" && (!Number.isFinite(value) || Number(value) < 0.9 || Number(value) > 1.3)) {
      throw new Error("Interface size must be between 90% and 130%.");
    }
    updates.push([setting, value]);
  }
  db.transaction(() => updates.forEach(([key, value]) => set.run(key, JSON.stringify(value))))();
  return getSettings();
}

export function getStats(): TaskStats {
  const now = new Date();
  refreshDailyTasks(now);
  const rows = db.prepare("SELECT * FROM tasks").all() as Record<string, unknown>[];
  const tasks = rows.map(row => rowToTask(row, false));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfWeek = today - ((now.getDay() + 6) % 7) * 86_400_000;
  const completedTaskIds = new Set((db.prepare(`
    SELECT task_id AS id FROM task_history WHERE event = 'completed'
    UNION SELECT id FROM tasks WHERE completed_at IS NOT NULL
  `).all() as { id: string }[]).map(row => row.id));
  const [todayStart, todayEnd] = localDayRange(now);
  const completedToday = completedTaskIdsForDay(todayStart, todayEnd).size;
  const completedThisWeek = new Set((db.prepare(`
    SELECT task_id AS id FROM task_history WHERE event = 'completed' AND occurred_at >= ?
    UNION SELECT id FROM tasks WHERE completed_at >= ?
  `).all(new Date(startOfWeek).toISOString(), new Date(startOfWeek).toISOString()) as { id: string }[]).map(row => row.id)).size;
  const active = tasks.filter(task => task.status !== "completed");
  const nowMs = Date.now();
  const timerDurationsMins = tasks
    .map(task => (task.timerSeconds + activeRunElapsedSeconds(task, nowMs)) / 60)
    .filter(minutes => minutes > 0);
  return {
    total: tasks.length,
    completed: completedTaskIds.size,
    active: active.length,
    overdue: active.filter(task => task.deadlineAt && Date.parse(task.deadlineAt) < Date.now()).length,
    completedToday,
    completedThisWeek,
    completionRate: tasks.length ? Math.round(completedTaskIds.size / tasks.length * 100) : 0,
    averageCompletionMins: timerDurationsMins.length
      ? Math.round(timerDurationsMins.reduce((sum, duration) => sum + duration, 0) / timerDurationsMins.length)
      : null,
  };
}

export function wasNotificationSent(fingerprint: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM notification_history WHERE fingerprint = ?").get(fingerprint));
}

export function recordNotification(fingerprint: string, kind: string, taskId?: string): void {
  db.prepare("INSERT OR IGNORE INTO notification_history (fingerprint, kind, task_id, sent_at) VALUES (?, ?, ?, ?)")
    .run(fingerprint, kind, taskId ?? null, new Date().toISOString());
}

export function getNotificationCount(kind: string): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM notification_history WHERE kind = ?").get(kind) as { count: number };
  return row.count;
}

export function closeDatabase(): void {
  if (db?.open) db.close();
}
