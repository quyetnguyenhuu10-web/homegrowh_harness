// A permanently visible marker around the REAL pointer, not a second arrow.
// Inspired by dsh-computer-use-win: its layered window is always click-through,
// is independent of Windows' mutable system cursor theme, and survives the
// model's quiet/Thinking intervals without any idle-time fade.
using System.Drawing;
using System.Drawing.Drawing2D;
using DshCu;

namespace CursorRippleTest;

internal sealed class CursorHalo : IDisposable
{
    private const int Extent = 92;
    private readonly LayeredWindow window;
    private readonly Bitmap artwork;
    private Point previous = new(int.MinValue, int.MinValue);

    public CursorHalo()
    {
        window = new LayeredWindow(new Rectangle(-32000, -32000, Extent, Extent));
        artwork = new Bitmap(Extent, Extent,
            System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
        using Graphics graphics = Graphics.FromImage(artwork);
        graphics.Clear(Color.Transparent);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        const float center = Extent / 2f;
        using (Pen halo = new(Color.FromArgb(38, 16, 189, 255), 12f))
            graphics.DrawEllipse(halo, center - 27, center - 27, 54, 54);
        using (Pen outer = new(Color.FromArgb(135, 7, 130, 229), 3.8f))
            graphics.DrawEllipse(outer, center - 23, center - 23, 46, 46);
        using (Pen inner = new(Color.FromArgb(220, 192, 240, 255), 1.5f))
            graphics.DrawEllipse(inner, center - 21, center - 21, 42, 42);
    }

    public void Show()
    {
        window.Show();
        window.Present(artwork, 255);
        Follow();
    }

    public void Follow()
    {
        if (!window.IsHandleCreated) return;
        Point point = Cursor.Position;
        if (point == previous) return;
        previous = point;
        // Updating the position of an already composed layered bitmap avoids
        // re-allocating GDI resources or repainting the desktop every 16 ms.
        window.Location = new Point(point.X - Extent / 2, point.Y - Extent / 2);
    }

    public void KeepAbove() => window.KeepAboveWithoutActivation();

    public void Dispose()
    {
        window.Dispose();
        artwork.Dispose();
    }
}
