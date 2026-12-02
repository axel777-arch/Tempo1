import { contextBridge, ipcRenderer } from "electron";
import type {
  AppSettings, MiniTimerAction, MiniTimerState, ReminderPayload, SubtaskInput, TaskInput, TaskStatus,
} from "../shared/types";

contextBridge.exposeInMainWorld("tempo", {
  listTasks: () => ipcRenderer.invoke("tasks:list"),
  createTask: (input: TaskInput) => ipcRenderer.invoke("tasks:create", input),
  updateTask: (id: string, input: TaskInput) => ipcRenderer.invoke("tasks:update", id, input),
  setTaskStatus: (id: string, status: TaskStatus) => ipcRenderer.invoke("tasks:status", id, status),
  pauseTaskTimer: (id: string) => ipcRenderer.invoke("tasks:pause-timer", id),
  deleteTask: (id: string) => ipcRenderer.invoke("tasks:delete", id),
  reorderTasks: (ids: string[]) => ipcRenderer.invoke("tasks:reorder", ids),
  replaceSubtasks: (taskId: string, subtasks: SubtaskInput[]) => ipcRenderer.invoke("subtasks:replace", taskId, subtasks),
  setTaskDependencies: (taskId: string, dependencies: string[]) => ipcRenderer.invoke("dependencies:set", taskId, dependencies),
  recordFocusSession: (taskId: string | null, seconds: number, completed: boolean) =>
    ipcRenderer.invoke("focus:record", taskId, seconds, completed),
  listFocusSessions: () => ipcRenderer.invoke("focus:list"),
  exportTasks: () => ipcRenderer.invoke("data:export"),
  importTasks: () => ipcRenderer.invoke("data:import"),
  createBackup: () => ipcRenderer.invoke("data:backup"),
  restoreBackup: () => ipcRenderer.invoke("data:restore"),
  clearData: () => ipcRenderer.invoke("data:clear"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  updateSettings: (settings: Partial<AppSettings>) => ipcRenderer.invoke("settings:update", settings),
  getStats: () => ipcRenderer.invoke("stats:get"),
  getTaskActivity: () => ipcRenderer.invoke("activity:get"),
  getAuthStorageItem: (key: string) => ipcRenderer.invoke("auth:get", key),
  setAuthStorageItem: (key: string, value: string) => ipcRenderer.invoke("auth:set", key, value),
  removeAuthStorageItem: (key: string) => ipcRenderer.invoke("auth:remove", key),
  openAuthUrl: (url: string) => ipcRenderer.invoke("auth:open-url", url),
  takeAuthCallback: () => ipcRenderer.invoke("auth:take-callback"),
  onAuthCallbackAvailable: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("auth:callback-available", listener);
    return () => ipcRenderer.removeListener("auth:callback-available", listener);
  },
  onUpdateAvailable: (callback: (version: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, version: string) => callback(version);
    ipcRenderer.on("update:available", listener);
    return () => ipcRenderer.removeListener("update:available", listener);
  },
  snoozeReminder: () => ipcRenderer.invoke("reminder:snooze"),
  resizeReminder: (height: number) => ipcRenderer.send("reminder:resize", height),
  dismissWindow: () => ipcRenderer.send("window:dismiss"),
  openMain: () => ipcRenderer.send("window:open-main"),
  onReminder: (callback: (reminder: ReminderPayload) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, reminder: ReminderPayload) => callback(reminder);
    ipcRenderer.on("reminder:show", listener);
    return () => ipcRenderer.removeListener("reminder:show", listener);
  },
  onReminderHide: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("reminder:hide", listener);
    return () => ipcRenderer.removeListener("reminder:hide", listener);
  },
  syncMiniTimer: (state: MiniTimerState | null) => ipcRenderer.send("mini-timer:sync", state),
  onMiniTimer: (callback: (state: MiniTimerState | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: MiniTimerState | null) => callback(state);
    ipcRenderer.on("mini-timer:update", listener);
    return () => ipcRenderer.removeListener("mini-timer:update", listener);
  },
  sendMiniTimerAction: (action: MiniTimerAction) => ipcRenderer.send("mini-timer:action", action),
  onMiniTimerAction: (callback: (action: MiniTimerAction) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: MiniTimerAction) => callback(action);
    ipcRenderer.on("mini-timer:action", listener);
    return () => ipcRenderer.removeListener("mini-timer:action", listener);
  },
});
