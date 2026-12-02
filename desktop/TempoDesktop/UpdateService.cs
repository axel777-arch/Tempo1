using System.Diagnostics;
using System.IO.Compression;
using System.Net.Http.Headers;
using System.Reflection;
using System.Text.Json;

namespace TempoDesktop;

internal sealed class UpdateService
{
    private const string ReleasesEndpoint = "https://api.github.com/repos/axel777-arch/TaskLine/releases/latest";
    private static readonly HttpClient Client = CreateClient();

    public async Task<(string Directory, string Version)?> CheckAndStageAsync()
    {
        if (Environment.ProcessPath is not { } processPath ||
            Path.GetFileNameWithoutExtension(processPath).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            return null;

        try
        {
            using var response = await Client.GetAsync(ReleasesEndpoint, HttpCompletionOption.ResponseHeadersRead);
            response.EnsureSuccessStatusCode();
            await using var releaseStream = await response.Content.ReadAsStreamAsync();
            using var release = await JsonDocument.ParseAsync(releaseStream);
            var root = release.RootElement;
            var tag = root.GetProperty("tag_name").GetString() ?? "";
            var latestText = tag.TrimStart('v', 'V');
            if (!Version.TryParse(latestText, out var latestVersion)) return null;
            var currentVersion = Assembly.GetEntryAssembly()?.GetName().Version ?? new Version(1, 5, 0);
            if (latestVersion <= currentVersion) return null;

            var assetName = $"TEMPO-{latestVersion.ToString(3)}-win-x64.zip";
            var asset = root.GetProperty("assets").EnumerateArray()
                .FirstOrDefault(item => item.GetProperty("name").GetString() == assetName);
            if (asset.ValueKind == JsonValueKind.Undefined ||
                !Uri.TryCreate(asset.GetProperty("browser_download_url").GetString(), UriKind.Absolute, out var downloadUri) ||
                downloadUri.Scheme != Uri.UriSchemeHttps)
                return null;

            var appData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TEMPO", "Updates");
            Directory.CreateDirectory(appData);
            var archivePath = Path.Combine(appData, assetName);
            var stagedPath = Path.Combine(appData, $"staged-{latestVersion.ToString(3)}");
            using (var updateResponse = await Client.GetAsync(downloadUri, HttpCompletionOption.ResponseHeadersRead))
            {
                updateResponse.EnsureSuccessStatusCode();
                if (updateResponse.Content.Headers.ContentLength is > 200_000_000)
                    throw new InvalidDataException("The update package exceeded the allowed size.");
                await using var input = await updateResponse.Content.ReadAsStreamAsync();
                await using var output = new FileStream(archivePath, FileMode.Create, FileAccess.Write, FileShare.None);
                await input.CopyToAsync(output);
            }

            if (Directory.Exists(stagedPath)) Directory.Delete(stagedPath, recursive: true);
            Directory.CreateDirectory(stagedPath);
            using (var archive = ZipFile.OpenRead(archivePath))
            {
                var destinationRoot = Path.GetFullPath(stagedPath) + Path.DirectorySeparatorChar;
                foreach (var entry in archive.Entries)
                {
                    var target = Path.GetFullPath(Path.Combine(stagedPath, entry.FullName));
                    if (!target.StartsWith(destinationRoot, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("The update archive contains an invalid path.");
                }
                ZipFile.ExtractToDirectory(archivePath, stagedPath, overwriteFiles: true);
            }

            if (!File.Exists(Path.Combine(stagedPath, "TEMPO.exe")))
                throw new InvalidDataException("The update package does not contain TEMPO.exe.");
            return (stagedPath, latestVersion.ToString(3));
        }
        catch (Exception error)
        {
            LogError(error);
            return null;
        }
    }

    public static void ApplyAfterExit(string stagedDirectory)
    {
        var executable = Environment.ProcessPath;
        if (string.IsNullOrWhiteSpace(executable)) throw new InvalidOperationException("The TEMPO executable path is unavailable.");
        var installDirectory = Path.GetDirectoryName(executable) ?? throw new InvalidOperationException("The TEMPO install directory is unavailable.");
        var scriptPath = Path.Combine(Path.GetTempPath(), $"tempo-update-{Guid.NewGuid():N}.ps1");
        var script = $$"""
            $ErrorActionPreference = 'Stop'
            $processId = {{Environment.ProcessId}}
            $source = '{{EscapePowerShell(stagedDirectory)}}'
            $destination = '{{EscapePowerShell(installDirectory)}}'
            $logPath = Join-Path $env:LOCALAPPDATA 'TEMPO\update-error.log'
            try {
              while (Get-Process -Id $processId -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 250 }
              Get-ChildItem -LiteralPath $source -Force | ForEach-Object {
                Copy-Item -LiteralPath $_.FullName -Destination $destination -Recurse -Force
              }
              Start-Process -FilePath (Join-Path $destination 'TEMPO.exe')
              Remove-Item -LiteralPath $source -Recurse -Force
              Remove-Item -LiteralPath $logPath -Force -ErrorAction SilentlyContinue
            } catch {
              $_ | Out-String | Set-Content -LiteralPath $logPath -Encoding UTF8
            } finally {
              Remove-Item -LiteralPath '{{EscapePowerShell(scriptPath)}}' -Force -ErrorAction SilentlyContinue
            }
            """;
        File.WriteAllText(scriptPath, script);
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
            @"WindowsPowerShell\v1.0\powershell.exe");
        var process = Process.Start(new ProcessStartInfo
        {
            FileName = powershell,
            Arguments = $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{scriptPath}\"",
            UseShellExecute = false,
            CreateNoWindow = true
        });
        if (process is null) throw new InvalidOperationException("Could not start the TEMPO updater.");
    }

    private static HttpClient CreateClient()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("TEMPO", "1.5.0"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        return client;
    }

    private static string EscapePowerShell(string value) => value.Replace("'", "''", StringComparison.Ordinal);

    private static void LogError(Exception error)
    {
        var logDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TEMPO");
        Directory.CreateDirectory(logDirectory);
        File.AppendAllText(Path.Combine(logDirectory, "update-error.log"),
            $"{DateTimeOffset.Now:O} {error}{Environment.NewLine}");
    }
}
