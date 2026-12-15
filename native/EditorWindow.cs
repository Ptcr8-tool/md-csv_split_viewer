using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Net;

namespace MdSplit;

internal sealed class EditorWindow : Form
{
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);
    private const string AppOrigin = UiContent.Origin;
    private readonly EditorContext context;
    private readonly WebView2 web = new() { Dock = DockStyle.Fill };
    private readonly string recoveryFile;
    private readonly RecoveryStore recoveryStore;
    private readonly SemaphoreSlim recoveryGate = new(1,1);
    private readonly RecoveryData initial;
    private readonly SearchTextCache searchTextCache = new();
    private readonly bool recovered;
    private readonly bool startupTraceEnabled;
    private bool lastMaximized;
    private WindowPlacement? closingPlacement;
    internal bool IsStartupTraceWindow => startupTraceEnabled;
    private bool ready, initialized, allowClose, pollBusy, preserveRecovery;
    private SessionSnapshot? pendingSession;
    private string? sourceSessionFile;
    private readonly string cleanSessionFile = Path.Combine(Storage.SessionPath, Guid.NewGuid().ToString("N") + ".json");
    internal bool IsSessionClosing => allowClose || IsDisposed || Disposing;
    internal bool CanTransferTabs => initialized && !IsSessionClosing && paneWindows.Count==0;
    internal void ForgetTransferred(string id)
    {
        Documents.Remove(id);writeTimes.Remove(id);pollRetryAfter.Remove(id);pendingExternal.Remove(id);searchTextCache.Remove(id);
        if(!ready){initial.Documents.RemoveAll(d=>d.Id==id);if(initial.ActiveId==id)initial.ActiveId=initial.Documents.LastOrDefault()?.Id;}
    }
    internal void RecheckTransferred(string id)
    {
        if(Documents.TryGetValue(id,out var doc)&&doc.Path is not null){writeTimes[id]=DateTime.MinValue;pollRetryAfter.Remove(id);}
    }
    private readonly Queue<object> queued = new();
    private readonly Dictionary<string, string> requestedDirectories = new(StringComparer.Ordinal);
    public void RequestNewInDirectory(string directory)
    {
        var token = Guid.NewGuid().ToString("N");
        requestedDirectories[token] = directory;
        Emit(new { type = "new-in-directory", token });
    }
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 1800 };
    private readonly Dictionary<string, DateTime> writeTimes = [];
    private readonly Dictionary<string, DateTime> pollRetryAfter = [];
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> pollInFlight = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (string? PreviousFingerprint, DocumentData Changed)> pendingExternal = [];
    private readonly HashSet<PanePopup> paneWindows = [];
    public Dictionary<string, DocumentData> Documents { get; } = [];
    public EditorWindow(EditorContext context, RecoveryData? initial = null, bool recovered = false, string? recoveryFile = null, string? sessionFile = null)
    {
        startupTraceEnabled = StartupTrace.ClaimFirstWindow();
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowCreated);
        this.context = context; this.initial = initial ?? new(); this.recovered = recovered; this.sourceSessionFile = sessionFile; this.recoveryFile=recoveryFile??Path.Combine(Storage.RecoveryPath,Guid.NewGuid().ToString("N")+".json");recoveryStore=new RecoveryStore(this.recoveryFile);preserveRecovery=recovered;
        Text = AppInfo.Title; Width = 1400; Height = 860; MinimumSize = new Size(800, 560); StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(245, 245, 241); AutoScaleMode = AutoScaleMode.Dpi;
        var screens = Screen.AllScreens.OrderByDescending(screen => screen.Primary).Select(screen => screen.WorkingArea).ToArray();
        var placement = WindowPlacementStore.Load(WindowPlacementStore.DefaultPath, screens, MinimumSize);
        if (placement is not null) { StartPosition = FormStartPosition.Manual; Bounds = placement.Bounds; if (placement.Maximized) WindowState = FormWindowState.Maximized; }
        lastMaximized = WindowState == FormWindowState.Maximized;
        Resize += (_, _) => { if (WindowState != FormWindowState.Minimized) lastMaximized = WindowState == FormWindowState.Maximized; };
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowIconStart);
        var icon = Path.Combine(AppContext.BaseDirectory, "app.ico"); if (File.Exists(icon)) Icon = new Icon(icon);
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowIconComplete);
        foreach (var d in this.initial.Documents) Track(d);
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowControlsAddStart);
        Controls.Add(web);
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowControlsAddComplete);
        Shown += async (_, _) => { if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowShown); await InitializeWeb(); };
        FormClosing += (_, e) => { if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.CloseRequested); _ = Task.Run(StartupTrace.FlushAsync); } if (!allowClose && initialized) { e.Cancel = true; Emit(new { type = "close-request" }); } else { if (initialized && allowClose) { var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds; closingPlacement = new WindowPlacement { X = bounds.X, Y = bounds.Y, Width = bounds.Width, Height = bounds.Height, Maximized = lastMaximized }; } ClosePaneWindows(); } };
        FormClosed += (_, _) =>
        {
            if (closingPlacement is not null)
            {
                try { WindowPlacementStore.Save(WindowPlacementStore.DefaultPath, closingPlacement.Bounds, closingPlacement.Maximized); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException) { Storage.Log(ex); }
            }
            timer.Stop(); timer.Dispose(); ClosePaneWindows(); web.Dispose();
            if (!preserveRecovery)
            {
                // A locked generation can be cleaned up from the committed
                // close marker next time. Never strand the process on exit.
                try { RecoveryStore.Delete(this.recoveryFile); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { Storage.Log(ex); }
            }
            if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.WindowClosed); _ = Task.Run(StartupTrace.FlushAsync); }
        };
        timer.Tick += async (_, _) => await PollFiles();
        if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WindowConstructorComplete);
    }
    public void CloseForUpdate(){preserveRecovery=true;allowClose=true;Close();}
    public void BringForward() { if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal; Show(); Activate(); }
    public void ActivateDocument(string id)
    {
        if (!ready) initial.ActiveId = id;
        else Emit(new { type = "activate-document", id });
    }

    // A shell open may arrive before bootstrap, between bootstrap and the
    // first render, or during normal editing. Preserve ordering in all three.
    private readonly List<DocumentData> opened = [];
    private int openedChars;
    private const int BatchTextLimit = 2 * 1024 * 1024;
    public void OpenDocument(DocumentData doc, bool batch)
    {
        Track(doc);
        if (!ready)
        {
            initial.Documents.Add(doc);
            initial.ActiveId = doc.Id;
            return;
        }
        if (!batch || doc.Text.Length >= BatchTextLimit)
        {
            Emit(new { type = "files-opened", documents = new[] { doc } });
            return;
        }
        // Bound temporary JSON allocations for a group of large documents.
        if (openedChars + doc.Text.Length > BatchTextLimit) FlushOpened();
        openedChars += doc.Text.Length;
        // Coalesce files handed to this window in the same UI turn. Flush
        // before any other host event so later activations cannot overtake it.
        opened.Add(doc);
        if (opened.Count == 1) BeginInvoke(FlushOpened);
    }
    private void FlushOpened()
    {
        if (opened.Count == 0 || IsDisposed) return;
        var documents = opened.ToArray();
        opened.Clear();
        openedChars = 0;
        SendOrQueue(new { type = "files-opened", documents });
    }
    // A tab transfer needs an immediate, separate message before its token.
    public void AddDocument(DocumentData doc) { Track(doc); Emit(new { type = "files-opened", documents = new[] { doc } }); }
    public void AddNewDocument(DocumentData doc) { Track(doc); Emit(new { type = "new-document", document = doc }); }
    public void Emit(object message)
    {
        FlushOpened();
        SendOrQueue(message);
    }
    private void SendOrQueue(object message)
    {
        if (!initialized) { queued.Enqueue(message); return; }
        if (!IsDisposed) web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message, UiContent.MessageJson));
    }
    private void Track(DocumentData doc)
    {
        if (!Guid.TryParse(doc.Id, out _)) throw new IOException(UiLanguage.T("文書IDが正しくありません。", "The document ID is invalid."));
        Documents[doc.Id] = doc;
        // Reuse the metadata already read for the large-file check. For
        // recovery/transfer snapshots without it, keep the first full check.
        if (doc.Path is not null && !writeTimes.ContainsKey(doc.Id)) writeTimes[doc.Id] = doc.ReadTimeUtc;
    }
    internal static async Task<CoreWebView2Environment> CreateWebEnvironment()
    {
        var runtime = Path.Combine(AppContext.BaseDirectory, "WebView2Runtime");
        if (!File.Exists(Path.Combine(runtime, "msedgewebview2.exe")))
            throw new WebView2RuntimeNotFoundException();
        StartupTrace.Mark(StartupStage.WebEnvironmentStart);
        return await CoreWebView2Environment.CreateAsync(runtime, Path.Combine(Storage.Root, "WebView2"),
            new CoreWebView2EnvironmentOptions
            {
                AdditionalBrowserArguments = "--disable-background-networking --disable-component-update",
                IsCustomCrashReportingEnabled = true
            });
    }

    private async Task InitializeWeb()
    {
        try
        {
            var contentFolder = UiContent.GetFolder(AppContext.BaseDirectory);
            var environment = await context.WebEnvironment;
            if (IsDisposed || Disposing) return;
            if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WebEnvironmentReady);
            await web.EnsureCoreWebView2Async(environment);
            if (IsDisposed || Disposing) return;
            if (startupTraceEnabled) StartupTrace.Mark(StartupStage.WebControllerReady);
            var core = web.CoreWebView2;
            PrepareWebView(core, contentFolder);
            AttachEditorAccelerators(web, core);
            AttachWebViewHandlers(core, environment, contentFolder);
            if (startupTraceEnabled) StartupTrace.Mark(StartupStage.NavigationStart);
            UiContent.Navigate(core.Navigate); timer.Start();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.WebInitializationFailed); _ = Task.Run(StartupTrace.FlushAsync); }
            MessageBox.Show(this,UiLanguage.T("同梱のWebView2 Runtimeを起動できません。セットアップの「修復」を実行してください。", "Could not start the included WebView2 Runtime. Run Repair from the installer."),AppInfo.Title,MessageBoxButtons.OK,MessageBoxIcon.Warning);
            allowClose = true; Close();
        }
        catch (Exception ex) { if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.WebInitializationFailed); _ = Task.Run(StartupTrace.FlushAsync); } Storage.Log(ex); MessageBox.Show(this, UiLanguage.T("起動できませんでした。\n", "Could not start.\n") + ex.Message, AppInfo.Title, MessageBoxButtons.OK, MessageBoxIcon.Error); allowClose = true; Close(); }
    }
    private static void PrepareWebView(CoreWebView2 core, string contentFolder)
    {
        core.SetVirtualHostNameToFolderMapping(UiContent.HostName, contentFolder, CoreWebView2HostResourceAccessKind.DenyCors);
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
    }
    private static void AttachEditorAccelerators(WebView2 view, CoreWebView2 core)
    {
        // WinForms forwards controller accelerator events through KeyDown, including iframe focus.
        view.KeyDown += (_, e) =>
        {
            var command = EditorAccelerators.CommandFor((int)e.KeyCode, e.Control, e.Alt, e.Shift);
            if (command is null) return;
            e.Handled = true; e.SuppressKeyPress = true;
            // Accelerator callbacks block the browser process; post commands after returning.
            view.BeginInvoke(() =>
            {
                if (view.IsDisposed || view.Disposing) return;
                try { core.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "editor-command", command }, Storage.Json)); }
                catch (Exception ex) { Storage.Log(ex); }
            });
        };
    }
    private void AttachWebViewHandlers(CoreWebView2 core, CoreWebView2Environment environment, string contentFolder, PanePopup? popup = null)
    {
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NavigationStarting += (_, e) =>
        {
            if (popup is not null)
            {
                e.Cancel = !PaneWindowPolicy.TryGetPane(e.Uri, out var pane) || pane != popup.Pane;
                return;
            }
            if (UiContent.IsRootUrl(e.Uri))
            {
                e.Cancel = true;
                BeginInvoke(() => { if (!IsDisposed) UiContent.Navigate(core.Navigate); });
                return;
            }
            if (!e.Uri.StartsWith(AppOrigin, StringComparison.OrdinalIgnoreCase)) e.Cancel = true;
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (popup is null && startupTraceEnabled && e.IsSuccess) StartupTrace.Mark(StartupStage.NavigationComplete);
            if (e.IsSuccess || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            if (popup is null && startupTraceEnabled) { StartupTrace.Mark(StartupStage.NavigationFailed); _ = Task.Run(StartupTrace.FlushAsync); }
            Storage.Log(new IOException($"UI navigation failed: {core.Source}; error={e.WebErrorStatus}; contentFolder={contentFolder}"));
            if (popup is not null) { popup.ForceClose(); NotifyPane(new { type = "pane-window-error", pane = popup.Pane, message = UiLanguage.T("別ウィンドウを読み込めませんでした。", "Could not load the separate window.") }); }
            else if (!ready && !allowClose)
                MessageBox.Show(this, UiLanguage.T("画面を読み込めませんでした。\nエラー: ", "Could not load the view.\nError: ") + e.WebErrorStatus + UiLanguage.T("\n\n詳しい原因をエラーログへ記録しました。", "\n\nDetails were recorded in the error log."), AppInfo.Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        };
        core.NewWindowRequested += async (_, e) =>
        {
            e.Handled = true;
            if (PaneWindowPolicy.TryGetPane(e.Uri, out var pane))
            {
                if (popup is not null || !e.IsUserInitiated || IsDisposed || allowClose || !ready) return;
                using var deferral = e.GetDeferral();
                PanePopup? child = null;
                try
                {
                    child = new PanePopup(pane, Icon);
                    paneWindows.Add(child);
                    child.FormClosed += (_, _) =>
                    {
                        paneWindows.Remove(child);
                        NotifyPane(new { type = "pane-window-closed", pane });
                    };
                    // Do not navigate this WebView: NewWindow must receive an untouched view.
                    _ = child.Handle;
                    await child.Web.EnsureCoreWebView2Async(environment);
                    if (IsDisposed || allowClose || child.IsDisposed) { child.Dispose(); return; }
                    PrepareWebView(child.Web.CoreWebView2, contentFolder);
                    AttachEditorAccelerators(child.Web, child.Web.CoreWebView2);
                    e.NewWindow = child.Web.CoreWebView2;
                    // Resource handlers belong to the new web contents, after NewWindow is set.
                    AttachWebViewHandlers(child.Web.CoreWebView2, environment, contentFolder, child);
                    child.Show(this);
                }
                catch (Exception ex)
                {
                    Storage.Log(ex);
                    child?.Dispose();
                    if (child is not null) paneWindows.Remove(child);
                    NotifyPane(new { type = "pane-window-error", pane, message = UiLanguage.T("別ウィンドウを開けませんでした。", "Could not open the separate window.") });
                }
            }
            else if (e.IsUserInitiated && !e.Uri.StartsWith(AppOrigin, StringComparison.OrdinalIgnoreCase) && SafeLinks.IsBrowserUrl(e.Uri))
            {
                try { Process.Start(new ProcessStartInfo(e.Uri) { UseShellExecute = true }); }
                catch (Exception ex) { Storage.Log(ex); }
            }
        };
        core.AddWebResourceRequestedFilter("https://assets.mdsplit.local/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => ServeImage(environment, e);
        core.WebMessageReceived += async (_, e) =>
        {
            if (!e.Source.StartsWith(AppOrigin, StringComparison.OrdinalIgnoreCase) || popup is { IsDisposed: true }) return;
            string? id = null;
            try
            {
                using var json = JsonDocument.Parse(e.WebMessageAsJson);
                var root = json.RootElement; id = root.GetProperty("id").GetString();
                var method = root.GetProperty("method").GetString()!;
                object? result;
                if (popup is not null && method == "window.title") { popup.Text = root.GetProperty("args").GetProperty("title").GetString(); result = true; }
                else if (popup is not null && method == "window.close") { popup.BeginInvoke(popup.ForceClose); result = true; }
                else if (method == "print.show") { core.ShowPrintUI(); result = true; }
                else if (popup is not null && method is "bootstrap" or "window.initialized" or "recovery.write" or "update.ready" or "startup.ready" or "startup.firstInput") throw new IOException(UiLanguage.T("別ウィンドウは元の編集ウィンドウを通して操作してください。", "Control the separate window through the original editor window."));
                else if (method == "file.drop")
                {
                    // Accept native-backed File objects rather than paths supplied in JSON.
                    // File objects created by script have no native path and cannot open arbitrary files.
                    var files = e.AdditionalObjects.OfType<CoreWebView2File>().ToArray();
                    if (files.Length == 0 || files.Length != e.AdditionalObjects.Count || files.Any(file => string.IsNullOrWhiteSpace(file.Path)))
                        throw new IOException(UiLanguage.T("ドロップしたファイルの場所を取得できません。開くボタンから選択してください。", "Could not locate the dropped file. Use the Open button to select it."));
                    context.RouteFiles(files.Select(file => file.Path), this);
                    result = true;
                }
                else result = await HandleMessage(method, root.GetProperty("args"));
                if (!IsDisposed && popup is not { IsDisposed: true }) core.PostWebMessageAsJson(JsonSerializer.Serialize(new { replyTo = id, result }, UiContent.MessageJson));
            }
            catch (Exception ex)
            {
                Storage.Log(ex);
                var message = ex is EncoderFallbackException ? UiLanguage.T("選択した文字コードでは保存できない文字が含まれています。下部の文字コードをUTF-8へ変更して保存してください。", "Some characters cannot be saved in the selected encoding. Change the encoding to UTF-8 and save again.") : ex is DecoderFallbackException ? UiLanguage.T("この文字コードでは読み込めません。別の文字コードを指定してください。", "The file cannot be read with this encoding. Choose another encoding.") : ex.Message;
                if (id is not null && !IsDisposed && popup is not { IsDisposed: true }) core.PostWebMessageAsJson(JsonSerializer.Serialize(new { replyTo = id, error = message }, Storage.Json));
            }
        };
        core.WindowCloseRequested += (_, _) => { if (popup is not null && !popup.IsDisposed) popup.Close(); };
        core.ProcessFailed += (_, _) =>
        {
            if (popup is not null)
            {
                if (!popup.IsDisposed) popup.ForceClose();
                NotifyPane(new { type = "pane-window-error", pane = popup.Pane, message = UiLanguage.T("別ウィンドウの表示が終了しました。元の編集内容は保持されています。", "The separate window closed. Your original edits have been retained.") });
                return;
            }
            preserveRecovery = true; ready = initialized = false; ClosePaneWindows();
            MessageBox.Show(this, UiLanguage.T("表示プロセスが終了しました。アプリを開き直すと復元データを読み込めます。", "The display process stopped. Reopen the app to load recovery data."), AppInfo.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        };
    }
    private void ClosePaneWindows()
    {
        foreach (var popup in paneWindows.ToArray()) if (!popup.IsDisposed) popup.ForceClose();
        paneWindows.Clear();
    }
    private void NotifyPane(object message)
    {
        if (IsDisposed || Disposing || allowClose || !ready) return;
        try { Emit(message); } catch (Exception ex) { Storage.Log(ex); }
    }
    private sealed class PanePopup : Form
    {
        private bool allowClose;
        public string Pane { get; }
        public WebView2 Web { get; } = new() { Dock = DockStyle.Fill };
        public PanePopup(string pane, Icon? icon)
        {
            Pane = pane;
            Text = pane == "source" ? UiLanguage.T($"Markdown原文 — {AppInfo.Title}", $"Markdown source — {AppInfo.Title}") : UiLanguage.T($"展開表示 — {AppInfo.Title}", $"Preview — {AppInfo.Title}");
            Width = 850; Height = 820; MinimumSize = new Size(480, 360);
            StartPosition = FormStartPosition.CenterParent; AutoScaleMode = AutoScaleMode.Dpi;
            if (icon is not null) Icon = (Icon)icon.Clone();
            Controls.Add(Web);
            FormClosing += (_, e) =>
            {
                if (allowClose || Web.CoreWebView2 is null) return;
                try
                {
                    e.Cancel = true;
                    Web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "pane-close-request", pane = Pane }, Storage.Json));
                }
                catch (Exception ex) { Storage.Log(ex); e.Cancel = false; }
            };
            FormClosed += (_, _) => Web.Dispose();
        }
        public void ForceClose() { allowClose = true; Close(); }
    }
    private async Task<object?> HandleMessage(string method, JsonElement args)
    {
        switch (method)
        {
            case "bootstrap":
                if (startupTraceEnabled) StartupTrace.Mark(StartupStage.BootstrapStart);
                var showWelcome = await context.ClaimWelcome(initial.Documents.Count == 0);
                ready = true;
                if (startupTraceEnabled) StartupTrace.Mark(StartupStage.BootstrapReady);
                return new { settings = context.Settings, documents = initial.Documents, mode = initial.Mode, activeId = initial.ActiveId, recoveryReason=initial.Reason, recovered, showWelcome, startupTraceEnabled, tabTransfer=context.Transfers.PendingForTarget(this) };
            case "window.initialized":
                if (!ready || initialized) return false;
                initialized = true;
                preserveRecovery = false;
                while (queued.TryDequeue(out var next)) SendOrQueue(next);
                return true;
            case "startup.ready":
                if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.EditorRendered); return await StartupTrace.FlushAsync(); }
                return false;
            case "startup.firstInput":
                if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.FirstInput); return await StartupTrace.FlushAsync(); }
                return false;
            case "window.title": Text = args.GetProperty("title").GetString(); return true;
            case "window.focus": BringForward(); return true;
            case "tab.prepare":
                var transferDocument=args.GetProperty("document").Deserialize<DocumentData>(Storage.Json)??throw new IOException(UiLanguage.T("文書が見つかりません。", "Document not found."));
                return context.Transfers.Prepare(this,args.GetProperty("token").GetString(),transferDocument,args.TryGetProperty("state",out var transferState)?transferState:null);
            case "tab.accept": return context.Transfers.Accept(this,args.GetProperty("token").GetString());
            case "tab.detach": return context.Transfers.Detach(this,args.GetProperty("token").GetString());
            case "tab.accepted": return context.Transfers.Complete(this,args.GetProperty("token").GetString());
            case "tab.cancel": return context.Transfers.Cancel(this,args.GetProperty("token").GetString());
            case "tab.reject": return context.Transfers.Reject(this,args.GetProperty("token").GetString());
            case "tab.finalized": return context.Transfers.Finalized(this,args.GetProperty("token").GetString());
            case "tab.can-detach": return (GetAsyncKeyState(0x01)&0x8000)==0 && (GetAsyncKeyState(0x1B)&0x8000)==0 && !context.Windows.Any(w=>!w.IsDisposed&&w.Visible&&w.Bounds.Contains(Cursor.Position));
            case "document.register":
                DocumentAuthority.RegisterUnsaved(Documents, args.GetProperty("id").GetString(), args.TryGetProperty("name", out var documentName) ? documentName.GetString() : null);
                return true;
            case "document.close":
                var closeId = args.GetProperty("id").GetString();
                DocumentAuthority.Require(Documents, closeId);
                Documents.Remove(closeId!); writeTimes.Remove(closeId!); pollRetryAfter.Remove(closeId!); pendingExternal.Remove(closeId!); searchTextCache.Remove(closeId);
                return true;
            case "file.accept-change":
                var changedId = args.GetProperty("id").GetString();
                var changedFingerprint = args.GetProperty("fingerprint").GetString();
                var currentDoc = DocumentAuthority.Require(Documents, changedId);
                if (!pendingExternal.TryGetValue(changedId!, out var pending) || pending.Changed.Fingerprint != changedFingerprint || currentDoc.Fingerprint != pending.PreviousFingerprint || !string.Equals(currentDoc.Path, pending.Changed.Path, StringComparison.OrdinalIgnoreCase))
                    throw new IOException(UiLanguage.T("ファイルの変更状態が更新されました。開き直してください。", "The file modification state changed. Reopen the file."));
                Track(pending.Changed); pendingExternal.Remove(changedId!); return true;
            case "file.new":
                var proposedName = args.TryGetProperty("name", out var newName) ? newName.GetString() : null;
                var proposedEncoding = args.TryGetProperty("encoding", out var newEncoding) ? newEncoding.GetString() : null;
                if (args.TryGetProperty("folderToken", out var folderTokenValue))
                {
                    var folderToken = folderTokenValue.GetString();
                    if (folderToken is null || !requestedDirectories.Remove(folderToken, out var folder)) throw new IOException(UiLanguage.T("作成先を確認できません。もう一度フォルダーから操作してください。", "Could not confirm the destination. Retry from the folder."));
                    return CreateFileInDirectory(folder, proposedName, proposedEncoding);
                }
                context.NewFile(this, proposedName, proposedEncoding); return true;
            case "file.cancel-directory":
                var cancelledToken = args.GetProperty("folderToken").GetString();
                if (cancelledToken is not null) requestedDirectories.Remove(cancelledToken);
                return true;
            case "file.open":
                var openEncoding = args.TryGetProperty("encoding", out var requestedEncoding) ? requestedEncoding.GetString() : null;
                using (var dialog = new OpenFileDialog { Filter = UiLanguage.FileFilter(TextFileTypes.OpenFilter), Multiselect = true, RestoreDirectory = true, Title = UiLanguage.T("テキスト・ソースファイルを開く", "Open text or source files") })
                    if(dialog.ShowDialog(this) == DialogResult.OK) context.RouteFiles(dialog.FileNames, this, openEncoding);
                return null;
            case "recent.list": return await Task.Run(() => context.Recent.List().Select(e => new { e.Id, e.Path, e.Name, e.OpenedAt, e.Exists }).ToArray());
            case "recent.open": context.RouteFiles([context.Recent.Resolve(args.GetProperty("id").GetString()!)],this);return true;
            case "recent.clear": context.Recent.Clear();return true;
            case "search.run":
                var request=args.Deserialize<SearchRequest>(Storage.Json)??new();
                if(args.TryGetProperty("docId",out var searchDocument)&&args.TryGetProperty("cacheToken",out var searchToken))
                {
                    var docId=searchDocument.GetString()??"";var token=searchToken.GetString()??"";
                    if(!Guid.TryParse(docId,out _)||!Guid.TryParse(token,out _))throw new IOException(UiLanguage.T("検索対象が正しくありません。", "Invalid search target."));
                    if(args.TryGetProperty("text",out _))searchTextCache.Put(docId,token,request.Text);
                    else { var cached=searchTextCache.Get(docId,token);if(cached is null)return new{cacheMiss=true};request.Text=cached; }
                }
                return await Task.Run(()=>SearchEngine.Run(request));
            case "update.check": var checkDays=context.Settings.UpdateCheckDays;var manualCheck=args.TryGetProperty("manual",out var manual)&&manual.GetBoolean();return await Task.Run(()=>context.Updates.Check(checkDays,manualCheck));
            case "update.download": await context.Updates.Download(args.GetProperty("version").GetString()!,percent=>{if(!IsDisposed)Emit(new{type="update-progress",percent});});return true;
            case "update.cancel": context.Updates.Cancel();return true;
            case "update.prepare": await context.BeginUpdate();return true;
            case "update.ready": await context.ReadyForUpdate(this,args.GetProperty("ready").GetBoolean(),args.TryGetProperty("session",out var updateSession)?updateSession.GetString():null);return true;
            case "file.save": return await SaveDocument(args);
            case "csv.view.save":
                if (!Documents.TryGetValue(args.GetProperty("id").GetString()!, out var csvSaveDoc) || csvSaveDoc.Path is null) throw new IOException(UiLanguage.T("先にCSV・TSVを保存してください。", "Save the CSV or TSV file first."));
                var csvViewPath = CsvViewStore.SidecarPath(csvSaveDoc.Path);
                var csvView = CsvViewStore.ValidateView(args.GetProperty("view"));
                if (File.Exists(csvViewPath) && MessageBox.Show(this, Path.GetFileName(csvViewPath) + UiLanguage.T("\n\n表示設定を上書きしますか？", "\n\nOverwrite the view settings?"), UiLanguage.T("CSVの表示設定", "CSV view settings"), MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return null;
                await CsvViewStore.Save(csvSaveDoc.Path, csvView);
                return new { fileName = Path.GetFileName(csvViewPath) };
            case "csv.view.load":
                if (!Documents.TryGetValue(args.GetProperty("id").GetString()!, out var csvLoadDoc) || csvLoadDoc.Path is null) throw new IOException(UiLanguage.T("先にCSV・TSVを保存してください。", "Save the CSV or TSV file first."));
                return CsvViewStore.Load(csvLoadDoc.Path);
            case "file.reopen":
                if(!Documents.TryGetValue(args.GetProperty("id").GetString()!,out var existing)||existing.Path is null)throw new IOException(UiLanguage.T("元ファイルが見つかりません。", "The original file was not found."));
                if(!context.ConfirmLargeFile(existing.Path,this))return null;
                var reopened=Storage.ReadFile(existing.Path,existing.Id,args.GetProperty("encoding").GetString());Track(reopened);pendingExternal.Remove(existing.Id);return reopened;
            case "settings.set": var s = args.Deserialize<AppSettings>(Storage.Json) ?? new(); await context.UpdateSettings(s); return s;
            case "session.save":
                var sessionIds = args.GetProperty("documentIds").Deserialize<List<string>>(Storage.Json) ?? throw new IOException(UiLanguage.T("タブ一覧が正しくありません。", "The tab list is invalid."));
                pendingSession = SessionStore.Capture(args.GetProperty("policy").GetString(), sessionIds,
                    args.TryGetProperty("activeId", out var sessionActive) ? sessionActive.GetString() : null,
                    args.TryGetProperty("mode", out var sessionMode) ? sessionMode.GetString() : null, Documents);
                return true;
            case "recovery.write":
                var recovery = args.Deserialize<RecoveryData>(Storage.Json) ?? new();
                var recoveryOrder = args.TryGetProperty("documentIds", out var idsElement)
                    ? idsElement.Deserialize<List<string>>(Storage.Json) ?? throw new IOException(UiLanguage.T("復元データが正しくありません。", "The recovery data is invalid."))
                    : recovery.Documents.Select(d => d.Id).ToList();
                await recoveryGate.WaitAsync();
                try
                {
                    if (!IsDisposed)
                    {
                        foreach (var id in recoveryOrder) DocumentAuthority.Require(Documents, id);
                        // Accept text and presentation only; native retains paths and saved baselines.
                        recovery.Documents = recovery.Documents.Select(d => DocumentAuthority.Merge(Documents, d)).ToList();
                        foreach (var d in recovery.Documents) Track(d);
                        // Keep the previous clean session until a complete crash
                        // snapshot has actually committed, including all tabs.
                        if (await SessionStore.CommitRecovery(recoveryStore, recovery, recoveryOrder, sourceSessionFile)) sourceSessionFile = null;
                    }
                    if(IsDisposed&&!preserveRecovery)RecoveryStore.Delete(this.recoveryFile);
                }
                finally { recoveryGate.Release(); }
                return true;
            case "image.import":
                var imageInput = args.GetProperty("document").Deserialize<DocumentData>(Storage.Json) ?? throw new IOException(UiLanguage.T("文書が見つかりません。", "Document not found."));
                var imageDoc = DocumentAuthority.Merge(Documents, imageInput);
                if (!TextFileTypes.IsMarkdown(imageDoc.Path ?? imageDoc.Name)) throw new IOException(UiLanguage.T("画像の挿入はMarkdown文書で利用できます。", "Images can be inserted into Markdown documents."));
                Track(imageDoc);
                var originalName = Path.GetFileName(args.GetProperty("name").GetString() ?? "image.png");
                var ext = Path.GetExtension(originalName).ToLowerInvariant(); if (!new[] { ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg" }.Contains(ext)) ext = ".png";
                var bytes = Convert.FromBase64String(args.GetProperty("base64").GetString()!); if(bytes.Length > 32*1024*1024) throw new IOException(UiLanguage.T("画像は1枚32MBまでです。", "Images may not exceed 32 MB."));
                var filename = "image-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N")[..6] + ext;
                var directory = imageDoc.Path is null ? Storage.StagingDirectory(imageDoc.Id) : Storage.AssetsDirectory(imageDoc.Path);
                await Storage.AtomicBytes(Path.Combine(directory, filename), bytes);
                return new { url = imageDoc.Path is null ? "mdsplit-asset://" + imageDoc.Id + "/" + filename : Storage.UrlPath(Path.GetFileName(directory) + "/" + filename) };
            case "clipboard.text": if(args.GetProperty("text").GetString() is {Length:>0} text) Clipboard.SetText(text); else Clipboard.Clear(); return true;
            case "clipboard.readText": return Clipboard.ContainsText() ? Clipboard.GetText(TextDataFormat.UnicodeText) : null;
            case "clipboard.rich":
                var data = new DataObject(); var html = args.GetProperty("html").GetString() ?? "";
                data.SetData(DataFormats.Html, ClipboardHtml.Build(html));
                data.SetText(args.GetProperty("text").GetString() ?? "", TextDataFormat.UnicodeText); Clipboard.SetDataObject(data, true); return true;
            case "clipboard.image":
                using (var stream = new MemoryStream(Convert.FromBase64String(args.GetProperty("base64").GetString()!)))
                using (var bitmap = new Bitmap(stream)) Clipboard.SetImage(new Bitmap(bitmap)); return true;
            case "file.export":
                using (var dialog = new SaveFileDialog { FileName = Path.GetFileName(args.GetProperty("name").GetString()), InitialDirectory = Storage.DefaultSaveDirectory(), Title = UiLanguage.T("ファイルを保存", "Save file") })
                    if (dialog.ShowDialog(this) == DialogResult.OK) { await Storage.AtomicBytes(dialog.FileName!, Convert.FromBase64String(args.GetProperty("base64").GetString()!)); return true; }
                return false;
            case "shell.open": var url = args.GetProperty("url").GetString()!; if(!SafeLinks.IsBrowserUrl(url))throw new IOException(UiLanguage.T("このリンクは開けません。", "This link cannot be opened.")); Process.Start(new ProcessStartInfo(url){UseShellExecute=true}); return true;
            case "association.register": Storage.RegisterAssociation(); Process.Start(new ProcessStartInfo(Storage.CurrentDefaultAppsSettingsUri()){UseShellExecute=true}); return true;
            case "association.restoreBatch":
                var confirmed = MessageBox.Show(this,
                    UiLanguage.T("このアプリが残した .bat と .cmd の関連付けを解除します。修復すると、ダブルクリックでコマンドファイルが実行されます。続けますか？",
                        "Remove this app’s old associations for .bat and .cmd? After repair, double-clicking a command file will run it."),
                    AppInfo.Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                return confirmed == DialogResult.Yes ? BatchAssociationRepair.Restore() : null;
            case "association.openBatchSettings":
                Process.Start(new ProcessStartInfo(BatchAssociationRepair.DefaultAppsUri) { UseShellExecute = true });
                return true;
            case "context-menu.status": return ContextMenuRegistration.Status();
            case "context-menu.set": return ContextMenuRegistration.Set(args.GetProperty("enabled").GetBoolean());
            case "window.close":
                if (startupTraceEnabled) { StartupTrace.Mark(StartupStage.CloseCommandReceived); _ = Task.Run(StartupTrace.FlushAsync); }
                allowClose = true;
                try
                {
                    // Every normal close commits a marker excluding its old
                    // recovery. Only the last window records restorable tabs.
                    var finalWindow = !context.Windows.Any(w => !w.IsSessionClosing);
                    var marker = finalWindow && pendingSession is not null ? pendingSession : new SessionSnapshot();
                    marker.ClosedRecoveryId = Path.GetFileNameWithoutExtension(recoveryFile);
                    marker.PreviousSessionId = sourceSessionFile is null ? null : Path.GetFileNameWithoutExtension(sourceSessionFile);
                    SessionStore.Write(cleanSessionFile, marker);
                }
                catch { try { if (File.Exists(cleanSessionFile)) File.Delete(cleanSessionFile); } catch (Exception ex) { Storage.Log(ex); } allowClose = false; throw; }
                BeginInvoke(Close); return true;
            default: throw new IOException(UiLanguage.T("この操作は利用できません。", "This operation is unavailable."));
        }
    }
    private bool CreateFileInDirectory(string directory, string? name, string? encoding)
    {
        if (!Directory.Exists(directory)) throw new IOException(UiLanguage.T("新規作成するフォルダーが見つかりません。", "The folder for the new file was not found."));
        var document = TextFileTypes.NewDocument(name, encoding);
        var spec = TextFileTypes.SaveDialogFor(document.Name);
        using var dialog = new SaveFileDialog { FileName = spec.FileName, InitialDirectory = directory, DefaultExt = spec.DefaultExtension, Filter = UiLanguage.FileFilter(spec.Filter), FilterIndex = spec.FilterIndex, AddExtension = true, RestoreDirectory = true, Title = UiLanguage.T("新規ファイルを保存", "Save new file"), OverwritePrompt = false };
        if (dialog.ShowDialog(this) != DialogResult.OK) return false;
        var destination = Path.GetFullPath(TextFileTypes.ResolveSavePath(document.Name, dialog.FileName, dialog.FilterIndex));
        // CreateNew never truncates an existing file, even if it appeared while the dialog was open.
        using (var file = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            var bytes = TextCodec.Encode("", document.Encoding, document.HasBom);
            file.Write(bytes);
        }
        context.RouteFiles([destination], this, document.Encoding);
        return true;
    }
    private async Task<object?> SaveDocument(JsonElement args)
    {
        var input = args.GetProperty("document").Deserialize<DocumentData>(Storage.Json) ?? throw new IOException(UiLanguage.T("文書が見つかりません。", "Document not found."));
        var doc = DocumentAuthority.Merge(Documents, input);
        var saveAs = args.GetProperty("saveAs").GetBoolean(); var destination = doc.Path;
        if (saveAs || destination is null)
        {
            var saveSpec = TextFileTypes.SaveDialogFor(doc.Name);
            using var dialog = new SaveFileDialog { FileName = saveSpec.FileName, InitialDirectory = Storage.DefaultSaveDirectory(), DefaultExt = saveSpec.DefaultExtension, Filter = UiLanguage.FileFilter(saveSpec.Filter), FilterIndex = saveSpec.FilterIndex, AddExtension = true, RestoreDirectory = true, Title = UiLanguage.T("名前を付けて保存", "Save as"), OverwritePrompt = false };
            if(dialog.ShowDialog(this) != DialogResult.OK)return null;
            destination = TextFileTypes.ResolveSavePath(doc.Name, dialog.FileName, dialog.FilterIndex);
            if (File.Exists(destination) && MessageBox.Show(this, UiLanguage.T("このファイルは既にあります。上書きしますか？\n\n", "This file already exists. Overwrite it?\n\n") + destination, UiLanguage.T("名前を付けて保存", "Save as"), MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return null;
        }
        destination = Path.GetFullPath(destination);
        if(string.Equals(destination, doc.Path, StringComparison.OrdinalIgnoreCase) && File.Exists(destination) && doc.Fingerprint is not null)
        {
            var currentHash = Storage.Hash(await File.ReadAllBytesAsync(destination));
            if(currentHash != doc.Fingerprint && MessageBox.Show(this,UiLanguage.T("このファイルは別のアプリでも変更されています。現在の編集内容で上書きしますか？\n\n「いいえ」で保存を中止できます。", "This file was changed by another application. Overwrite it with your current edits?\n\nSelect No to cancel."), UiLanguage.T("ファイルの変更を確認", "Confirm file changes"),MessageBoxButtons.YesNo,MessageBoxIcon.Warning) != DialogResult.Yes) return null;
        }
        var replacements = new List<object>(); var text = doc.Text;
        var destinationChanged=!string.Equals(destination,doc.Path,StringComparison.OrdinalIgnoreCase);
        if (TextFileTypes.ShouldMigrateImages(doc, destination))
        {
            var refs = args.TryGetProperty("images", out var imageReferences) ? imageReferences.Deserialize<List<ImageReference>>(Storage.Json) ?? [] : [];
            foreach(var image in refs.OrderByDescending(i=>i.From))
            {
                if(image.From<0 || image.To>text.Length || image.To<image.From || image.UrlFrom<=0 || image.UrlFrom<image.From || image.UrlTo<image.UrlFrom || image.UrlTo>image.To)continue;
                var local = Storage.ResolveImage(doc,image.Url); if(local is null || !File.Exists(local))continue;
                if(!destinationChanged&&!image.Url.StartsWith("mdsplit-asset://",StringComparison.OrdinalIgnoreCase))continue;
                string newUrl;
                var managed = image.Url.StartsWith("mdsplit-asset://",StringComparison.OrdinalIgnoreCase) || (doc.Path is not null && Path.GetFullPath(local).StartsWith(Storage.AssetsDirectory(doc.Path)+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase));
                if(managed)
                {
                    var dir = Storage.AssetsDirectory(destination);Directory.CreateDirectory(dir);var target = Path.Combine(dir,Path.GetFileName(local));
                    if(!string.Equals(local,target,StringComparison.OrdinalIgnoreCase))
                    {
                        if(File.Exists(target) && !File.ReadAllBytes(target).SequenceEqual(File.ReadAllBytes(local))) target=Path.Combine(dir,Path.GetFileNameWithoutExtension(local)+"-"+Guid.NewGuid().ToString("N")[..6]+Path.GetExtension(local));
                        File.Copy(local,target,true);
                    }
                    newUrl=Storage.UrlPath(Path.GetFileName(dir)+"/"+Path.GetFileName(target));
                }
                else {var relative=Path.GetRelativePath(Path.GetDirectoryName(destination)!,local);newUrl=Path.IsPathFullyQualified(relative)?new Uri(local).AbsoluteUri:Storage.UrlPath(relative);}
                if(image.UrlFrom>=image.From&&image.UrlTo<=image.To&&image.UrlTo>image.UrlFrom){
                    if(text[image.UrlFrom-1]!='<'&&(newUrl.Any(char.IsWhiteSpace)||newUrl.Contains('(')||newUrl.Contains(')')))newUrl="<"+newUrl+">";
                    text=text[..image.UrlFrom]+newUrl+text[image.UrlTo..];replacements.Add(new {oldUrl=image.Url,newUrl});
                }
            }
        }
        var bytes=await Storage.EncodeDocument(text,doc);await Storage.AtomicBytes(destination,bytes);
        if (doc.Encoding != doc.SavedEncoding) { doc.EncodingGuessed = false; doc.EncodingNotice = null; }
        doc.Encoding = TextCodec.CanonicalId(doc.Encoding);
        var outputBom = TextCodec.HasMatchingBom(bytes, doc.Encoding);
        doc.Text=text;doc.SavedText=text;doc.SavedEncoding=doc.Encoding;doc.HasBom=outputBom;doc.SavedHasBom=outputBom;doc.Path=destination;doc.Name=Path.GetFileName(destination);doc.Format=TextFileTypes.FormatFor(destination);doc.Fingerprint=Storage.Hash(bytes);Track(doc);pendingExternal.Remove(doc.Id);writeTimes[doc.Id]=File.GetLastWriteTimeUtc(destination);context.Recent.Touch(destination);
        return new {doc.Path,doc.Name,text,doc.Encoding,doc.Fingerprint,doc.HasBom,doc.SavedHasBom,doc.EncodingGuessed,doc.EncodingNotice,doc.Format,replacements};
    }
    private async void ServeImage(CoreWebView2Environment environment, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var deferral=e.GetDeferral();
        try
        {
            var uri = new Uri(e.Request.Uri); var parts=uri.AbsolutePath.TrimStart('/').Split('/',2);
            if(parts.Length!=2||!Documents.TryGetValue(parts[0],out var doc))throw new IOException();
            var path=Storage.ResolveImage(doc,Uri.UnescapeDataString(parts[1])); if(path is null)throw new IOException();
            var mime=Path.GetExtension(path).ToLowerInvariant() switch { ".png"=>"image/png", ".jpg" or ".jpeg"=>"image/jpeg", ".gif"=>"image/gif", ".webp"=>"image/webp", ".bmp"=>"image/bmp", ".svg"=>"image/svg+xml", _=>throw new IOException() };
            var bytes=await Task.Run(()=>Storage.ReadPreviewImageAsync(path));
            e.Response=environment.CreateWebResourceResponse(new MemoryStream(bytes),200,"OK","Content-Type: "+mime+"\r\nAccess-Control-Allow-Origin: https://app.mdsplit.local\r\nContent-Security-Policy: default-src 'none'; sandbox\r\n");
        }
        catch { e.Response=environment.CreateWebResourceResponse(null,404,"Not Found",""); }
        finally { deferral.Complete(); }
    }
    private async Task PollFiles()
    {
        if(!initialized||pollBusy||IsDisposed)return;pollBusy=true;
        try
        {
            // Start each check independently. A stalled remote drive must not hold
            // up the other tabs or the UI. Timed-out paths back off before retry.
            await Task.WhenAll(Documents.Values.ToArray().Select(CheckFile));
        }
        finally{pollBusy=false;}
    }
    private async Task CheckFile(DocumentData document)
    {
        if(document.Path is null || pollRetryAfter.GetValueOrDefault(document.Id)>DateTime.UtcNow)return;
        var id=document.Id;var path=document.Path;var baseline=document.Fingerprint;var previous=writeTimes.GetValueOrDefault(id);
        // A timed-out filesystem call cannot be cancelled reliably. Do not launch
        // another call for the same document until the previous worker exits.
        if(!pollInFlight.TryAdd(id,0))return;
        var snapshot=new DocumentData{Id=id,Path=path,Encoding=document.Encoding,SavedEncoding=document.SavedEncoding,
            EncodingGuessed=document.EncodingGuessed,EncodingNotice=document.EncodingNotice,PreviewViewMode=document.PreviewViewMode};
        var io=Task.Run(()=>
        {
            var info=new FileInfo(path);
            if(!info.Exists)return (exists:false,time:DateTime.MinValue,large:false,changed:(DocumentData?)null);
            var time=info.LastWriteTimeUtc;
            if(time==previous)return (exists:true,time,large:false,changed:(DocumentData?)null);
            if(!Storage.FileSizeApproved(path,info.Length))return (exists:true,time,large:true,changed:(DocumentData?)null);
            return (exists:true,time,large:false,changed:(DocumentData?)Storage.ReloadDocument(snapshot));
        });
        _=io.ContinueWith(t=>{if(t.IsFaulted)_=t.Exception;pollInFlight.TryRemove(id,out _);},TaskScheduler.Default);
        try
        {
            var result=await io.WaitAsync(TimeSpan.FromSeconds(3));
            if(IsDisposed||!Documents.TryGetValue(id,out var current)||current.Path!=path||current.Fingerprint!=baseline||writeTimes.GetValueOrDefault(id)!=previous)return;
            if(!result.exists){pollRetryAfter[id]=DateTime.UtcNow.AddSeconds(30);return;}
            pollRetryAfter.Remove(id);
            if(result.time==previous)return;
            writeTimes[id]=result.time;
            if(result.large){Emit(new {type="large-file-changed",id});return;}
            if(result.changed is not null&&result.changed.Fingerprint!=baseline)
            {pendingExternal[id]=(baseline,result.changed);Emit(new {type="file-changed",document=result.changed});}
        }
        catch(Exception ex)
        {
            if(!IsDisposed&&Documents.ContainsKey(id))pollRetryAfter[id]=DateTime.UtcNow.AddSeconds(30);
            Storage.Log(ex);
        }
    }
}

