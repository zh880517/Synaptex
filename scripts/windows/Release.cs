using System;
using System.IO;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

public class Component {
    public string sha256 {get;set;}
    public long size {get;set;}
    public void Verify(string file) {
        if (size <= 0 || size > 1073741824 || new FileInfo(file).Length != size || Release.Hash(file) != sha256)
            throw new InvalidDataException("Component verification failed");
    }
}

public class Release {
    public string version {get;set;}
    public string product {get;set;}
    public string channel {get;set;}
    public int format {get;set;}
    public long sequence {get;set;}
    public Component runtime {get;set;}
    public Component app {get;set;}
    public Component host {get;set;}
    public static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    public static string Hash(string path) {
        using (var f = File.OpenRead(path))
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(f)).Replace("-", "").ToLowerInvariant();
    }
    public static string PathOf(string dir, string id) {
        if (id == null || !Regex.IsMatch(id, @"\A[0-9a-f]{64}\z")) throw new InvalidDataException("Bad digest");
        return Path.Combine(dir, id);
    }
    public static Release Load(string dir, string id, string modulus) {
        var file = PathOf(dir, id);
        if (new FileInfo(file).Length > 16384 || Hash(file) != id) throw new InvalidDataException("Invalid manifest");
        byte[] bytes = File.ReadAllBytes(file);
        using (var rsa = RSA.Create()) {
            rsa.ImportParameters(new RSAParameters { Modulus=Convert.FromBase64String(modulus), Exponent=new byte[]{1,0,1} });
            if (!rsa.VerifyData(bytes, File.ReadAllBytes(file+".sig"), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
                throw new InvalidDataException("Invalid release signature");
        }
        var release = Json.Deserialize<Release>(System.Text.Encoding.UTF8.GetString(bytes));
        if (release.product != "Synaptex-win-x64" || release.format != 1 || release.sequence <= 0) throw new InvalidDataException("Unsupported release");
        return release;
    }
}
