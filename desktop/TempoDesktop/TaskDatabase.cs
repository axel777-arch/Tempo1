using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace TempoDesktop;

internal sealed class TaskDatabase : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };
    private readonly object gate = new();
    private readonly string databasePath;
    private SqliteConnection connection;
    private SqliteTransaction? activeTransaction;

    public TaskDatabase(string userDataPath)
    {
        Directory.CreateDirectory(userDataPath);
        databasePath = Path.Combine(userDataPath, "taskline.sqlite");
        connection = OpenConnection(databasePath);
        Initialize();
    }

    private static SqliteConnection OpenConnection(string path)
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Shared
        }.ToString());
        db.Open();
        using var pragma = db.CreateCommand();
        pragma.CommandText = "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;";
        pragma.ExecuteNonQuery();
        return db;
    }

    private void Initialize()
    {
        lock (gate)
        {
            using var command = connection.CreateCommand();
            command.CommandText = """
                CREATE TABLE IF NOT EXISTS tasks (
                  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
                  priority TEXT NOT NULL DEFAULT 'normal', deadline_at TEXT, scheduled_at TEXT,
                  duration_mins INTEGER NOT NULL DEFAULT 30, category TEXT NOT NULL DEFAULT '',
                  recurrence TEXT NOT NULL DEFAULT 'none', recurrence_interval_days INTEGER NOT NULL DEFAULT 1,
                  status TEXT NOT NULL DEFAULT 'pending', reminder_at TEXT, created_at TEXT NOT NULL,
                  completed_at TEXT, started_at TEXT, postpone_count INTEGER NOT NULL DEFAULT 0,
                  manual_order INTEGER, project TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]'
                );
                CREATE TABLE IF NOT EXISTS task_history (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, event TEXT NOT NULL,
                  occurred_at TEXT NOT NULL, FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS notification_history (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL UNIQUE,
                  kind TEXT NOT NULL, task_id TEXT, sent_at TEXT NOT NULL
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
                """;
            command.ExecuteNonQuery();

            var columns = Query("PRAGMA table_info(tasks)").Select(row => GetString(row, "name")).ToHashSet(StringComparer.OrdinalIgnoreCase);
            AddColumn(columns, "recurrence", "TEXT NOT NULL DEFAULT 'none'");
            AddColumn(columns, "recurrence_interval_days", "INTEGER NOT NULL DEFAULT 1");
            AddColumn(columns, "project", "TEXT NOT NULL DEFAULT ''");
            AddColumn(columns, "tags", "TEXT NOT NULL DEFAULT '[]'");
            foreach (var (key, value) in DefaultSettings())
                Execute("INSERT OR IGNORE INTO settings (key, value) VALUES (@key, @value)",
                    ("@key", key), ("@value", JsonSerializer.Serialize(value, JsonOptions)));
            Execute("UPDATE settings SET value = '180' WHERE key = 'focusDurationMins' AND CAST(value AS INTEGER) > 180");
            RefreshDailyTasks(DateTime.Now);
        }
    }

    private void AddColumn(HashSet<string> columns, string name, string definition)
    {
        if (columns.Contains(name)) return;
        Execute($"ALTER TABLE tasks ADD COLUMN {name} {definition}");
    }

    private static Dictionary<string, object> DefaultSettings() => new()
    {
        ["profileName"] = "", ["sidebarPinned"] = false,         ["appearanceMode"] = "light",
        ["appearancePalette"] = "neutral", ["launchOnStartup"] = true, ["startMinimized"] = false,
        ["minimizeToTray"] = true, ["interfaceScale"] = 1.1, ["hourlyReminders"] = true,
        ["reminderFrequencyMins"] = 60, ["reminderStartHour"] = 8, ["reminderEndHour"] = 21,
        ["deadlineReminders"] = true, ["scheduledReminders"] = true, ["overdueReminders"] = true,
        ["dailyPlanning"] = true, ["endOfDaySummary"] = true, ["endOfDayHour"] = 20,
        ["automaticPrioritization"] = true, ["defaultPriority"] = "normal", ["defaultDurationMins"] = 30,
        ["focusDurationMins"] = 25, ["quietStartHour"] = 22, ["quietEndHour"] = 7
    };

    public List<TaskItem> ListTasks()
    {
        lock (gate)
        {
            var now = DateTime.Now;
            RefreshDailyTasks(now);
            var completed = CompletedTaskIds(LocalDayRange(now));
            var tasks = Query("SELECT * FROM tasks").Select(row => ToTask(row, completed.Contains(GetString(row, "id")))).ToList();
            if (!GetSettings().AutomaticPrioritization)
            {
                var active = tasks.Where(task => task.Status != "completed")
                    .OrderBy(task => task.ManualOrder ?? int.MaxValue).ThenBy(task => task.CreatedAt, StringComparer.Ordinal);
                return active.Concat(tasks.Where(task => task.Status == "completed")).ToList();
            }
            return tasks.OrderBy(task => task.Status == "completed" ? 1 : 0)
                .ThenBy(task => task.ManualOrder ?? int.MaxValue)
                .ThenByDescending(task => task.ManualOrder is null ? PriorityScore(task, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) : 0)
                .ToList();
        }
    }

    public TaskItem CreateTask(JsonElement input)
    {
        lock (gate)
        {
            var title = RequiredTitle(input);
            ValidateTaskInput(input);
            return InTransaction(() =>
            {
                var id = Guid.NewGuid().ToString();
                var now = DateTime.UtcNow.ToString("O");
                Execute("""
                    INSERT INTO tasks (id,title,description,priority,deadline_at,scheduled_at,duration_mins,category,
                      project,tags,recurrence,recurrence_interval_days,reminder_at,created_at)
                    VALUES (@id,@title,@description,@priority,@deadline,@scheduled,@duration,@category,
                      @project,@tags,@recurrence,@interval,@reminder,@created)
                    """,
                    ("@id", id), ("@title", title), ("@description", ReadString(input, "description") ?? ""),
                    ("@priority", ReadString(input, "priority") ?? "normal"), ("@deadline", ReadNullableString(input, "deadlineAt")),
                    ("@scheduled", ReadNullableString(input, "scheduledAt")), ("@duration", ReadInt(input, "durationMins") ?? 30),
                    ("@category", ReadString(input, "category") ?? ""), ("@project", ReadString(input, "project") ?? ""),
                    ("@tags", JsonSerializer.Serialize(ReadStringArray(input, "tags"))),
                    ("@recurrence", ReadString(input, "recurrence") ?? "none"),
                    ("@interval", ReadInt(input, "recurrenceIntervalDays") ?? 1),
                    ("@reminder", ReadNullableString(input, "reminderAt")), ("@created", now));
                Execute("INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'created',@now)", ("@id", id), ("@now", now));
                if (input.TryGetProperty("subtasks", out var subtasks) && subtasks.ValueKind == JsonValueKind.Array)
                    ReplaceSubtasks(id, subtasks);
                if (input.TryGetProperty("dependencies", out var dependencies) && dependencies.ValueKind == JsonValueKind.Array)
                    SetDependencies(id, dependencies);
                return GetTask(id);
            });
        }
    }

    public TaskItem UpdateTask(string id, JsonElement input)
    {
        lock (gate)
        {
            ValidateTaskInput(input);
            return InTransaction(() =>
            {
                var existing = GetTask(id);
                var scheduled = Has(input, "scheduledAt") ? ReadNullableString(input, "scheduledAt") : existing.ScheduledAt;
                Execute("""
                    UPDATE tasks SET title=@title,description=@description,priority=@priority,deadline_at=@deadline,
                      scheduled_at=@scheduled,duration_mins=@duration,category=@category,project=@project,tags=@tags,
                      recurrence=@recurrence,recurrence_interval_days=@interval,reminder_at=@reminder,
                      postpone_count=postpone_count+CASE WHEN @scheduled IS NOT scheduled_at THEN 1 ELSE 0 END,
                      manual_order=NULL WHERE id=@id
                    """,
                    ("@id", id), ("@title", RequiredTitle(input)), ("@description", ReadString(input, "description") ?? existing.Description),
                    ("@priority", ReadString(input, "priority") ?? existing.Priority),
                    ("@deadline", Has(input, "deadlineAt") ? ReadNullableString(input, "deadlineAt") : existing.DeadlineAt),
                    ("@scheduled", scheduled), ("@duration", ReadInt(input, "durationMins") ?? existing.DurationMins),
                    ("@category", ReadString(input, "category") ?? existing.Category), ("@project", ReadString(input, "project") ?? existing.Project),
                    ("@tags", JsonSerializer.Serialize(Has(input, "tags") ? ReadStringArray(input, "tags") : existing.Tags)),
                    ("@recurrence", ReadString(input, "recurrence") ?? existing.Recurrence),
                    ("@interval", ReadInt(input, "recurrenceIntervalDays") ?? existing.RecurrenceIntervalDays),
                    ("@reminder", Has(input, "reminderAt") ? ReadNullableString(input, "reminderAt") : existing.ReminderAt));
                if (scheduled != existing.ScheduledAt)
                    Execute("INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'rescheduled',@now)",
                        ("@id", id), ("@now", DateTime.UtcNow.ToString("O")));
                if (input.TryGetProperty("subtasks", out var subtasks) && subtasks.ValueKind == JsonValueKind.Array)
                    ReplaceSubtasks(id, subtasks);
                if (input.TryGetProperty("dependencies", out var dependencies) && dependencies.ValueKind == JsonValueKind.Array)
                    SetDependencies(id, dependencies);
                return GetTask(id);
            });
        }
    }

    public TaskItem SetTaskStatus(string id, string status)
    {
        lock (gate)
        {
            if (status is not ("pending" or "in_progress" or "completed" or "postponed"))
                throw new InvalidOperationException("Invalid task status.");
            return InTransaction(() =>
            {
                var task = GetTask(id);
                if (status == "completed" && task.Status == "completed") return task;
                var now = DateTime.UtcNow.ToString("O");
                Execute("""
                    UPDATE tasks SET status=@status,completed_at=@completed,
                      started_at=CASE WHEN @status='in_progress' THEN @started ELSE started_at END,
                      manual_order=NULL WHERE id=@id
                    """, ("@status", status), ("@completed", status == "completed" ? now : null),
                    ("@started", status == "in_progress" ? now : null), ("@id", id));
                Execute("INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,@event,@now)",
                    ("@id", id), ("@event", status), ("@now", now));
                if (status == "completed" && task.Recurrence != "none")
                {
                    var nextId = Guid.NewGuid().ToString();
                    Execute("""
                        INSERT INTO tasks (id,title,description,priority,deadline_at,scheduled_at,duration_mins,category,
                          project,tags,recurrence,recurrence_interval_days,status,reminder_at,created_at)
                        VALUES (@id,@title,@description,@priority,@deadline,@scheduled,@duration,@category,
                          @project,@tags,@recurrence,@interval,'pending',@reminder,@created)
                        """, ("@id", nextId), ("@title", task.Title), ("@description", task.Description), ("@priority", task.Priority),
                        ("@deadline", NextDate(task.DeadlineAt, task.Recurrence, task.RecurrenceIntervalDays)),
                        ("@scheduled", NextDate(task.ScheduledAt, task.Recurrence, task.RecurrenceIntervalDays)),
                        ("@duration", task.DurationMins), ("@category", task.Category), ("@project", task.Project),
                        ("@tags", JsonSerializer.Serialize(task.Tags)), ("@recurrence", task.Recurrence),
                        ("@interval", task.RecurrenceIntervalDays), ("@reminder", NextDate(task.ReminderAt, task.Recurrence, task.RecurrenceIntervalDays)),
                        ("@created", now));
                    Execute("INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'created',@now)", ("@id", nextId), ("@now", now));
                }
                return GetTask(id);
            });
        }
    }

    public void DeleteTask(string id)
    {
        lock (gate)
            if (Execute("DELETE FROM tasks WHERE id=@id", ("@id", id)) == 0)
                throw new InvalidOperationException("Task not found.");
    }

    public void ReorderTasks(JsonElement ids)
    {
        lock (gate)
        {
            if (ids.ValueKind != JsonValueKind.Array) throw new InvalidOperationException("Task ordering must contain unique task IDs.");
            var values = ids.EnumerateArray().Select(value => value.GetString() ?? "").ToArray();
            if (values.Distinct(StringComparer.Ordinal).Count() != values.Length)
                throw new InvalidOperationException("Task ordering must contain unique task IDs.");
            using var transaction = connection.BeginTransaction();
            for (var index = 0; index < values.Length; index++)
                Execute(transaction, "UPDATE tasks SET manual_order=@order WHERE id=@id", ("@order", index), ("@id", values[index]));
            transaction.Commit();
        }
    }

    public List<SubtaskItem> ReplaceSubtasks(string taskId, JsonElement items)
    {
        lock (gate)
        {
            _ = GetTask(taskId);
            if (items.ValueKind != JsonValueKind.Array) throw new InvalidOperationException("Subtasks must be an array.");
            var subtasks = items.EnumerateArray().Select(item => new SubtaskItem
            {
                Id = ReadString(item, "id") ?? Guid.NewGuid().ToString(),
                Title = (ReadString(item, "title") ?? "").Trim(),
                Completed = ReadBool(item, "completed") ?? false
            }).ToList();
            if (subtasks.Any(item => item.Title.Length is 0 or > 200))
                throw new InvalidOperationException("Subtasks must have titles between 1 and 200 characters.");
            InTransaction(() =>
            {
                Execute("DELETE FROM subtasks WHERE task_id=@id", ("@id", taskId));
                for (var i = 0; i < subtasks.Count; i++)
                    Execute("INSERT INTO subtasks (id,task_id,title,completed,manual_order) VALUES (@id,@task,@title,@done,@order)",
                        ("@id", subtasks[i].Id), ("@task", taskId), ("@title", subtasks[i].Title),
                        ("@done", subtasks[i].Completed ? 1 : 0), ("@order", i));
            });
            return subtasks;
        }
    }

    private void SetDependencies(string taskId, JsonElement items)
    {
        if (items.ValueKind != JsonValueKind.Array) throw new InvalidOperationException("Task dependencies are invalid.");
        var ids = items.EnumerateArray().Select(item => item.GetString() ?? "").ToList();
        if (ids.Any(id => id.Length == 0 || id == taskId)) throw new InvalidOperationException("Task dependencies are invalid.");
        InTransaction(() =>
        {
            Execute("DELETE FROM task_dependencies WHERE task_id=@id", ("@id", taskId));
            foreach (var id in ids)
                if (Exists("SELECT 1 FROM tasks WHERE id=@id", ("@id", id)))
                    Execute("INSERT OR IGNORE INTO task_dependencies (task_id,depends_on_id) VALUES (@task,@dep)",
                        ("@task", taskId), ("@dep", id));
        });
    }

    public void SetTaskDependencies(string taskId, JsonElement items)
    {
        lock (gate)
        {
            _ = GetTask(taskId);
            SetDependencies(taskId, items);
        }
    }

    public FocusSession RecordFocusSession(string? taskId, int durationSeconds, bool completed)
    {
        lock (gate)
        {
            if (durationSeconds is < 1 or > 86400) throw new InvalidOperationException("Invalid focus duration.");
            if (taskId is not null) _ = GetTask(taskId);
            var ended = DateTime.UtcNow;
            var started = ended.AddSeconds(-durationSeconds);
            var session = new FocusSession
            {
                Id = Guid.NewGuid().ToString(), TaskId = taskId, StartedAt = started.ToString("O"),
                EndedAt = ended.ToString("O"), DurationSeconds = durationSeconds, Completed = completed
            };
            Execute("""
                INSERT INTO focus_sessions (id,task_id,started_at,ended_at,duration_seconds,completed)
                VALUES (@id,@task,@started,@ended,@duration,@completed)
                """, ("@id", session.Id), ("@task", taskId), ("@started", session.StartedAt),
                ("@ended", session.EndedAt), ("@duration", durationSeconds), ("@completed", completed ? 1 : 0));
            return session;
        }
    }

    public List<FocusSession> ListFocusSessions()
    {
        lock (gate)
            return Query("SELECT * FROM focus_sessions ORDER BY started_at DESC").Select(row => new FocusSession
            {
                Id = GetString(row, "id"), TaskId = GetNullableString(row, "task_id"),
                StartedAt = GetString(row, "started_at"), EndedAt = GetString(row, "ended_at"),
                DurationSeconds = GetInt(row, "duration_seconds"), Completed = GetInt(row, "completed") != 0
            }).ToList();
    }

    public AppSettings GetSettings()
    {
        lock (gate)
        {
            var settings = JsonSerializer.Deserialize<AppSettings>("{}", JsonOptions)!;
            var values = DefaultSettings();
            foreach (var row in Query("SELECT key,value FROM settings"))
            {
                var key = GetString(row, "key");
                if (values.ContainsKey(key))
                    values[key] = JsonSerializer.Deserialize<JsonElement>(GetString(row, "value"));
            }
            var serialized = JsonSerializer.Serialize(values);
            return JsonSerializer.Deserialize<AppSettings>(serialized, JsonOptions) ?? settings;
        }
    }

    public AppSettings UpdateSettings(JsonElement update)
    {
        lock (gate)
        {
            if (update.ValueKind != JsonValueKind.Object) throw new InvalidOperationException("Settings update must be an object.");
            var defaults = DefaultSettings();
            using var transaction = connection.BeginTransaction();
            foreach (var property in update.EnumerateObject())
            {
                if (!defaults.TryGetValue(property.Name, out var expected))
                    throw new InvalidOperationException($"Unknown setting: {property.Name}.");
                var value = property.Value;
                if (!ValidSetting(property.Name, value, expected))
                    throw new InvalidOperationException($"Invalid value for setting: {property.Name}.");
                Execute(transaction, "INSERT INTO settings (key,value) VALUES (@key,@value) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    ("@key", property.Name), ("@value", value.GetRawText()));
            }
            transaction.Commit();
            return GetSettings();
        }
    }

    public TaskStats GetStats()
    {
        lock (gate)
        {
            var now = DateTime.Now;
            RefreshDailyTasks(now);
            var tasks = Query("SELECT * FROM tasks").Select(row => ToTask(row, false)).ToList();
            var completedIds = Query("""
                SELECT task_id AS id FROM task_history WHERE event='completed'
                UNION SELECT id FROM tasks WHERE completed_at IS NOT NULL
                """).Select(row => GetString(row, "id")).ToHashSet();
            var todayIds = CompletedTaskIds(LocalDayRange(now));
            var daysFromMonday = ((int)now.DayOfWeek + 6) % 7;
            var weekStart = now.Date.AddDays(-daysFromMonday).ToUniversalTime().ToString("O");
            var weekIds = Query("""
                SELECT task_id AS id FROM task_history WHERE event='completed' AND occurred_at>=@start
                UNION SELECT id FROM tasks WHERE completed_at>=@start
                """, ("@start", weekStart)).Select(row => GetString(row, "id")).ToHashSet();
            var active = tasks.Where(task => task.Status != "completed").ToList();
            var durations = tasks.Where(task => task.StartedAt is not null && task.CompletedAt is not null)
                .Select(task => (ParseDate(task.CompletedAt!) - ParseDate(task.StartedAt!)).TotalMinutes)
                .Where(minutes => minutes >= 0).ToArray();
            return new TaskStats
            {
                Total = tasks.Count, Completed = completedIds.Count, Active = active.Count,
                Overdue = active.Count(task => task.DeadlineAt is not null && ParseDate(task.DeadlineAt) < DateTimeOffset.UtcNow),
                CompletedToday = todayIds.Count, CompletedThisWeek = weekIds.Count,
                CompletionRate = tasks.Count == 0 ? 0 : (int)Math.Round((double)completedIds.Count / tasks.Count * 100),
                AverageCompletionMins = durations.Length == 0 ? null : (int)Math.Round(durations.Average())
            };
        }
    }

    public List<TaskActivity> GetTaskActivity()
    {
        lock (gate)
            return Query("""
                SELECT history.task_id AS taskId,tasks.title,tasks.category,tasks.priority,
                  tasks.scheduled_at AS scheduledAt,tasks.deadline_at AS deadlineAt,
                  history.event,history.occurred_at AS occurredAt
                FROM task_history AS history JOIN tasks ON tasks.id=history.task_id
                WHERE history.event IN ('created','completed')
                UNION ALL
                SELECT tasks.id AS taskId,tasks.title,tasks.category,tasks.priority,
                  tasks.scheduled_at AS scheduledAt,tasks.deadline_at AS deadlineAt,
                  'created' AS event,tasks.created_at AS occurredAt
                FROM tasks WHERE NOT EXISTS (
                  SELECT 1 FROM task_history WHERE task_history.task_id=tasks.id AND task_history.event='created'
                )
                ORDER BY occurredAt ASC
                """).Select(row => new TaskActivity
            {
                TaskId = GetString(row, "taskId"), Title = GetString(row, "title"), Category = GetString(row, "category"),
                Priority = GetString(row, "priority"), ScheduledAt = GetNullableString(row, "scheduledAt"),
                DeadlineAt = GetNullableString(row, "deadlineAt"), Event = GetString(row, "event"),
                OccurredAt = GetString(row, "occurredAt")
            }).ToList();
    }

    public List<TaskItem> ExportTaskData()
    {
        lock (gate)
        {
            var now = DateTime.Now;
            RefreshDailyTasks(now);
            var completed = CompletedTaskIds(LocalDayRange(now));
            return Query("SELECT * FROM tasks ORDER BY created_at").Select(row => ToTask(row, completed.Contains(GetString(row, "id")))).ToList();
        }
    }

    public int ImportTaskData(JsonElement data)
    {
        lock (gate)
        {
            var rows = data.ValueKind == JsonValueKind.Array ? data
                : data.ValueKind == JsonValueKind.Object && data.TryGetProperty("tasks", out var tasks) ? tasks
                : default;
            if (rows.ValueKind != JsonValueKind.Array) throw new InvalidOperationException("The selected file does not contain a TEMPO task list.");
            var count = 0;
            using var transaction = connection.BeginTransaction();
            foreach (var row in rows.EnumerateArray())
            {
                if (row.ValueKind != JsonValueKind.Object || !Has(row, "title"))
                    throw new InvalidOperationException("The selected file contains an invalid task.");
                var title = RequiredTitle(row);
                ValidateTaskInput(row);
                var id = Guid.NewGuid().ToString();
                var now = DateTime.UtcNow.ToString("O");
                var status = ReadString(row, "status");
                if (status is not ("pending" or "in_progress" or "completed" or "postponed")) status = "pending";
                Execute(transaction, """
                    INSERT INTO tasks (id,title,description,priority,deadline_at,scheduled_at,duration_mins,category,
                      project,tags,recurrence,recurrence_interval_days,status,reminder_at,created_at,completed_at,
                      started_at,postpone_count,manual_order)
                    VALUES (@id,@title,@description,@priority,@deadline,@scheduled,@duration,@category,@project,@tags,
                      @recurrence,@interval,@status,@reminder,@created,@completed,@started,@postpones,@order)
                    """, ("@id", id), ("@title", title), ("@description", ReadString(row, "description") ?? ""),
                    ("@priority", ReadString(row, "priority") ?? "normal"), ("@deadline", ReadNullableString(row, "deadlineAt")),
                    ("@scheduled", ReadNullableString(row, "scheduledAt")), ("@duration", ReadInt(row, "durationMins") ?? 30),
                    ("@category", ReadString(row, "category") ?? ""), ("@project", ReadString(row, "project") ?? ""),
                    ("@tags", JsonSerializer.Serialize(ReadStringArray(row, "tags"))), ("@recurrence", ReadString(row, "recurrence") ?? "none"),
                    ("@interval", ReadInt(row, "recurrenceIntervalDays") ?? 1), ("@status", status),
                    ("@reminder", ReadNullableString(row, "reminderAt")), ("@created", ValidDate(row, "createdAt") ?? now),
                    ("@completed", status == "completed" ? ValidDate(row, "completedAt") ?? now : null),
                    ("@started", ValidDate(row, "startedAt")), ("@postpones", ReadInt(row, "postponeCount") ?? 0),
                    ("@order", ReadInt(row, "manualOrder")));
                Execute(transaction, "INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'imported',@now)",
                    ("@id", id), ("@now", now));
                if (status == "completed")
                    Execute(transaction, "INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'completed',@completed)",
                        ("@id", id), ("@completed", ValidDate(row, "completedAt") ?? now));
                count++;
            }
            transaction.Commit();
            return count;
        }
    }

    public bool WasNotificationSent(string fingerprint)
    {
        lock (gate) return Exists("SELECT 1 FROM notification_history WHERE fingerprint=@fingerprint", ("@fingerprint", fingerprint));
    }

    public void RecordNotification(string fingerprint, string kind, string? taskId = null)
    {
        lock (gate) Execute("""
            INSERT OR IGNORE INTO notification_history (fingerprint,kind,task_id,sent_at)
            VALUES (@fingerprint,@kind,@task,@sent)
            """, ("@fingerprint", fingerprint), ("@kind", kind), ("@task", taskId),
            ("@sent", DateTime.UtcNow.ToString("O")));
    }

    public int GetNotificationCount(string kind)
    {
        lock (gate) return Convert.ToInt32(Scalar("SELECT COUNT(*) FROM notification_history WHERE kind=@kind", ("@kind", kind)));
    }

    public void ClearTaskData()
    {
        lock (gate)
        {
            using var transaction = connection.BeginTransaction();
            Execute(transaction, "DELETE FROM task_history");
            Execute(transaction, "DELETE FROM tasks");
            Execute(transaction, "DELETE FROM notification_history");
            transaction.Commit();
        }
    }

    public void CreateBackup(string path)
    {
        lock (gate)
        {
            using var source = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = databasePath, Mode = SqliteOpenMode.ReadOnly }.ToString());
            source.Open();
            using var destination = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWriteCreate }.ToString());
            destination.Open();
            source.BackupDatabase(destination);
        }
    }

    public void RestoreBackup(string path)
    {
        lock (gate)
        {
            if (Path.GetFullPath(path).Equals(Path.GetFullPath(databasePath), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Choose a backup file instead of the active database.");
            using (var backup = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = path,
                Mode = SqliteOpenMode.ReadOnly,
                Cache = SqliteCacheMode.Private
            }.ToString()))
            {
                backup.Open();
                var integrity = Convert.ToString(Scalar(backup, "PRAGMA integrity_check")) ?? "";
                if (integrity != "ok") throw new InvalidOperationException("The selected backup is damaged.");
                using var check = backup.CreateCommand();
                check.CommandText = "SELECT id,title FROM tasks LIMIT 1";
                using var reader = check.ExecuteReader();
                backup.BackupDatabase(connection);
            }
            Initialize();
        }
    }

    public void Dispose()
    {
        lock (gate) connection.Dispose();
    }

    private TaskItem GetTask(string id)
    {
        var now = DateTime.Now;
        RefreshDailyTasks(now);
        var row = Query("SELECT * FROM tasks WHERE id=@id", ("@id", id)).FirstOrDefault();
        if (row is null) throw new InvalidOperationException("Task not found.");
        return ToTask(row, CompletedTaskIds(LocalDayRange(now)).Contains(id));
    }

    private TaskItem ToTask(Dictionary<string, object?> row, bool completedToday)
    {
        var id = GetString(row, "id");
        List<string> tags;
        try { tags = JsonSerializer.Deserialize<List<string>>(GetString(row, "tags")) ?? []; }
        catch (JsonException) { tags = []; }
        return new TaskItem
        {
            Id = id, Title = GetString(row, "title"), Description = GetString(row, "description"),
            Priority = GetString(row, "priority"), DeadlineAt = GetNullableString(row, "deadline_at"),
            ScheduledAt = GetNullableString(row, "scheduled_at"), DurationMins = GetInt(row, "duration_mins"),
            Category = GetString(row, "category"), Recurrence = GetString(row, "recurrence"),
            RecurrenceIntervalDays = GetInt(row, "recurrence_interval_days"), Project = GetString(row, "project"),
            Tags = tags, Status = GetString(row, "status"), CompletedToday = completedToday,
            ReminderAt = GetNullableString(row, "reminder_at"), CreatedAt = GetString(row, "created_at"),
            CompletedAt = GetNullableString(row, "completed_at"), StartedAt = GetNullableString(row, "started_at"),
            PostponeCount = GetInt(row, "postpone_count"), ManualOrder = GetNullableInt(row, "manual_order"),
            Subtasks = Query("SELECT id,title,completed FROM subtasks WHERE task_id=@id ORDER BY manual_order,rowid", ("@id", id))
                .Select(item => new SubtaskItem { Id = GetString(item, "id"), Title = GetString(item, "title"), Completed = GetInt(item, "completed") != 0 }).ToList(),
            Dependencies = Query("SELECT depends_on_id FROM task_dependencies WHERE task_id=@id", ("@id", id))
                .Select(item => GetString(item, "depends_on_id")).ToList()
        };
    }

    private void RefreshDailyTasks(DateTime now)
    {
        var start = LocalDayRange(now).Start;
        var stale = Query("""
            SELECT id FROM tasks WHERE status='completed' AND
              (completed_at<@start OR (completed_at IS NULL AND EXISTS (
                SELECT 1 FROM task_history WHERE task_history.task_id=tasks.id
                AND task_history.event='completed' AND task_history.occurred_at<@start)))
            """, ("@start", start));
        if (stale.Count == 0) return;
        using var transaction = connection.BeginTransaction();
        foreach (var row in stale)
        {
            Execute(transaction, "UPDATE tasks SET status='pending',manual_order=NULL WHERE id=@id", ("@id", GetString(row, "id")));
            Execute(transaction, "INSERT INTO task_history (task_id,event,occurred_at) VALUES (@id,'daily_reset',@now)",
                ("@id", GetString(row, "id")), ("@now", now.ToUniversalTime().ToString("O")));
        }
        transaction.Commit();
    }

    private HashSet<string> CompletedTaskIds((string Start, string End) range) =>
        Query("""
            SELECT task_id AS id FROM task_history WHERE event='completed' AND occurred_at>=@start AND occurred_at<@end
            UNION SELECT id FROM tasks WHERE completed_at>=@start AND completed_at<@end
            """, ("@start", range.Start), ("@end", range.End)).Select(row => GetString(row, "id")).ToHashSet();

    private static (string Start, string End) LocalDayRange(DateTime now) =>
        (now.Date.ToUniversalTime().ToString("O"), now.Date.AddDays(1).ToUniversalTime().ToString("O"));

    private static double PriorityScore(TaskItem task, double now)
    {
        var score = task.Priority switch { "low" => 0, "normal" => 12, "high" => 26, "critical" => 42, _ => 0 };
        var overdueHours = task.DeadlineAt is null ? 0 : Math.Max(0, (now - ParseDate(task.DeadlineAt).ToUnixTimeMilliseconds()) / 3_600_000);
        var untilDeadline = task.DeadlineAt is null ? double.PositiveInfinity : (ParseDate(task.DeadlineAt).ToUnixTimeMilliseconds() - now) / 3_600_000;
        var untilScheduled = task.ScheduledAt is null ? double.PositiveInfinity : (ParseDate(task.ScheduledAt).ToUnixTimeMilliseconds() - now) / 3_600_000;
        return score + Math.Min(60, overdueHours * 2.5) + (untilDeadline >= 0 ? Math.Max(0, 40 - untilDeadline) : 35)
            + (untilScheduled < 24 && untilScheduled > -2 ? 18 : 0) + (task.Status == "in_progress" ? 16 : 0)
            + Math.Min(18, task.PostponeCount * 4) + Math.Min(15, task.DurationMins / 30.0);
    }

    private static string? NextDate(string? value, string recurrence, int interval)
    {
        if (value is null) return null;
        var date = ParseDate(value).UtcDateTime;
        date = recurrence == "monthly" ? date.AddMonths(1)
            : date.AddDays(recurrence == "daily" ? 1 : recurrence == "weekly" ? 7 : interval);
        return date.ToString("O");
    }

    private static void ValidateTaskInput(JsonElement input)
    {
        var title = ReadString(input, "title")?.Trim();
        if (string.IsNullOrEmpty(title) || title.Length > 200) throw new InvalidOperationException("Task title must be between 1 and 200 characters.");
        if ((ReadString(input, "description")?.Length ?? 0) > 5000) throw new InvalidOperationException("Description is too long.");
        if ((ReadString(input, "category")?.Length ?? 0) > 80) throw new InvalidOperationException("Category is too long.");
        if ((ReadString(input, "project")?.Length ?? 0) > 80) throw new InvalidOperationException("Project name is too long.");
        if (Has(input, "tags") && ReadStringArray(input, "tags").Any(tag => tag.Length > 40))
            throw new InvalidOperationException("Tags must be short text values.");
        if (Has(input, "tags") && input.GetProperty("tags").ValueKind is not (JsonValueKind.Array or JsonValueKind.Null))
            throw new InvalidOperationException("Tags must be short text values.");
        if (Has(input, "tags") && input.GetProperty("tags").ValueKind == JsonValueKind.Array &&
            input.GetProperty("tags").EnumerateArray().Any(tag => tag.ValueKind != JsonValueKind.String))
            throw new InvalidOperationException("Tags must be short text values.");
        var priority = ReadString(input, "priority");
        if (priority is not null && priority is not ("low" or "normal" or "high" or "critical")) throw new InvalidOperationException("Invalid task priority.");
        var recurrence = ReadString(input, "recurrence");
        if (recurrence is not null && recurrence is not ("none" or "daily" or "weekly" or "monthly" or "custom"))
            throw new InvalidOperationException("Invalid recurrence setting.");
        var interval = ReadInt(input, "recurrenceIntervalDays");
        if (interval.HasValue && interval is < 1 or > 365) throw new InvalidOperationException("Custom recurrence must be between 1 and 365 days.");
        foreach (var property in new[] { "deadlineAt", "scheduledAt", "reminderAt" })
            if (Has(input, property) && ReadNullableString(input, property) is { } date && !DateTimeOffset.TryParse(date, out _))
                throw new InvalidOperationException("Task dates must be valid date and time values.");
        var duration = ReadInt(input, "durationMins");
        if (duration.HasValue && duration is < 1 or > 10080) throw new InvalidOperationException("Duration must be between 1 minute and 7 days.");
    }

    private static bool ValidSetting(string key, JsonElement value, object expected)
    {
        if (expected is bool) return value.ValueKind is JsonValueKind.True or JsonValueKind.False;
        if (expected is int && value.TryGetInt32(out var number))
        {
            if (key.EndsWith("Hour", StringComparison.Ordinal)) return number is >= 0 and <= 23;
            return key switch
            {
                "reminderFrequencyMins" => number is 30 or 60 or 90 or 120,
                "defaultDurationMins" => number is >= 1 and <= 10080,
                "focusDurationMins" => number is >= 1 and <= 180,
                _ => true
            };
        }
        if (expected is double && value.TryGetDouble(out var scale))
            return key != "interfaceScale" || scale is >= .9 and <= 1.3;
        if (expected is string && value.ValueKind == JsonValueKind.String)
        {
            var text = value.GetString() ?? "";
            if (key == "profileName") return text.Trim().Length <= 40 && !text.Any(char.IsControl);
            return key switch
            {
                "appearanceMode" => text is "light" or "dark",
                "appearancePalette" => text is "neutral" or "forest" or "ocean" or "lavender" or "sand" or "midnight" or "forest-night" or "ocean-depth" or "violet-night" or "ember",
                "defaultPriority" => text is "low" or "normal" or "high" or "critical",
                _ => true
            };
        }
        return false;
    }

    private static string RequiredTitle(JsonElement input) =>
        ReadString(input, "title")?.Trim() is { Length: > 0 and <= 200 } title ? title :
            throw new InvalidOperationException("Task title must be between 1 and 200 characters.");

    private static bool Has(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out _);

    private static string? ReadString(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;

    private static string? ReadNullableString(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value)
            ? value.ValueKind == JsonValueKind.Null ? null : value.GetString()
            : null;

    private static int? ReadInt(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) && value.TryGetInt32(out var number)
            ? number : null;

    private static bool? ReadBool(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) && value.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? value.GetBoolean() : null;

    private static List<string> ReadStringArray(JsonElement element, string property)
    {
        if (!element.TryGetProperty(property, out var value) || value.ValueKind != JsonValueKind.Array) return [];
        return value.EnumerateArray().Where(item => item.ValueKind == JsonValueKind.String)
            .Select(item => item.GetString() ?? "").ToList();
    }

    private static string? ValidDate(JsonElement element, string property)
    {
        var value = ReadNullableString(element, property);
        return value is not null && DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var date)
            ? date.ToUniversalTime().ToString("O") : null;
    }

    private List<Dictionary<string, object?>> Query(string sql, params (string Name, object? Value)[] parameters) => Query(connection, sql, parameters);

    private List<Dictionary<string, object?>> Query(SqliteConnection db, string sql, params (string Name, object? Value)[] parameters)
    {
        using var command = db.CreateCommand();
        if (ReferenceEquals(db, connection)) command.Transaction = activeTransaction;
        command.CommandText = sql;
        AddParameters(command, parameters);
        using var reader = command.ExecuteReader();
        var rows = new List<Dictionary<string, object?>>();
        while (reader.Read())
        {
            var row = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < reader.FieldCount; i++) row[reader.GetName(i)] = reader.IsDBNull(i) ? null : reader.GetValue(i);
            rows.Add(row);
        }
        return rows;
    }

    private int Execute(string sql, params (string Name, object? Value)[] parameters) => Execute(null, sql, parameters);

    private int Execute(SqliteTransaction? transaction, string sql, params (string Name, object? Value)[] parameters)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction ?? activeTransaction;
        command.CommandText = sql;
        AddParameters(command, parameters);
        return command.ExecuteNonQuery();
    }

    private object? Scalar(string sql, params (string Name, object? Value)[] parameters)
    {
        using var command = connection.CreateCommand();
        command.Transaction = activeTransaction;
        command.CommandText = sql;
        AddParameters(command, parameters);
        return command.ExecuteScalar();
    }

    private static object? Scalar(SqliteConnection db, string sql)
    {
        using var command = db.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private bool Exists(string sql, params (string Name, object? Value)[] parameters) => Scalar(sql, parameters) is not null;

    private static void AddParameters(SqliteCommand command, IEnumerable<(string Name, object? Value)> parameters)
    {
        foreach (var (name, value) in parameters)
            command.Parameters.AddWithValue(name, value ?? DBNull.Value);
    }

    private T InTransaction<T>(Func<T> operation)
    {
        if (activeTransaction is not null) return operation();
        using var transaction = connection.BeginTransaction();
        activeTransaction = transaction;
        try
        {
            var result = operation();
            transaction.Commit();
            return result;
        }
        finally
        {
            activeTransaction = null;
        }
    }

    private void InTransaction(Action operation) => InTransaction(() =>
    {
        operation();
        return true;
    });

    private static string GetString(Dictionary<string, object?> row, string name) =>
        Convert.ToString(row.GetValueOrDefault(name), CultureInfo.InvariantCulture) ?? "";
    private static string? GetNullableString(Dictionary<string, object?> row, string name) =>
        row.GetValueOrDefault(name) is null ? null : Convert.ToString(row[name], CultureInfo.InvariantCulture);
    private static int GetInt(Dictionary<string, object?> row, string name) =>
        row.GetValueOrDefault(name) is null ? 0 : Convert.ToInt32(row[name], CultureInfo.InvariantCulture);
    private static int? GetNullableInt(Dictionary<string, object?> row, string name) =>
        row.GetValueOrDefault(name) is null ? null : Convert.ToInt32(row[name], CultureInfo.InvariantCulture);
    private static DateTimeOffset ParseDate(string value) =>
        DateTimeOffset.Parse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind);
}
