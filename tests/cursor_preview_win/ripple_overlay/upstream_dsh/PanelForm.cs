namespace DshCu
{

public sealed class PanelForm : LayeredWindow
{
    private const double MaxWidth = 1000;
    private const double SideMargin = 32;
    private const double TopMargin = 6;

    private readonly PanelRenderer _renderer;
    private PanelState? _drawn;
    private const int WM_NCHITTEST = 0x0084;
    private const int HTCAPTION = 2;
    private const int HTTRANSPARENT = -1;

    protected override bool ClickThrough => false;
    internal RectangleF VisiblePill => _renderer.CurrentPillBounds;

    public PanelForm(Rectangle screen)
        : base(Frame(screen))
    {
        _renderer = new PanelRenderer(Width);
        Cursor = Cursors.SizeAll;
    }

    public void Update(PanelState state)
    {
        if (state.SameAs(_drawn)) return;
        _renderer.Draw(this, state);
        _drawn = state.Copy();
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == WM_NCHITTEST)
        {
            // Signed 16-bit screen coordinates handle monitors left/above the
            // primary display. Only the actual painted pill is draggable;
            // empty portions of the wide layered canvas stay click-through.
            long packed = message.LParam.ToInt64();
            Point screen = new Point(unchecked((short)packed),
                unchecked((short)(packed >> 16)));
            Point client = PointToClient(screen);
            message.Result = new IntPtr(_renderer != null && _renderer.IsInsidePill(client)
                ? HTCAPTION : HTTRANSPARENT);
            return;
        }
        base.WndProc(ref message);
    }

    public void KeepAbove() => KeepAboveWithoutActivation();

    private static Rectangle Frame(Rectangle screen)
    {
        int width = Math.Min(screen.Width - Theme.Px(SideMargin), Theme.Px(MaxWidth));
        if (width < Theme.Px(360)) width = screen.Width;
        int height = PanelRenderer.CanvasHeight();
        return new Rectangle(
            screen.X + (screen.Width - width) / 2,
            screen.Y + Theme.Px(TopMargin),
            width,
            height);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && _renderer != null) _renderer.Dispose();
        base.Dispose(disposing);
    }
}
}
