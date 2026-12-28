using System;
using System.Diagnostics;
using System.Drawing;
using System.ServiceProcess;
using System.Windows.Forms;

sealed partial class Synaptex {
    static void StartSharedService() {
        using (var service = new ServiceController("Synaptex")) {
            if (service.Status == ServiceControllerStatus.Stopped) service.Start();
            if (service.Status != ServiceControllerStatus.Running)
                service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromMinutes(3));
        }
    }
    static void OpenConsole() {
        Process.Start(new ProcessStartInfo("http://127.0.0.1:4318/settings") { UseShellExecute = true });
    }
    static int RunTray() {
        try {
            StartSharedService();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var context = new TrayContext()) Application.Run(context);
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine("Synaptex tray: " + error.Message);
            return 1;
        }
    }
    sealed class TrayContext : ApplicationContext {
        readonly NotifyIcon icon;
        public TrayContext() {
            var menu = new ContextMenuStrip();
            menu.Items.Add("Open management page", null, (sender, args) => OpenConsole());
            menu.Items.Add("Exit tray", null, (sender, args) => ExitThread());
            icon = new NotifyIcon { Icon = SystemIcons.Application, Text = "Synaptex", ContextMenuStrip = menu, Visible = true };
            icon.DoubleClick += (sender, args) => OpenConsole();
        }
        protected override void Dispose(bool disposing) {
            if (disposing) { icon.Visible = false; if (icon.ContextMenuStrip != null) icon.ContextMenuStrip.Dispose(); icon.Dispose(); }
            base.Dispose(disposing);
        }
    }
}
