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
if (-not $app.Path.StartsWith($runnerPath, [StringComparison]::OrdinalIgnoreCase)) {throw 'App is outside the disposable runner path.'}
$relativeBin = $app.Path.Substring($runnerPath.Length)
if ($relativeBin -notmatch '^pet-native-harness-[a-f0-9]{32}\\target\\release\\ai-desktop-pet\.exe$' -and
    ($env:GITHUB_EVENT_NAME -cne 'pull_request' -or
     $relativeBin -notmatch '^pet-install-smoke-[a-f0-9]{32}\\install\\ai-desktop-pet\.exe$')) {
  throw 'Only probe the exact CI harness process or installed PR preview.'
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
  [DllImport("user32.dll")] public static extern int SetWindowLongW(IntPtr h, int index, int style);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint which);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr window,IntPtr dc);
  [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr dest,int dx,int dy,int width,int height,IntPtr src,int sx,int sy,uint flags);
  public static bool CopyComposedPixel(IntPtr dest, Point point) {
    var src = GetDC(IntPtr.Zero);
    if (src == IntPtr.Zero) return false;
    // Include layered windows: managed CopyFromScreen defaults to SRCCOPY,
    // which alone can omit the very overlay this test is trying to prove visible.
    try { return BitBlt(dest,0,0,1,1,src,point.x,point.y,0x40CC0020u); }
    finally { ReleaseDC(IntPtr.Zero,src); }
  }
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
  public static bool IsBelow(IntPtr surface, IntPtr target) {
    // Owned popups (e.g. WebView2) may sit between these top-level windows.
    // Prove ordering in the actual z-list, not immediate adjacency.
    var h = GetWindow(surface, 2);
    for (var traversed = 0; traversed < 128 && h != IntPtr.Zero; ++traversed, h = GetWindow(h, 2)) {
      if (h == target) return true;
    }
    return false;
  }
  public static bool Click(Point p, IntPtr surface, IntPtr target) {
    Point actual; Rect rect;
    if (!SetCursorPos(p.x, p.y) || !GetCursorPos(out actual) || actual.x != p.x || actual.y != p.y
      || !IsWindowVisible(surface) || !IsBelow(surface, target) || !GetWindowRect(surface, out rect)
      || actual.x < rect.left || actual.x >= rect.right || actual.y < rect.top || actual.y >= rect.bottom)
      return false;
    var hit = GetAncestor(WindowFromPhysicalPoint(actual), 2);
    if (hit != surface && hit != target) return false;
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
        if (title.StartsWith("AI ", StringComparison.Ordinal) && title.Contains(" \u00b7 ")) {
          result = h; return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }
}
"@
$oldDpi = [PetHitTest]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($oldDpi -eq [IntPtr]::Zero) { throw "Cannot use physical Windows coordinates on this hosted runner" }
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
  $canary.BackColor = [Drawing.Color]::FromArgb(35,185,69)
  $canary.add_MouseDown({ param($sender,$event) if ($event.Button -eq 'Left') { $received.down++ } })
  $canary.add_MouseUp({ param($sender,$event) if ($event.Button -eq 'Left') { $received.up++ } })
  $canary.Show()
  $noActivate = 0x08000000
  [void][PetHitTest]::SetWindowLongW($canary.Handle,-20,([PetHitTest]::GetWindowLongW($canary.Handle,-20) -bor $noActivate))
  if (([PetHitTest]::GetWindowLongW($canary.Handle,-20) -band $noActivate) -eq 0) {
    throw 'Cannot prevent the test target from jumping ahead of the pet during clicks'
  }
  # Negative control: a separate input-capturing overlay really does stop the
  # canary receiving clicks, with the very same Win32 injection used below.
  $shield = [Windows.Forms.Form]::new()
  $blocked = @{down=0;up=0}
  try {
    $shield.Text = 'AI Desktop Pet CI capturing control'
    $shield.TopMost = $true
    $shield.ShowInTaskbar = $false
    $shield.FormBorderStyle = 'None'
    $shield.BackColor = [Drawing.Color]::Blue
    $shield.add_MouseDown({ param($sender,$event) if ($event.Button -eq 'Left') { $blocked.down++ } })
    $shield.add_MouseUp({ param($sender,$event) if ($event.Button -eq 'Left') { $blocked.up++ } })
    $shield.Show()
    $control = [PetHitTest+Point]::new()
    $control.x = $originalCursor.x - 280
    if ($control.x -lt 100) { $control.x = $originalCursor.x + 280 }
    $control.y = $originalCursor.y
    if (-not [PetHitTest]::SetWindowPos($shield.Handle,[IntPtr](-1),($control.x-40),($control.y-40),80,80,0x10) -or
        -not [PetHitTest]::SetWindowPos($canary.Handle,$shield.Handle,($control.x-60),($control.y-60),120,120,0x10) -or
        [PetHitTest]::GetWindow($shield.Handle,2) -ne $canary.Handle -or
        [PetHitTest]::GetAncestor([PetHitTest]::WindowFromPhysicalPoint($control),2) -ne $shield.Handle) {
      throw 'Negative capture-control windows were not positioned as intended'
    }
    if (-not [PetHitTest]::Click($control,$shield.Handle,$canary.Handle)) { throw 'Negative capture-control injection failed' }
    $deadline = [DateTime]::UtcNow.AddMilliseconds(1200)
    do {
      [Windows.Forms.Application]::DoEvents()
      if ($blocked.down -eq 1 -and $blocked.up -eq 1) { break }
      Start-Sleep -Milliseconds 15
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($blocked.down -ne 1 -or $blocked.up -ne 1 -or $received.down -ne 0 -or $received.up -ne 0) {
      throw 'Negative capture-control did not distinguish the shield from the independent canary'
    }
    Write-Output 'Negative capture-control: shield alone received physical down/up; canary received neither.'
  } finally { $shield.Dispose() }
  [void][PetHitTest]::SetCursorPos($originalCursor.x,$originalCursor.y)
  Start-Sleep -Milliseconds 200
  # Place the visible canary immediately below the follow surface in z-order.
  # The HWND check cannot stand in for physical input. The first six valid
  # pairs also drive left down/up through Win32 on this disposable CI desktop.
  $ok = 0
  $pixel = [Drawing.Bitmap]::new(1,1)
  $screen = [Drawing.Graphics]::FromImage($pixel)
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
    # Verify z-order as well as receiver, so a canary covering the pet cannot
    # yield a false green. A visible magenta synthetic sprite pixel excludes a
    # pass when transparency styling accidentally blanks the whole pet.
    $below = [PetHitTest]::GetWindow($overlay, 2)
    $passed = [PetHitTest]::IsBelow($overlay,$canary.Handle)
    $probes = @()
    # Upper blank corner and center of the sprite's draw box (x=78,y=97
    # at 156x144), across the dedicated top-level pet window.
    $positions = @()
    foreach ($sample in @(@{x=.10;y=.12},@{x=.50;y=.67})) {
      $p = [PetHitTest+Point]::new()
      $p.x = $rect.left + [int]($width*$sample.x)
      $p.y = $rect.top + [int]($height*$sample.y)
      $hwnd = [PetHitTest]::WindowFromPhysicalPoint($p)
      $root = [PetHitTest]::GetAncestor($hwnd, 2)
      if ($root -ne $canary.Handle -and $root -ne $overlay) { $passed = $false }
      $dest = $screen.GetHdc()
      try {
        if (-not [PetHitTest]::CopyComposedPixel($dest,$p)) { throw "Cannot read synthetic desktop test pixel" }
      } finally { $screen.ReleaseHdc($dest) }
      $rgb = $pixel.GetPixel(0,0)
      $probes += ("({0},{1}) root={2} rgb={3},{4},{5}" -f $p.x,$p.y,$root,$rgb.R,$rgb.G,$rgb.B)
      if ($positions.Count -eq 0) {
        if (!($rgb.G -ge 165 -and $rgb.R -le 70 -and $rgb.B -le 110)) { $passed = $false }
      } else {
        # The two animation frames use distinct, fully opaque synthetic colors.
        if (!($rgb.R -in 34,218 -and $rgb.G -eq 71 -and $rgb.B -eq 181)) { $passed = $false }
      }
      $positions += $p
    }
    Write-Output ("probe: overlay={0} canary={1} next={2} {3}" -f $overlay,$canary.Handle,$below,($probes -join "; "))
    if ($passed) {
      foreach ($p in $positions) {
        $baselineDown=$received.down
        $baselineUp=$received.up
        if (-not [PetHitTest]::Click($p,$overlay,$canary.Handle)) { throw 'Win32 input unavailable on the hosted desktop' }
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
  if ($screen) { $screen.Dispose() }
  if ($pixel) { $pixel.Dispose() }
  $canary.Dispose()
  [void][PetHitTest]::SetCursorPos($originalCursor.x,$originalCursor.y)
}
