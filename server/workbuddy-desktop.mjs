import { windowsCheckinSession, windowsOcr } from "./windows-checkin.mjs";

// This helper runs only in the signed-in user's Windows session. It never
// sends system-wide input. OCR stays in memory and only reads the app's
// sidebar and account menu. A click is an attempt, never a receipt.
const panel = String.raw`
$ErrorActionPreference='Stop'
$panel={
$ErrorActionPreference='Stop'
$expected='__ACCOUNT_HASH__'
$day='__DAY__'

$manual=__MANUAL__
$refreshOnly=__REFRESH_ONLY__
$script:submitted=$false
function Test-ActiveUser {
  $account=(Get-Content -LiteralPath "$HOME\.workbuddy\auth\workbuddy-desktop.info" -Raw -Encoding UTF8 | ConvertFrom-Json).account
  if(!$account.uid -or $account.enterpriseId -or $account.isCurrentOneIdEnterprise -or ($account.type -and $account.type -ne "personal")){return $false}
  $sha=[Security.Cryptography.SHA256]::Create()
  try {
    $uidHash=[Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($account.uid)))
    return $uidHash -ceq $expected -and [DateTime]::UtcNow.AddHours(8).ToString('yyyy-MM-dd') -eq $day
  } finally {$sha.Dispose()}
}
function Test-Publisher($exe) {
  $sig=Get-AuthenticodeSignature -LiteralPath $exe
  return $sig.Status -eq 'Valid' -and $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -eq 'Tencent Technology (Shenzhen) Company Limited'
}
function Start-WorkBuddyWindow {
  foreach($base in 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node'){
    $key="$base\Microsoft\Windows\CurrentVersion\Uninstall"
    foreach($app in (Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue)){
      if($app.GetValue('DisplayName') -notmatch '^WorkBuddy(\s|$)' -or
          $app.GetValue('Publisher') -ne 'Tencent Technology (Shenzhen) Company Limited'){continue}
      $icon=$app.GetValue('DisplayIcon') -replace ',\s*-?\d+$',''
      if(!$icon){continue}
      $exe=$icon.Trim('"')
      if($exe -notmatch '^[A-Za-z]:\\.+\\WorkBuddy\.exe$' -or
          !(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Publisher $exe)){continue}
      Start-Process -FilePath $exe -WindowStyle Hidden
      return $true
    }
  }
  return $false
}
function Get-WorkBuddyWindow {
  $current=[Diagnostics.Process]::GetCurrentProcess().SessionId
  if(!$current -or !(Test-ActiveUser)){return}
  $apps=@(Get-Process -Name WorkBuddy-app -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $current})
  if(!$apps.Count -and !$manual){return}
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WbWindow {
  public delegate bool Callback(IntPtr h,IntPtr data);
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h,ref Point p);
  public static IntPtr TargetPoint(IntPtr h,int x,int y) {
    Point p=new Point(); p.X=x; p.Y=y;
    if(!ScreenToClient(h,ref p) || p.X<0 || p.Y<0) throw new InvalidOperationException();
    return new IntPtr((p.Y<<16) | p.X);
  }
  [DllImport("user32.dll")] public static extern bool EnumWindows(Callback cb,IntPtr data);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h,out int id);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h,StringBuilder s,int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h,int flag);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,int flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,int id,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(int f,bool inherit,int access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref Input data);
  [StructLayout(LayoutKind.Sequential)] public struct Input { public uint size,time; }
  public static uint LastInput() {
    Input data=new Input(); data.size=8;
    if(!GetLastInputInfo(ref data)) throw new InvalidOperationException();
    return data.time;
  }
}
'@
  [void][WbWindow]::SetProcessDPIAware()
  $desktop=[WbWindow]::OpenInputDesktop(0,$false,0x100)
  if(!$desktop.ToInt64()){$script:locked=$true;return}
  [void][WbWindow]::CloseDesktop($desktop)
  if(!$apps.Count -and !(Start-WorkBuddyWindow)){return}
  $windows=[Collections.Generic.List[object]]::new()
  $find=[WbWindow+Callback]{
    param($handle,$unused)
    $owner=0
    [void][WbWindow]::GetWindowThreadProcessId($handle,[ref]$owner)
    if($apps.Id -contains $owner){
      $name=[Text.StringBuilder]::new(128)
      [void][WbWindow]::GetClassName($handle,$name,128)
      if($name.ToString() -eq 'Chrome_WidgetWin_1'){
        $element=[Windows.Automation.AutomationElement]::FromHandle($handle)
        if($element.Current.Name -eq 'WorkBuddy'){
          $windows.Add([PSCustomObject]@{Id=$owner;Handle=$handle;Element=$element})
        }
      }
    }
    return $true
  }
  $timer=[Diagnostics.Stopwatch]::StartNew()
  do {
    $apps=@(Get-Process -Name WorkBuddy-app -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $current})
    [void][WbWindow]::EnumWindows($find,[IntPtr]::Zero)
    if($windows.Count){break}
    Start-Sleep -Milliseconds 250
  } while($timer.ElapsedMilliseconds -lt 7500)
  if($windows.Count -ne 1){return}
  $app=Get-Process -Id $windows[0].Id
  if(!$app.Path -or !(Test-Publisher $app.Path)){return}
  $windows[0]
}


$ErrorActionPreference='Stop'
__OCR__

function Test-Target {
  $owner=0
  [void][WbWindow]::GetWindowThreadProcessId($hw,[ref]$owner)
  if($owner -ne $window.Id -or ![WbWindow]::IsWindowVisible($hw) -or [WbWindow]::IsIconic($hw)){return $false}
  $b=$window.Element.Current.BoundingRectangle
  return $b -eq $bounds -and [WbWindow]::LastInput() -eq $inputAt -and (Test-ActiveUser)
}

function Read-Panel([int]$x,[int]$y,[int]$w,[int]$h,[int]$factor=3) {
  if(!(Test-Target)){throw 'unavailable'}
  $image=[Drawing.Bitmap]::new($width,$height)
  try {
    $g=[Drawing.Graphics]::FromImage($image)
    $dc=$g.GetHdc()
    try {$ok=[WbWindow]::PrintWindow($hw,$dc,2)}
    finally {$g.ReleaseHdc($dc); $g.Dispose()}
    if(!$ok){return}
    $crop=$image.Clone([Drawing.Rectangle]::new($x,$y,$w,$h),$image.PixelFormat)
    try {
      Read-WindowLines $crop $factor | ForEach-Object {
        $_.x+=$x; $_.y+=$y
        $_
      }
    } finally {$crop.Dispose()}
  } finally {$image.Dispose()}
}

function Invoke-MenuItem($item,[bool]$claim=$false) {
  if(!(Test-Target)){throw 'changed'}
  $at=[WbWindow]::TargetPoint($hw,$bounds.X+$item.x,$bounds.Y+$item.y)
  foreach($msg in 512,513,514){
    if($msg -eq 513 -and !(Test-Target)){throw 'changed'}
    if(![WbWindow]::PostMessage($hw,$msg,[IntPtr]([int]($msg -eq 513)),$at)){throw 'unavailable'}
    if($claim -and $msg -eq 513){$script:submitted=$true}
    Start-Sleep -Milliseconds 40
  }
  Start-Sleep -Milliseconds 550
}
function Read-CheckinLog {
  $path="$HOME\.workbuddy\logs\main.log"
  if(!(Test-Path -LiteralPath $path)){return}
  $log=[IO.File]::Open($path,'Open','Read','ReadWrite,Delete')
  try {
    $size=[int][Math]::Min($log.Length,524288L)
    $null=$log.Seek(-$size,'End')
    $buffer=[byte[]]::new($size)
    $count=$log.Read($buffer,0,$size)
    [Text.Encoding]::UTF8.GetString($buffer,0,$count).Split([char]10)
  } finally {$log.Dispose()}
}

function Test-CheckinAvailable {
  try {$lines=Read-CheckinLog} catch {return $false}
  $account=(Get-Content -LiteralPath "$HOME\.workbuddy\auth\workbuddy-desktop.info" -Raw -Encoding UTF8|ConvertFrom-Json).account
  $start=$null; $available=$false; $reply=$false; $script:credit=0
  foreach($line in $lines){
    if(!$line -or !$line.Contains('[Checkin]') -or $line.Length -gt 8192){continue}
    try {
      $event=$line|ConvertFrom-Json
      if($event.scope -ne 'queue-diag' -or $event.level -ne 'info'){continue}
      $time=[DateTimeOffset]::Parse($event.timestamp).UtcDateTime
    } catch {continue}
    $data=$event.message[1]
    switch($event.message[0]){
      '[Checkin] refreshStatus start' {
        $start=$null; $available=$false; $reply=$false
        if($data.accountUid -ceq $account.uid){$start=$time}
      }
      '[Checkin] fetchCheckinStatus success' {
        $reply=$start -and $time -ge $start -and $data.today_checked_in -is [bool] -and !$data.today_checked_in
        $replyTime=$time
        $script:credit=[int]$data.today_credit
      }
      '[Checkin] refreshStatus -> active' {
        $available=$reply -and $time -ge $replyTime -and ($time-$start).TotalSeconds -lt 60 -and
          $data.today_checked_in -is [bool] -and !$data.today_checked_in -and $data.uiState -ne 'claimed'
        $reply=$false
      }
    }
  }
  if(!$start -or !$available -or $start.AddHours(8).ToString('yyyy-MM-dd') -ne $day){return $false}
  $age=([DateTime]::UtcNow-$start).TotalMinutes
  return $age -ge 0 -and $age -lt 15 -and (Test-ActiveUser)
}

# The Chinese desktop also offers the daily credit directly above the
# profile. A generic "claim now" elsewhere in the app is not a check-in.
function Get-BuddyReward($lines,[int]$credit) {
  $titles=@($lines | Where-Object {$_.text -match '^(Work)?Buddy加油站$'})
  if($titles.Count -ne 1){return}
  $title=$titles[0]
  $s=($height-$title.y)/145.0
  if($s -lt 0.75 -or $s -gt 2.6 -or $title.x -lt 35*$s -or $title.x -gt 130*$s){return}
  $card=@($lines | Where-Object {
    $_.x -lt 295*$s -and $_.y -ge $title.y-8*$s -and $_.y -lt $height-42*$s
  })
  if($card.text -match '已领取|已签到|验证|风控|明天再来'){return}
  $offer=($card | Where-Object {$_.y -gt $title.y+6*$s -and $_.y -lt $title.y+50*$s} |
    Sort-Object -Property x | ForEach-Object {$_.text}) -join ''
  if($offer -notmatch '每日可领(?:取)?([1-9]\d{0,4})积分'){return}
  if($credit -gt 0 -and [int]$Matches[1] -ne $credit){return}
  $buttons=@($card | Where-Object {
    $_.text -ceq '立即领取' -and $_.x -gt 145*$s -and $_.x -lt 285*$s -and
      $_.y -gt $title.y+43*$s -and $_.y -lt $title.y+92*$s
  })
  if($buttons.Count -eq 1){return $buttons[0]}
}

function Read-BuddyReward {
  # The small white label can lose a character at 3x on a 100% display.
  # Keep the first crop narrow enough for the Windows OCR dimension limit.
  $lines=@(Read-Panel 0 ($height-255) 420 255 4)
  $item=Get-BuddyReward $lines $script:credit
  if($item){return $item}
  $lines=@(Read-Panel 0 ($height-398) ([Math]::Min($width,760)) 398 3)
  Get-BuddyReward $lines $script:credit
}

function Get-BuddyMenuButton($lines) {
  $titles=@($lines | Where-Object {$_.text -ceq $profile.text -and $_.y -lt $height-440*$scale})
  if($titles.Count -ne 1 -or !($lines.text -match '退出登录$') -or !($lines.text -match '设置$') -or !($lines.text -match '购买积分$')){return}
  if($lines.text -match '验证|风控|已签到|已领取|明天再来'){return}
  $buttons=@($lines | Where-Object {
    $_.y -gt $titles[0].y -and $_.y -lt $height-100*$scale -and
      $_.text -match '^[^一-龥a-zA-Z0-9]*(?:今日|今天)?(?:立即签到|签到领(?:取)?\d{0,5}积分)$'
  })
  if($buttons.Count -eq 1){return $buttons[0]}
}

function Submit-BuddyReward($button,$again) {
  if(!$again -or $again.text -cne $button.text -or $again.x -ne $button.x -or $again.y -ne $button.y){return 15}
  if(!(Test-CheckinAvailable)){return 14}
  if(!(Test-Target)){return 17}
  Invoke-MenuItem $button $true
  Start-Sleep -Milliseconds 1400
  return 9
}

function Invoke-WorkBuddyCheckin {
  $window=Get-WorkBuddyWindow
  if(!$window){if($script:locked){return 12};return 11}
  $hw=$window.Handle
  $hidden=![WbWindow]::IsWindowVisible($hw)
  $minimized=[WbWindow]::IsIconic($hw)
  $inputAt=[WbWindow]::LastInput()
  if(!$manual -and (([Environment]::TickCount -band 0xffffffffL)-$inputAt) -lt 30000){return 17}
  try {
    if($hidden -or $minimized -or $refreshOnly -or !(Test-CheckinAvailable)){
      $exe=(Get-Process -Id $window.Id).Path
      $launcher=Join-Path ([IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $exe) '..\..'))) 'WorkBuddy.exe'
      if(!(Test-Path -LiteralPath $launcher) -or !(Test-Publisher $launcher)){return 11}
      Start-Process -FilePath $launcher -WindowStyle Hidden
    }
    $timer=[Diagnostics.Stopwatch]::StartNew()
    do {
      Start-Sleep -Milliseconds 350
      if([WbWindow]::LastInput() -ne $inputAt -or !(Test-ActiveUser)){return 17}
      $bounds=$window.Element.Current.BoundingRectangle
      $width=[int]$bounds.Width
      $height=[int]$bounds.Height
      $ready=$width -ge 700 -and $height -ge 500 -and $width -le 5120 -and $height -le 4096 -and (Test-Target)
      if($refreshOnly -and $ready){Start-Sleep -Milliseconds 1200; return 10}
      if($ready -and (Test-CheckinAvailable)){break}
    } while ($timer.ElapsedMilliseconds -lt 8000)
    if(!$ready){return 11}
    if($refreshOnly){return 10}
    if(!(Test-CheckinAvailable)){return 14}
    if(!$ocr){return 13}

    $timer.Restart()
    do {
      $reward=Read-BuddyReward
      if($reward){
        Start-Sleep -Milliseconds 250
        return Submit-BuddyReward $reward (Read-BuddyReward)
      }
      Start-Sleep -Milliseconds 350
    } while($timer.ElapsedMilliseconds -lt 2400)

    # Older WorkBuddy versions keep their daily action inside the profile menu.
    $brand=@(Read-Panel 0 0 240 170 | Where-Object {$_.text -eq 'WorkBuddy' -and $_.x -lt 145})
    if($brand.Count -ne 1){return 15}
    $scale=$brand[0].x/63.0
    if($scale -lt 0.85 -or $scale -gt 2.1 -or [Math]::Abs($brand[0].y-56*$scale) -gt 8*$scale){return 15}
    $left=[Math]::Min($width,[int](365*$scale))
    $top=[Math]::Max(0,[int]($height-710*$scale))
    $chips=@(Read-Panel 0 ($height-[int](60*$scale)) $left ([int](60*$scale)) | Where-Object {
        $_.x -gt 54*$scale -and $_.x -lt 150*$scale -and [Math]::Abs($_.y-($height-28*$scale)) -lt 5*$scale -and $_.text.Length -ge 2
    })
    if($chips.Count -ne 1){return 15}
    $profile=$chips[0]
    Invoke-MenuItem $profile
    $timer.Restart()
    do {
      $lines=@(Read-Panel 0 $top $left ($height-$top))
      $button=Get-BuddyMenuButton $lines
      if($button){
        $again=Get-BuddyMenuButton @(Read-Panel 0 $top $left ($height-$top))
        return Submit-BuddyReward $button $again
      }
      Start-Sleep -Milliseconds 300
    } while($timer.ElapsedMilliseconds -lt 4500)
    return 15
  } finally {
    if([WbWindow]::LastInput() -eq $inputAt){
      if($profile -and !$script:submitted -and ($lines.text -match '退出登录$') -and (Test-Target)){Invoke-MenuItem $profile}
      if($hidden){[void][WbWindow]::ShowWindowAsync($hw,0)}
      elseif($minimized){[void][WbWindow]::ShowWindowAsync($hw,6)}
    }
  }
}
try {Invoke-WorkBuddyCheckin} catch {if($script:submitted){9}else{17}}
}
__SESSION__
`;

export function workBuddyPanel(hash, day, manual, refreshOnly) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(hash) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error("Missing WorkBuddy account or check-in day.");
  }
  return panel
    .replace("__OCR__", () => windowsOcr)
    .replace("__SESSION__", () => windowsCheckinSession("WorkBuddy"))
    .replace("__ACCOUNT_HASH__", hash)
    .replace("__DAY__", day)
    .replace("__MANUAL__", manual ? "$true" : "$false")
    .replace("__REFRESH_ONLY__", refreshOnly ? "$true" : "$false");
}
