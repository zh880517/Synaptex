using System;
using System.IO;
using System.IO.Compression;

// Fixed order and timestamps keep identical components identical across clean builds.
static class Pack {
    static void Add(ZipArchive zip, string path, string name) {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("Unexpected link: "+path);
        if (Directory.Exists(path)) {
            var files=Directory.GetFileSystemEntries(path);
            Array.Sort(files,StringComparer.Ordinal);
            foreach (string file in files) {
                var leaf=Path.GetFileName(file);
                if (leaf==".bin" || leaf==".package-lock.json" || leaf.EndsWith(".map") || leaf.EndsWith(".d.ts")) continue;
                Add(zip,file,name+"/"+leaf);
            }
        } else {
            var entry=zip.CreateEntry(name,CompressionLevel.Optimal);
            entry.LastWriteTime=new DateTimeOffset(2000,1,1,0,0,0,TimeSpan.Zero);
            using (var src=File.OpenRead(path))
            using (var dst=entry.Open()) src.CopyTo(dst);
        }
    }

    static void Main(string[] args) {
        using (var stream=File.Create(args[0]))
        using (var zip=new ZipArchive(stream,ZipArchiveMode.Create)) {
            for (int i=1;i<args.Length;i+=2) Add(zip,args[i],args[i+1]);
        }
    }
}
