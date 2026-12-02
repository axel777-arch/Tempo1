using Microsoft.Win32;
using System.Reflection;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace TempoDesktop;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        var testMode = Environment.GetEnvironmentVariable("TEMPO_TEST_MODE") == "1";
        var callback = args.FirstOrDefault(IsAuthCallback);
        var userDataPath = Environment.GetEnvironmentVariable("TEMPO_USER_DATA") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "taskline");
        Directory.CreateDirectory(userDataPath);
        Mutex? singleInstanceMutex = null;
        if (!testMode)
        {
            RegisterProtocol();
            singleInstanceMutex = new Mutex(true, @"Local\TEMPO-Desktop", out var isFirstInstance);
            if (!isFirstInstance)
            {
                var delivered = TrySendToRunningInstance(callback);
                singleInstanceMutex.Dispose();
                if (!delivered) throw new InvalidOperationException("TEMPO is already running but did not accept the activation request.");
                return;
            }
        }

        try
        {
            using var database = new TaskDatabase(userDataPath);
            if (!testMode) DesktopApi.ApplyStartupSetting(database.GetSettings());
            using var form = new MainForm(database, userDataPath, args.Contains("--hidden"), false);
            _ = form.Handle;
            if (callback is not null) form.SetAuthCallback(callback);
            if (!testMode) form.StartCommandListener();
            Application.Run(form);
            if (!testMode) form.ApplyStagedUpdate();
        }
        finally
        {
            singleInstanceMutex?.ReleaseMutex();
            singleInstanceMutex?.Dispose();
        }
    }

    private static bool TrySendToRunningInstance(string? callback)
    {
        var message = JsonSerializer.Serialize(new { callback });
        for (var attempt = 0; attempt < 8; attempt++)
        {
            try
            {
                using var client = new NamedPipeClientStream(".", "TEMPO-Desktop", PipeDirection.InOut, PipeOptions.None);
                client.Connect(750);
                using var writer = new StreamWriter(client, Encoding.UTF8, 1024, leaveOpen: true) { AutoFlush = true };
                using var reader = new StreamReader(client, Encoding.UTF8, false, 1024, leaveOpen: true);
                writer.WriteLine(message);
                return reader.ReadLine() == "OK";
            }
            catch (TimeoutException)
            {
                Thread.Sleep(150);
            }
            catch (IOException)
            {
                Thread.Sleep(150);
            }
        }
        return false;
    }

    internal static bool IsAuthCallback(string value)
    {
        return Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
            uri.Scheme.Equals("tempo", StringComparison.OrdinalIgnoreCase) &&
            uri.Host.Equals("auth", StringComparison.OrdinalIgnoreCase) &&
            uri.AbsolutePath.Equals("/callback", StringComparison.OrdinalIgnoreCase) &&
            string.IsNullOrEmpty(uri.UserInfo) && uri.Port == -1;
    }

    private static void RegisterProtocol()
    {
        using var protocol = Registry.CurrentUser.CreateSubKey(@"Software\Classes\tempo");
        protocol.SetValue("", "URL:TEMPO Authentication");
        protocol.SetValue("URL Protocol", "");
        using var icon = protocol.CreateSubKey("DefaultIcon");
        icon.SetValue("", $"\"{Environment.ProcessPath}\",0");
        using var command = protocol.CreateSubKey(@"shell\open\command");
        command.SetValue("", BuildLaunchCommand("\"%1\""));
    }

    internal static string BuildLaunchCommand(string? arguments = null)
    {
        var processPath = Environment.ProcessPath ?? throw new InvalidOperationException("The TEMPO process path is unavailable.");
        var isDotnetHost = Path.GetFileNameWithoutExtension(processPath).Equals("dotnet", StringComparison.OrdinalIgnoreCase);
        var entryName = Assembly.GetEntryAssembly()?.GetName().Name;
        var entryPath = string.IsNullOrWhiteSpace(entryName) ? null : Path.Combine(AppContext.BaseDirectory, $"{entryName}.dll");
        var command = isDotnetHost && entryPath is not null && File.Exists(entryPath)
            ? $"\"{processPath}\" \"{entryPath}\""
            : $"\"{processPath}\"";
        return string.IsNullOrWhiteSpace(arguments) ? command : $"{command} {arguments}";
    }
}
