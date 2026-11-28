using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;

internal static class Program
{
    private const int GwlStyle = -16;
    private const int GwlExStyle = -20;
    private const int GwlHwndParent = -8;
    private const uint WsChild = 0x40000000;
    private const uint WsVisible = 0x10000000;
    private const uint WsPopup = 0x80000000;
    private const uint WsCaption = 0x00C00000;
    private const uint WsThickFrame = 0x00040000;
    private const uint WsSysMenu = 0x00080000;
    private const uint WsMinimizeBox = 0x00020000;
    private const uint WsMaximizeBox = 0x00010000;
    private const uint WsExAppWindow = 0x00040000;
    private const uint SwpNoActivate = 0x0010;
    private const uint SwpNoMove = 0x0002;
    private const uint SwpNoSize = 0x0001;
    private const uint SwpNoZOrder = 0x0004;
    private const uint SwpFrameChanged = 0x0020;
    private const uint SwpShowWindow = 0x0040;
    private const uint SwpNoOwnerZOrder = 0x0200;
    private const uint SwpNoSendChanging = 0x0400;
    private const uint GaRoot = 2;
    private const int VkLButton = 0x01;
    private const int VkMenu = 0x12;
    private const byte VkControl = 0x11;
    private const byte VkV = 0x56;
    private const byte VkDelete = 0x2E;
    private const uint KeyeventfKeyup = 0x0002;
    private const uint EventSystemMoveSizeStart = 0x000A;
    private const uint EventObjectLocationChange = 0x800B;
    private const uint WmClose = 0x0010;
    private const uint WmCancelMode = 0x001F;
    private const uint WineventSkipOwnProcess = 0x0002;
    private const uint PmRemove = 0x0001;
    private const uint QsAllInput = 0x04FF;
    private const uint MouseEventLeftDown = 0x0002;
    private const uint MouseEventLeftUp = 0x0004;
    private const uint CwpSkipInvisible = 0x0001;
    private const uint CwpSkipDisabled = 0x0002;
    private const uint CwpSkipTransparent = 0x0004;
    private const int SwHide = 0;
    private const int SwShowNoActivate = 4;

    private static readonly ConcurrentQueue<HostCommand> Commands = new();
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };
    private static IntPtr parentWindow;
    private static IntPtr candidateWindow;
    private static Rect candidateStartRect;
    private static DockedWindow? dockedWindow;
    private static DockBounds dockBounds = new();
    private static Rect lastDockRect;
    private static bool hasLastDockRect;
    private static long lastDockGeometryCheck;
    private const int DockGeometryCheckIntervalMs = 50;
    private static Rect observedParentClientRect;
    private static bool hasObservedParentClientRect;
    private static bool parentResizeObserved;
    private static long lastParentResizeTick;
    private const int ParentResizeSettleMs = 1500;
    private static bool running = true;
    private static long clickCancellationGeneration;
    private static bool mouseWasDown;
    private static bool altWasDown;
    private static bool modalLayerActive;
    private static bool modalDockWasVisible;
    private static bool backgroundMode;
    private static bool autoReplaceEnabled;
    private static string autoReplaceMode = string.Empty;
    private static uint dockedProcessId;
    private static uint parentProcessId;
    private static IntPtr lastMessageTarget;
    private static IntPtr pendingReplacement;
    private static long pendingReplacementSince;
    private static readonly Dictionary<IntPtr, DockedWindow> WindowSnapshots = new();
    private static readonly List<IntPtr> WindowHistory = new();
    private static readonly HashSet<IntPtr> ParkedWindows = new();
    private static WinEventDelegate? locationChangedHandler;
    private static IntPtr locationChangedHook;
    private static WinEventDelegate? moveSizeStartedHandler;
    private static IntPtr moveSizeStartedHook;

    private static void Main(string[] args)
    {
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true });
        if (args.Length == 0 || !long.TryParse(args[0], out var parentValue)) return;
        parentWindow = new IntPtr(parentValue);
        GetWindowThreadProcessId(parentWindow, out parentProcessId);
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        if (GetClientRect(parentWindow, out var initialClientRect)) ObserveParentClientRect(initialClientRect);
        Thread.CurrentThread.Priority = ThreadPriority.AboveNormal;
        locationChangedHandler = HandleLocationChanged;
        locationChangedHook = SetWinEventHook(
            EventObjectLocationChange,
            EventObjectLocationChange,
            IntPtr.Zero,
            locationChangedHandler,
            0,
            0,
            WineventSkipOwnProcess
        );
        moveSizeStartedHandler = HandleMoveSizeStarted;
        moveSizeStartedHook = SetWinEventHook(
            EventSystemMoveSizeStart,
            EventSystemMoveSizeStart,
            IntPtr.Zero,
            moveSizeStartedHandler,
            0,
            0,
            WineventSkipOwnProcess
        );
        _ = Task.Run(ReadCommands);
        Emit(new { @event = "ready", docked = false });

        try
        {
            while (running && IsWindow(parentWindow))
            {
                PumpMessages();
                DrainCommands();
                // Window docking is explicit-only. Dragging a window over the slot must never dock it.
                WatchModifierKeys();
                if (dockedWindow is not null) FitDockedWindow(false);
                if (autoReplaceEnabled && dockedProcessId != 0) WatchProcessWindows();
                MsgWaitForMultipleObjects(0, IntPtr.Zero, false, 1, QsAllInput);
            }
        }
        finally
        {
            Undock(false);
            if (locationChangedHook != IntPtr.Zero) UnhookWinEvent(locationChangedHook);
            if (moveSizeStartedHook != IntPtr.Zero) UnhookWinEvent(moveSizeStartedHook);
        }
    }

    private static async Task ReadCommands()
    {
        while (running)
        {
            var line = await Console.In.ReadLineAsync();
            if (line is null) break;
            try
            {
                var command = JsonSerializer.Deserialize<HostCommand>(line, JsonOptions);
                if (command?.Action?.Equals("cancel-click", StringComparison.OrdinalIgnoreCase) == true)
                {
                    Interlocked.Increment(ref clickCancellationGeneration);
                }
                else if (command is not null)
                {
                    command.CancellationGeneration = Interlocked.Read(ref clickCancellationGeneration);
                    Commands.Enqueue(command);
                }
            }
            catch
            {
                // Keep the native host alive if it receives a partial command.
            }
        }
    }

    private static void DrainCommands()
    {
        while (Commands.TryDequeue(out var command))
        {
            switch (command.Action?.ToLowerInvariant())
            {
                case "bounds":
                    dockBounds = new DockBounds(command.X, command.Y, command.Width, command.Height, command.Scale <= 0 ? 1 : command.Scale);
                    FitDockedWindow(true);
                    break;
                case "bounds-refresh":
                    FitDockedWindow(true);
                    break;
                case "dock":
                    if (long.TryParse(command.Handle, out var rawHandle))
                    {
                        var requested = new IntPtr(rawHandle);
                        if (IsDockCandidate(requested))
                        {
                            if (dockedWindow is not null) Undock(false);
                            GetWindowRect(requested, out var requestedRect);
                            autoReplaceEnabled = command.AutoReplace;
                            autoReplaceMode = command.ReplaceMode ?? string.Empty;
                            Dock(requested, requestedRect);
                        }
                    }
                    break;
                case "undock":
                    Undock(true);
                    break;
                case "modal":
                    SetModalLayer(command.Active);
                    Emit(new { @event = "modal-complete", requestId = command.RequestId, active = modalLayerActive });
                    break;
                case "background":
                    SetBackgroundMode(command.Active);
                    break;
                case "recording":
                    EmitAltState();
                    break;
                case "click":
                    CompleteClick(command);
                    break;
                case "paste":
                    PasteClipboard();
                    break;
                case "delete":
                    PressDelete(command.Count <= 0 ? 20 : Math.Min(command.Count, 200));
                    break;
                case "read-text":
                    Emit(new { @event = "window-text", requestId = command.RequestId, text = ReadDockedText() });
                    break;
                case "vision-region":
                    EmitVisionRegion(command.RequestId);
                    break;
                case "stop":
                    running = false;
                    break;
            }
        }
    }

    private static void WatchWindowDrag()
    {
        var mouseDown = (GetAsyncKeyState(VkLButton) & 0x8000) != 0;
        if (dockedWindow is not null)
        {
            candidateWindow = IntPtr.Zero;
            mouseWasDown = mouseDown;
            return;
        }
        if (mouseDown && !mouseWasDown)
        {
            GetCursorPos(out var cursor);
            var root = GetAncestor(WindowFromPoint(cursor), GaRoot);
            candidateWindow = IsDockCandidate(root) ? root : IntPtr.Zero;
            if (candidateWindow != IntPtr.Zero) GetWindowRect(candidateWindow, out candidateStartRect);
        }
        else if (!mouseDown && mouseWasDown && candidateWindow != IntPtr.Zero)
        {
            var candidate = candidateWindow;
            candidateWindow = IntPtr.Zero;
            if (GetWindowRect(candidate, out var finalRect) && WasMoved(candidateStartRect, finalRect) && IntersectsDock(finalRect))
            {
                Dock(candidate, finalRect);
            }
        }
        mouseWasDown = mouseDown;
    }

    private static void WatchModifierKeys()
    {
        var altDown = (GetAsyncKeyState(VkMenu) & 0x8000) != 0;
        if (altDown == altWasDown) return;
        altWasDown = altDown;
        EmitAltState();
    }

    private static void EmitAltState() => Emit(new { @event = "alt-state", pressed = altWasDown });

    private static bool IsDockCandidate(IntPtr window)
    {
        if (window == IntPtr.Zero || window == parentWindow || !IsWindow(window) || !IsWindowVisible(window)) return false;
        if (dockedWindow?.Handle == window) return false;
        if (IsChild(parentWindow, window)) return false;
        GetWindowThreadProcessId(window, out var processId);
        if (processId == 0 || processId == parentProcessId || processId == (uint)Environment.ProcessId) return false;
        return GetWindowTextLength(window) > 0;
    }

    private static bool WasMoved(Rect before, Rect after) =>
        Math.Abs(before.Left - after.Left) + Math.Abs(before.Top - after.Top) > 10;

    private static bool IntersectsDock(Rect windowRect)
    {
        var target = GetDockScreenRect();
        var left = Math.Max(windowRect.Left, target.Left);
        var top = Math.Max(windowRect.Top, target.Top);
        var right = Math.Min(windowRect.Right, target.Right);
        var bottom = Math.Min(windowRect.Bottom, target.Bottom);
        if (right <= left || bottom <= top) return false;
        var overlap = (long)(right - left) * (bottom - top);
        var targetArea = Math.Max(1L, (long)(target.Right - target.Left) * (target.Bottom - target.Top));
        var windowArea = Math.Max(1L, (long)(windowRect.Right - windowRect.Left) * (windowRect.Bottom - windowRect.Top));
        return overlap >= Math.Min(targetArea, windowArea) / 8;
    }

    private static void Dock(IntPtr window, Rect originalRect, bool emitDocked = true)
    {
        if (dockedWindow is not null) return;
        var title = GetTitle(window);
        var originalOwner = GetWindowLongPtr(window, GwlHwndParent);
        var originalStyle = GetWindowLongPtr(window, GwlStyle);
        var originalExStyle = GetWindowLongPtr(window, GwlExStyle);
        GetWindowThreadProcessId(window, out dockedProcessId);
        var snapshot = WindowSnapshots.TryGetValue(window, out var saved)
            ? saved
            : new DockedWindow(window, originalOwner, originalStyle, originalExStyle, originalRect, title, IsWindowVisible(window));
        WindowSnapshots[window] = snapshot;
        if (!WindowHistory.Contains(window)) WindowHistory.Add(window);
        dockedWindow = snapshot with { Title = title };
        SetWindowLongPtr(window, GwlHwndParent, parentWindow);
        if (ParkedWindows.Remove(window)) ShowWindow(window, SwShowNoActivate);
        hasLastDockRect = false;
        if (modalLayerActive)
        {
            modalDockWasVisible = IsWindowVisible(window);
            SetWindowLongPtr(window, GwlHwndParent, snapshot.OriginalOwner);
            ShowWindow(window, SwHide);
        }
        else if (backgroundMode)
        {
            SetWindowLongPtr(window, GwlHwndParent, snapshot.OriginalOwner);
            MoveDockedWindowOffscreen();
        }
        else
        {
            FitDockedWindow(true);
        }
        if (emitDocked) Emit(new { @event = "docked", docked = true, title, processId = dockedProcessId, handle = window.ToInt64().ToString(), parentHandle = parentWindow.ToInt64().ToString() });
    }

    private static void WatchProcessWindows()
    {
        if (modalLayerActive) return;
        if (dockedWindow is null) return;
        var current = dockedWindow;
        IntPtr replacement = IntPtr.Zero;
        var currentHandle = current.Handle;
        var currentExists = IsWindow(currentHandle);
        var currentValid = currentExists && IsWindowVisible(currentHandle);
        BlockProcessPopups(currentHandle);
        var foreground = GetForegroundWindow();
        if (foreground != IntPtr.Zero && foreground != currentHandle && IsWindowVisible(foreground) && !WindowHistory.Contains(foreground))
        {
            GetWindowThreadProcessId(foreground, out var foregroundPid);
            if (foregroundPid == dockedProcessId && IsAutoReplacementCandidate(foreground)) replacement = foreground;
        }
        if (replacement == IntPtr.Zero) replacement = FindProcessReplacement(currentHandle);
        if (replacement == IntPtr.Zero && !currentValid)
        {
            for (var index = WindowHistory.Count - 1; index >= 0; index--)
            {
                var candidate = WindowHistory[index];
                if (candidate == currentHandle) continue;
                if (!IsWindow(candidate))
                {
                    WindowSnapshots.Remove(candidate);
                    ParkedWindows.Remove(candidate);
                    WindowHistory.RemoveAt(index);
                    continue;
                }
                GetWindowThreadProcessId(candidate, out var processId);
                if (processId == dockedProcessId && !IsBlockedPopup(candidate))
                {
                    replacement = candidate;
                    break;
                }
            }
            if (replacement == IntPtr.Zero) replacement = new IntPtr(-1);
        }
        if (replacement == IntPtr.Zero)
        {
            pendingReplacement = IntPtr.Zero;
            pendingReplacementSince = 0;
            return;
        }
        if (replacement != pendingReplacement)
        {
            pendingReplacement = replacement;
            pendingReplacementSince = Environment.TickCount64;
            return;
        }
        var requiredStableMs = currentValid ? 120 : currentExists ? 750 : 80;
        if (Environment.TickCount64 - pendingReplacementSince < requiredStableMs) return;
        currentExists = IsWindow(currentHandle);
        currentValid = currentExists && IsWindowVisible(currentHandle);
        var isForward = replacement != new IntPtr(-1) && !WindowHistory.Contains(replacement);
        if (isForward)
        {
            if (!IsWindow(replacement) || !IsWindowVisible(replacement) || !GetWindowRect(replacement, out var forwardRect))
            {
                pendingReplacement = IntPtr.Zero;
                pendingReplacementSince = 0;
                return;
            }
            var replacementTitle = GetTitle(replacement);
            dockedWindow = null;
            Dock(replacement, forwardRect, false);
            if (currentExists)
            {
                ShowWindow(currentHandle, SwHide);
                ParkedWindows.Add(currentHandle);
            }
            pendingReplacement = IntPtr.Zero;
            pendingReplacementSince = 0;
            Emit(new { @event = "replaced", docked = true, title = replacementTitle, processId = dockedProcessId, handle = replacement.ToInt64().ToString(), parentHandle = parentWindow.ToInt64().ToString() });
            return;
        }
        if (currentValid)
        {
            pendingReplacement = IntPtr.Zero;
            pendingReplacementSince = 0;
            return;
        }
        WindowHistory.Remove(currentHandle);
        ParkedWindows.Remove(currentHandle);
        if (WindowSnapshots.TryGetValue(currentHandle, out var closedSnapshot) && currentExists)
        {
            RestoreWindow(closedSnapshot, true, false);
        }
        WindowSnapshots.Remove(currentHandle);
        dockedWindow = null;
        pendingReplacement = IntPtr.Zero;
        pendingReplacementSince = 0;
        if (replacement == new IntPtr(-1) || !IsWindow(replacement) || !GetWindowRect(replacement, out var backRect))
        {
            foreach (var saved in WindowSnapshots.Values.ToArray())
            {
                RestoreWindow(saved, true, saved.OriginalVisible);
            }
            WindowHistory.Clear();
            ParkedWindows.Clear();
            WindowSnapshots.Clear();
            dockedProcessId = 0;
            autoReplaceEnabled = false;
            autoReplaceMode = string.Empty;
            Emit(new { @event = "undocked", docked = false, title = current.Title });
            return;
        }
        var backTitle = GetTitle(replacement);
        Dock(replacement, backRect, false);
        SetForegroundWindow(replacement);
        Emit(new { @event = "replaced", docked = true, title = backTitle, processId = dockedProcessId, handle = replacement.ToInt64().ToString(), parentHandle = parentWindow.ToInt64().ToString() });
    }

    private static void RestoreWindow(DockedWindow saved, bool restoreBounds, bool restoreVisible)
    {
        if (!IsWindow(saved.Handle)) return;
        SetWindowLongPtr(saved.Handle, GwlHwndParent, saved.OriginalOwner);
        SetWindowLongPtr(saved.Handle, GwlStyle, saved.OriginalStyle);
        SetWindowLongPtr(saved.Handle, GwlExStyle, saved.OriginalExStyle);
        if (restoreBounds)
        {
            SetWindowPos(
                saved.Handle,
                IntPtr.Zero,
                saved.OriginalRect.Left,
                saved.OriginalRect.Top,
                Math.Max(1, saved.OriginalRect.Right - saved.OriginalRect.Left),
                Math.Max(1, saved.OriginalRect.Bottom - saved.OriginalRect.Top),
                SwpNoActivate | SwpNoZOrder | SwpNoOwnerZOrder | SwpFrameChanged
            );
        }
        ShowWindow(saved.Handle, restoreVisible ? SwShowNoActivate : SwHide);
    }

    private static bool IsAutoReplacementCandidate(IntPtr window)
    {
        if (!IsWindow(window) || !IsWindowVisible(window)) return false;
        if (IsBlockedPopup(window)) return false;
        if (!GetWindowRect(window, out var rect)) return false;
        var width = Math.Max(1, rect.Right - rect.Left);
        var height = Math.Max(1, rect.Bottom - rect.Top);
        if (autoReplaceMode.Equals("popup", StringComparison.OrdinalIgnoreCase))
        {
            var title = GetTitle(window);
            var looksLikeAddFriendPopup =
                title.Contains("申请添加朋友", StringComparison.OrdinalIgnoreCase) ||
                title.Contains("朋友验证", StringComparison.OrdinalIgnoreCase) ||
                title.Contains("添加朋友", StringComparison.OrdinalIgnoreCase) ||
                title.Contains("添加好友", StringComparison.OrdinalIgnoreCase) ||
                title.Contains("新的朋友", StringComparison.OrdinalIgnoreCase);
            return looksLikeAddFriendPopup && width <= 820 && height <= 1250;
        }
        return GetWindowTextLength(window) > 0;
    }

    private static bool IsBlockedPopup(IntPtr window)
    {
        var title = GetTitle(window);
        return title.Contains("\u89c6\u9891\u53f7", StringComparison.OrdinalIgnoreCase) ||
               title.Contains("WeChat Channels", StringComparison.OrdinalIgnoreCase);
    }

    private static void BlockProcessPopups(IntPtr currentHandle)
    {
        if (dockedProcessId == 0) return;
        EnumWindows((window, _) =>
        {
            if (window == currentHandle || !IsWindowVisible(window)) return true;
            GetWindowThreadProcessId(window, out var processId);
            if (processId != dockedProcessId || !IsBlockedPopup(window)) return true;
            PostMessage(window, WmClose, UIntPtr.Zero, IntPtr.Zero);
            ShowWindow(window, SwHide);
            WindowSnapshots.Remove(window);
            ParkedWindows.Remove(window);
            WindowHistory.Remove(window);
            return true;
        }, IntPtr.Zero);
    }

    private static IntPtr FindProcessReplacement(IntPtr currentHandle)
    {
        var result = IntPtr.Zero;
        EnumWindows((window, _) =>
        {
            if (result != IntPtr.Zero) return false;
            if (window == currentHandle || WindowHistory.Contains(window) || !IsWindowVisible(window)) return true;
            GetWindowThreadProcessId(window, out var processId);
            if (processId == dockedProcessId && IsAutoReplacementCandidate(window)) result = window;
            return true;
        }, IntPtr.Zero);
        return result;
    }

    private static void PasteClipboard()
    {
        keybd_event(VkControl, 0, 0, UIntPtr.Zero);
        keybd_event(VkV, 0, 0, UIntPtr.Zero);
        keybd_event(VkV, 0, KeyeventfKeyup, UIntPtr.Zero);
        keybd_event(VkControl, 0, KeyeventfKeyup, UIntPtr.Zero);
    }

    private static void PressDelete(int count)
    {
        for (var index = 0; index < count; index++)
        {
            keybd_event(VkDelete, 0, 0, UIntPtr.Zero);
            keybd_event(VkDelete, 0, KeyeventfKeyup, UIntPtr.Zero);
            Thread.Sleep(12);
        }
    }

    private static IntPtr GetMessageTarget()
    {
        if (lastMessageTarget != IntPtr.Zero && IsWindow(lastMessageTarget)) return lastMessageTarget;
        return dockedWindow is not null && IsWindow(dockedWindow.Handle) ? dockedWindow.Handle : IntPtr.Zero;
    }

    private static void FitDockedWindow(bool force)
    {
        if (backgroundMode || modalLayerActive) return;
        if (dockedWindow is null || !IsWindow(dockedWindow.Handle) || !IsWindowVisible(dockedWindow.Handle)) return;
        var target = GetDockScreenRect();
        var now = Environment.TickCount64;
        if (!force && now - lastDockGeometryCheck < DockGeometryCheckIntervalMs) return;
        lastDockGeometryCheck = now;
        var targetChanged = !hasLastDockRect || !RectsEqual(target, lastDockRect);
        var windowMatchesTarget = GetWindowRect(dockedWindow.Handle, out var actual) && RectsNear(actual, target, 2);
        if (!force && !targetChanged && windowMatchesTarget) return;
        lastDockRect = target;
        hasLastDockRect = true;
        SetWindowPos(
            dockedWindow.Handle,
            modalLayerActive ? parentWindow : IntPtr.Zero,
            target.Left,
            target.Top,
            Math.Max(1, target.Right - target.Left),
            Math.Max(1, target.Bottom - target.Top),
            SwpNoActivate | SwpNoZOrder | SwpNoOwnerZOrder | SwpShowWindow | SwpNoSendChanging
        );
    }

    private static void SetModalLayer(bool active)
    {
        if (modalLayerActive == active) return;
        modalLayerActive = active;
        if (dockedWindow is null || !IsWindow(dockedWindow.Handle)) return;
        SetWindowLongPtr(
            dockedWindow.Handle,
            GwlHwndParent,
            active || backgroundMode ? dockedWindow.OriginalOwner : parentWindow
        );
        hasLastDockRect = false;
        if (active)
        {
            modalDockWasVisible = IsWindowVisible(dockedWindow.Handle);
            ShowWindow(dockedWindow.Handle, SwHide);
            SetWindowPos(
                parentWindow,
                IntPtr.Zero,
                0,
                0,
                0,
                0,
                SwpNoActivate | SwpNoMove | SwpNoSize | SwpNoSendChanging
            );
        }
        else
        {
            if (modalDockWasVisible) ShowWindow(dockedWindow.Handle, SwShowNoActivate);
            modalDockWasVisible = false;
            if (backgroundMode)
            {
                if (IsWindowVisible(dockedWindow.Handle)) MoveDockedWindowOffscreen();
            }
            else
            {
                FitDockedWindow(true);
            }
        }
    }

    private static void SetBackgroundMode(bool active)
    {
        if (backgroundMode == active) return;
        backgroundMode = active;
        hasLastDockRect = false;
        if (dockedWindow is null || !IsWindow(dockedWindow.Handle)) return;
        if (active)
        {
            SetWindowLongPtr(dockedWindow.Handle, GwlHwndParent, dockedWindow.OriginalOwner);
            if (!modalLayerActive) MoveDockedWindowOffscreen();
        }
        else
        {
            SetWindowLongPtr(dockedWindow.Handle, GwlHwndParent, modalLayerActive ? dockedWindow.OriginalOwner : parentWindow);
            FitDockedWindow(true);
        }
    }

    private static void MoveDockedWindowOffscreen()
    {
        if (dockedWindow is null || !IsWindow(dockedWindow.Handle)) return;
        var target = GetDockClientRect();
        var width = Math.Max(1, target.Right - target.Left);
        var height = Math.Max(1, target.Bottom - target.Top);
        SetWindowPos(
            dockedWindow.Handle,
            IntPtr.Zero,
            -32000,
            -32000,
            width,
            height,
            SwpNoActivate | SwpNoZOrder | SwpNoOwnerZOrder | SwpShowWindow | SwpNoSendChanging
        );
    }

    private static bool RectsEqual(Rect first, Rect second) =>
        first.Left == second.Left && first.Top == second.Top && first.Right == second.Right && first.Bottom == second.Bottom;

    private static bool RectsNear(Rect first, Rect second, int tolerance) =>
        Math.Abs(first.Left - second.Left) <= tolerance &&
        Math.Abs(first.Top - second.Top) <= tolerance &&
        Math.Abs(first.Right - second.Right) <= tolerance &&
        Math.Abs(first.Bottom - second.Bottom) <= tolerance;

    private static bool ObserveParentClientRect(Rect client)
    {
        if (hasObservedParentClientRect && !RectsEqual(client, observedParentClientRect))
        {
            parentResizeObserved = true;
            lastParentResizeTick = Environment.TickCount64;
        }
        observedParentClientRect = client;
        hasObservedParentClientRect = true;
        return parentResizeObserved && Environment.TickCount64 - lastParentResizeTick < ParentResizeSettleMs;
    }

    // The host is Per-Monitor V2 aware, so these are physical screen pixels.
    // Geometry drift is repaired before reporting the current region. This never moves the mouse.
    private static void EmitVisionRegion(string? requestId)
    {
        if (!TryGetVisibleDockRegion(out var handle, out var actual, out var error, out var code))
        {
            Emit(new { @event = "vision-region", requestId, ok = false, error, code,
                retryable = code == "WINDOW_MOVED", dispatched = false });
            return;
        }
        Emit(new {
            @event = "vision-region",
            requestId,
            ok = true,
            region = new {
                x = actual.Left,
                y = actual.Top,
                width = actual.Right - actual.Left,
                height = actual.Bottom - actual.Top,
                handle = handle.ToInt64().ToString(),
                parentHandle = parentWindow.ToInt64().ToString()
            }
        });
    }

    private static bool TryGetVisibleDockRegion(out IntPtr handle, out Rect actual, out string error,
        out string? code, HostCommand? command = null)
    {
        if (TryInspectVisibleDockRegion(out handle, out actual, out error, out code)) return true;
        if (code != "WINDOW_MOVED") return false;

        // A parent move/resize and the dock's native geometry notification do not arrive together.
        // Let the existing dock repair settle briefly; longer motion is retried by the cancellable
        // controller only while no click has been injected.
        var until = Environment.TickCount64 + 240;
        while (Environment.TickCount64 < until)
        {
            if (command is not null && ClickCancellationError(command) is { } cancellation)
            {
                error = cancellation;
                code = "CLICK_CANCELLED";
                return false;
            }
            FitDockedWindow(true);
            PumpMessages();
            Thread.Sleep(16);
            if (!TryInspectVisibleDockRegion(out handle, out actual, out error, out code))
            {
                if (code != "WINDOW_MOVED") return false;
                continue;
            }
            var alignedHandle = handle;
            var alignedRect = actual;
            Thread.Sleep(24);
            PumpMessages();
            if (command is not null && ClickCancellationError(command) is { } stableCancellation)
            {
                error = stableCancellation;
                code = "CLICK_CANCELLED";
                return false;
            }
            if (TryInspectVisibleDockRegion(out handle, out actual, out error, out code))
            {
                if (handle == alignedHandle && RectsEqual(actual, alignedRect)) return true;
            }
            else if (code != "WINDOW_MOVED") return false;
        }
        error = "微信窗口正在自动对齐，稍后继续当前步骤。";
        code = "WINDOW_MOVED";
        return false;
    }

    private static bool TryInspectVisibleDockRegion(out IntPtr handle, out Rect actual, out string error,
        out string? code)
    {
        handle = dockedWindow?.Handle ?? IntPtr.Zero;
        actual = default;
        error = string.Empty;
        code = null;
        if (handle == IntPtr.Zero || !IsWindow(handle))
            error = "请先将微信窗口嵌入微信操作台。";
        else if (modalLayerActive)
            error = "请先关闭编辑窗口，再执行操作。";
        else if (backgroundMode)
            error = "点击和智能识别需要可见的微信操作台，请先退出后台模式。";
        else if (!IsWindow(parentWindow) || !IsWindowVisible(parentWindow) || IsIconic(parentWindow))
            error = "请显示并还原操作台主窗口，再执行操作。";
        else if (!IsWindowVisible(handle) || IsIconic(handle))
            error = "嵌入的微信窗口当前不可见，请重新打开微信操作台。";
        else if (GetWindowLongPtr(handle, GwlHwndParent) != parentWindow && !IsChild(parentWindow, handle))
            error = "微信窗口已不属于当前操作台，请重新嵌入微信窗口。";
        if (error.Length != 0) return false;

        GetWindowThreadProcessId(handle, out var currentProcessId);
        if (currentProcessId != dockedProcessId)
        {
            error = "微信窗口已更换，请重新嵌入微信窗口。";
            return false;
        }
        var foreground = GetForegroundWindow();
        if (!IsWindowOrChild(parentWindow, foreground) && !IsWindowOrChild(handle, foreground))
        {
            error = "请将微信操作台切换到前台，再执行操作。";
            return false;
        }
        if (!double.IsFinite(dockBounds.X) || !double.IsFinite(dockBounds.Y) ||
            !double.IsFinite(dockBounds.Width) || !double.IsFinite(dockBounds.Height) ||
            !double.IsFinite(dockBounds.Scale) || dockBounds.Width < 2 || dockBounds.Height < 2 || dockBounds.Scale <= 0)
        {
            error = "微信操作台区域尚未准备好，请稍后重试。";
            return false;
        }
        var expected = GetDockScreenRect();
        if (!GetWindowRect(handle, out actual) || actual.Right <= actual.Left || actual.Bottom <= actual.Top)
        {
            error = "无法读取嵌入的微信窗口，请重新嵌入。";
            return false;
        }
        if (!RectsNear(actual, expected, 2))
        {
            error = "微信窗口正在自动对齐，稍后继续当前步骤。";
            code = "WINDOW_MOVED";
            return false;
        }
        if (!GetClientRect(parentWindow, out var client))
        {
            error = "无法读取微信操作台边界，请重新打开操作台。";
            return false;
        }
        var parentIsResizing = ObserveParentClientRect(client);
        var origin = new Point(client.Left, client.Top);
        if (!ClientToScreen(parentWindow, ref origin))
        {
            error = "无法读取微信操作台边界，请重新打开操作台。";
            return false;
        }
        if (actual.Left < origin.X || actual.Top < origin.Y ||
            actual.Right > origin.X + client.Right - client.Left || actual.Bottom > origin.Y + client.Bottom - client.Top)
        {
            // Renderer bounds can be queued behind this request while the parent is resizing.
            // Only a measured parent-size change permits a retry; a fixed invalid layout still fails.
            error = parentIsResizing ? "工作台大小正在变化，等待嵌入区域自动对齐。"
                : "微信窗口超出操作台可见区域，请调整主窗口大小后重试。";
            if (parentIsResizing) code = "WINDOW_MOVED";
            return false;
        }
        var desktopLeft = GetSystemMetrics(76);
        var desktopTop = GetSystemMetrics(77);
        var desktopRight = desktopLeft + GetSystemMetrics(78);
        var desktopBottom = desktopTop + GetSystemMetrics(79);
        if (actual.Left < desktopLeft || actual.Top < desktopTop || actual.Right > desktopRight || actual.Bottom > desktopBottom)
        {
            error = "微信操作台部分区域移出了屏幕，请将窗口移回屏幕内。";
            return false;
        }
        return true;
    }

    private static bool IsWindowOrChild(IntPtr root, IntPtr window) =>
        root != IntPtr.Zero && window != IntPtr.Zero && (window == root || IsChild(root, window));

    private static bool IsDockHitTarget(IntPtr handle, Point point)
    {
        var hit = WindowFromPoint(point);
        return IsWindowOrChild(handle, hit);
    }

    private static ClickResult? CheckClickTarget(IntPtr handle, Rect expectedRect, Point point, bool recheckGeometry = false)
    {
        if (!recheckGeometry && IsDockHitTarget(handle, point)) return null;
        if (!TryInspectVisibleDockRegion(out var currentHandle, out var currentRect, out var error, out var code))
            return new ClickResult(false, false, false, error, code);
        if (currentHandle != handle)
            return new ClickResult(false, false, false, "点击前微信窗口已更换，请重新嵌入窗口。");
        if (!RectsEqual(currentRect, expectedRect))
            return new ClickResult(false, false, false, "微信窗口正在自动对齐，稍后继续当前步骤。", "WINDOW_MOVED");
        if (IsDockHitTarget(handle, point)) return null;
        // WindowFromPoint can race a move after the geometry read. Classify that move before
        // treating a hit on the old screen location as a permanent occlusion.
        if (!TryInspectVisibleDockRegion(out currentHandle, out currentRect, out error, out code))
            return new ClickResult(false, false, false, error, code);
        if (currentHandle != handle)
            return new ClickResult(false, false, false, "点击前微信窗口已更换，请重新嵌入窗口。");
        if (!RectsEqual(currentRect, expectedRect))
            return new ClickResult(false, false, false, "微信窗口正在自动对齐，稍后继续当前步骤。", "WINDOW_MOVED");
        return new ClickResult(false, false, false, "点击位置被其他窗口遮挡，请露出微信操作台后重试。");
    }

    private static string? ClickCancellationError(HostCommand command)
    {
        if (command.CancellationGeneration != Interlocked.Read(ref clickCancellationGeneration))
            return "点击已取消，未发送鼠标操作。";
        if (command.DeadlineUtcMs > 0 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= command.DeadlineUtcMs)
            return "点击指令已过期，未发送鼠标操作；请重新执行。";
        return null;
    }

    private static void CompleteClick(HostCommand command)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew();
        ClickResult result;
        try { result = DispatchClick(command); }
        catch (Exception exception)
        {
            result = new ClickResult(false, false, false, "点击执行异常：" + exception.Message);
        }
        Emit(new {
            @event = "click-complete",
            requestId = command.RequestId,
            ok = result.Ok,
            dispatched = result.Dispatched,
            changed = false,
            elapsed = (int)Math.Min(int.MaxValue, watch.ElapsedMilliseconds),
            cancelled = result.Cancelled,
            error = result.Error,
            code = result.Code,
            retryable = result.Code == "WINDOW_MOVED" && !result.Dispatched && !result.Cancelled
        });
    }

    private static ClickResult DispatchClick(HostCommand command)
    {
        var cancellation = ClickCancellationError(command);
        if (cancellation is not null) return new ClickResult(false, false, true, cancellation);
        if (!double.IsFinite(command.X) || !double.IsFinite(command.Y) || command.X < 0 || command.X > 1 || command.Y < 0 || command.Y > 1)
            return new ClickResult(false, false, false, "录制点击坐标无效，请重新录制该步骤。");
        if (!TryGetVisibleDockRegion(out var handle, out var rect, out var error, out var code, command))
            return new ClickResult(false, false, code == "CLICK_CANCELLED", error, code);
        var x = rect.Left + (int)Math.Round((rect.Right - rect.Left - 1) * command.X);
        var y = rect.Top + (int)Math.Round((rect.Bottom - rect.Top - 1) * command.Y);
        var point = new Point(x, y);
        if (CheckClickTarget(handle, rect, point) is { } initialTargetError) return initialTargetError;
        cancellation = ClickCancellationError(command);
        if (cancellation is not null) return new ClickResult(false, false, true, cancellation);
        if (!SetCursorPos(x, y) || !GetCursorPos(out var cursor) || cursor.X != x || cursor.Y != y)
            return new ClickResult(false, false, false, "无法将鼠标移动到录制位置，请检查权限或鼠标限制。");
        if (!TryGetVisibleDockRegion(out var currentHandle, out var currentRect, out error, out code, command))
            return new ClickResult(false, false, code == "CLICK_CANCELLED", error, code);
        if (handle != currentHandle)
            return new ClickResult(false, false, false, "点击前微信窗口已更换，请重新嵌入窗口。");
        if (!RectsEqual(rect, currentRect))
            return new ClickResult(false, false, false, "微信窗口正在自动对齐，稍后继续当前步骤。", "WINDOW_MOVED");
        if (CheckClickTarget(handle, rect, point) is { } movedTargetError) return movedTargetError;
        lastMessageTarget = DeepestChildAtPoint(handle, x, y);
        if (lastMessageTarget == IntPtr.Zero) lastMessageTarget = handle;
        cancellation = ClickCancellationError(command);
        if (cancellation is not null) return new ClickResult(false, false, true, cancellation);

        // Submit one ordered down/up pair. An acknowledgement confirms dispatch, not a UI response.
        // Legacy Virtual commands use this same visible-window path; there is no silent background fallback.
        var input = new[] {
            new Input { Type = 0, Mouse = new MouseInput { Flags = MouseEventLeftDown } },
            new Input { Type = 0, Mouse = new MouseInput { Flags = MouseEventLeftUp } }
        };
        if (CheckClickTarget(handle, rect, point, recheckGeometry: true) is { } finalTargetError) return finalTargetError;
        if (!GetCursorPos(out cursor) || cursor.X != x || cursor.Y != y)
            return new ClickResult(false, false, false, "鼠标在对齐等待期间被移动，已取消这次点击，请重新执行。");
        cancellation = ClickCancellationError(command);
        if (cancellation is not null) return new ClickResult(false, false, true, cancellation);
        var inserted = SendInput((uint)input.Length, input, Marshal.SizeOf<Input>());
        if (inserted != input.Length)
        {
            var nativeError = Marshal.GetLastWin32Error();
            return new ClickResult(false, inserted != 0, false,
                $"系统未完整发送鼠标点击（{inserted}/2，错误码 {nativeError}）。请确认微信与工作台的管理员权限级别一致；操作未自动重试。");
        }
        return new ClickResult(true, true, false);
    }

    private static IntPtr DeepestChildAtPoint(IntPtr root, int screenX, int screenY)
    {
        var current = root;
        for (var depth = 0; depth < 12; depth++)
        {
            var client = new Point(screenX, screenY);
            if (!ScreenToClient(current, ref client)) break;
            var child = ChildWindowFromPointEx(
                current,
                client,
                CwpSkipInvisible | CwpSkipDisabled | CwpSkipTransparent
            );
            if (child == IntPtr.Zero || child == current) break;
            current = child;
        }
        return current;
    }

    private static void HandleLocationChanged(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint eventThread, uint eventTime)
    {
        if (window == parentWindow && objectId == 0 && childId == 0 && dockedWindow is not null)
        {
            FitDockedWindow(false);
        }
    }

    private static void HandleMoveSizeStarted(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint eventThread, uint eventTime)
    {
        if (dockedWindow is null || window != dockedWindow.Handle) return;
        PostMessage(window, WmCancelMode, UIntPtr.Zero, IntPtr.Zero);
        FitDockedWindow(true);
    }

    private static void PumpMessages()
    {
        while (PeekMessage(out var message, IntPtr.Zero, 0, 0, PmRemove))
        {
            TranslateMessage(ref message);
            DispatchMessage(ref message);
        }
    }

    private static Rect GetDockScreenRect()
    {
        var origin = new Point(0, 0);
        ClientToScreen(parentWindow, ref origin);
        var scale = dockBounds.Scale <= 0 ? 1 : dockBounds.Scale;
        var left = origin.X + (int)Math.Round(dockBounds.X * scale);
        var top = origin.Y + (int)Math.Round(dockBounds.Y * scale);
        return new Rect(
            left,
            top,
            left + Math.Max(1, (int)Math.Round(dockBounds.Width * scale)),
            top + Math.Max(1, (int)Math.Round(dockBounds.Height * scale))
        );
    }

    private static Rect GetDockClientRect()
    {
        var scale = dockBounds.Scale <= 0 ? 1 : dockBounds.Scale;
        var left = (int)Math.Round(dockBounds.X * scale);
        var top = (int)Math.Round(dockBounds.Y * scale);
        return new Rect(
            left,
            top,
            left + Math.Max(1, (int)Math.Round(dockBounds.Width * scale)),
            top + Math.Max(1, (int)Math.Round(dockBounds.Height * scale))
        );
    }

    private static void Undock(bool emit)
    {
        if (dockedWindow is null && WindowSnapshots.Count == 0) return;
        var title = dockedWindow?.Title ?? string.Empty;
        dockedWindow = null;
        modalDockWasVisible = false;
        hasLastDockRect = false;
        pendingReplacement = IntPtr.Zero;
        pendingReplacementSince = 0;
        foreach (var saved in WindowSnapshots.Values.ToArray())
        {
            RestoreWindow(saved, true, saved.OriginalVisible);
        }
        WindowHistory.Clear();
        ParkedWindows.Clear();
        WindowSnapshots.Clear();
        dockedProcessId = 0;
        autoReplaceEnabled = false;
        autoReplaceMode = string.Empty;
        if (emit) Emit(new { @event = "undocked", docked = false, title });
    }

    private static string GetTitle(IntPtr window)
    {
        var length = GetWindowTextLength(window);
        var buffer = new System.Text.StringBuilder(length + 1);
        GetWindowText(window, buffer, buffer.Capacity);
        return buffer.ToString();
    }

    private static string ReadDockedText()
    {
        if (dockedWindow is null || !IsWindow(dockedWindow.Handle)) return string.Empty;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        void AddText(IntPtr window)
        {
            if (window == IntPtr.Zero || !IsWindow(window) || !IsWindowVisible(window)) return;
            var text = GetTitle(window).Trim();
            if (text.Length > 0) seen.Add(text);
        }
        AddText(dockedWindow.Handle);
        EnumChildWindows(dockedWindow.Handle, (child, _) =>
        {
            AddText(child);
            return true;
        }, IntPtr.Zero);
        return string.Join("\n", seen);
    }

    private static void Emit(object payload) => Console.WriteLine(JsonSerializer.Serialize(payload));

    private sealed record HostCommand(string? Action = null, string? RequestId = null, string? Handle = null, string? ReplaceMode = null, double X = 0, double Y = 0, double Width = 0, double Height = 0, double Scale = 1, int Count = 0, bool Virtual = false, bool Active = false, bool AutoReplace = false, long DeadlineUtcMs = 0)
    {
        [JsonIgnore] public long CancellationGeneration { get; set; }
    }
    private sealed record DockBounds(double X = 0, double Y = 0, double Width = 1, double Height = 1, double Scale = 1);
    private sealed record DockedWindow(IntPtr Handle, IntPtr OriginalOwner, IntPtr OriginalStyle, IntPtr OriginalExStyle, Rect OriginalRect, string Title, bool OriginalVisible);
    private sealed record ClickResult(bool Ok, bool Dispatched, bool Cancelled, string? Error = null, string? Code = null);

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Type;
        public MouseInput Mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X;
        public int Y;
        public uint Data;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X;
        public int Y;
        public Point(int x, int y) { X = x; Y = y; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
        public Rect(int left, int top, int right, int bottom) { Left = left; Top = top; Right = right; Bottom = bottom; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Message
    {
        public IntPtr Window;
        public uint Id;
        public UIntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public Point Position;
        public uint Private;
    }

    private delegate void WinEventDelegate(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint eventThread, uint eventTime);
    private delegate bool EnumWindowsDelegate(IntPtr window, IntPtr param);

    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsDelegate callback, IntPtr param);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumWindowsDelegate callback, IntPtr param);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventDelegate callback, uint processId, uint threadId, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern uint MsgWaitForMultipleObjects(uint count, IntPtr handles, bool waitAll, uint milliseconds, uint wakeMask);
    [DllImport("user32.dll")] private static extern bool PeekMessage(out Message message, IntPtr window, uint min, uint max, uint remove);
    [DllImport("user32.dll")] private static extern bool TranslateMessage(ref Message message);
    [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref Message message);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr SetParent(IntPtr child, IntPtr parent);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Point point, uint flags);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, [In] Input[] inputs, int size);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int maxCount);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
}
