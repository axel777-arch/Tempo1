using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Globalization;
using Microsoft.Win32;

namespace TempoDesktop;

internal sealed class DesktopApi
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly string[] ReminderMessages =
    [
        "An hour has passed. What's your next move?",
        "Small progress is still progress. Keep going.",
        "It's time to refocus.",
        "One task at a time. Start now.",
        "Your priorities haven't changed. Continue.",
        "A little progress now makes tomorrow easier."
    ];

    private readonly TaskDatabase database;
    private readonly MainForm rendererWindow;
    private readonly MainForm mainWindow;
    private readonly string userDataPath;
    private DateTime lastHourlyAt = DateTime.MinValue;
    private int messageIndex;
    private int specialNotificationsThisCycle;

    public DesktopApi(TaskDatabase database, MainForm rendererWindow, MainForm mainWindow, string userDataPath)
    {
        this.database = database;
        this.rendererWindow = rendererWindow;
        this.mainWindow = mainWindow;
        this.userDataPath = userDataPath;
        messageIndex = database.GetNotificationCount("hourly") - 1;
    }

    public object? Invoke(string method, JsonElement args)
    {
        var first = args.GetArrayLength() > 0 ? args[0] : default;
        var second = args.GetArrayLength() > 1 ? args[1] : default;
        var third = args.GetArrayLength() > 2 ? args[2] : default;
        return method switch
        {
            "listTasks" => database.ListTasks(),
            "createTask" => database.CreateTask(first),
            "updateTask" => database.UpdateTask(StringArg(first), second),
            "setTaskStatus" => database.SetTaskStatus(StringArg(first), StringArg(second)),
            "deleteTask" => DeleteTask(StringArg(first)),
            "reorderTasks" => ReorderTasks(first),
            "replaceSubtasks" => database.ReplaceSubtasks(StringArg(first), second),
            "setTaskDependencies" => SetDependencies(StringArg(first), second),
            "recordFocusSession" => database.RecordFocusSession(NullableStringArg(first), IntArg(second), BoolArg(third)),
            "listFocusSessions" => database.ListFocusSessions(),
            "exportTasks" => ExportTasks(),
            "importTasks" => ImportTasks(),
            "createBackup" => CreateBackup(),
            "restoreBackup" => RestoreBackup(),
            "clearData" => ClearData(),
            "getSettings" => database.GetSettings(),
            "updateSettings" => UpdateSettings(first),
            "getStats" => database.GetStats(),
            "getTaskActivity" => database.GetTaskActivity(),
            "getAuthStorageItem" => GetAuthStorageItem(StringArg(first)),
            "setAuthStorageItem" => SetAuthStorageItem(StringArg(first), StringArg(second)),
            "removeAuthStorageItem" => RemoveAuthStorageItem(StringArg(first)),
            "openAuthUrl" => OpenAuthUrl(StringArg(first)),
            "takeAuthCallback" => mainWindow.TakeAuthCallback(),
            "snoozeReminder" => SnoozeReminder(),
            "resizeReminder" => ResizeReminder(IntArg(first)),
            "dismissWindow" => DismissWindow(),
            "openMain" => OpenMain(),
            _ => throw new InvalidOperationException($"Unknown desktop operation: {method}.")
        };
    }

    public List<ReminderPayload> EvaluateReminders()
    {
        var emitted = new List<ReminderPayload>();
        specialNotificationsThisCycle = 0;
        var settings = database.GetSettings();
        var now = DateTime.Now;
        var tasks = database.ListTasks();
        var active = tasks.Where(task => task.Status != "completed").ToList();
        var quiet = IsWithinHours(now.Hour, settings.QuietStartHour, settings.QuietEndHour);

        void Once(string fingerprint, string kind, string message, TaskItem? task = null)
        {
            if (specialNotificationsThisCycle >= 2 || database.WasNotificationSent(fingerprint)) return;
            database.RecordNotification(fingerprint, kind, task?.Id);
            specialNotificationsThisCycle++;
            emitted.Add(new ReminderPayload { Title = task?.Title ?? "TEMPO", Message = message, Task = task, Kind = kind });
        }

        if (settings.OverdueReminders && !quiet)
        {
            var overdue = active.Where(task => task.DeadlineAt is not null && ParseDate(task.DeadlineAt) < now)
                .OrderBy(task => ParseDate(task.DeadlineAt!)).FirstOrDefault();
            if (overdue is not null)
                Once($"overdue:{overdue.Id}:{DateKey(now)}", "overdue",
                    "This task is past its deadline. Reschedule it or make a little progress.", overdue);
        }

        if (settings.DeadlineReminders && !quiet)
        {
            var risky = active.FirstOrDefault(task => task.DeadlineAt is not null &&
                ParseDate(task.DeadlineAt) > now && (ParseDate(task.DeadlineAt) - now).TotalMinutes < task.DurationMins);
            if (risky is not null)
                Once($"risk:{risky.Id}:{DateKey(now)}", "risk",
                    $"Due soon with {risky.DurationMins} min estimated. The remaining time may be tight.", risky);
            foreach (var task in active.Where(task => task.DeadlineAt is not null))
            {
                var hours = (ParseDate(task.DeadlineAt!) - now).TotalHours;
                var thresholds = task.Priority switch
                {
                    "critical" => new[] { 24d, 6d, 1d, 1d / 6 },
                    "high" => new[] { 6d, 1d, 1d / 6 },
                    "normal" => new[] { 1d, 1d / 6 },
                    _ => new[] { 1d / 6 }
                };
                var threshold = thresholds.FirstOrDefault(value => hours <= value && hours > value - 1);
                if (threshold == 0) continue;
                var label = threshold >= 1 ? $"{threshold:0} hour{(threshold == 1 ? "" : "s")}" : "10 minutes";
                Once($"deadline:{task.Id}:{DateKey(now)}:{threshold.ToString(CultureInfo.InvariantCulture)}", "deadline",
                    $"Due in {label}. {task.DurationMins} min estimated. Consider starting now.", task);
            }
        }

        if (!quiet)
        {
            var postponed = active.FirstOrDefault(task => task.PostponeCount >= 3);
            if (postponed is not null)
                Once($"postponed:{postponed.Id}:{postponed.PostponeCount}", "missed",
                    "You have rescheduled this task several times. Consider setting aside time to finish it.", postponed);
        }

        if (settings.ScheduledReminders && !quiet)
        {
            foreach (var task in active.Where(task => task.ScheduledAt is not null))
            {
                var delta = (ParseDate(task.ScheduledAt!) - now).TotalMinutes;
                if (delta is >= 0 and <= 10)
                    Once($"scheduled:{task.Id}:{task.ScheduledAt}", "scheduled", $"Starting soon · {task.DurationMins} min estimated.", task);
                else if (delta is <= -30 and > -60)
                    Once($"missed:{task.Id}:{task.ScheduledAt}", "missed", "You planned to start this 30 minutes ago. Start now or reschedule?", task);
            }
        }

        if (!quiet)
        {
            foreach (var task in active.Where(task => task.ReminderAt is not null))
            {
                var delta = (ParseDate(task.ReminderAt!) - now).TotalMinutes;
                if (delta is >= 0 and <= 1)
                    Once($"custom:{task.Id}:{task.ReminderAt}", "scheduled", "Your custom reminder is due.", task);
            }
        }

        if (settings.DailyPlanning && !quiet && now.Hour is >= 8 and < 10)
        {
            var scheduledToday = active.Count(task => task.ScheduledAt is not null && ParseDate(task.ScheduledAt).Date == now.Date);
            var dueToday = active.Count(task => task.DeadlineAt is not null && ParseDate(task.DeadlineAt).Date == now.Date);
            Once($"planning:{DateKey(now)}", "planning", $"{scheduledToday} tasks scheduled today · {dueToday} due today.");
        }

        if (settings.EndOfDaySummary && !quiet && now.Hour == settings.EndOfDayHour && now.Minute < 5)
        {
            var stats = database.GetStats();
            var pending = active.Count(task => task.ScheduledAt is null || ParseDate(task.ScheduledAt).Date == now.Date);
            Once($"summary:{DateKey(now)}", "summary", $"{stats.CompletedToday} completed today · {pending} unfinished · {stats.Overdue} overdue.");
        }

        var hourlyDue = lastHourlyAt == DateTime.MinValue ||
            (now - lastHourlyAt).TotalMinutes >= settings.ReminderFrequencyMins;
        if (settings.HourlyReminders && IsWithinHours(now.Hour, settings.ReminderStartHour, settings.ReminderEndHour) &&
            !quiet && hourlyDue)
        {
            var fingerprint = $"hourly:{DateKey(now)}:{now.Hour}:{now.Minute / Math.Max(1, settings.ReminderFrequencyMins)}";
            if (!database.WasNotificationSent(fingerprint))
            {
                lastHourlyAt = now;
                database.RecordNotification(fingerprint, "hourly");
                messageIndex = (messageIndex + 1) % ReminderMessages.Length;
                var chosen = active.FirstOrDefault(task => task.Status == "in_progress") ?? active.FirstOrDefault();
                if (active.Count == 0 && tasks.Count > 0)
                    emitted.Add(new ReminderPayload { Title = "A clear slate.", Message = "All done for now. Take a moment to enjoy it.", Kind = "hourly" });
                else if (chosen is null)
                    emitted.Add(new ReminderPayload { Title = "Make room for what matters.", Message = "Add a task when you're ready to plan your day.", Kind = "hourly" });
                else
                {
                    var detail = chosen.DeadlineAt is not null ? $"Due {ParseDate(chosen.DeadlineAt).ToLocalTime():g}"
                        : chosen.ScheduledAt is not null ? $"Planned {ParseDate(chosen.ScheduledAt).ToLocalTime():g}"
                        : $"{chosen.DurationMins} min estimated";
                    emitted.Add(new ReminderPayload
                    {
                        Title = "A moment to refocus",
                        Message = $"{ReminderMessages[messageIndex]} {chosen.Title} · {detail}",
                        Task = chosen,
                        Kind = "hourly"
                    });
                }
            }
        }
        return emitted;
    }

    private object? UpdateSettings(JsonElement value)
    {
        var saved = database.UpdateSettings(value);
        ApplyStartupSetting(saved);
        return saved;
    }

    public static void ApplyStartupSetting(AppSettings settings) =>
        UpdateStartupSetting(settings.LaunchOnStartup, settings.StartMinimized);

    private static void UpdateStartupSetting(bool enabled, bool startMinimized)
    {
        using var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
        if (enabled)
            key.SetValue("TEMPO", Program.BuildLaunchCommand(startMinimized ? "--hidden" : null));
        else
            key.DeleteValue("TEMPO", false);
    }

    private object DeleteTask(string id) { database.DeleteTask(id); return new { }; }
    private object ReorderTasks(JsonElement ids) { database.ReorderTasks(ids); return new { }; }
    private object SetDependencies(string id, JsonElement items)
    {
        database.SetTaskDependencies(id, items);
        return new { };
    }
    private object ClearData() { database.ClearTaskData(); return new { }; }

    private bool ExportTasks()
    {
        using var dialog = new SaveFileDialog
        {
            Title = "Export TEMPO tasks", FileName = "tempo-tasks.json",
            Filter = "TEMPO task export (*.json)|*.json"
        };
        if (dialog.ShowDialog(mainWindow) != DialogResult.OK) return false;
        File.WriteAllText(dialog.FileName, JsonSerializer.Serialize(new
        {
            exportedAt = DateTime.UtcNow.ToString("O"),
            tasks = database.ExportTaskData()
        }, JsonOptions), new UTF8Encoding(false));
        return true;
    }

    private int ImportTasks()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Import TEMPO tasks", Filter = "TEMPO task export (*.json)|*.json",
            CheckFileExists = true, Multiselect = false
        };
        if (dialog.ShowDialog(mainWindow) != DialogResult.OK) return 0;
        using var document = JsonDocument.Parse(File.ReadAllText(dialog.FileName));
        return database.ImportTaskData(document.RootElement);
    }

    private bool CreateBackup()
    {
        using var dialog = new SaveFileDialog
        {
            Title = "Create a TEMPO backup", FileName = "tempo-backup.sqlite",
            Filter = "SQLite backup (*.sqlite)|*.sqlite"
        };
        if (dialog.ShowDialog(mainWindow) != DialogResult.OK) return false;
        database.CreateBackup(dialog.FileName);
        return true;
    }

    private bool RestoreBackup()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Restore a TEMPO backup", Filter = "SQLite backup (*.sqlite;*.db)|*.sqlite;*.db",
            CheckFileExists = true, Multiselect = false
        };
        if (dialog.ShowDialog(mainWindow) != DialogResult.OK) return false;
        database.RestoreBackup(dialog.FileName);
        return true;
    }

    private string? GetAuthStorageItem(string key)
    {
        ValidateAuthStorageKey(key);
        var storage = ReadAuthStorage();
        return storage.GetValueOrDefault(key);
    }

    private object SetAuthStorageItem(string key, string value)
    {
        ValidateAuthStorageKey(key);
        var storage = ReadAuthStorage();
        storage[key] = value;
        WriteAuthStorage(storage);
        return new { };
    }

    private object RemoveAuthStorageItem(string key)
    {
        ValidateAuthStorageKey(key);
        var storage = ReadAuthStorage();
        storage.Remove(key);
        WriteAuthStorage(storage);
        return new { };
    }

    private static void ValidateAuthStorageKey(string key)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(key, @"^sb-[a-z0-9-]+-auth-token(?:-code-verifier)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new InvalidOperationException("Invalid sign-in storage key.");
    }

    private Dictionary<string, string> ReadAuthStorage()
    {
        var path = Path.Combine(userDataPath, "supabase-auth.bin");
        if (!File.Exists(path)) return new Dictionary<string, string>(StringComparer.Ordinal);
        var encrypted = File.ReadAllBytes(path);
        var clear = ProtectedData.Unprotect(encrypted, Encoding.UTF8.GetBytes("TEMPO-auth-v1"), DataProtectionScope.CurrentUser);
        return JsonSerializer.Deserialize<Dictionary<string, string>>(clear) ?? new Dictionary<string, string>(StringComparer.Ordinal);
    }

    private void WriteAuthStorage(Dictionary<string, string> storage)
    {
        var path = Path.Combine(userDataPath, "supabase-auth.bin");
        var clear = JsonSerializer.SerializeToUtf8Bytes(storage);
        var encrypted = ProtectedData.Protect(clear, Encoding.UTF8.GetBytes("TEMPO-auth-v1"), DataProtectionScope.CurrentUser);
        File.WriteAllBytes(path, encrypted);
    }

    private object OpenAuthUrl(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            !System.Text.RegularExpressions.Regex.IsMatch(uri.Host, @"^[a-z0-9-]+\.supabase\.co$", System.Text.RegularExpressions.RegexOptions.IgnoreCase) ||
            uri.AbsolutePath != "/auth/v1/authorize" || !string.IsNullOrEmpty(uri.UserInfo))
            throw new InvalidOperationException("TEMPO blocked an unexpected sign-in URL.");
        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(uri.ToString()) { UseShellExecute = true });
        return new { };
    }

    private object SnoozeReminder()
    {
        var reminder = rendererWindow.PendingReminder ?? mainWindow.PendingReminder;
        if (reminder is null) return new { };
        var timer = new System.Threading.Timer(_ =>
        {
            if (!mainWindow.IsDisposed) mainWindow.BeginInvoke((Action)(() => mainWindow.ShowReminder(reminder)));
        }, null, TimeSpan.FromMinutes(10), Timeout.InfiniteTimeSpan);
        _ = timer;
        return new { };
    }

    private object ResizeReminder(int height)
    {
        if (height is < 80 or > 1200) throw new InvalidOperationException("Reminder window size is invalid.");
        if (rendererWindow.InvokeRequired) rendererWindow.BeginInvoke((Action)(() => rendererWindow.ResizeReminder(height)));
        else rendererWindow.ResizeReminder(height);
        return new { };
    }

    private object DismissWindow()
    {
        rendererWindow.DismissReminder();
        return new { };
    }

    private object OpenMain()
    {
        rendererWindow.DismissReminder();
        mainWindow.ShowMain();
        return new { };
    }

    private static string StringArg(JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : throw new InvalidOperationException("Invalid desktop request value.");
    private static string? NullableStringArg(JsonElement value) => value.ValueKind == JsonValueKind.Null ? null : StringArg(value);
    private static int IntArg(JsonElement value) =>
        value.TryGetInt32(out var number) ? number : throw new InvalidOperationException("Invalid desktop request value.");
    private static bool BoolArg(JsonElement value) =>
        value.ValueKind is JsonValueKind.True or JsonValueKind.False ? value.GetBoolean() : throw new InvalidOperationException("Invalid desktop request value.");
    private static bool IsWithinHours(int hour, int start, int end) =>
        start > end ? hour >= start || hour < end : hour >= start && hour < end;
    private static string DateKey(DateTime date) => date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    private static DateTime ParseDate(string value) =>
        DateTimeOffset.Parse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).LocalDateTime;
}
