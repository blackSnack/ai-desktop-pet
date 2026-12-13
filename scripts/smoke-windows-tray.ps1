param([Parameter(Mandatory)][System.Diagnostics.Process]$App,[Parameter(Mandatory)][string]$FixtureDirectory,[Parameter(Mandatory)][int]$FixtureProcessId)
$ErrorActionPreference='Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_EVENT_NAME -cne 'pull_request' -or !$env:RUNNER_TEMP) { throw 'Installed tray test is limited to disposable Windows PR runners' }
$path=[IO.Path]::GetFullPath($App.Path)
$prefix=[IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')+'\pet-install-smoke-'
if (!$path.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($path) -cne 'ai-desktop-pet.exe'){throw 'Not the owned smoke installation'}
Add-Type -AssemblyName WindowsBase,UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PetTrayProof {
 [StructLayout(LayoutKind.Sequential)] public struct Point {public int X,Y;}
 [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x,y; public uint data, flags, time; public UIntPtr extra; }
 [StructLayout(LayoutKind.Sequential)] struct Input { public uint kind; public Mouse mouse; }
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern IntPtr WindowFromPhysicalPoint(Point p);
 [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd,uint flag);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hwnd,System.Text.StringBuilder buffer,int n);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string klass,string title);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
 [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp);
 [DllImport("user32.dll")] static extern uint SendInput(uint count,Input[] data,int size);
 public delegate bool EachWindow(IntPtr hwnd,IntPtr data);
 [DllImport("user32.dll")] private static extern bool EnumWindows(EachWindow each,IntPtr data);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)] private static extern int GetWindowTextW(IntPtr hwnd,System.Text.StringBuilder buffer,int n);
 [DllImport("user32.dll",ExactSpelling=true)] private static extern int GetWindowLongW(IntPtr hwnd,int index);
 public static bool HasVisibleOverlay(uint processId) {
  // Avoid FindWindowW(null, title): PowerShell binds a null [string]
  // argument as empty, which need not mean any window class.
  const string title="AI \u684c\u5ba0 \u00b7 \u684c\u9762";
  int matches=0;
  EnumWindows(delegate (IntPtr hwnd,IntPtr data) {
   uint owner;
   GetWindowThreadProcessId(hwnd,out owner);
   if(owner!=processId || !IsWindowVisible(hwnd)) return true;
   var name=new System.Text.StringBuilder(128);
   if(GetWindowTextW(hwnd,name,name.Capacity)!=0 &&
       String.Equals(name.ToString(),title,StringComparison.Ordinal) &&
       (GetWindowLongW(hwnd,-20)&8)!=0) matches++;
   return true;
  },IntPtr.Zero);
  return matches==1;
 }
 public static void Click(int x,int y,bool right) {
  if(!SetCursorPos(x,y)) throw new InvalidOperationException("Failed to place runner cursor");
  var input=new Input[2]; input[0].mouse.flags=right?8u:2u; input[1].mouse.flags=right?16u:4u;
  if(SendInput(2,input,Marshal.SizeOf(typeof(Input)))!=2) throw new InvalidOperationException("Runner input desktop unavailable");
 }
}
"@
function Await([scriptblock]$Read,[string]$Label) {
  $end=(Get-Date).AddSeconds(12)
  do { $r=& $Read; if ($r){return $r}; Start-Sleep -Milliseconds 225 } while ((Get-Date) -lt $end)
  throw "No proof: $Label"
}
function Get-UiNamed([string[]]$Names,[int[]]$Pids) {
  foreach($name in $Names) {
    $q=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$name)
    $found=[Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Descendants,$q)
    foreach($e in $found){try {
       if($e.Current.ProcessId -in $Pids -and !$e.Current.IsOffscreen -and !$e.Current.BoundingRectangle.IsEmpty){return $e}
    } catch [Windows.Automation.ElementNotAvailableException] { }}
  }
}
function Click-Control($Element,[bool]$Right=$false) {
  $point=[Windows.Point]::new(0.0,0.0)
  if(!$Element.TryGetClickablePoint([ref]$point)){
    # Some Explorer providers expose a visible rectangle but no clickable point.
    # Only use its center if the same UIA hit-test below verifies the target.
    $rect=$Element.Current.BoundingRectangle
    if($Element.Current.IsOffscreen -or $rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2){
      throw "No visible click area for $($Element.Current.Name)"
    }
    $point=[Windows.Point]::new(
      [Math]::Round($rect.X+$rect.Width/2),
      [Math]::Round($rect.Y+$rect.Height/2))
  }
  $hit=[Windows.Automation.AutomationElement]::FromPoint($point)
  $same=$false
  for($i=0;$hit -and $i -lt 12;$i++){
    if([Windows.Automation.Automation]::Compare($Element,$hit)){$same=$true;break}
    $hit=[Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
  }
  if(!$same -and $Right -and $Element.Current.Name -ceq 'AI 桌宠' -and
      $Element.Current.ProcessId -in $explorer){
    # The legacy shell toolbar can report the parent HWND rather than the
    # individual button at a point. Require both the named icon rectangle
    # and direct Win32 confirmation that the hit belongs to this taskbar.
    $rect=$Element.Current.BoundingRectangle
    if(!$rect.IsEmpty -and $rect.Contains($point)){
      $pixel=[PetTrayProof+Point]::new()
      $pixel.X=[int]$point.X; $pixel.Y=[int]$point.Y
      $target=[PetTrayProof]::WindowFromPhysicalPoint($pixel)
      if($target){
        $top=[PetTrayProof]::GetAncestor($target,2)
        [uint32]$hitPid=0
        [void][PetTrayProof]::GetWindowThreadProcessId($top,[ref]$hitPid)
        $class=[Text.StringBuilder]::new(192)
        [void][PetTrayProof]::GetClassNameW($top,$class,$class.Capacity)
        $same=$hitPid -in $explorer -and $class.ToString() -cin @(
          'Shell_TrayWnd','Shell_SecondaryTrayWnd','NotifyIconOverflowWindow',
          'TopLevelWindowForOverflowXamlIsland')
        if(!$same){Write-Host "Explorer tray hit withheld: window class $class, shell owner $($hitPid -in $explorer)"}
      }
    }
  }
  if(!$same){throw "Click would reach a different control; input withheld for $($Element.Current.Name) at $($point.X),$($point.Y)"}
  [PetTrayProof]::Click([int]$point.X,[int]$point.Y,$Right)
}
$explorer=@(Get-Process explorer -ErrorAction SilentlyContinue|Where-Object SessionId -eq $App.SessionId|Select-Object -ExpandProperty Id)
if(!$explorer.Count){throw 'No Explorer shell on the hosted input desktop'}
$cursor=[PetTrayProof+Point]::new()
if(![PetTrayProof]::GetCursorPos([ref]$cursor)){throw 'Hosted input desktop unavailable'}

function Get-ExplorerOverflow {
  $taskbar=[PetTrayProof]::FindWindowW('Shell_TrayWnd',$null)
  if(!$taskbar){return}
  [uint32]$owner=0;[void][PetTrayProof]::GetWindowThreadProcessId($taskbar,[ref]$owner)
  if($owner -notin $explorer){throw 'Taskbar does not belong to Explorer in this runner session'}
  $root=[Windows.Automation.AutomationElement]::FromHandle($taskbar)
  $queue=[Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
  $queue.Enqueue($root)
  $walk=[Windows.Automation.TreeWalker]::RawViewWalker
  $seen=0
  while($queue.Count -and $seen++ -lt 900){
    $item=$queue.Dequeue()
    try {
      $property=$item.Current
      if(!$property.IsOffscreen -and !$property.BoundingRectangle.IsEmpty -and
          $property.ControlType -in @([Windows.Automation.ControlType]::Button,[Windows.Automation.ControlType]::MenuItem) -and
          ($property.AutomationId -match '^(NotificationChevron|SystemTrayOverflowButton|NotifyIconOverflowButton)$' -or
           $property.Name -match '(?i)(hidden icons|notification chevron|system tray overflow|显示隐藏的图标)')){
        return $item
      }
      for($child=$walk.GetFirstChild($item);$child;$child=$walk.GetNextSibling($child)){$queue.Enqueue($child)}
    }catch [Windows.Automation.ElementNotAvailableException]{}
  }
}

function Open-TrayMenu {
  $icon=Get-UiNamed @('AI 桌宠') $explorer
  if(!$icon){
    $overflow=Await { Get-ExplorerOverflow } 'Explorer overflow in the real Explorer taskbar'
    # Only the OS overflow precondition uses Invoke. The pet tray icon and
    # every app menu command below must still receive a verified native click.
    $invoke=$null
    if($overflow.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)){
      ([Windows.Automation.InvokePattern]$invoke).Invoke()
    }else{
      Click-Control $overflow
    }
    $icon=Await { Get-UiNamed @('AI 桌宠') $explorer } 'AI 桌宠 Explorer notification icon'
  }
  Click-Control $icon $true
  [void](Await { Get-UiNamed @('打开面板') @($App.Id) } 'native tray menu')
}
function Click-Menu([string]$Name){
  $entry=Await {Get-UiNamed @($Name) @($App.Id)} "native menu $Name"
  Click-Control $entry
}
function Pet-Visible {
  return [PetTrayProof]::HasVisibleOverlay([uint32]$App.Id)
}
 . (Join-Path $PSScriptRoot 'installed-wizard-helpers.ps1')
try{
  $App.Refresh();$main=$App.MainWindowHandle
  if($main -eq [IntPtr]::Zero -or ![PetTrayProof]::PostMessageW($main,0x10,[IntPtr]::Zero,[IntPtr]::Zero)){throw 'Owned panel unavailable'}
  [void](Await {!$App.HasExited -and ![PetTrayProof]::IsWindowVisible($main)} 'close hides the panel')
  Open-TrayMenu; Click-Menu '打开面板'
  [void](Await {!$App.HasExited -and [PetTrayProof]::IsWindowVisible($main)} 'Open panel shows the same window')
  if(Pet-Visible){throw 'Pet unexpectedly visible at startup'}
  Run-InstalledWizard
  Open-TrayMenu; Click-Menu ('显示桌宠')
  [void](Await {!(Pet-Visible)} 'Show pet hides the newly saved pet')
  Open-TrayMenu; Click-Menu '显示桌宠'
  [void](Await {Pet-Visible} 'Show pet displays the separate overlay')
  Open-TrayMenu; Click-Menu '显示桌宠'
  [void](Await {!(Pet-Visible)} 'Show pet toggles the same overlay off')
  Open-TrayMenu; Click-Menu '退出'
  if(!$App.WaitForExit(10000) -or $App.ExitCode -ne 0){throw 'Tray Exit did not stop the installed app'}
  'Installed preview: right-clicked the Explorer icon and verified native Open panel, Show pet toggle and Exit.' >> $env:GITHUB_STEP_SUMMARY
}catch{
  Write-Host ('Installed tray test failed at: ' + $_.ScriptStackTrace)
  throw
}finally{[void][PetTrayProof]::SetCursorPos($cursor.X,$cursor.Y)}
