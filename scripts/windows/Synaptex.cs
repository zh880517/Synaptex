// Windows SCM host and stdio bridge. The service owns the private runtime and data.
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

sealed partial class Synaptex : ServiceBase {
    const string Pipe = "Synaptex.MCP.v1";
    static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Synaptex");
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly object LogLock = new object();
    readonly object inputLock = new object();
    readonly ConcurrentDictionary<int, NamedPipeServerStream> clients = new ConcurrentDictionary<int, NamedPipeServerStream>();
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    Process backend;
    IntPtr job;
    volatile bool stopping;
    NamedPipeServerStream listener;
    int next;

    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int type, byte[] info, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out int pid);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern IntPtr OpenSCManager(string machine, string db, int access);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern IntPtr OpenService(IntPtr scm, string name, int access);
    [DllImport("advapi32.dll")] static extern bool QueryServiceStatusEx(IntPtr service, int level, [Out] int[] status, int size, out int needed);
    [DllImport("advapi32.dll")] static extern bool CloseServiceHandle(IntPtr handle);

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "tray") return RunTray();
        if ((args.Length==0 && Environment.UserInteractive) || (args.Length>0 && (args[0]=="install" || args[0]=="uninstall"))) {
            var installed = String.Equals(Assembly.GetExecutingAssembly().Location, Target, StringComparison.OrdinalIgnoreCase);
            if (args.Length==0 && installed) {
                Process.Start(new ProcessStartInfo("http://127.0.0.1:4318/settings"){UseShellExecute=true});
                return 0;
            }
            return Setup(args.Length>0 && args[0]=="uninstall",Array.IndexOf(args,"/quiet")>=0);
        }
        if (args.Length == 0) { Run(new Synaptex()); return 0; }
        if (args.Length != 1 || args[0] != "mcp") return 2;
        try { Proxy(); return 0; }
        catch (Exception e) { Console.Error.WriteLine("Synaptex MCP: " + e.Message); return 1; }
    }

    // Check the server before transmitting the project path or any request.
    static bool IsService(SafePipeHandle pipe) {
        int pid, needed;
        if (!GetNamedPipeServerProcessId(pipe, out pid)) return false;
        IntPtr scm = OpenSCManager(null, null, 1);
        IntPtr service = OpenService(scm, "Synaptex", 4);
        try {
            var status = new int[9];
            return QueryServiceStatusEx(service, 0, status, 36, out needed) && status[7] == pid;
        } finally { CloseServiceHandle(service); CloseServiceHandle(scm); }
    }

    static void Proxy() {
        using (var service = new ServiceController("Synaptex")) {
            if (service.Status == ServiceControllerStatus.Stopped) {
                try { service.Start(); }
                catch (InvalidOperationException) { service.Refresh(); if (service.Status == ServiceControllerStatus.Stopped) throw; }
            }
            service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromMinutes(3));
        }
        using (var pipe = new NamedPipeClientStream(".", Pipe, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize,
                PipeOptions.Asynchronous, TokenImpersonationLevel.Identification, HandleInheritability.None)) {
            pipe.Connect(10000);
            if (!IsService(pipe.SafePipeHandle)) throw new IOException("Invalid service identity");
            byte[] header = Utf8.GetBytes(Convert.ToBase64String(Utf8.GetBytes(Environment.CurrentDirectory)) + "\n");
            pipe.Write(header, 0, header.Length);
            // Terminate on EOF from either the client or the service.
            var upload = Console.OpenStandardInput().CopyToAsync(pipe);
            var download = pipe.CopyToAsync(Console.OpenStandardOutput());
            System.Threading.Tasks.Task.WaitAny(upload, download);
        }
    }

    Synaptex() { ServiceName = "Synaptex"; CanShutdown = true; AutoLog = false; }

    static void Log(string line) {
        if (String.IsNullOrEmpty(line)) return;
        lock (LogLock) try {
            string file = Path.Combine(Data, "service.log");
            if (File.Exists(file) && new FileInfo(file).Length > 4194304) File.WriteAllText(file, "");
            File.AppendAllText(file, DateTime.Now.ToString("s") + " " + line + Environment.NewLine, Encoding.UTF8);
        } catch (IOException) {} catch (UnauthorizedAccessException) {}
    }

    void StartBackend(string id, Release package) {
        string runtime = Path.Combine(Data,"bin",package.runtime.sha256.Substring(0,20));
        string app = Path.Combine(runtime,package.app.sha256.Substring(0,20));
        var si = new ProcessStartInfo(Path.Combine(runtime, "node.exe"), "dist/src/server/main.js") {
            WorkingDirectory = app, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Utf8, StandardErrorEncoding = Encoding.UTF8
        };
        si.EnvironmentVariables["SYNAPTEX_RELEASE"] = id;
        si.EnvironmentVariables["SYNAPTEX_RELEASE_VERSION"] = package.version;
        si.EnvironmentVariables["SYNAPTEX_MODULUS"] = BuildIds.Modulus;
        si.EnvironmentVariables["SYNAPTEX_FEED"] = BuildIds.Feed;
        si.EnvironmentVariables["SYNAPTEX_HOME"] = Data;
        si.EnvironmentVariables["SYNAPTEX_WINDOWS_EXE"] = Assembly.GetExecutingAssembly().Location;
        si.EnvironmentVariables["SYNAPTEX_CODEGRAPH_PATH"] = Path.Combine(runtime, @"codegraph\npm-shim.js");
        foreach (string key in new [] { "NODE_PATH", "NODE_OPTIONS", "SYNAPTEX_PORT" }) si.EnvironmentVariables.Remove(key);
        ready.Reset();
        backend = new Process { StartInfo = si };
        backend.OutputDataReceived += (s,e) => Dispatch(e.Data);
        backend.ErrorDataReceived += (s,e) => Log(e.Data);
        backend.Start();
        if (!AssignProcessToJobObject(job, backend.Handle)) throw new System.ComponentModel.Win32Exception();
        backend.BeginOutputReadLine();
        backend.BeginErrorReadLine();
        var observed = backend;
        backend.Exited += (s,e) => {
            if (stopping || observed != backend) return;
            if (switching) { ready.Set(); return; }
            if (backend.ExitCode != 0) Environment.Exit(1);
            else Stop();
        };
        backend.EnableRaisingEvents = true;
        if (!ready.WaitOne(40000)) throw new System.TimeoutException("Backend did not start");
        Confirm();
    }

    protected override void OnStart(string[] args) {
        try {
            RequestAdditionalTime(210000);
            InitializePackages();
            job = CreateJobObject(IntPtr.Zero, null);
            byte[] info = new byte[144];
            BitConverter.GetBytes(0x2000).CopyTo(info, 16);
            if (!SetInformationJobObject(job, 9, info, info.Length)) throw new System.ComponentModel.Win32Exception();
            switching = true;
            try { StartBackend(state.current, Prepare(state.current)); }
            catch {
                StopBackend();
                if (state.current == state.baseline) throw;
                state.current = state.baseline;
                state.history.Clear();
                state.result = "recovered";
                Save(state);
                StartBackend(state.current, Prepare(state.current));
            }
            switching = false;
            listener = CreatePipe();
            new Thread(Accept) { IsBackground = true }.Start();
            Log("Ready " + state.current);
        } catch (Exception e) {
            stopping = true;
            Log(e.ToString());
            if (job != IntPtr.Zero) CloseHandle(job);
            try { if (backend != null && !backend.HasExited) backend.Kill(); } catch {}
            throw;
        }
    }

    static NamedPipeServerStream CreatePipe() {
        var acl = new PipeSecurity();
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
            PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize, AccessControlType.Allow));
        return new NamedPipeServerStream(Pipe, PipeDirection.InOut, -1, PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous, 65536, 65536, acl);
    }

    void Accept() {
        try {
            while (!stopping) {
                var client = listener;
                client.WaitForConnection();
                listener = CreatePipe();
                ThreadPool.QueueUserWorkItem(_ => Serve(client));
            }
        } catch (Exception e) { if (!stopping) { Log(e.Message); Environment.Exit(1); } }
    }

    void Send(string line) {
        byte[] bytes = Utf8.GetBytes(line + "\n");
        lock (inputLock) {
            if (stopping && line != "stop") return;
            backend.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
            backend.StandardInput.BaseStream.Flush();
            if (line == "stop") backend.StandardInput.Close();
        }
    }

    void Serve(NamedPipeServerStream pipe) {
        int id = Interlocked.Increment(ref next);
        try {
            using (pipe) using (var reader = new StreamReader(pipe, Utf8, false, 8192)) {
                string cwd = reader.ReadLine();
                if (String.IsNullOrEmpty(cwd) || cwd.Length > 65536) return;
                clients[id] = pipe;
                lock(inputLock) { headers[id] = cwd; Send(id + "+" + cwd); }
                string msg;
                while ((msg = reader.ReadLine()) != null && msg.Length <= 4194304) Send(id + ":" + msg);
            }
        } catch (IOException) {} catch (ObjectDisposedException) {} catch (DecoderFallbackException) {}
        finally {
            lock(inputLock) headers.Remove(id);
            NamedPipeServerStream old;
            if (clients.TryRemove(id, out old) && !stopping) try { Send(id + "-"); } catch (IOException) {}
        }
    }

    void Dispatch(string line) {
        if (line != null && (line.StartsWith("@install:") || line.StartsWith("@restore:"))) {
            if (!switching) ThreadPool.QueueUserWorkItem(_ => Switch(line.Substring(9), line.StartsWith("@restore:")));
            return;
        }
        if (line == "@ready") { ready.Set(); return; }
        if (line == null || !line.StartsWith("@mcp:", StringComparison.Ordinal)) { Log(line); return; }
        int split = line.IndexOf(':', 5), id;
        NamedPipeServerStream pipe;
        if (split < 0 || !Int32.TryParse(line.Substring(5, split - 5), out id) || !clients.TryGetValue(id, out pipe)) return;
        try {
            byte[] bytes = Utf8.GetBytes(line.Substring(split + 1) + "\n");
            var write = pipe.WriteAsync(bytes, 0, bytes.Length);
            if (!write.Wait(5000)) pipe.Dispose();
        } catch (IOException) {} catch (ObjectDisposedException) {} catch (AggregateException) {}
    }

    void StopBackend() {
        if (backend == null) return;
        var old=backend;
        if (!old.HasExited) {
            try { Send("stop"); } catch (IOException) {}
            if (!old.WaitForExit(12000)) old.Kill();
        }
        old.WaitForExit();
        Log("Backend exit " + old.ExitCode);
        old.Dispose();
        backend=null;
    }

    protected override void OnShutdown() { OnStop(); }
    protected override void OnStop() {
        if (stopping) return;
        stopping = true;
        lock (activation) try {
            if (listener != null) listener.Dispose();
            foreach (var pipe in clients.Values) pipe.Dispose();
            StopBackend();
        } finally { CloseHandle(job); }
    }
}
