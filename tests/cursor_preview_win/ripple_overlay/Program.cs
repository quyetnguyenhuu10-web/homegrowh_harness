// Standalone test: Windows-native port of the three staggered concentric
// click ripples from https://github.com/james-armendariz/Cursor-Overlay
// (MIT). This is original C# code, not a copy of its Electron implementation.
// The visual center is the actual mouse hook position, i.e. the cursor hotspot.

using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace CursorRippleTest;

internal static class Program
{
    [STAThread]
    private static void Main(string[] arguments)
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        if (arguments.Length == 1 && arguments[0] == "--self-test-panel")
        {
            OverlaySelfTest.Run();
            return;
        }

        int durationSeconds = 60;
        bool periodicDemo = false;
        bool resident = false;
        int ownerPid = 0;
        string? stopFile = null;
        string? cursorResetFile = null;
        string? readyFile = null;
        string? logFile = null;
        string? cancelFile = null;
        int simulateEscAfterSeconds = 0;

        for (int i = 0; i < arguments.Length; i++)
        {
            switch (arguments[i])
            {
                case "--seconds": durationSeconds = int.Parse(arguments[++i]); break;
                case "--resident": resident = true; break;
                case "--owner-pid": ownerPid = int.Parse(arguments[++i]); break;
                case "--stop-file": stopFile = arguments[++i]; break;
                case "--cursor-reset-file": cursorResetFile = arguments[++i]; break;
                case "--demo": periodicDemo = true; break;
                case "--ready-file": readyFile = arguments[++i]; break;
                case "--log-file": logFile = arguments[++i]; break;
                case "--cancel-file": cancelFile = arguments[++i]; break;
                // Internal smoke-test seam. No keyboard events are injected.
                case "--simulate-escape-after": simulateEscAfterSeconds = int.Parse(arguments[++i]); break;
                default: throw new ArgumentException($"Unknown argument: {arguments[i]}");
            }
        }

        if (!resident && durationSeconds is < 1 or > 600)
            throw new ArgumentOutOfRangeException(nameof(durationSeconds));
        if (resident && (ownerPid <= 0 || string.IsNullOrEmpty(stopFile)))
            throw new ArgumentException("Resident overlay requires --owner-pid and --stop-file");
        if (resident) durationSeconds = 0; // no 60-second preview timeout
        using var overlay = new RippleOverlay(durationSeconds, periodicDemo, readyFile, logFile,
            cancelFile, simulateEscAfterSeconds, ownerPid, stopFile, cursorResetFile);
        Application.Run(overlay);
    }
}

internal sealed class RippleOverlay : Form
{
    private const int Radius = 72;
    private const int Extent = 196;
    private const int DURATION_MS = 660;
    private const int WH_MOUSE_LL = 14;
    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_ESCAPE = 0x1B;
    private const int WM_SETTINGCHANGE = 0x001A;
    private const int SPI_SETCURSORS = 0x0057;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_MBUTTONDOWN = 0x0207;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int ULW_ALPHA = 0x00000002;

    private readonly Stopwatch lifetime = Stopwatch.StartNew();
    private readonly Stopwatch rippleAge = new();
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 16 };
    private readonly bool periodicDemo;
    private readonly int seconds;
    private readonly string? readyFile;
    private readonly string? logFile;
    private readonly string? cancelFile;
    private readonly int simulateEscAfterSeconds;
    private readonly int ownerPid;
    private readonly string? stopFile;
    private readonly string? cursorResetFile;
    private Process? ownerProcess;
    private readonly HookProc callback;
    private readonly HookProc keyCallback;
    private SessionFrameOverlay? frame;
    private CursorHalo? halo;
    private IntPtr hook;
    private IntPtr keyHook;
    private bool escapeRequested;
    private int originX;
    private int originY;
    private int recordedClicks;
    private long lastDemoMs;
    private long lastRaiseMs;
    private Color rippleColor = Color.FromArgb(14, 189, 255);

    public RippleOverlay(int seconds, bool periodicDemo, string? readyFile, string? logFile,
        string? cancelFile, int simulateEscAfterSeconds, int ownerPid, string? stopFile,
        string? cursorResetFile)
    {
        this.seconds = seconds;
        this.periodicDemo = periodicDemo;
        this.readyFile = readyFile;
        this.logFile = logFile;
        this.cancelFile = cancelFile;
        this.simulateEscAfterSeconds = simulateEscAfterSeconds;
        this.ownerPid = ownerPid;
        this.stopFile = stopFile;
        this.cursorResetFile = cursorResetFile;
        callback = OnMouse;
        keyCallback = OnKeyboard;

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-32000, -32000);
        Size = new Size(Extent, Extent);

        timer.Tick += (_, _) => TickFrame();
    }

    protected override bool ShowWithoutActivation => true;

    protected override void WndProc(ref Message message)
    {
        if (ownerPid != 0 && cursorResetFile != null &&
            message.Msg == WM_SETTINGCHANGE && message.WParam.ToInt64() == SPI_SETCURSORS)
        {
            try
            {
                // Another app/Windows reloaded the global system cursor
                // scheme. Let the resident re-apply Bibata without ending
                // the Computer Use Session or destroying its RAII scope.
                File.WriteAllText(cursorResetFile, Environment.TickCount64.ToString());
                WriteLog("CURSOR_SCHEME_RESET");
            }
            catch (IOException ex) { WriteLog($"CURSOR_RESET_SIGNAL_FAILED {ex.Message}"); }
            catch (UnauthorizedAccessException ex) { WriteLog($"CURSOR_RESET_SIGNAL_FAILED {ex.Message}"); }
        }
        base.WndProc(ref message);
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            return cp;
        }
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        if (ownerPid != 0)
        {
            try { ownerProcess = Process.GetProcessById(ownerPid); }
            catch (ArgumentException)
            {
                WriteLog("OWNER_MISSING");
                Close();
                return;
            }
        }
        hook = SetWindowsHookEx(WH_MOUSE_LL, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero)
        {
            WriteLog($"HOOK_FAILED Win32={Marshal.GetLastWin32Error()}");
            Close();
            return;
        }

        keyHook = SetWindowsHookEx(WH_KEYBOARD_LL, keyCallback, GetModuleHandle(null), 0);
        if (keyHook == IntPtr.Zero)
        {
            WriteLog($"KEY_HOOK_FAILED Win32={Marshal.GetLastWin32Error()}");
            Close();
            return;
        }

        frame = new SessionFrameOverlay(ownerPid != 0);
        try
        {
            frame.Show();
            // The real Windows cursor may temporarily change roles or be
            // reset by another process. This independent ring never fades or
            // disappears between model tool calls.
            halo = new CursorHalo();
            halo.Show();
        }
        catch (Exception error)
        {
            WriteLog($"FRAME_FAILED {error.Message}");
            Close();
            return;
        }

        timer.Start();
        WriteLog($"READY transparent_click_through=1 mouse_hook=1 keyboard_hook=1 frame=1 " +
            $"dpi=PerMonitorV2 bounds={frame.Bounds.X},{frame.Bounds.Y},{frame.Bounds.Width},{frame.Bounds.Height}");
        if (readyFile != null) File.WriteAllText(readyFile, "READY");
        if (periodicDemo) DemoPulse();
    }

    private IntPtr OnMouse(int code, IntPtr message, IntPtr data)
    {
        if (code >= 0)
        {
            int type = message.ToInt32();
            if (type is WM_LBUTTONDOWN or WM_RBUTTONDOWN or WM_MBUTTONDOWN)
            {
                MouseEvent mouse = Marshal.PtrToStructure<MouseEvent>(data);
                Color color = type switch
                {
                    WM_RBUTTONDOWN => Color.FromArgb(255, 186, 57),
                    WM_MBUTTONDOWN => Color.FromArgb(189, 119, 255),
                    _ => Color.FromArgb(14, 189, 255)
                };

                // Never paint or block inside WH_MOUSE_LL: enqueue only.
                try
                {
                    BeginInvoke((Action)(() =>
                    {
                        recordedClicks++;
                        WriteLog($"CLICK {recordedClicks} type={type} hotspot=({mouse.Point.X},{mouse.Point.Y})");
                        StartPulse(mouse.Point.X, mouse.Point.Y, color);
                    }));
                }
                catch (InvalidOperationException) { /* Closing. */ }
            }
        }

        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    private IntPtr OnKeyboard(int code, IntPtr message, IntPtr data)
    {
        if (code >= 0 && !escapeRequested &&
            (message.ToInt32() is WM_KEYDOWN or WM_SYSKEYDOWN) &&
            Marshal.ReadInt32(data) == VK_ESCAPE)
        {
            escapeRequested = true;
            try { BeginInvoke((Action)(() => RequestEscape("ESC"))); }
            catch (InvalidOperationException) { /* App is closing. */ }
            // Esc belongs to this preview during its short lifetime.
            return new IntPtr(1);
        }

        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    private void RequestEscape(string reason)
    {
        WriteLog($"ESC_CANCEL reason={reason}");
        if (cancelFile != null)
        {
            try { File.WriteAllText(cancelFile, reason); }
            catch (IOException error) { WriteLog($"CANCEL_SIGNAL_FAILED {error.Message}"); }
        }

        Close();
    }

    private void StartPulse(int x, int y, Color color)
    {
        originX = x;
        originY = y;
        rippleColor = color;
        rippleAge.Restart();
        Render();
    }

    private void DemoPulse()
    {
        if (!GetCursorPos(out Point mouse)) return;
        WriteLog($"DEMO hotspot=({mouse.X},{mouse.Y})");
        StartPulse(mouse.X, mouse.Y, Color.FromArgb(14, 189, 255));
        lastDemoMs = lifetime.ElapsedMilliseconds;
    }

    private void TickFrame()
    {
        halo?.Follow();
        // Reassert z-order without activating any overlay window. A freshly
        // foregrounded Chrome/fullscreen app can otherwise cover an earlier
        // topmost window until it is explicitly raised again.
        if (lifetime.ElapsedMilliseconds - lastRaiseMs >= 2000)
        {
            lastRaiseMs = lifetime.ElapsedMilliseconds;
            frame?.KeepAbove();
            halo?.KeepAbove();
        }
        if (ownerPid != 0)
        {
            if (File.Exists(stopFile) || ownerProcess?.HasExited != false)
            {
                WriteLog("RESIDENT_STOP_OR_OWNER_EXIT");
                Close();
                return;
            }
        }
        if (simulateEscAfterSeconds > 0 && lifetime.Elapsed.TotalSeconds >= simulateEscAfterSeconds)
        {
            RequestEscape("ESC_SIMULATED");
            return;
        }

        if (seconds > 0 && lifetime.Elapsed.TotalSeconds >= seconds)
        {
            WriteLog($"TIMEOUT seconds={seconds} clicks={recordedClicks}");
            Close();
            return;
        }

        if (rippleAge.IsRunning && rippleAge.ElapsedMilliseconds <= DURATION_MS)
        {
            Render();
        }
        else if (rippleAge.IsRunning)
        {
            rippleAge.Stop();
            Render(); // clear the final frame
        }

        // Test-only visual pulse every 4s, even without a physical click.
        if (periodicDemo && lifetime.ElapsedMilliseconds - lastDemoMs > 4000 && !rippleAge.IsRunning)
        {
            DemoPulse();
        }
    }

    private void Render()
    {
        using var bitmap = new Bitmap(Extent, Extent, PixelFormat.Format32bppPArgb);
        using (Graphics graphics = Graphics.FromImage(bitmap))
        {
            graphics.Clear(Color.Transparent);
            graphics.SmoothingMode = SmoothingMode.AntiAlias;

            if (rippleAge.IsRunning)
            {
                float progress = Math.Clamp((float)rippleAge.ElapsedMilliseconds / DURATION_MS, 0f, 1f);
                for (int index = 0; index < 3; index++)
                {
                    // The three delayed concentric ripples follow Cursor-Overlay's
                    // size-growth / opacity-decay visual model (MIT).
                    float delay = index * 0.15f;
                    float wave = (progress - delay) / (1f - delay);
                    if (wave is <= 0f or >= 1f) continue;

                    float radius = 5f + Radius * (1f - MathF.Pow(1f - wave, 1.3f));
                    int alpha = (int)(230f * MathF.Pow(1f - wave, 1.6f));
                    using var pen = new Pen(Color.FromArgb(Math.Clamp(alpha, 0, 255), rippleColor), 3.2f);
                    float left = Extent / 2f - radius;
                    graphics.DrawEllipse(pen, left, left, radius * 2, radius * 2);
                }
            }
        }

        IntPtr screenDC = GetDC(IntPtr.Zero);
        if (screenDC == IntPtr.Zero) return;

        IntPtr compatibleDC = CreateCompatibleDC(screenDC);
        IntPtr handle = bitmap.GetHbitmap(Color.FromArgb(0, 0, 0, 0));
        IntPtr previous = SelectObject(compatibleDC, handle);
        try
        {
            Point location = new(originX - Extent / 2, originY - Extent / 2);
            Size dimensions = new(Extent, Extent);
            Point source = new(0, 0);
            Blend blend = new() { BlendOp = 0, SourceConstantAlpha = 255, AlphaFormat = 1 };
            if (!UpdateLayeredWindow(Handle, screenDC, ref location, ref dimensions,
                compatibleDC, ref source, 0, ref blend, ULW_ALPHA))
            {
                WriteLog($"UPDATE_FAILED Win32={Marshal.GetLastWin32Error()}");
                Close();
            }
        }
        finally
        {
            SelectObject(compatibleDC, previous);
            DeleteObject(handle);
            DeleteDC(compatibleDC);
            ReleaseDC(IntPtr.Zero, screenDC);
        }
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        timer.Stop();
        if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
        if (keyHook != IntPtr.Zero) UnhookWindowsHookEx(keyHook);
        frame?.Close();
        frame?.Dispose();
        halo?.Dispose();
        ownerProcess?.Dispose();
        WriteLog($"STOP clicks={recordedClicks}");
        timer.Dispose();
        base.OnFormClosed(e);
    }

    private void WriteLog(string text)
    {
        if (logFile == null) return;
        try { File.AppendAllText(logFile, $"{DateTime.Now:HH:mm:ss.fff} {text}{Environment.NewLine}"); }
        catch (IOException) { /* Diagnostic-only output. */ }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseEvent
    {
        public Point Point;
        public uint MouseData;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Blend
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    private delegate IntPtr HookProc(int code, IntPtr message, IntPtr data);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int type, HookProc callback, IntPtr module, uint threadId);
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string? module);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateLayeredWindow(IntPtr window, IntPtr destinationDC,
        ref Point destination, ref Size size, IntPtr sourceDC, ref Point source,
        uint colorKey, ref Blend blend, uint flags);
}
