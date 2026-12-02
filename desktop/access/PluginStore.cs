// The plug-in and Director share this one user-protected license record and its mutex.
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using Microsoft.Win32;

internal static class PluginStore
{
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 262144 };
    static string Digest(string value)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(value))).Replace("-", "");
    }
    static string Device()
    {
        using (var registry = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
        using (var key = registry.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography"))
        {
            var id = Guid.Parse((string)key.GetValue("MachineGuid"));
            if (id == Guid.Empty) throw new InvalidDataException();
            return Digest("muki-device-v1\n" + id.ToString("D")).ToLowerInvariant();
        }
    }
    static void Send(object value) { Console.WriteLine(Json.Serialize(value)); Console.Out.Flush(); }
    static void CheckRecord(string value)
    {
        string token = value;
        if (value.StartsWith("{", StringComparison.Ordinal))
        {
            var record = Json.Deserialize<Dictionary<string, object>>(value);
            if (record.Count != 3 || !Equals(record["format"], "muki-license-cache-v2") ||
                !record.ContainsKey("denials")) throw new InvalidDataException();
            token = record["token"] as string;
            if (token == "" && record["denials"] is System.Collections.IList) return;
        }
        if (String.IsNullOrEmpty(token) || token.Length > 16384) throw new InvalidDataException();
        var parts = token.Split('.');
        if (parts.Length != 3) throw new InvalidDataException();
        string body = parts[1].Replace('-', '+').Replace('_', '/');
        var claims = Json.Deserialize<Dictionary<string, object>>(Utf8.GetString(Convert.FromBase64String(body.PadRight((body.Length + 3) / 4 * 4, '='))));
        if (claims["license_id"] as string == null || claims["device_id"] as string == null ||
            !(Equals(claims["license_kind"], "managed-v1") || Equals(claims["license_kind"], "perpetual-v1"))) throw new InvalidDataException();
    }
    static void Transaction(string file)
    {
        string value = "";
        if (File.Exists(file))
        {
            if (new FileInfo(file).Length > 65536) throw new InvalidDataException();
            value = Utf8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser));
            CheckRecord(value);
        }
        Send(new { device = Device(), value = value, cache = file });
        var line = Console.ReadLine();
        if (line == null) return;
        var reply = Json.Deserialize<Dictionary<string, string>>(line);
        if (reply.Count != 0)
        {
            if (reply.Count != 1 || !reply.ContainsKey("value")) throw new InvalidDataException();
            CheckRecord(reply["value"]);
            byte[] bytes = ProtectedData.Protect(Utf8.GetBytes(reply["value"]), null, DataProtectionScope.CurrentUser);
            if (bytes.Length > 65536) throw new InvalidDataException();
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            string tmp = file + "." + Guid.NewGuid().ToString("N");
            try
            {
                using (var stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                { stream.Write(bytes, 0, bytes.Length); stream.Flush(true); }
                if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file);
            }
            finally { if (File.Exists(tmp)) File.Delete(tmp); }
        }
        Send(new { ok = true });
        Console.ReadLine(); // Parent samples the file revision before either product can write again.
    }
    static int Main(string[] args)
    {
        try
        {
            Console.InputEncoding = Utf8; Console.OutputEncoding = Utf8;
            if (args.Length == 1 && args[0] == "--device-request")
            {
                try { Send(new { device = Device() }); return 0; }
                catch { Send(new { error = "device" }); return 1; }
            }
            if (args.Length != 0) return 1;
            string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "MUKI", "StudioSRT", "data", "license.jwt.dpapi");
            using (var guard = new Mutex(false, @"Local\MUKI-License-" + Digest(file.ToUpperInvariant())))
            {
                bool held;
                try { held = guard.WaitOne(1000); } catch (AbandonedMutexException) { held = true; }
                if (!held) { Send(new { error = "busy" }); return 1; }
                try { Transaction(file); } finally { guard.ReleaseMutex(); }
            }
            return 0;
        }
        catch (CryptographicException) { Send(new { error = "protected" }); return 1; }
        catch (UnauthorizedAccessException) { Send(new { error = "permissions" }); return 1; }
        catch (InvalidDataException) { Send(new { error = "record" }); return 1; }
        catch (FormatException) { Send(new { error = "record" }); return 1; }
        catch { Send(new { error = "store" }); return 1; }
    }
}
