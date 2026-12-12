param(
  [Parameter(Mandatory=$true)][int]$PetProcessId,
  [Parameter(Mandatory=$true)][ValidateSet("inactive","active")][string]$Expected
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or -not $env:RUNNER_TEMP) {
  throw 'Only run the Win32 hit probe in disposable GitHub-hosted CI.'
}
$app = Get-Process -Id $PetProcessId
$runnerPath = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\') + '\'
if (-not $app.Path.StartsWith($runnerPath, [StringComparison]::OrdinalIgnoreCase) -or
    $app.Path.Substring($runnerPath.Length) -notmatch '^pet-native-harness-[a-f0-9]{32}\\target\\release\\ai-desktop-pet\.exe$') {
  throw 'Only probe the exact CI harness process.'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PetHitTest {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left,top,right,bottom; }
  public delegate bool Each(IntPtr h, IntPtr unused);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Each each, IntPtr unused);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int index);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPhysicalPoint(Point p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height, uint flags);
  public static IntPtr Find(int owner) {
    IntPtr result = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr _) {
      uint pid; GetWindowThreadProcessId(h, out pid);
      const int topmost = 8;
      if (pid == owner && IsWindowVisible(h) && (GetWindowLongW(h, -20) & topmost) != 0) {
        var name = new StringBuilder(128);
        GetWindowText(h, name, name.Capacity);
        // This probe targets the separately named, process-owned follow surface.
        string title = name.ToString();
        if (title.StartsWith("AI ", StringComparison.Ordinal) && title != "AI Desktop Pet CI Harness") {
          result = h; return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }
}
"@
$overlay = [PetHitTest]::Find($PetProcessId)
if ($Expected -eq 'inactive') {
  if ($overlay -ne [IntPtr]::Zero) { throw 'Unexpected pet overlay visible when stopped or on startup' }
  Write-Output 'No visible topmost pet on startup/stop'
  exit 0
}
if ($overlay -eq [IntPtr]::Zero) { throw 'Pet overlay not visible' }
if (([PetHitTest]::GetWindowLongW($overlay, -20) -band 0x80020) -ne 0x80020) {
  throw 'Visible pet HWND does not have layered click-through styles'
}
$canary = [Windows.Forms.Form]::new()
try {
  $canary.Text = 'AI Desktop Pet CI independent click target'
  $canary.FormBorderStyle = 'None'
  $canary.ShowInTaskbar = $false
  $canary.TopMost = $true
  $canary.Show()
  # Place the visible canary immediately below the follow surface in z-order.
  # No global input or cursor manipulation; query Win32's actual hit target.
  $ok = 0
  for ($i=0; $i -lt 8; $i++) {
    $rect = [PetHitTest+Rect]::new()
    if (-not [PetHitTest]::GetWindowRect($overlay, [ref]$rect)) { throw 'Pet HWND disappeared' }
    $width = $rect.right - $rect.left
    $height = $rect.bottom - $rect.top
    if (-not [PetHitTest]::SetWindowPos($canary.Handle,$overlay,$rect.left-20,$rect.top-20,$width+40,$height+40,0x10)) {
      throw 'Cannot put independent canary under pet'
    }
    [Windows.Forms.Application]::DoEvents()
    if (-not [PetHitTest]::GetWindowRect($overlay, [ref]$rect)) { throw 'Pet HWND disappeared' }
    $passed = $true
    # Upper blank corner and center of the sprite's draw box (x=78,y=97
    # at 156x144), across the dedicated top-level pet window.
    foreach ($sample in @(@{x=.10;y=.12},@{x=.50;y=.67})) {
      $p = [PetHitTest+Point]::new()
      $p.x = $rect.left + [int]($width*$sample.x)
      $p.y = $rect.top + [int]($height*$sample.y)
      $hwnd = [PetHitTest]::WindowFromPhysicalPoint($p)
      if ([PetHitTest]::GetAncestor($hwnd, 2) -ne $canary.Handle) { $passed = $false }
    }
    if ($passed) { $ok++ }
    Start-Sleep -Milliseconds 50
  }
  if ($ok -lt 6) { throw 'Windows did not route both pet rectangle points to the underlying canary' }
  Write-Output "Win32 overlay hit-test: both blank and sprite-region points reached independent canary, $ok/8 samples"
} finally {
  $canary.Dispose()
}
