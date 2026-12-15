using System.Text;
using System.Text.Json;

namespace MdSplit;

// Bounds and validates the command sent between instances; no file is opened here.
internal static class PipeMessagePolicy
{
    internal const int MaxArguments = 100;
    internal const int MaxPathLength = 32767;
    internal const int MaxMessageLength = 128 * 1024;

    public static string Encode(string[] args)
    {
        if (!Valid(args)) throw new IOException(UiLanguage.T("一度に渡せるファイル数またはパスの長さを超えました。", "The number of files or path length exceeds the limit."));
        // Avoid initializing reflection-based serialization in the short-lived
        // forwarding process. Use the same escaping and bounds as the receiver.
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartArray();
            foreach (var arg in args) writer.WriteStringValue(arg);
            writer.WriteEndArray();
        }
        var json = Encoding.UTF8.GetString(buffer.WrittenSpan);
        if (json.Length > MaxMessageLength) throw new IOException(UiLanguage.T("起動中の画面へ渡すファイル一覧が大きすぎます。", "The file list sent to the running window is too large."));
        return json;
    }

    public static string[] Decode(string json)
    {
        if (json.Length > MaxMessageLength) throw new IOException(UiLanguage.T("ファイル一覧が大きすぎます。", "The file list is too large."));
        var args = JsonSerializer.Deserialize<string?[]>(json);
        if (args is null || !Valid(args)) throw new IOException(UiLanguage.T("ファイル一覧の形式が正しくありません。", "The file list format is invalid."));
        return args.Select(x => x!).ToArray();
    }

    private static bool Valid(string?[] args) => args.Length <= MaxArguments &&
        args.All(x => x is not null && x.Length <= MaxPathLength && !x.Any(char.IsControl));

    public static async Task<string?> ReadLine(StreamReader reader, CancellationToken token)
    {
        var result = new StringBuilder(); var buffer = new char[4096];
        while (true)
        {
            var count = await reader.ReadAsync(buffer.AsMemory(), token);
            if (count == 0) return result.Length == 0 ? null : result.ToString();
            for (var i = 0; i < count; i++)
            {
                if (buffer[i] == '\n') return result.Length > 0 && result[^1] == '\r' ? result.ToString(0, result.Length - 1) : result.ToString();
                // Allow the CR in a maximum-length Windows CRLF-terminated message.
                if (result.Length >= MaxMessageLength + 1) throw new IOException(UiLanguage.T("ファイル一覧が大きすぎます。", "The file list is too large."));
                result.Append(buffer[i]);
            }
        }
    }
}
