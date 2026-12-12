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
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [StructLayout(LayoutKind.Sequential)] public struct MouseInput {
    public int dx,dy; public uint data, flags, time; public UIntPtr extra;
  }
  [StructLayout(LayoutKind.Sequential)] public struct Input { public uint kind; public MouseInput mouse; }
  [DllImport("user32.dll")] public static extern uint SendInput(uint count, Input[] input, int bytes);
  public static bool Click(Point p) {
    if (!SetCursorPos(p.x, p.y)) return false;
    var down = new Input { mouse = new MouseInput { flags = 0x0002 } };
    var up = new Input { mouse = new MouseInput { flags = 0x0004 } };
    var bytes = Marshal.SizeOf(typeof(Input));
    uint sent = SendInput(2, new Input[] { down, up }, bytes);
    if (sent == 1) SendInput(1, new Input[] { up }, bytes);
    return sent == 2;
  }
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
$originalCursor = [PetHitTest+Point]::new()
if (-not [PetHitTest]::GetCursorPos([ref]$originalCursor)) { throw 'No interactive GitHub runner desktop' }
$canary = [Windows.Forms.Form]::new()
$received = @{down=0;up=0}
try {
  $canary.Text = 'AI Desktop Pet CI independent click target'
  $canary.FormBorderStyle = 'None'
  $canary.ShowInTaskbar = $false
  $canary.TopMost = $true
  $canary.add_MouseDown({ param($sender,$event) if ($event.Button -eq 'Left') { $received.down++ } })
  $canary.add_MouseUp({ param($sender,$event) if ($event.Button -eq 'Left') { $received.up++ } })
  $canary.Show()
  # Place the visible canary immediately below the follow surface in z-order.
  # The HWND check cannot stand in for physical input. The first six valid
  # pairs also drive left down/up through Win32 on this disposable CI desktop.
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
    $positions = @()
    foreach ($sample in @(@{x=.10;y=.12},@{x=.50;y=.67})) {
      $p = [PetHitTest+Point]::new()
      $p.x = $rect.left + [int]($width*$sample.x)
      $p.y = $rect.top + [int]($height*$sample.y)
      $hwnd = [PetHitTest]::WindowFromPhysicalPoint($p)
      if ([PetHitTest]::GetAncestor($hwnd, 2) -ne $canary.Handle) { $passed = $false }
      $positions += $p
    }
    if ($passed) {
      foreach ($p in $positions) {
        $baselineDown=$received.down
        $baselineUp=$received.up
        if (-not [PetHitTest]::Click($p)) { throw 'Win32 input unavailable on the hosted desktop' }
        $limit = [DateTime]::UtcNow.AddMilliseconds(1200)
        do {
          [Windows.Forms.Application]::DoEvents()
          if ($received.down -gt $baselineDown -and $received.up -gt $baselineUp) { break }
          Start-Sleep -Milliseconds 15
        } while ([DateTime]::UtcNow -lt $limit)
        if ($received.down -ne ($baselineDown+1) -or $received.up -ne ($baselineUp+1)) {
          throw 'Independent underlying application did not receive exactly one physical left-down and left-up'
        }
      }
      $ok++
    }
    Start-Sleep -Milliseconds 50
  }
  if ($ok -lt 6) { throw 'Windows did not route both pet rectangle points to the underlying canary' }
  Write-Output "Win32 overlay hit-test and SendInput: blank and sprite-region clicks reached independent canary, $ok/8 paired checks, $($received.down) down and $($received.up) up."
} finally {
  $canary.Dispose()
  [void][PetHitTest]::SetCursorPos($originalCursor.x,$originalCursor.y)
}
