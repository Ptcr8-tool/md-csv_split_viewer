using System.Runtime.InteropServices;
using System.Security;
using System.Text;
using Microsoft.Win32;

namespace MdSplit;

internal static class BatchAssociationRepair
{
    internal const string DefaultAppsUri = "ms-settings:defaultapps";
    private const string Classes = @"Software\Classes\";
    private const string ExplorerFileExts = @"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\";
    private const string OpenCommand = @"\shell\open\command";
    private const string StandardCommand = "\"%1\" %*";
    private const uint AssocStrCommand = 1;
    private const uint AssocStrDropTarget = 17;
    private const uint AssocStrDelegateExecute = 18;
    private const uint AssocStrProgId = 20;

    internal static string[] Restore()
    {
        var types = new[] { (Extension: ".bat", Class: "batfile"), (Extension: ".cmd", Class: "cmdfile") };
        var targets = new List<(string Extension, string Class)>();
        var remaining = new List<string>();
        var appCommand = $"\"{Environment.ProcessPath}\" \"%1\"";
        foreach (var type in types)
        {
            try
            {
                var machine = Registry.LocalMachine;
                if (!Same(ReadDefault(machine, Classes + type.Extension), type.Class) ||
                    !TryReadOpenCommand(machine, Classes + type.Class, out var command) ||
                    !Same(command?.Trim(), StandardCommand) ||
                    !WithdrawOverrides(type.Extension, type.Class, appCommand))
                {
                    remaining.Add(type.Extension);
                    continue;
                }
                targets.Add(type);
            }
            catch (Exception error) when (error is UnauthorizedAccessException or SecurityException or IOException)
            {
                Storage.Log(error);
                remaining.Add(type.Extension);
            }
        }

        // Begin notifying the Shell before returning without waiting for every
        // listener to finish on the caller's thread.
        Storage.NotifyAssociationsChanged(beginDelivery: true);
        foreach (var target in targets)
        {
            var type = QueryAssociation(AssocStrProgId, target.Extension);
            if (!string.IsNullOrEmpty(type) && !Same(type, target.Class) ||
                !Same(QueryAssociation(AssocStrCommand, target.Extension)?.Trim(), StandardCommand) ||
                !string.IsNullOrEmpty(QueryAssociation(AssocStrDropTarget, target.Extension)) ||
                !string.IsNullOrEmpty(QueryAssociation(AssocStrDelegateExecute, target.Extension)))
                remaining.Add(target.Extension);
        }
        return remaining.ToArray();
    }

    private static bool WithdrawOverrides(string extension, string standardClass, string appCommand)
    {
        var user = Registry.CurrentUser;
        var extensionPath = Classes + extension;
        var classPath = Classes + standardClass;
        var commandPath = classPath + OpenCommand;
        var choiceParent = ExplorerFileExts + extension;
        var choicePath = choiceParent + @"\UserChoice";
        string? selected;
        using (var key = user.OpenSubKey(choicePath))
            selected = key?.GetValue("ProgId") as string;
        var extensionDefault = ReadDefault(user, extensionPath);

        // Withdraw only MD-Split overrides when the fallbacks point to the batch
        // class. Leave other applications' choices and commands in place.
        if (selected is not null && !Same(selected, standardClass) && !Owned(extension, selected) ||
            extensionDefault is not null && !Same(extensionDefault, standardClass) && !Owned(extension, extensionDefault) ||
            !TryReadOpenCommand(user, classPath, out var classCommand) ||
            classCommand is not null && !Same(classCommand.Trim(), StandardCommand) && !Same(classCommand, appCommand))
            return false;

        if (Owned(extension, selected))
        {
            // Drop this app's obsolete choice only if the current account has
            // ordinary delete access. Protected choices require the system UI.
            using var parent = user.OpenSubKey(choiceParent, writable: true);
            using (var key = parent?.OpenSubKey("UserChoice"))
                if (key is null || key.SubKeyCount != 0 || !Same(key.GetValue("ProgId") as string, selected))
                    return false;
            parent!.DeleteSubKey("UserChoice", throwOnMissingSubKey: false);
        }
        if (Owned(extension, extensionDefault)) RemoveDefault(user, extensionPath, extensionDefault!);
        if (Same(classCommand, appCommand)) RemoveDefault(user, commandPath, appCommand);
        return true;
    }

    private static bool TryReadOpenCommand(RegistryKey root, string classPath, out string? value)
    {
        value = null;
        var verb = ReadDefault(root, classPath + @"\shell");
        if (!string.IsNullOrEmpty(verb) && !Same(verb, "open")) return false;
        using var dropTarget = root.OpenSubKey(classPath + @"\shell\open\DropTarget");
        using var command = root.OpenSubKey(classPath + OpenCommand);
        if (dropTarget is not null || command?.GetValue("DelegateExecute") is not null) return false;
        value = command?.GetValue(null) as string;
        return true;
    }

    private static void RemoveDefault(RegistryKey root, string path, string expected)
    {
        using (var key = root.OpenSubKey(path, writable: true))
        {
            if (key is null || !Same(key.GetValue(null) as string, expected)) return;
            key.DeleteValue("", throwOnMissingValue: false);
        }
        // Empty per-user keys can shadow their machine equivalents.
        for (var parent = path; parent.StartsWith(Classes, StringComparison.Ordinal); parent = parent[..parent.LastIndexOf('\\')])
        {
            using (var key = root.OpenSubKey(parent))
                if (key is null || key.ValueCount != 0 || key.SubKeyCount != 0)
                    break;
            root.DeleteSubKey(parent, throwOnMissingSubKey: false);
        }
    }

    private static bool Owned(string extension, string? progId) =>
        Same(progId, Storage.AssociationProgId) ||
        Same(progId, Storage.AssociationProgIdForExtension(extension)) ||
        Same(progId, @"Applications\MD-Split.exe");

    private static string? ReadDefault(RegistryKey root, string path)
    {
        using var key = root.OpenSubKey(path);
        return key?.GetValue(null) as string;
    }

    private static bool Same(string? left, string? right) => string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

    private static string? QueryAssociation(uint type, string extension)
    {
        const uint noTruncate = 0x20, noFixups = 0x100;
        uint length = 0;
        if (AssocQueryString(noTruncate | noFixups, type, extension, null, null, ref length) != 1 ||
            length == 0 || length > 32768) return null;
        var result = new StringBuilder((int)length);
        return AssocQueryString(noTruncate | noFixups, type, extension, null, result, ref length) == 0
            ? result.ToString() : null;
    }

    [DllImport("shlwapi.dll", EntryPoint = "AssocQueryStringW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int AssocQueryString(uint flags, uint type, string association, string? verb, StringBuilder? output, ref uint length);
}
