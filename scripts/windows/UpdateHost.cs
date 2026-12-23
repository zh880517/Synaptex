// Separate, versioned installer worker. Runs as the same unprivileged service account.
using System;
using System.IO;
using System.IO.Compression;

class UpdateHost {
    static void Extract(string blobs, Component component, string dir) {
        string file = Release.PathOf(blobs, component.sha256);
        component.Verify(file);
        string marker = Path.Combine(dir, ".complete");
        if (File.Exists(marker) && File.ReadAllText(marker) == component.sha256) return;
        Directory.CreateDirectory(dir);
        using (var zip = ZipFile.OpenRead(file)) {
            long remaining = 4L * 1024 * 1024 * 1024;
            foreach (var item in zip.Entries) {
                string entry = Path.GetFullPath(Path.Combine(dir, item.FullName));
                if (item.FullName.Contains(":") || !entry.StartsWith(dir + "\\", StringComparison.OrdinalIgnoreCase)
                    || (remaining -= item.Length) < 0) throw new InvalidDataException("Invalid package entry");
                if (String.IsNullOrEmpty(item.Name)) continue;
                Directory.CreateDirectory(Path.GetDirectoryName(entry));
                item.ExtractToFile(entry, true);
            }
        }
        File.WriteAllText(marker, component.sha256);
    }

    static int Main(string[] args) {
        try {
            string dir = Environment.CurrentDirectory;
            var release = Release.Load(dir, args[0], args[1]);
            string runtime = Path.GetFullPath(Path.Combine(dir, "..", "bin", release.runtime.sha256.Substring(0,20)));
            string app = Path.Combine(runtime, release.app.sha256.Substring(0,20));
            Extract(dir, release.runtime, runtime);
            Extract(dir, release.app, app);
            foreach (var item in new [] {Path.Combine(runtime,"node.exe"),Path.Combine(runtime,@"codegraph\npm-shim.js"),
                Path.Combine(app,@"dist\src\server\main.js"),Path.Combine(app,@"web\settings.html")})
                if (!File.Exists(item)) throw new InvalidDataException("Missing entry");
            return 0;
        } catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
    }
}
