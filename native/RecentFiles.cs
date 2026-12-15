using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
namespace MdSplit;
internal sealed record RecentEntry(string Id,string Path,DateTimeOffset OpenedAt)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public string Name=>System.IO.Path.GetFileName(Path);
    // Never probe network/removable files while serializing the history.
    [System.Text.Json.Serialization.JsonIgnore]
    public bool Exists=>File.Exists(Path);
}
internal sealed class RecentFiles(string file)
{
    private readonly object gate=new();
    private List<RecentEntry> Read(){try{return (JsonSerializer.Deserialize<List<RecentEntry>>(File.ReadAllText(file),Storage.Json)??[]).Where(e=>System.IO.Path.IsPathFullyQualified(e.Path)).Take(20).ToList();}catch{return [];}}
    public IReadOnlyList<RecentEntry> List(){lock(gate)return Read();}
    public void Touch(string path) => TouchMany([path]);
    public void TouchMany(IEnumerable<string> paths)
    {
        lock (gate)
        {
            var entries = Read();
            foreach (var candidate in paths)
            {
                var path = System.IO.Path.GetFullPath(candidate);
                entries.RemoveAll(e => string.Equals(path, e.Path, StringComparison.OrdinalIgnoreCase));
                var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path.ToUpperInvariant())))[..24];
                entries.Insert(0, new(id, path, DateTimeOffset.UtcNow));
                if (entries.Count > 20) entries.RemoveAt(20);
            }
            Write(entries);
        }
    }
    private void Write(IEnumerable<RecentEntry> entries){Directory.CreateDirectory(System.IO.Path.GetDirectoryName(file)!);var temporary=file+".tmp";try{File.WriteAllText(temporary,JsonSerializer.Serialize(entries,Storage.Json));File.Move(temporary,file,true);}finally{if(File.Exists(temporary))File.Delete(temporary);}}
    public string Resolve(string id){lock(gate)return Read().FirstOrDefault(e=>e.Id==id)?.Path??throw new IOException(UiLanguage.T("履歴が見つかりません。もう一度開いてください。", "The recent item was not found. Open the file again."));}
    public void Clear(){lock(gate)Write([]);}
}
