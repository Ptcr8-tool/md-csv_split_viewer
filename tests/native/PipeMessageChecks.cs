using System.Text;
using System.Text.Json;
using MdSplit;

internal static class PipeMessageChecks
{
    public static async Task Run(Action<bool,string> assert)
    {
        var originalLanguage = UiLanguage.Current;
        try
        {
            UiLanguage.Current = "en";
            var englishError = "";
            try { PipeMessagePolicy.Decode("[null]"); } catch (IOException ex) { englishError = ex.Message; }
            assert(englishError == "The file list format is invalid." && ContextMenuRegistration.OpenTitle.StartsWith("Open with"), "English pipe errors and context menu labels use the selected language");
            UiLanguage.Current = "ja";
            var japaneseError = "";
            try { PipeMessagePolicy.Decode("[null]"); } catch (IOException ex) { japaneseError = ex.Message; }
            assert(japaneseError == "ファイル一覧の形式が正しくありません。" && ContextMenuRegistration.OpenTitle.EndsWith("で開く"), "Japanese pipe errors and context menu labels use the selected language");
        }
        finally { UiLanguage.Current = originalLanguage; }
        var args = new[] { @"C:\Documents\文章 と 絵文字🙂.md", @"C:\Documents\表.csv", "--option" };
        var json = PipeMessagePolicy.Encode(args);
        assert(json == JsonSerializer.Serialize(args), "fast sender is compatible with existing editor instances");
        var tooLong = false;
        try { PipeMessagePolicy.Encode([new string('文', PipeMessagePolicy.MaxPathLength)]); } catch (IOException) { tooLong = true; }
        assert(tooLong, "sender checks the escaped message length");
        assert(PipeMessagePolicy.Decode(json).SequenceEqual(args), "single-instance pipe preserves Windows paths, spaces, Unicode and options");
        using (var reader = new StreamReader(new MemoryStream(Encoding.UTF8.GetBytes(json + "\r\n"))))
            assert(await PipeMessagePolicy.ReadLine(reader, CancellationToken.None) == json, "single-instance pipe handles the Windows CRLF sender");
        using (var reader = new StreamReader(new MemoryStream(Encoding.UTF8.GetBytes(json + "\n"))))
            assert(await PipeMessagePolicy.ReadLine(reader, CancellationToken.None) == json, "single-instance pipe handles LF sender");
        static bool Reject(string value)
        {
            try { PipeMessagePolicy.Decode(value); return false; }
            catch (Exception ex) when (ex is IOException or JsonException) { return true; }
        }
        assert(Reject("[null]") && Reject("{}") && Reject("[\"a\\nb\"]"), "malformed, null and control-character pipe arguments are rejected");
        assert(Reject(JsonSerializer.Serialize(Enumerable.Repeat("a", PipeMessagePolicy.MaxArguments + 1).ToArray())), "too many pipe arguments are rejected");
        assert(Reject(JsonSerializer.Serialize(new[] {new string('a', PipeMessagePolicy.MaxPathLength + 1)})), "overlong pipe paths are rejected");
        using (var reader = new StreamReader(new MemoryStream(Encoding.UTF8.GetBytes(new string('x', PipeMessagePolicy.MaxMessageLength + 2)))))
        {
            var rejected = false; try { await PipeMessagePolicy.ReadLine(reader, CancellationToken.None); } catch (IOException) { rejected = true; }
            assert(rejected, "oversized pipe input is rejected while reading instead of growing without limit");
        }
    }
}
