import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, screen, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { safeStorage } from "electron";
import { join } from "node:path";
import {
  clearTaskData,
  closeDatabase,
  createDatabaseBackup,
  createTask,
  deleteTask,
  exportTaskData,
  getSettings,
  getStats,
  getTaskActivity,
  initializeDatabase,
  initializeSqlJs,
  listFocusSessions,
  listTasks,
  importTaskData,
  pauseTaskTimer,
  recordFocusSession,
  replaceSubtasks,
  recordNotification,
  reorderTasks,
  restoreDatabaseBackup,
  setTaskStatus,
  setTaskDependencies,
  updateSettings,
  updateTask,
  wasNotificationSent,
} from "./database";
import { popupBounds, startNotificationService, stopNotificationService } from "./notifications";
import type { AppSettings, MiniTimerAction, MiniTimerState, ReminderPayload, SubtaskInput, TaskInput, TaskStatus } from "../shared/types";

let mainWindow: BrowserWindow | null = null;
let reminderWindow: BrowserWindow | null = null;
let timerWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let pendingReminder: ReminderPayload | null = null;
let currentMiniTimer: MiniTimerState | null = null;
let reminderHideTimer: NodeJS.Timeout | undefined;
let reminderExitTimer: NodeJS.Timeout | undefined;
let pendingAuthCallback: string | null = null;
let taskTimerCheck: NodeJS.Timeout | undefined;

const reminderLifetimeMs = 30_000;
const reminderExitAnimationMs = 250;

app.setName("taskline");
const userDataPath = process.env.TEMPO_USER_DATA ?? join(app.getPath("appData"), "taskline");
mkdirSync(userDataPath, { recursive: true });
app.setPath("userData", userDataPath);

function updateStartupSetting(enabled: boolean, startMinimized: boolean): void {
  app.setLoginItemSettings({ openAtLogin: enabled, args: startMinimized ? ["--hidden"] : [] });
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 640,
    autoHideMenuBar: true,
    show: !process.argv.includes("--hidden") && !getSettings().startMinimized,
    backgroundColor: "#0b0d12",
    title: "TEMPO",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setMenuBarVisibility(false);
  window.removeMenu();
  if (process.env.VITE_DEV_SERVER_URL) {
    void window.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void window.loadFile(join(__dirname, "../../dist/index.html"));
  }
  window.on("minimize", () => {
    syncFloatingTimerVisibility();
  });
  window.on("hide", () => {
    syncFloatingTimerVisibility();
  });
  window.on("restore", () => {
    syncFloatingTimerVisibility();
  });
  window.on("show", () => {
    syncFloatingTimerVisibility();
  });
  window.on("close", event => {
    if (!quitting && getSettings().minimizeToTray) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
    syncFloatingTimerVisibility();
  });
  return window;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
  mainWindow.show();
  mainWindow.focus();
}

function dismissReminder(): void {
  if (!reminderWindow || reminderWindow.isDestroyed()) return;
  if (reminderHideTimer) clearTimeout(reminderHideTimer);
  reminderHideTimer = undefined;
  if (reminderExitTimer) clearTimeout(reminderExitTimer);
  reminderWindow.webContents.send("reminder:hide");
  reminderExitTimer = setTimeout(() => {
    reminderExitTimer = undefined;
    if (reminderWindow && !reminderWindow.isDestroyed()) reminderWindow.hide();
  }, reminderExitAnimationMs);
}

function configureAutoUpdates(): void {
  if (!app.isPackaged) return;
  autoUpdater.on("error", error => console.error("TASKLINE auto-update error:", error));
  autoUpdater.on("update-downloaded", update => {
    mainWindow?.webContents.send("update:available", update.version);
  });
  void autoUpdater.checkForUpdatesAndNotify().catch(error => {
    console.error("TASKLINE auto-update check failed:", error);
  });
}

function handleAuthCallback(value: string): void {
  let url: URL;
  try { url = new URL(value); }
  catch { return; }
  if (url.protocol !== "tempo:" || url.hostname !== "auth" || url.pathname !== "/callback") return;
  pendingAuthCallback = value;
  mainWindow?.webContents.send("auth:callback-available");
  showMainWindow();
}

function checkTaskTimers(): void {
  for (const task of listTasks()) {
    if (task.status !== "in_progress" || !task.startedAt) continue;
    const remainingMs = task.durationMins * 60_000 - task.timerSeconds * 1000 - (Date.now() - Date.parse(task.startedAt));
    if (remainingMs > 0) continue;
    const fingerprint = `task-timer:${task.id}:${task.startedAt}:${task.durationMins}:${task.timerSeconds}`;
    if (wasNotificationSent(fingerprint)) continue;
    recordNotification(fingerprint, "task_timer", task.id);
    if (!mainWindow?.isVisible() && Notification.isSupported()) {
      const notification = new Notification({
        title: `Time is up: ${task.title}`,
        body: "Have you finished this task? Open TEMPO to update its status.",
      });
      notification.on("click", showMainWindow);
      notification.show();
    }
  }
}

function createTray(): void {
  const image = nativeImage.createFromPath(join(__dirname, "../../assets/tempo-icon.png")).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.setToolTip("TEMPO");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open TEMPO", click: showMainWindow },
    { label: "Remind me in 10 minutes", click: () => { if (pendingReminder) setTimeout(() => showReminder(pendingReminder!), 10 * 60_000); } },
    { type: "separator" },
    { label: "Exit", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", showMainWindow);
}

function miniTimerBounds(scale: number): { x: number; y: number; width: number; height: number } {
  const workArea = screen.getPrimaryDisplay().workArea;
  const width = Math.min(workArea.width - 24, Math.round(460 * scale));
  const height = Math.round(70 * scale);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: workArea.y + 12,
    width,
    height,
  };
}

function createTimerWindow(): BrowserWindow {
  const bounds = miniTimerBounds(getSettings().interfaceScale);
  const window = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (process.env.VITE_DEV_SERVER_URL) {
    void window.loadURL(`${process.env.VITE_DEV_SERVER_URL}?timer=1`);
  } else {
    void window.loadFile(join(__dirname, "../../dist/index.html"), { query: { timer: "1" } });
  }
  window.on("closed", () => {
    if (timerWindow === window) timerWindow = null;
  });
  return window;
}

function syncFloatingTimerVisibility(): void {
  const mainHidden = !mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || !mainWindow.isVisible();
  if (mainHidden && currentMiniTimer) {
    if (!timerWindow || timerWindow.isDestroyed()) timerWindow = createTimerWindow();
    timerWindow.setBounds(miniTimerBounds(getSettings().interfaceScale));
    const pushState = () => {
      if (timerWindow && !timerWindow.isDestroyed()) {
        timerWindow.webContents.send("mini-timer:update", currentMiniTimer);
      }
    };
    if (timerWindow.webContents.isLoading()) {
      timerWindow.webContents.once("did-finish-load", pushState);
    } else {
      pushState();
    }
    if (!timerWindow.isVisible()) timerWindow.showInactive();
  } else if (timerWindow && !timerWindow.isDestroyed() && timerWindow.isVisible()) {
    timerWindow.hide();
  }
}

function createReminderWindow(): BrowserWindow {
  const bounds = popupBounds(getSettings().interfaceScale);
  const window = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setAlwaysOnTop(true, "floating");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  if (process.env.VITE_DEV_SERVER_URL) {
    void window.loadURL(`${process.env.VITE_DEV_SERVER_URL}?popup=1`);
  } else {
    void window.loadFile(join(__dirname, "../../dist/index.html"), { query: { popup: "1" } });
  }
  return window;
}

function showReminder(reminder: ReminderPayload): void {
  pendingReminder = reminder;
  if (!reminderWindow || reminderWindow.isDestroyed()) reminderWindow = createReminderWindow();
  if (reminderHideTimer) clearTimeout(reminderHideTimer);
  reminderHideTimer = undefined;
  if (reminderExitTimer) clearTimeout(reminderExitTimer);
  reminderExitTimer = undefined;
  const bounds = popupBounds(getSettings().interfaceScale);
  reminderWindow.setBounds(bounds);
  if (reminderWindow.webContents.isLoading()) {
    reminderWindow.webContents.once("did-finish-load", () => {
      reminderWindow?.webContents.send("reminder:show", reminder);
    });
  } else {
    reminderWindow.webContents.send("reminder:show", reminder);
  }
  reminderWindow.showInactive();
  reminderHideTimer = setTimeout(dismissReminder, reminderLifetimeMs);
}

function registerIpc(): void {
  ipcMain.handle("tasks:list", () => listTasks());
  ipcMain.handle("tasks:create", (_event, input: TaskInput) => createTask(input));
  ipcMain.handle("tasks:update", (_event, id: string, input: TaskInput) => updateTask(id, input));
  ipcMain.handle("tasks:status", (_event, id: string, status: TaskStatus) => setTaskStatus(id, status));
  ipcMain.handle("tasks:pause-timer", (_event, id: string) => pauseTaskTimer(id));
  ipcMain.handle("tasks:delete", (_event, id: string) => deleteTask(id));
  ipcMain.handle("tasks:reorder", (_event, ids: string[]) => reorderTasks(ids));
  ipcMain.handle("settings:get", () => getSettings());
  ipcMain.handle("settings:update", (_event, settings: Partial<AppSettings>) => {
    const saved = updateSettings(settings);
    if (process.platform !== "linux") updateStartupSetting(saved.launchOnStartup, saved.startMinimized);
    return saved;
  });
  ipcMain.handle("stats:get", () => getStats());
  ipcMain.handle("activity:get", () => getTaskActivity());
  ipcMain.handle("focus:list", () => listFocusSessions());
  ipcMain.handle("focus:record", (_event, taskId: string | null, seconds: number, completed: boolean) =>
    recordFocusSession(taskId, seconds, completed));
  ipcMain.handle("subtasks:replace", (_event, taskId: string, subtasks: SubtaskInput[]) =>
    replaceSubtasks(taskId, subtasks));
  ipcMain.handle("dependencies:set", (_event, taskId: string, dependencies: string[]) =>
    setTaskDependencies(taskId, dependencies));
  ipcMain.handle("auth:take-callback", () => {
    const callback = pendingAuthCallback;
    pendingAuthCallback = null;
    return callback;
  });
  ipcMain.handle("auth:open-url", (_event, url: string) => shell.openExternal(url));
  ipcMain.handle("auth:get", async (_event, key: string) => {
    const path = join(app.getPath("userData"), "tempo-auth.json");
    if (!existsSync(path)) return null;
    const values = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
    const encrypted = values[key];
    if (!encrypted || !safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
  });
  ipcMain.handle("auth:set", async (_event, key: string, value: string) => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Secure credential storage is unavailable on this device.");
    const path = join(app.getPath("userData"), "tempo-auth.json");
    let values: Record<string, string> = {};
    if (existsSync(path)) values = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
    values[key] = safeStorage.encryptString(value).toString("base64");
    await writeFile(path, JSON.stringify(values), "utf8");
  });
  ipcMain.handle("auth:remove", async (_event, key: string) => {
    const path = join(app.getPath("userData"), "tempo-auth.json");
    if (!existsSync(path)) return;
    const values = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
    delete values[key];
    await writeFile(path, JSON.stringify(values), "utf8");
  });
  ipcMain.handle("data:export", async () => {
    const result = await dialog.showSaveDialog({
      title: "Export TASKLINE tasks",
      defaultPath: "taskline-tasks.json",
      filters: [{ name: "TASKLINE task export", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePath) return false;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(result.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), tasks: exportTaskData() }, null, 2), "utf8");
    return true;
  });
  ipcMain.handle("data:import", async () => {
    const result = await dialog.showOpenDialog({
      title: "Import TASKLINE tasks",
      properties: ["openFile"],
      filters: [{ name: "TASKLINE task export", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePaths[0]) return 0;
    const content = await readFile(result.filePaths[0], "utf8");
    let data: unknown;
    try { data = JSON.parse(content); }
    catch { throw new Error("The selected file is not valid JSON."); }
    return importTaskData(data);
  });
  ipcMain.handle("data:backup", async () => {
    const result = await dialog.showSaveDialog({
      title: "Create a TASKLINE backup",
      defaultPath: "taskline-backup.sqlite",
      filters: [{ name: "SQLite backup", extensions: ["sqlite"] }],
    });
    if (result.canceled || !result.filePath) return false;
    await createDatabaseBackup(result.filePath);
    return true;
  });
  ipcMain.handle("data:restore", async () => {
    const result = await dialog.showOpenDialog({
      title: "Restore a TASKLINE backup",
      properties: ["openFile"],
      filters: [{ name: "SQLite backup", extensions: ["sqlite", "db"] }],
    });
    if (result.canceled || !result.filePaths[0]) return false;
    restoreDatabaseBackup(result.filePaths[0]);
    return true;
  });
  ipcMain.handle("data:clear", () => clearTaskData());
  ipcMain.handle("reminder:snooze", () => {
    if (pendingReminder) setTimeout(() => showReminder(pendingReminder!), 10 * 60_000);
  });
  ipcMain.on("reminder:resize", (event, height: number) => {
    if (!Number.isFinite(height) || height <= 0 ||
      !reminderWindow || reminderWindow.isDestroyed() || event.sender !== reminderWindow.webContents) return;
    reminderWindow.setBounds(popupBounds(getSettings().interfaceScale, height));
  });
  ipcMain.on("window:dismiss", dismissReminder);
  ipcMain.on("window:open-main", () => {
    dismissReminder();
    showMainWindow();
  });
  ipcMain.on("mini-timer:sync", (_event, state: MiniTimerState | null) => {
    currentMiniTimer = state;
    syncFloatingTimerVisibility();
  });
  ipcMain.on("mini-timer:action", (_event, action: MiniTimerAction) => {
    if (action.type === "open") {
      showMainWindow();
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("mini-timer:action", action);
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const callback = argv.find(argument => argument.startsWith("tempo://"));
    if (callback) handleAuthCallback(callback);
    else showMainWindow();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleAuthCallback(url);
  });
  app.whenReady().then(async () => {
    app.setAppUserModelId("com.taskline.tempo");
    app.setAsDefaultProtocolClient("tempo");
    await initializeSqlJs();
    initializeDatabase();
    const settings = getSettings();
    if (process.platform !== "linux") updateStartupSetting(settings.launchOnStartup, settings.startMinimized);
    Menu.setApplicationMenu(null);
    registerIpc();
    configureAutoUpdates();
    createTray();
    mainWindow = createMainWindow();
    startNotificationService(showReminder, showMainWindow, () => Boolean(mainWindow?.isVisible()));
    const callback = process.argv.find(argument => argument.startsWith("tempo://"));
    if (callback) handleAuthCallback(callback);
    taskTimerCheck = setInterval(checkTaskTimers, 5_000);
    checkTaskTimers();
    app.on("activate", showMainWindow);
  }).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox("TEMPO startup failed", message);
    app.quit();
  });
  app.on("before-quit", () => {
    quitting = true;
    if (taskTimerCheck) clearInterval(taskTimerCheck);
    stopNotificationService();
    if (reminderHideTimer) clearTimeout(reminderHideTimer);
    if (reminderExitTimer) clearTimeout(reminderExitTimer);
    if (timerWindow && !timerWindow.isDestroyed()) timerWindow.destroy();
    closeDatabase();
    tray?.destroy();
  });
}

