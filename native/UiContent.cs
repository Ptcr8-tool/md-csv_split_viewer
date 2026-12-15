using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using System.Text.Unicode;

namespace MdSplit;

// Shared native window and system-registration title.
internal static class AppInfo
{
    public const string Title = "MD-CSV Split Editor";
}

internal static class UiContent
{
    // Only for native -> WebView JSON messages. DocumentModel uses text as
    // the saved baseline when savedText is absent. Recovery files on disk
    // must always retain their complete, independently readable schema.
    internal static JsonSerializerOptions MessageJson { get; } = CreateMessageJson();
    private static JsonSerializerOptions CreateMessageJson()
    {
        var resolver = new DefaultJsonTypeInfoResolver();
        resolver.Modifiers.Add(info =>
        {
            if (info.Type != typeof(DocumentData)) return;
            var saved = info.Properties.Single(property => property.Name == "savedText");
            saved.ShouldSerialize = (instance, value) => ((DocumentData)instance).Text != (string?)value;
        });
        return new JsonSerializerOptions(Storage.Json)
        {
            Encoder = JavaScriptEncoder.Create(UnicodeRanges.All),
            TypeInfoResolver = resolver
        };
    }

    public const string HostName = "app.mdsplit.local";
    public const string Origin = "https://" + HostName + "/";
    public const string EntryFileName = "index.html";
    public static string EntryUrl => Origin + EntryFileName;

    public static string GetFolder(string applicationDirectory)
    {
        var folder = Path.GetFullPath(Path.Combine(applicationDirectory, "wwwroot"));
        var entry = Path.Combine(folder, EntryFileName);
        if (!File.Exists(entry))
            throw new FileNotFoundException(UiLanguage.T("画面ファイルが見つかりません。セットアップを再実行して修復するか、再インストールしてください。\n", "The interface files are missing. Run setup to repair or reinstall the application.\n") + entry, entry);
        return folder;
    }

    // A folder mapping serves files; it does not supply a default index page.
    public static void Navigate(Action<string> navigate) => navigate(EntryUrl);

    public static bool IsRootUrl(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) &&
        uri.Scheme == "https" && uri.IsDefaultPort &&
        uri.Host.Equals(HostName, StringComparison.OrdinalIgnoreCase) &&
        uri.AbsolutePath == "/";
}
