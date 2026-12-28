using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Windows.Forms;
using Microsoft.Win32;

sealed partial class Synaptex {
    const string Registration = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Synaptex";
    static readonly string Install = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Synaptex");
    static readonly string Target = Path.Combine(Install,"Synaptex.exe");
    static readonly string TrayShortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "Synaptex.lnk");

    static void Sc(string args) {
        var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,"sc.exe"),args) {
            CreateNoWindow=true, UseShellExecute=false
        };
        using (var proc = Process.Start(info)) {
            proc.WaitForExit();
            if (proc.ExitCode != 0) throw new IOException("Windows service error "+proc.ExitCode);
        }
    }

    static void EnsureDirectory(string path) {
        if (Directory.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Unexpected link: "+path);
    }

    static void InstallTrayShortcut() {
        var startup = Path.GetDirectoryName(TrayShortcut);
        if (String.IsNullOrWhiteSpace(startup)) throw new IOException("Cannot resolve Startup folder");
        Directory.CreateDirectory(startup);
        var shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) throw new IOException("WScript.Shell unavailable");
        dynamic shell = Activator.CreateInstance(shellType);
        dynamic shortcut = shell.CreateShortcut(TrayShortcut);
        shortcut.TargetPath = Target;
        shortcut.Arguments = "tray";
        shortcut.WorkingDirectory = Install;
        shortcut.Description = "Synaptex 托盘";
        shortcut.Save();
    }

    static void RemoveTrayShortcut() {
        if (!File.Exists(TrayShortcut)) return;
        var shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) return;
        dynamic shell = Activator.CreateInstance(shellType);
        dynamic shortcut = shell.CreateShortcut(TrayShortcut);
        var target = (string)shortcut.TargetPath;
        var args = ((string)shortcut.Arguments ?? "").Trim();
        if (String.Equals(Path.GetFullPath(target), Path.GetFullPath(Target), StringComparison.OrdinalIgnoreCase)
            && String.Equals(args, "tray", StringComparison.OrdinalIgnoreCase)) File.Delete(TrayShortcut);
    }
    static void StartChecked() {
        using (var svc = new ServiceController("Synaptex")) {
            svc.Start();
            svc.WaitForStatus(ServiceControllerStatus.Running,TimeSpan.FromMinutes(4));
        }
        var ep = Release.Json.Deserialize<Endpoint>(File.ReadAllText(Path.Combine(Data,"synaptex.lock")));
        var url = new Uri(ep.url);
        if (url.Scheme!="http" || !url.IsLoopback) throw new IOException("Invalid endpoint");
        var check = (HttpWebRequest)WebRequest.Create(new Uri(url,"/health"));
        check.Timeout=8000; check.Proxy=null; check.AllowAutoRedirect=false;
        using (var response = check.GetResponse()) {
            if (((HttpWebResponse)response).StatusCode != HttpStatusCode.OK) throw new IOException("Health check failed");
        }
    }

    static void StopInstalled() {
        using (var svc = new ServiceController("Synaptex")) {
            if (svc.Status!=ServiceControllerStatus.Stopped) {
                if (svc.Status!=ServiceControllerStatus.StopPending) svc.Stop();
                svc.WaitForStatus(ServiceControllerStatus.Stopped,TimeSpan.FromSeconds(60));
            }
        }
    }

    static int Setup(bool remove, bool quiet) {
        try {
            var source = Assembly.GetExecutingAssembly().Location;
            if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) {
                var info = new ProcessStartInfo(source,(remove?"uninstall":"install")+(quiet?" /quiet":"")) {
                    UseShellExecute=true, Verb="runas", WindowStyle=ProcessWindowStyle.Hidden
                };
                using (var proc=Process.Start(info)) {
                    proc.WaitForExit();
                    if (!quiet && !remove && proc.ExitCode==0)
                        Process.Start(new ProcessStartInfo("http://127.0.0.1:4318/settings"){UseShellExecute=true});
                    return proc.ExitCode;
                }
            }
            EnsureDirectory(Install); EnsureDirectory(Data);
            bool installed;
            using (var key=Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\Synaptex")) {
                installed=key!=null;
                if (installed && (!String.Equals(((string)key.GetValue("ImagePath")).Trim('"'),Target,StringComparison.OrdinalIgnoreCase)
                    || !String.Equals((string)key.GetValue("ObjectName"),@"NT SERVICE\Synaptex",StringComparison.OrdinalIgnoreCase)))
                    throw new IOException("Unexpected Synaptex service registration");
            }
            if (remove) {
                if (!installed || !File.Exists(Target)) throw new IOException("Service not installed");
                if (!quiet && MessageBox.Show("卸载 Synaptex 系统服务？保留数据和工作区。","Synaptex",
                    MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes) return 2;
                StopInstalled();
                Sc("delete Synaptex");
                RemoveTrayShortcut();
                Registry.LocalMachine.DeleteSubKeyTree(Registration,false);
                string obsolete=Path.Combine(Install,"uninstalled-"+Guid.NewGuid().ToString("N")+".exe");
                File.Move(Target,obsolete);
                if (!MoveFileEx(obsolete,null,4)) throw new IOException("Unable to schedule executable removal");
                if (!quiet) MessageBox.Show("已卸载服务并保留数据。重启 Windows 后完成文件清理。","Synaptex");
                return 0;
            }
            if (String.Equals(source,Target,StringComparison.OrdinalIgnoreCase)) throw new IOException("Run the standalone setup package");
            if (!installed && File.Exists(Target)) throw new IOException("Installation path already occupied");
            bool created=false, copied=false;
            try {
                if (installed) {
                    StopInstalled();
                }
                File.Copy(source,Target,true);
                copied=true;
                if (Release.Hash(Target)!=Release.Hash(source)) throw new IOException("Setup copy mismatch");
                if (!installed) {
                    Sc("create Synaptex binPath= \"\\\""+Target+"\\\"\" start= auto obj= \"NT SERVICE\\Synaptex\"");
                    created=true;
                    Sc("sidtype Synaptex unrestricted");
                    var acl=new DirectorySecurity();
                    acl.SetAccessRuleProtection(true,false);
                    foreach (var sid in new IdentityReference[] {
                        new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null),
                        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null),
                        new NTAccount(@"NT SERVICE\Synaptex") })
                        acl.AddAccessRule(new FileSystemAccessRule(sid, sid is NTAccount ? FileSystemRights.Modify : FileSystemRights.FullControl,
                            InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
                    if (!Directory.Exists(Data)) Directory.CreateDirectory(Data,acl);
                    else {
                        var security=Directory.GetAccessControl(Data);
                        if (!security.AreAccessRulesProtected) throw new IOException("Existing data folder needs administrator review");
                    }
                }
                StartChecked();
                using (var key=Registry.LocalMachine.CreateSubKey(Registration)) {
                    key.SetValue("DisplayName","Synaptex");
                    key.SetValue("UninstallString","\""+Target+"\" uninstall");
                    key.SetValue("DisplayIcon",Target);
                }
                InstallTrayShortcut();
            } catch {
                if (created) {
                    StopInstalled();
                    if (created) Sc("delete Synaptex");
                    if (copied && File.Exists(Target)) File.Delete(Target);
                } else if (installed) StartChecked();
                throw;
            }
            return 0;
        } catch(Exception e) {
            Console.Error.WriteLine(e.Message);
            if (!quiet) MessageBox.Show(e.Message,"Synaptex",MessageBoxButtons.OK,MessageBoxIcon.Error);
            return 1;
        }
    }
    [System.Runtime.InteropServices.DllImport("kernel32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    static extern bool MoveFileEx(string source, string dest, int flags);
}
