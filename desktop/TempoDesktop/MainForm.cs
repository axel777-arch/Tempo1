using System.Text.Json;
using System.IO.Pipes;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Net.Http;
using System.Diagnostics;

namespace TempoDesktop;

internal class MainForm : Form
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly TaskDatabase database;
    private readonly string userDataPath;
    private readonly bool popup;
    private readonly MainForm? primaryWindow;
    private readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    private readonly NotifyIcon trayIcon;
    private DesktopApi? api;
    private MainForm? reminderForm;
    private ReminderPayload? pendingReminder;
    private string? pendingAuthCallback;
    private string? stagedUpdateDirectory;
    private bool exiting;
    private readonly System.Windows.Forms.Timer reminderTimer = new() { Interval = 60_000 };
    private readonly CancellationTokenSource commandServerLifetime = new();
    internal ReminderPayload? PendingReminder => pendingReminder;

    public MainForm(TaskDatabase database, string userDataPath, bool hidden, bool popup, MainForm? primaryWindow = null)
    {
        this.database = database;
        this.userDataPath = userDataPath;
        this.popup = popup;
        this.primaryWindow = primaryWindow;
        var settings = database.GetSettings();
        Text = popup ? "TEMPO Reminder" : "TEMPO";
        Icon = LoadIcon();
        MinimumSize = popup ? new Size(300, 140) : new Size(920, 640);
        Size = popup ? new Size(440, 220) : new Size(1280, 820);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(245, 246, 244);
        Controls.Add(browser);

        trayIcon = new NotifyIcon
        {
            Icon = Icon ?? SystemIcons.Application,
            Text = "TEMPO",
            Visible = !popup
        };
        var menu = new ContextMenuStrip();
        menu.Items.Add("Open TEMPO", null, (_, _) => ShowMain());
        menu.Items.Add("Remind me in 10 minutes", null, (_, _) => SnoozeReminder());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Exit", null, (_, _) => ExitApplication());
        trayIcon.ContextMenuStrip = menu;
        trayIcon.DoubleClick += (_, _) => ShowMain();

        if ((hidden || settings.StartMinimized) && !popup) Shown += (_, _) => Hide();
        if (popup)
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            var area = Screen.PrimaryScreen?.WorkingArea ?? Screen.GetWorkingArea(this);
            Location = new Point(area.Right - Width - 20, area.Bottom - Height - 20);
        }

        Load += async (_, _) => await InitializeBrowserAsync();
        reminderTimer.Tick += (_, _) => EvaluateReminders();
        if (!popup)
        {
            reminderTimer.Start();
            Shown += (_, _) => EvaluateReminders();
            FormClosing += MainForm_FormClosing;
        }
    }

    internal void StartCommandListener()
    {
        _ = HandleActivationRequestsAsync(commandServerLifetime.Token);
    }

    private async Task HandleActivationRequestsAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await using var server = new NamedPipeServerStream("TEMPO-Desktop", PipeDirection.InOut,
                    1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                await server.WaitForConnectionAsync(cancellationToken);
                using var reader = new StreamReader(server, Encoding.UTF8, false, 1024, leaveOpen: true);
                var message = await reader.ReadLineAsync(cancellationToken);
                string? callback = null;
                if (message is not null)
                {
                    using var document = JsonDocument.Parse(message);
                    callback = document.RootElement.TryGetProperty("callback", out var value) &&
                        value.ValueKind == JsonValueKind.String ? value.GetString() : null;
                }
                using var writer = new StreamWriter(server, Encoding.UTF8, 1024, leaveOpen: true) { AutoFlush = true };
                await writer.WriteLineAsync("OK");
                BeginInvoke((Action)(() =>
                {
                    if (callback is not null && Program.IsAuthCallback(callback))
                        SetAuthCallback(callback);
                    ShowMain();
                }));
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                System.Diagnostics.Debug.WriteLine($"TEMPO activation pipe failed: {error}");
                try { await Task.Delay(250, cancellationToken); }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { return; }
            }
        }
    }

    internal void SetAuthCallback(string callback)
    {
        pendingAuthCallback = callback;
        if (api is not null) EmitEvent("auth:callback-available", new { });
    }

    internal void SetUpdateReady(string directory, string version)
    {
        stagedUpdateDirectory = directory;
        EmitEvent("update:ready", version);
        trayIcon.ShowBalloonTip(5000, "TEMPO update ready", $"Version {version} will install when TEMPO exits.", ToolTipIcon.Info);
    }

    internal void ApplyStagedUpdate()
    {
        if (stagedUpdateDirectory is not null)
            UpdateService.ApplyAfterExit(stagedUpdateDirectory);
    }

    internal void ShowReminder(ReminderPayload reminder)
    {
        pendingReminder = reminder;
        if (popup)
        {
            EmitEvent("reminder:show", reminder);
            Show();
            return;
        }
        if (reminderForm is null || reminderForm.IsDisposed)
            reminderForm = new MainForm(database, userDataPath, false, true, this);
        reminderForm.ShowReminder(reminder);
        if (!Visible || WindowState == FormWindowState.Minimized)
        {
            trayIcon.ShowBalloonTip(5000, reminder.Title, reminder.Message, ToolTipIcon.Info);
        }
    }

    internal void DismissReminder()
    {
        if (popup)
        {
            EmitEvent("reminder:hide", new { });
            Hide();
            return;
        }
        if (reminderForm is null || reminderForm.IsDisposed) return;
        reminderForm.Hide();
    }

    internal void ResizeReminder(int height)
    {
        if (popup) Height = Math.Clamp(height, 100, 1200);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            commandServerLifetime.Cancel();
            commandServerLifetime.Dispose();
            reminderTimer.Dispose();
            trayIcon.Dispose();
        }
        base.Dispose(disposing);
    }

    internal string? TakeAuthCallback()
    {
        var callback = pendingAuthCallback;
        pendingAuthCallback = null;
        return callback;
    }

    internal void EmitEvent(string eventName, object value)
    {
        if (browser.CoreWebView2 is null) return;
        browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            kind = "event",
            eventName,
            value
        }, JsonOptions));
    }

    internal void ShowMain()
    {
        if (InvokeRequired)
        {
            BeginInvoke((Action)ShowMain);
            return;
        }
        if (popup && primaryWindow is not null)
        {
            primaryWindow.ShowMain();
            return;
        }
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
    }

    private async Task InitializeBrowserAsync()
    {
        try
        {
            var webViewPath = Path.Combine(userDataPath, "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(null, webViewPath);
            await browser.EnsureCoreWebView2Async(environment);
            browser.CoreWebView2.Settings.AreDevToolsEnabled = false;
            browser.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
            var devUrl = Environment.GetEnvironmentVariable("TEMPO_DEV_SERVER_URL");
            string allowedOrigin;
            string startUrl;
            if (string.IsNullOrWhiteSpace(devUrl))
            {
                browser.CoreWebView2.SetVirtualHostNameToFolderMapping(
                    "tempo.local", Path.Combine(AppContext.BaseDirectory, "wwwroot"), CoreWebView2HostResourceAccessKind.DenyCors);
                allowedOrigin = "https://tempo.local/";
                startUrl = popup ? "https://tempo.local/index.html?popup=1" : "https://tempo.local/index.html";
            }
            else
            {
                if (!Uri.TryCreate(devUrl, UriKind.Absolute, out var devUri) ||
                    !devUri.IsLoopback || devUri.Scheme is not ("http" or "https"))
                    throw new InvalidOperationException("The development server must use a loopback HTTP address.");
                allowedOrigin = devUri.GetLeftPart(UriPartial.Authority) + "/";
                startUrl = popup ? new Uri(devUri, "?popup=1").ToString() : devUri.ToString();
            }
            browser.CoreWebView2.NavigationStarting += (_, eventArgs) =>
            {
                if (!eventArgs.Uri.StartsWith(allowedOrigin, StringComparison.OrdinalIgnoreCase))
                    eventArgs.Cancel = true;
            };
            api = new DesktopApi(database, this, primaryWindow ?? this, userDataPath);
            browser.CoreWebView2.WebMessageReceived += (_, eventArgs) => HandleWebMessage(eventArgs.WebMessageAsJson);
            await browser.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(BridgeScript);
            browser.CoreWebView2.Navigate(startUrl);
            if (!popup && Environment.GetEnvironmentVariable("TEMPO_TEST_MODE") != "1")
                _ = CheckForUpdatesAsync();
        }
        catch (Exception)
        {
            var install = MessageBox.Show(this,
                $"TEMPO could not initialize the Microsoft Edge WebView2 runtime.\r\n\r\nDo you want TEMPO to download and install it now?",
                "TEMPO compatibility setup", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (install == DialogResult.Yes)
            {
                await InstallWebView2RuntimeAsync();
                var retry = MessageBox.Show(this,
                    "WebView2 setup is complete. Restart TEMPO to finish startup.",
                    "TEMPO", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            ExitApplication();
        }
    }

    private static async Task InstallWebView2RuntimeAsync()
    {
        var installer = Path.Combine(Path.GetTempPath(), $"TEMPO-WebView2-{Guid.NewGuid():N}.exe");
        using (var client = new HttpClient { Timeout = TimeSpan.FromMinutes(10) })
        using (var response = await client.GetAsync("https://go.microsoft.com/fwlink/p/?LinkId=2124703",
            HttpCompletionOption.ResponseHeadersRead))
        {
            response.EnsureSuccessStatusCode();
            await using var input = await response.Content.ReadAsStreamAsync();
            await using var output = File.Create(installer);
            await input.CopyToAsync(output);
        }
        var process = Process.Start(new ProcessStartInfo
        {
            FileName = installer,
            Arguments = "/silent /install",
            UseShellExecute = true,
            Verb = "runas"
        });
        if (process is not null) await process.WaitForExitAsync();
        try { File.Delete(installer); } catch { }
    }

    private async Task CheckForUpdatesAsync()
    {
        var update = await new UpdateService().CheckAndStageAsync();
        if (update is not null && !IsDisposed)
            BeginInvoke((Action)(() => SetUpdateReady(update.Value.Directory, update.Value.Version)));
    }

    private void HandleWebMessage(string raw)
    {
        try
        {
            using var document = JsonDocument.Parse(raw);
            var root = document.RootElement;
            if (!root.TryGetProperty("id", out var idElement) ||
                !root.TryGetProperty("method", out var methodElement) ||
                !root.TryGetProperty("args", out var argsElement) ||
                argsElement.ValueKind != JsonValueKind.Array)
                throw new InvalidOperationException("The renderer sent an invalid desktop request.");
            var id = idElement.GetString() ?? "";
            var result = api!.Invoke(methodElement.GetString() ?? "", argsElement);
            browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { kind = "reply", id, ok = true, value = result }, JsonOptions));
        }
        catch (Exception error)
        {
            try
            {
                using var document = JsonDocument.Parse(raw);
                var id = document.RootElement.TryGetProperty("id", out var idElement) ? idElement.GetString() : "";
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(
                    new { kind = "reply", id, ok = false, error = error.Message }, JsonOptions));
            }
            catch (Exception responseError)
            {
                System.Diagnostics.Debug.WriteLine($"TEMPO desktop bridge response failed: {responseError}");
            }
        }
    }

    private void EvaluateReminders()
    {
        try
        {
            var reminders = api?.EvaluateReminders();
            if (reminders is not null)
                foreach (var reminder in reminders) ShowReminder(reminder);
        }
        catch (Exception error)
        {
            System.Diagnostics.Debug.WriteLine($"TEMPO reminder check failed: {error}");
        }
    }

    private void SnoozeReminder()
    {
        if (pendingReminder is null) return;
        var reminder = pendingReminder;
        var timer = new System.Threading.Timer(_ => BeginInvoke(() => ShowReminder(reminder)),
            null, TimeSpan.FromMinutes(10), Timeout.InfiniteTimeSpan);
        _ = timer;
    }

    private void MainForm_FormClosing(object? sender, FormClosingEventArgs e)
    {
        if (exiting || popup || !database.GetSettings().MinimizeToTray) return;
        e.Cancel = true;
        Hide();
    }

    private void ExitApplication()
    {
        exiting = true;
        reminderTimer.Stop();
        trayIcon.Visible = false;
        reminderForm?.Close();
        Close();
        Application.Exit();
    }

    private static Icon? LoadIcon()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "assets", "tempo.ico");
        return File.Exists(path) ? new Icon(path) : null;
    }

    private const string BridgeScript = """
        (() => {
          const pending = new Map();
          const listeners = new Map();
          const queuedEvents = new Map();
          let nextId = 0;
          window.chrome.webview.addEventListener('message', event => {
            const message = event.data;
            if (message.kind === 'reply') {
              const request = pending.get(message.id);
              if (!request) return;
              pending.delete(message.id);
              if (message.ok) request.resolve(message.value);
              else request.reject(new Error(message.error || 'Desktop request failed.'));
              return;
            }
            if (message.kind === 'event') {
              const group = listeners.get(message.eventName);
              if (!group || group.size === 0) queuedEvents.set(message.eventName, message.value);
              else for (const listener of group) listener(message.value);
            }
          });
          const invoke = (method, args) => new Promise((resolve, reject) => {
            const id = String(++nextId);
            pending.set(id, { resolve, reject });
            window.chrome.webview.postMessage({ id, method, args });
          });
          const subscribe = (name, callback) => {
            let group = listeners.get(name);
            if (!group) listeners.set(name, group = new Set());
            group.add(callback);
            if (queuedEvents.has(name)) {
              callback(queuedEvents.get(name));
              queuedEvents.delete(name);
            }
            return () => group.delete(callback);
          };
          window.tempo = new Proxy({
            onReminder: callback => subscribe('reminder:show', callback),
            onReminderHide: callback => subscribe('reminder:hide', callback),
            onAuthCallbackAvailable: callback => subscribe('auth:callback-available', callback),
            onUpdateAvailable: callback => subscribe('update:ready', callback),
            resizeReminder: height => { void invoke('reminder:resize', [height]); },
            dismissWindow: () => { void invoke('window:dismiss', []); },
            openMain: () => { void invoke('window:open-main', []); }
          }, {
            get(target, property) {
              if (typeof property !== 'string') return undefined;
              if (property in target) return target[property];
              return (...args) => invoke(property, args);
            }
          });
        })();
        """;
}

