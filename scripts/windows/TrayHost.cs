using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using FormsTimer = System.Windows.Forms.Timer;
using System.Text.RegularExpressions;

sealed class SynaptexTrayHost : ApplicationContext {
    const string MutexName = "Global\\SynaptexTray";
    const int Port = 4318;
    readonly string packageRoot = Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)).FullName;
    readonly string dataDir;
    readonly string entryPath;
    readonly string logDir;
    readonly string trayLog;
    readonly NotifyIcon icon;
    readonly ContextMenuStrip menu;
    readonly FormsTimer timer;
    readonly Mutex mutex;
    readonly bool mutexOwned;
    HttpClient http;
    Task<HttpResponseMessage> healthTask;
    Task<HttpResponseMessage> shutdownTask;
    Process child;
    string serviceUrl;
    string state = "Detecting";
    DateTime deadline;
    int healthFailures;
    bool ownChild;
    bool quitRequested;

    [STAThread]
    static int Main() {
        try {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var context = new SynaptexTrayHost()) Application.Run(context);
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine("Synaptex tray: " + error.GetType().Name);
            return 1;
        }
    }

    SynaptexTrayHost() {
        dataDir = ResolveDataDir();
        entryPath = Path.Combine(packageRoot, "dist", "src", "server", "main.js");
        logDir = Path.Combine(dataDir, "logs");
        trayLog = Path.Combine(logDir, "tray.log");
        Directory.CreateDirectory(logDir);
        bool created;
        mutex = new Mutex(true, MutexName, out created);
        mutexOwned = created;
        if (!created) {
            OpenUrl("http://127.0.0.1:" + ResolvePort() + "/settings");
            ExitThread();
            return;
        }
        serviceUrl = "http://127.0.0.1:" + ResolvePort();
        menu = BuildMenu();
        icon = new NotifyIcon {
            Icon = LoadIcon(),
            Text = "Synaptex",
            ContextMenuStrip = menu,
            Visible = true
        };
        icon.MouseClick += delegate(object sender, MouseEventArgs args) {
            if (args.Button == MouseButtons.Left) OpenUrl(serviceUrl + "/settings");
        };
        timer = new FormsTimer { Interval = 250 };
        timer.Tick += delegate { Tick(); };
        timer.Start();
        WriteLog("tray-start", "state=detecting");
        BeginHealthProbe();
    }

    static string ResolveDataDir() {
        string value = Environment.GetEnvironmentVariable("SYNAPTEX_HOME");
        if (!String.IsNullOrWhiteSpace(value)) return Path.GetFullPath(value.Trim());
        value = Environment.GetEnvironmentVariable("APPDATA");
        if (!String.IsNullOrWhiteSpace(value)) return Path.Combine(value, "Synaptex");
        value = Environment.GetEnvironmentVariable("USERPROFILE");
        if (!String.IsNullOrWhiteSpace(value)) return Path.Combine(value, ".synaptex");
        return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
    }

    int ResolvePort() {
        string raw = Environment.GetEnvironmentVariable("SYNAPTEX_PORT");
        int value;
        if (Int32.TryParse(raw, out value) && value > 0 && value <= 65535) return value;
        string config = Path.Combine(dataDir, "config.json");
        if (File.Exists(config)) {
            string text = File.ReadAllText(config, Encoding.UTF8);
            var match = System.Text.RegularExpressions.Regex.Match(text, "\\\"port\\\"\\s*:\\s*(\\d+)");
            if (match.Success && Int32.TryParse(match.Groups[1].Value, out value) && value > 0 && value <= 65535) return value;
        }
        return Port;
    }

    Icon LoadIcon() {
        try { return new Icon(Path.Combine(packageRoot, "tray-host", "synaptex.ico")); }
        catch { return (Icon)SystemIcons.Application.Clone(); }
    }

    ContextMenuStrip BuildMenu() {
        var result = new ContextMenuStrip();
        result.Items.Add("打开管理页", null, delegate { OpenUrl(serviceUrl + "/settings"); });
        result.Items.Add("打开会话页", null, delegate { OpenUrl(serviceUrl + "/settings#sessions"); });
        result.Items.Add("复制服务地址", null, delegate { CopyUrl(); });
        result.Items.Add("重启服务", null, delegate { RestartService(); });
        result.Items.Add(new ToolStripSeparator());
        result.Items.Add("退出", null, delegate { RequestQuit(); });
        return result;
    }

    void BeginHealthProbe() {
        if (healthTask != null) return;
        try {
            if (http == null) http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            healthTask = http.GetAsync(serviceUrl + "/health");
        } catch { healthTask = null; StartOwnedService(); }
    }

    bool CompleteHealthProbe() {
        if (healthTask == null || !healthTask.IsCompleted) return false;
        try {
            if (healthTask.IsCanceled || healthTask.IsFaulted) return false;
            using (var response = healthTask.GetAwaiter().GetResult()) {
                if ((int)response.StatusCode != 200) return false;
                string body = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                return Regex.IsMatch(body, "\\\"status\\\"\\s*:\\s*\\\"ok\\\"", RegexOptions.IgnoreCase);
            }
        } catch { return false; }
        finally { healthTask = null; }
    }

    void Tick() {
        try {
            if (state == "Detecting") {
                if (healthTask != null && !healthTask.IsCompleted) return;
                if (CompleteHealthProbe()) { state = "Attached"; WriteLog("tray-attach-existing", "url=" + serviceUrl); }
                else StartOwnedService();
            } else if (state == "Starting") {
                if (child == null || child.HasExited) { state = "Failed"; return; }
                if (healthTask == null) BeginHealthProbe();
                if (healthTask != null && healthTask.IsCompleted && CompleteHealthProbe()) state = "Running";
            } else if (state == "Running" || state == "Attached") {
                if (state == "Running" && (child == null || child.HasExited)) { state = "Failed"; return; }
                if (healthTask == null) BeginHealthProbe();
                if (healthTask != null && healthTask.IsCompleted) {
                    if (CompleteHealthProbe()) healthFailures = 0;
                    else if (++healthFailures == 3) WriteLog("health-fail", "url=" + serviceUrl);
                }
            } else if (state == "Restarting") {
                if (child == null || child.HasExited || DateTime.UtcNow >= deadline) {
                    if (child != null && !child.HasExited) { try { child.Kill(); } catch { } }
                    try { if (child != null) child.Dispose(); } catch { }
                    child = null;
                    ownChild = false;
                    shutdownTask = null;
                    StartOwnedService();
                }
            }
            if (quitRequested) CompleteQuit();
        } catch (Exception error) { WriteLog("tray-notice", "error-class=" + error.GetType().Name); }
        UpdateMenu();
    }

    void StartOwnedService() {
        if (child != null && !child.HasExited) return;
        string node = FindNode();
        if (node == null || !File.Exists(entryPath)) { state = "Failed"; return; }
        var info = new ProcessStartInfo(node, "\"" + entryPath + "\"") {
            WorkingDirectory = packageRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        child = new Process { StartInfo = info, EnableRaisingEvents = true };
        child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args) { if (args.Data != null) AppendLog("service.out.log", args.Data); };
        child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs args) { if (args.Data != null) AppendLog("service.err.log", args.Data); };
        child.Start();
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        ownChild = true;
        state = "Starting";
        healthTask = null;
        WriteLog("service-start", "pid=" + child.Id);
    }

    string FindNode() {
        string candidate = Environment.GetEnvironmentVariable("SYNAPTEX_NODE");
        if (!String.IsNullOrWhiteSpace(candidate) && File.Exists(candidate)) return candidate;
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        candidate = Path.Combine(programFiles, "nodejs", "node.exe");
        return File.Exists(candidate) ? candidate : "node.exe";
    }

    void RestartService() {
        if (state == "Attached") { WriteLog("tray-notice", "status=attached-no-restart"); return; }
        if (child == null || child.HasExited) { StartOwnedService(); return; }
        RequestShutdown();
        deadline = DateTime.UtcNow.AddSeconds(10);
        state = "Restarting";
    }

    void RequestQuit() {
        if (quitRequested) return;
        quitRequested = true;
        deadline = DateTime.UtcNow.AddSeconds(10);
        if (ownChild && child != null && !child.HasExited) RequestShutdown();
        else ExitThread();
    }

    void RequestShutdown() {
        try {
            if (http == null) http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            var content = new StringContent("{}", Encoding.UTF8, "application/json");
            content.Headers.ContentType.CharSet = "utf-8";
            var request = new HttpRequestMessage(HttpMethod.Post, serviceUrl + "/api/shutdown") { Content = content };
            request.Headers.TryAddWithoutValidation("X-Synaptex-Request", "1");
            shutdownTask = http.SendAsync(request);
        } catch { shutdownTask = null; }
    }

    void CompleteQuit() {
        if (child == null || child.HasExited) { ExitThread(); return; }
        if (DateTime.UtcNow >= deadline) { try { child.Kill(); } catch { } ExitThread(); }
    }

    void CopyUrl() {
        try { Clipboard.SetText(serviceUrl); WriteLog("tray-notice", "status=url-copied"); }
        catch (Exception error) { WriteLog("tray-notice", "error-class=" + error.GetType().Name); }
    }

    void OpenUrl(string url) {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch (Exception error) { WriteLog("tray-notice", "error-class=" + error.GetType().Name); }
    }

    void UpdateMenu() {
        if (menu == null || menu.Items.Count < 6) return;
        bool enabled = !quitRequested && !String.IsNullOrWhiteSpace(serviceUrl);
        for (int i = 0; i < 3; i++) menu.Items[i].Enabled = enabled;
        menu.Items[3].Enabled = !quitRequested && state != "Attached";
        menu.Items[5].Enabled = !quitRequested;
    }

    void AppendLog(string file, string text) {
        try { File.AppendAllText(Path.Combine(logDir, file), DateTime.Now.ToString("s") + " " + text + Environment.NewLine, Encoding.UTF8); } catch { }
    }

    void WriteLog(string eventName, string data) { AppendLog("tray.log", DateTime.Now.ToString("s") + " [INFO] " + eventName + " " + data); }

    protected override void Dispose(bool disposing) {
        if (disposing) {
            try { if (timer != null) { timer.Stop(); timer.Dispose(); } } catch { }
            try { if (icon != null) { icon.Visible = false; icon.Dispose(); } } catch { }
            try { if (menu != null) menu.Dispose(); } catch { }
            try { if (http != null) http.Dispose(); } catch { }
            try { if (ownChild && child != null && !child.HasExited) child.Kill(); } catch { }
            try { if (child != null) child.Dispose(); } catch { }
            if (mutexOwned) { try { mutex.ReleaseMutex(); } catch { } }
            try { mutex.Dispose(); } catch { }
        }
        base.Dispose(disposing);
    }
}
