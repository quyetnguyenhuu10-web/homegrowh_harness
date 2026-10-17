# Independent fallback; this also works as a manual restore command.
param(
    [ValidateRange(1, 900)]
    [int]$DelaySeconds = 1
)

Start-Sleep -Seconds $DelaySeconds
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class RestorePreviewCursorNative {
    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ReloadCursors(uint action, uint param, IntPtr value, uint flags);
}
'@

if (-not [RestorePreviewCursorNative]::ReloadCursors(0x0057, 0, [IntPtr]::Zero, 0x0002)) {
    throw "Could not restore Windows cursor scheme (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))."
}

