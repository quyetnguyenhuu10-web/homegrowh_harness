// Purely isolated window-message test: no desktop hooks, cursor theme changes,
// visible overlay, pointer injection or interaction with a user's windows.
using System.Drawing;
using System.Runtime.InteropServices;
using DshCu;

namespace CursorRippleTest;

internal static class OverlaySelfTest
{
    private const int WM_NCHITTEST = 0x0084;
    private const int HTCAPTION = 2;
    private const int HTTRANSPARENT = -1;
    private const int GWL_EXSTYLE = -20;

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr hwnd, int index);

    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    private static extern IntPtr SendMessage(IntPtr hwnd, uint message,
        IntPtr wparam, IntPtr lparam);

    private static void Check(bool condition, string description)
    {
        if (!condition) throw new InvalidOperationException(description);
    }

    private static IntPtr LParam(Point screen)
    {
        int value = (screen.Y & 0xffff) << 16 | (screen.X & 0xffff);
        return new IntPtr(value);
    }

    internal static void Run()
    {
        using var panel = new PanelForm(new Rectangle(-1200, 0, 1200, 800));
        var state = new PanelState { Action = "Computer Use active", ActionOpacity = 1 };
        panel.Update(state);
        IntPtr hwnd = panel.Handle; // Hidden window; no Show, hooks or input.
        Check((GetWindowLong(hwnd, GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) == 0,
            "draggable pill must not have WS_EX_TRANSPARENT");
        Check((GetWindowLong(hwnd, GWL_EXSTYLE) & Native.WS_EX_NOACTIVATE) != 0,
            "pill must not activate or steal focus from the user's application");

        RectangleF capsule = panel.VisiblePill;
        Check(capsule.Width > 200 && capsule.Height > 0, "status pill was not painted");
        Point center = panel.PointToScreen(new Point((int)(capsule.Left + capsule.Width / 2),
            (int)(capsule.Top + capsule.Height / 2)));
        Check(SendMessage(hwnd, WM_NCHITTEST, IntPtr.Zero, LParam(center)).ToInt64() == HTCAPTION,
            "status pill was not draggable");
        Point blank = panel.PointToScreen(new Point(0, 0));
        Check(SendMessage(hwnd, WM_NCHITTEST, IntPtr.Zero, LParam(blank)).ToInt64() == HTTRANSPARENT,
            "transparent canvas intercepted mouse interaction");
        Point corner = panel.PointToScreen(new Point((int)capsule.Left, (int)capsule.Top));
        Check(SendMessage(hwnd, WM_NCHITTEST, IntPtr.Zero, LParam(corner)).ToInt64() == HTTRANSPARENT,
            "pill's invisible rounded corner intercepted input");

        // Updating its changing status cannot snap a manually moved pill back.
        panel.Location = new Point(-680, 120);
        state.Action = "Processing next tool";
        panel.Update(state);
        Check(panel.Location == new Point(-680, 120), "status redraw lost dragged position");

        using var pointer = new LayeredWindow(new Rectangle(0, 0, 64, 64));
        Check((GetWindowLong(pointer.Handle, GWL_EXSTYLE) & Native.WS_EX_TRANSPARENT) != 0,
            "AI cursor ring must remain fully click-through");
        Console.WriteLine("Computer Use draggable pill/transparent halo/no-focus PASS");
    }
}
