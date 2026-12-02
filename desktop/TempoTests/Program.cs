using System.Text.Json;
using Microsoft.Data.Sqlite;
using TempoDesktop;

var dataPath = Path.Combine(Path.GetTempPath(), $"tempo-smoke-{Guid.NewGuid():N}");
Directory.CreateDirectory(dataPath);
TaskDatabase? database = null;

try
{
    Assert(TempoDesktop.Program.IsAuthCallback("tempo://auth/callback?code=test"), "valid OAuth callback");
    Assert(!TempoDesktop.Program.IsAuthCallback("tempo://user@auth/callback"), "reject callback user info");
    Assert(!TempoDesktop.Program.IsAuthCallback("tempo://auth:80/callback"), "reject callback port");
    Assert(!TempoDesktop.Program.IsAuthCallback("tempo://auth.example/callback"), "reject callback host");

    CreateLegacyDatabase(Path.Combine(dataPath, "taskline.sqlite"));
    database = new TaskDatabase(dataPath);

    var legacy = database.ListTasks().Single(task => task.Id == "legacy-task");
    Assert(legacy.Title == "Existing task" && legacy.Recurrence == "none", "legacy task migration");

    using var taskInput = JsonDocument.Parse("""
        {
          "title": "Recurring task",
          "priority": "high",
          "recurrence": "daily",
          "tags": ["migration"],
          "subtasks": [{ "title": "First step" }]
        }
        """);
    var recurring = database.CreateTask(taskInput.RootElement);
    Assert(recurring.Tags.SequenceEqual(["migration"]) && recurring.Subtasks.Count == 1, "task metadata");
    database.SetTaskDependencies(recurring.Id, JsonDocument.Parse("[\"legacy-task\"]").RootElement);
    Assert(database.ListTasks().Single(task => task.Id == recurring.Id).Dependencies.Contains("legacy-task"), "task dependencies");

    database.SetTaskStatus(recurring.Id, "completed");
    Assert(database.ListTasks().Any(task => task.Title == "Recurring task" && task.Status == "pending"), "recurrence generation");
    var countAfterCompletion = database.ListTasks().Count;
    database.SetTaskStatus(recurring.Id, "completed");
    Assert(database.ListTasks().Count == countAfterCompletion, "duplicate completion guard");

    var focus = database.RecordFocusSession(recurring.Id, 300, true);
    Assert(database.ListFocusSessions().Any(session => session.Id == focus.Id), "focus history");
    using var settingUpdate = JsonDocument.Parse("""{"appearanceMode":"light","interfaceScale":1.2}""");
    var settings = database.UpdateSettings(settingUpdate.RootElement);
    Assert(settings.AppearanceMode == "light" && Math.Abs(settings.InterfaceScale - 1.2) < .001, "settings persistence");

    database.RecordNotification("smoke:once", "hourly");
    Assert(database.WasNotificationSent("smoke:once"), "notification duplicate tracking");

    var taskCount = database.ListTasks().Count;
    var backupPath = Path.Combine(dataPath, "backup.sqlite");
    database.CreateBackup(backupPath);
    database.ClearTaskData();
    Assert(database.ListTasks().Count == 0, "clear tasks");
    database.RestoreBackup(backupPath);
    var restoredCount = database.ListTasks().Count;
    Assert(restoredCount == taskCount, $"backup restore ({taskCount} expected, {restoredCount} restored)");

    using var import = JsonDocument.Parse("""[{"title":"Imported task"}]""");
    Assert(database.ImportTaskData(import.RootElement) == 1, "task import");
    Assert(database.ExportTaskData().Any(task => task.Title == "Imported task"), "task export");
    Console.WriteLine("TEMPO .NET data smoke tests passed.");
}
catch (Exception error)
{
    Console.Error.WriteLine(error);
    Environment.ExitCode = 1;
}
finally
{
    database?.Dispose();
    SqliteConnection.ClearAllPools();
    if (Directory.Exists(dataPath)) Directory.Delete(dataPath, recursive: true);
}

static void CreateLegacyDatabase(string path)
{
    using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path }.ToString());
    connection.Open();
    using var command = connection.CreateCommand();
    command.CommandText = """
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          priority TEXT NOT NULL DEFAULT 'normal', deadline_at TEXT, scheduled_at TEXT,
          duration_mins INTEGER NOT NULL DEFAULT 30, category TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending', reminder_at TEXT, created_at TEXT NOT NULL,
          completed_at TEXT, started_at TEXT, postpone_count INTEGER NOT NULL DEFAULT 0,
          manual_order INTEGER
        );
        INSERT INTO tasks (id,title,created_at) VALUES ('legacy-task','Existing task','2026-11-29T00:00:00.000Z');
        """;
    command.ExecuteNonQuery();
}

static void Assert(bool condition, string name)
{
    if (!condition) throw new InvalidOperationException($"Failed smoke test: {name}.");
}

