
function Wait-AppControl([string[]]$Names,[string]$Id=''){
  return Await {
    $panel=[Windows.Automation.AutomationElement]::FromHandle($main)
    foreach($name in $Names){
      foreach($prop in @([Windows.Automation.AutomationElement]::NameProperty,[Windows.Automation.AutomationElement]::AutomationIdProperty)){
        $value=if($prop -eq [Windows.Automation.AutomationElement]::NameProperty){$name}else{$Id}
        if(!$value){continue}
        $query=[Windows.Automation.PropertyCondition]::new($prop,$value)
        foreach($item in $panel.FindAll([Windows.Automation.TreeScope]::Descendants,$query)){
          try{
            if($item.Current.ControlType -eq [Windows.Automation.ControlType]::Group -and $prop -eq [Windows.Automation.AutomationElement]::AutomationIdProperty){
              $nested=$item.FindFirst([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button))
              if($nested){$item=$nested}
            }
            if(!$item.Current.IsEnabled){continue}
            if($item.Current.IsOffscreen){
              $pattern=$null
              if($item.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$pattern)){
                $pattern.ScrollIntoView()
              }
            }
            if($item.Current.IsOffscreen -or $item.Current.BoundingRectangle.IsEmpty){continue}
            if($item.Current.ControlType -notin @([Windows.Automation.ControlType]::Text,[Windows.Automation.ControlType]::Group)){
              return $item
            }
          }catch [Windows.Automation.ElementNotAvailableException]{}
        }
      }
    }
  } "installed app control: $($Names -join '/')"
}
function Click-App([string[]]$Names,[string]$Id=''){Click-Control (Wait-AppControl $Names $Id)}
function Set-ControlValue($Element,[string]$Text){
  $pattern=$null
  if(!$Element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)){
    throw "Accessible input is missing: $($Element.Current.Name)"
  }
  $Element.SetFocus(); $pattern.SetValue($Text)
}
function Open-ReferencePicker([string]$Label,[string]$Id){
  $inputControl=Wait-AppControl @($Label) $Id
  if([PetTrayProof]::GetForegroundWindow() -ne $main){throw 'Reference picker main window is not foreground'}
  # Chromium exposes both the file input and its internal Choose File button.
  # Activate the native accessible control rather than guessing which pixels
  # inside the composite field are the button.
  $button=$inputControl.FindFirst([Windows.Automation.TreeScope]::Descendants,
    [Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button))
  $target=if($button -and $button.Current.IsEnabled){$button}else{$inputControl}
  $invoke=$null
  if($target.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)){
    $invoke.Invoke()
    return
  }
  $target.SetFocus()
  [void](Await {
    if([PetTrayProof]::GetForegroundWindow() -ne $main){return}
    $focus=[Windows.Automation.AutomationElement]::FocusedElement
    for($i=0;$focus -and $i -lt 8;$i++){
      if([Windows.Automation.Automation]::Compare($target,$focus) -or
          [Windows.Automation.Automation]::Compare($inputControl,$focus)){return $true}
      $focus=[Windows.Automation.TreeWalker]::RawViewWalker.GetParent($focus)
    }
  } "focused owned reference picker: $Id")
  if([PetTrayProof]::GetForegroundWindow() -ne $main){throw 'Reference picker lost foreground before input'}
  [Windows.Forms.SendKeys]::SendWait(' ')
}
function Pick-Reference([string]$Label,[string]$Id,[string]$File){
  Open-ReferencePicker $Label $Id
  $dialog=Await {
    $dialogH=[PetTrayProof]::GetForegroundWindow()
    if(!$dialogH -or $dialogH -eq $main){return}
    $name=[Text.StringBuilder]::new(72)
    [void][PetTrayProof]::GetClassNameW($dialogH,$name,$name.Capacity)
    if($name.ToString() -ne '#32770'){return}
    [uint32]$owner=0;[void][PetTrayProof]::GetWindowThreadProcessId($dialogH,[ref]$owner)
    for($i=0;$owner -and $i -lt 12;$i++){
      if($owner -eq $App.Id){return $dialogH}
      $r=Get-CimInstance Win32_Process -Filter ('ProcessId='+$owner)
      if(!$r -or !$r.ParentProcessId -or $owner -eq $r.ParentProcessId){return}
      $owner=$r.ParentProcessId
    }
  } 'owned Windows Open dialog'

  $edit=Await {
    if([PetTrayProof]::GetForegroundWindow() -ne $dialog){return}
    $row=[Windows.Automation.AutomationElement]::FromHandle($dialog)
    $editType=[Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
    $found=@(foreach($candidate in $row.FindAll([Windows.Automation.TreeScope]::Descendants,$editType)){
      try {
        $current=$candidate.Current
        $value=$null
        if(!$current.IsEnabled -or $current.IsOffscreen -or
          !$candidate.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value) -or
          $value.Current.IsReadOnly){continue}
        $owner=$candidate
        for($i=0;$owner -and $i -lt 4;$i++){
          if([Windows.Automation.Automation]::Compare($row,$owner)){break}
          $info=$owner.Current
          $label=$info.LabeledBy
          if($info.AutomationId -in @('1001','1148') -or
            $info.Name -match '^\s*(File name|文件名)\s*[:：]?\s*$' -or
            ($label -and $label.Current.Name -match '^\s*(File name|文件名)\s*[:：]?\s*$')){
            $candidate
            break
          }
          $owner=[Windows.Automation.TreeWalker]::RawViewWalker.GetParent($owner)
        }
      } catch [Windows.Automation.ElementNotAvailableException] {}
    })
    if($found.Count -eq 1){return $found[0]}
  } 'unique writable filename edit in owned Windows Open dialog'
  Set-ControlValue $edit $File
  $value=$null
  if(!$edit.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value) -or
      $value.Current.Value -cne $File){throw 'File chooser did not accept the exact synthetic fixture path'}
  $confirm=Await {
    if([PetTrayProof]::GetForegroundWindow() -ne $dialog){return}
    $row=[Windows.Automation.AutomationElement]::FromHandle($dialog)
    $condition=[Windows.Automation.AndCondition]::new(
      [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'1'),
      [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button))
    $button=$row.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)
    if($button -and $button.Current.IsEnabled -and !$button.Current.IsOffscreen){return $button}
  } 'enabled Open button in owned file dialog'
  $invoke=$null
  if($confirm.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)){
    $invoke.Invoke()
  }else{
    Click-Control $confirm
  }
  [void](Await {[PetTrayProof]::GetForegroundWindow() -eq $main} 'selected fixture closes Windows Open dialog')
}
# Chromium may expose a web component's shadow input separately from the
# host label/ID. The active profile step has exactly one visible URL Edit
# and one visible password Edit before advanced options are opened.
function Wait-ProfileEdit([bool]$Password){
  $editType=[Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
  return Await {
    $panel=[Windows.Automation.AutomationElement]::FromHandle($main)
    $found=@(foreach($inputBox in $panel.FindAll([Windows.Automation.TreeScope]::Descendants,$editType)){
      try {
        $p=$inputBox.Current
        if($p.IsEnabled -and !$p.IsOffscreen -and !$p.BoundingRectangle.IsEmpty -and $p.IsPassword -eq $Password){
          $inputBox
        }
      } catch [Windows.Automation.ElementNotAvailableException] {}
    })
    if($found.Count -eq 1){return $found[0]}
  } "unique visible installed gateway edit (password=$Password)"
}

function Confirm-ImageConsent {
  $control=Await {
    if([PetTrayProof]::GetForegroundWindow() -ne $main){return}
    $tree=[Windows.Automation.AutomationElement]::FromHandle($main)
    $condition=[Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::CheckBox)
    $eligible=@(foreach($candidate in $tree.FindAll([Windows.Automation.TreeScope]::Descendants,$condition)){
      try {
        $current=$candidate.Current
        if($current.IsEnabled -and ($current.AutomationId -eq 'profile-consent' -or
          $current.Name -match '^\s*了解生成会上传所选图片[，,]\s*且可能计费\s*$')){
          $candidate
        }
      } catch [Windows.Automation.ElementNotAvailableException] {}
    })
    if($eligible.Count -eq 1){return $eligible[0]}
  } 'unique installed image upload and cost consent checkbox'
  $pattern=$null
  if(!$control.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)){
    throw 'Installed consent checkbox did not expose a native toggle'
  }
  if($pattern.Current.ToggleState -ne [Windows.Automation.ToggleState]::Off){
    throw 'Installed upload consent must start unchecked'
  }
  $control.SetFocus()
  $pattern.Toggle()
  [void](Await {$pattern.Current.ToggleState -eq [Windows.Automation.ToggleState]::On} 'explicit installed upload consent')
}

function Run-InstalledWizard {
  $cfg = Get-Content -Raw -LiteralPath (Join-Path $FixtureDirectory 'fixture-port.txt')
  [int]$port=0
  if(![int]::TryParse($cfg,[ref]$port) -or $port -lt 1024 -or $port -gt 65535){throw 'Fixture listener not validated'}
  $listeners=@(Get-NetTCPConnection -State Listen -LocalPort $port)
  if($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].OwningProcess -ne $FixtureProcessId){
    throw 'Fixture does not belong to the owned loopback server.'
  }
  $gateway="http://127.0.0.1:$port"
  Click-App @('创建主宠') 'open-wizard'
  Click-App @('01 配置网关')
  Set-ControlValue (Wait-ProfileEdit $false) "$gateway/v1"
  Set-ControlValue (Wait-ProfileEdit $true) 'CiOnlySyntheticValue'
  Click-App @('获取模型') 'profile-model-refresh'
  $combo = Wait-AppControl @('图像编辑模型') 'profile-model-choice'
  Click-Control $combo
  $model = Wait-AppControl @('Nano Banana 3')
  # A native WebView2 select popup can report the parent HWND at the
  # option's coordinates. Select exactly the owned option via its UIA
  # pattern; the application and loopback gateway still verify the result.
  $selection=$null
  if($model.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)){
    ([Windows.Automation.SelectionItemPattern]$selection).Select()
  }else{
    Click-Control $model
  }
  $expand=$null
  if($combo.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand) -and
      $expand.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Expanded){
    $expand.Collapse()
  }
  Confirm-ImageConsent
  Click-App @('应用到本次会话') 'profile-apply'
  $initial=Invoke-RestMethod "$gateway/fixture-proof"
  if($initial.catalogRequests -ne 1 -or $initial.requestIndex -ne 0){throw 'Installed model selection was not a single read-only catalog request'}
  Click-App @('02 参考图片')
  Pick-Reference '三视图拼图' 'ref-threeView' (Join-Path $FixtureDirectory 'fixture-three.png')
  Pick-Reference '独立正视图' 'ref-front' (Join-Path $FixtureDirectory 'fixture-front.png')
  Click-App @('03 母版与动作')
  Click-App @('生成母版') 'master-generate'
  Click-App @('确认母版') 'master-accept'
  foreach($asset in @('待机','走路','摸头','拖起')){
    Click-App @("$asset：生成动作")
    Click-App @("$asset：确认")
  }
  $proof=Invoke-RestMethod "$gateway/fixture-proof"
  if($proof.catalogRequests -ne 1 -or $proof.requestIndex -ne 5 -or $proof.problems -ne 0 -or !$proof.servedWalk){
    throw 'Installed wizard did not use both synthetic references and one confirmed master for its four motions'
  }
  Write-Host 'Installed wizard: confirmed both native file selections and five valid fixture responses.'
  Click-App @('04 装载桌宠')
  Click-App @('保存并装载') 'wizard-publish'
  try {
    [void](Await {Pet-Visible} 'installed save draws desktop pet')
  } catch {
    # Report only fixed proof flags from the owned panel, never UI text or
    # credentials. The normal visible overlay assertion is still mandatory.
    $panel=[Windows.Automation.AutomationElement]::FromHandle($main)
    $sceneName='AI 桌宠 · 已保存宠物'
    $warningName='已保存；暂无法在桌面显示，可从托盘重试。'
    $scene=$panel.FindFirst([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$sceneName))
    $warning=$panel.FindFirst([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$warningName))
    $saveStatus=$panel.FindFirst([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'wizard-save-status'))
    $saveStatusVisible=$null -ne $saveStatus -and !$saveStatus.Current.IsOffscreen
    Write-Host "Installed save proof: saved scene=$($null -ne $scene), overlay warning=$($null -ne $warning), visible save status=$saveStatusVisible."
    throw
  }
  Click-App @('设置')
  Click-App @('开启') 'follow'
  $hit=Join-Path $PSScriptRoot 'test-windows-follow-hit.ps1'
  & powershell.exe -NoLogo -NoProfile -NonInteractive -STA -File $hit -PetProcessId $App.Id -Expected active
  if($LASTEXITCODE -ne 0){throw 'Installed moving pet intercepted an underlying click or absence was not proved'}
  Click-App @('关闭') 'follow'
  'Installed WebView: clicked through real gateway controls, two native file pickers, master and four motions, save, and native follow click canary.' >> $env:GITHUB_STEP_SUMMARY
}
