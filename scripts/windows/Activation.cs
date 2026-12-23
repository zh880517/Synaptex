using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Threading;

sealed partial class Synaptex {
    public class Installed {
        public string baseline { get; set; }
        public string current { get; set; }
        public List<string> history { get; set; }
        public long highest { get; set; }
        public string result { get; set; }
    }
    static readonly string Store = Path.Combine(Data, "releases");
    static readonly string Pointer = Path.Combine(Store, "state.json");
    readonly object activation = new object();
    readonly Dictionary<int,string> headers = new Dictionary<int,string>();
    volatile bool switching;
    Installed state;

    static void Embed(string name, string file, bool replace) {
        if (!replace && File.Exists(file) && Release.Hash(file)==Path.GetFileNameWithoutExtension(file)) return;
        using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        using (var output = File.Create(file)) input.CopyTo(output);
    }

    static Release Manifest(string id) { return Release.Load(Store, id, BuildIds.Modulus); }
    static void Save(Installed item) {
        string temp = Pointer + ".new";
        File.WriteAllText(temp, Release.Json.Serialize(item));
        if (File.Exists(Pointer)) File.Replace(temp, Pointer, null);
        else File.Move(temp, Pointer);
    }

    void InitializePackages() {
        Directory.CreateDirectory(Store);
        var id = BuildIds.BaseId;
        Embed("manifest", Path.Combine(Store,id), true);
        Embed("signature", Path.Combine(Store,id+".sig"), true);
        var initial = Manifest(id);
        Embed("runtime", Release.PathOf(Store,initial.runtime.sha256), false);
        Embed("app", Release.PathOf(Store,initial.app.sha256), false);
        Embed("host", Release.PathOf(Store,initial.host.sha256)+".exe", false);
        if (File.Exists(Pointer)) state = Release.Json.Deserialize<Installed>(File.ReadAllText(Pointer));
        if (state == null || state.baseline != id) {
            state = new Installed { baseline=id, current=id, history=new List<string>(), highest=initial.sequence, result="installed" };
            Save(state);
        }
    }

    Release Prepare(string id) {
        var package = Manifest(id);
        string worker = Release.PathOf(Store, package.host.sha256)+".exe";
        package.host.Verify(worker);
        var si = new ProcessStartInfo(worker, id+" "+BuildIds.Modulus) {
            UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=Store
        };
        using (var child = Process.Start(si)) {
            if (!child.WaitForExit(150000)) { child.Kill(); throw new System.TimeoutException("Stage timeout"); }
            if (child.ExitCode != 0) throw new InvalidDataException("Package staging failed");
        }
        return package;
    }

    public class Endpoint { public int pid {get;set;} public string url {get;set;} }
    void Confirm() {
        var info = Release.Json.Deserialize<Endpoint>(File.ReadAllText(Path.Combine(Data, "synaptex.lock")));
        var uri = new Uri(info.url);
        if (!uri.IsLoopback || uri.Scheme != "http" || info.pid != backend.Id) throw new IOException("Invalid backend");
        var req = (HttpWebRequest)WebRequest.Create(new Uri(uri,"/health"));
        req.Proxy=null; req.AllowAutoRedirect=false; req.Timeout=7000;
        using (var response = req.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream())) {
            var body=Release.Json.Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
            if (!Object.Equals(body["status"],"ok")) throw new IOException("Health check failed");
        }
    }

    void Switch(string id, bool rollback) {
        lock (activation) {
            if (stopping) return;
            switching=true;
            try {
                var package=Prepare(id);
                if (rollback ? !state.history.Contains(id) : package.sequence <= state.highest)
                    throw new InvalidDataException("Version rejected");
                lock (inputLock) {
                    StopBackend();
                    StartBackend(id,package);
                    var next = new Installed {
                        baseline=state.baseline, current=id, highest=Math.Max(state.highest,package.sequence),
                        history=new[]{state.current}.Concat(state.history).Where(v=>v!=id).Take(2).ToList(),
                        result=rollback ? "rolled-back" : "updated"
                    };
                    Save(next);
                    state=next;
                    Reconnect();
                }
            } catch (Exception ex) {
                Log("Activation failed: "+ex.Message);
                try {
                    lock (inputLock) {
                        StopBackend();
                        state.result="recovered";
                        if (!rollback) {
                            try { state.highest=Math.Max(state.highest,Manifest(id).sequence); } catch {}
                        }
                        Save(state);
                        StartBackend(state.current,Prepare(state.current));
                        Reconnect();
                    }
                } catch (Exception recovery) {
                    Log("Recovery failed: "+recovery.Message);
                    Environment.Exit(1);
                }
            } finally { switching=false; }
        }
    }

    void Reconnect() {
        foreach (var pair in headers) Send(pair.Key+"+"+pair.Value);
        Log("Release "+state.current+" "+state.result);
    }
}
