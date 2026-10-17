// Standalone preview adapter for the original MIT-licensed renderer classes
// from https://github.com/datuloar/dsh-computer-use-win .
// No recreation of the upstream UI; EdgeGlow + PanelForm render their own
// existing design with narrow strips and a compact transparent status pill.

using System.Drawing;
using DshCu;

namespace CursorRippleTest;

internal sealed class SessionFrameOverlay : IDisposable
{
    private readonly EdgeGlow edge;
    private readonly PanelForm panel;
    private readonly PanelState status = new()
    {
        Announcing = false,
        Action = "Cursor + Ripple preview",
        ActionOpacity = 1,
        Pulse = 0.5,
    };

    public Rectangle Bounds { get; }

    private bool closed;

    public SessionFrameOverlay(bool resident = false)
    {
        if (resident) status.Action = "Computer Use active";
        Bounds = System.Windows.Forms.Screen.PrimaryScreen!.Bounds;
        edge = new EdgeGlow(Bounds);
        panel = new PanelForm(Bounds);
    }

    public void Show()
    {
        edge.Show();
        panel.Show();
        edge.Present(200);
        panel.Update(status);
    }

    public void KeepAbove()
    {
        edge.KeepAbove();
        panel.KeepAbove();
    }

    public void Close()
    {
        if (closed) return;
        closed = true;
        edge.Dispose();
        panel.Close();
    }

    public void Dispose()
    {
        Close();
        panel.Dispose();
    }
}
