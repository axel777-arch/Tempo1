namespace TempoDesktop;

internal sealed class TaskItem
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string Description { get; set; } = "";
    public string Priority { get; set; } = "normal";
    public string? DeadlineAt { get; set; }
    public string? ScheduledAt { get; set; }
    public int DurationMins { get; set; } = 30;
    public string Category { get; set; } = "";
    public string Recurrence { get; set; } = "none";
    public int RecurrenceIntervalDays { get; set; } = 1;
    public string Project { get; set; } = "";
    public List<string> Tags { get; set; } = [];
    public List<SubtaskItem> Subtasks { get; set; } = [];
    public List<string> Dependencies { get; set; } = [];
    public string Status { get; set; } = "pending";
    public bool CompletedToday { get; set; }
    public string? ReminderAt { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? CompletedAt { get; set; }
    public string? StartedAt { get; set; }
    public int PostponeCount { get; set; }
    public int? ManualOrder { get; set; }
}

internal sealed class SubtaskItem
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public bool Completed { get; set; }
}

internal sealed class FocusSession
{
    public string Id { get; set; } = "";
    public string? TaskId { get; set; }
    public string StartedAt { get; set; } = "";
    public string EndedAt { get; set; } = "";
    public int DurationSeconds { get; set; }
    public bool Completed { get; set; }
}

internal sealed class AppSettings
{
    public string ProfileName { get; set; } = "";
    public bool SidebarPinned { get; set; }
    public string AppearanceMode { get; set; } = "dark";
    public string AppearancePalette { get; set; } = "midnight";
    public bool LaunchOnStartup { get; set; } = true;
    public bool StartMinimized { get; set; }
    public bool MinimizeToTray { get; set; } = true;
    public double InterfaceScale { get; set; } = 1.1;
    public bool HourlyReminders { get; set; } = true;
    public int ReminderFrequencyMins { get; set; } = 60;
    public int ReminderStartHour { get; set; } = 8;
    public int ReminderEndHour { get; set; } = 21;
    public bool DeadlineReminders { get; set; } = true;
    public bool ScheduledReminders { get; set; } = true;
    public bool OverdueReminders { get; set; } = true;
    public bool DailyPlanning { get; set; } = true;
    public bool EndOfDaySummary { get; set; } = true;
    public int EndOfDayHour { get; set; } = 20;
    public bool AutomaticPrioritization { get; set; } = true;
    public string DefaultPriority { get; set; } = "normal";
    public int DefaultDurationMins { get; set; } = 30;
    public int FocusDurationMins { get; set; } = 25;
    public int QuietStartHour { get; set; } = 22;
    public int QuietEndHour { get; set; } = 7;
}

internal sealed class TaskStats
{
    public int Total { get; set; }
    public int Completed { get; set; }
    public int Active { get; set; }
    public int Overdue { get; set; }
    public int CompletedToday { get; set; }
    public int CompletedThisWeek { get; set; }
    public int CompletionRate { get; set; }
    public int? AverageCompletionMins { get; set; }
}

internal sealed class TaskActivity
{
    public string TaskId { get; set; } = "";
    public string Title { get; set; } = "";
    public string Category { get; set; } = "";
    public string Priority { get; set; } = "normal";
    public string? ScheduledAt { get; set; }
    public string? DeadlineAt { get; set; }
    public string Event { get; set; } = "";
    public string OccurredAt { get; set; } = "";
}

internal sealed class ReminderPayload
{
    public string Title { get; set; } = "TEMPO";
    public string Message { get; set; } = "";
    public TaskItem? Task { get; set; }
    public string Kind { get; set; } = "hourly";
}
