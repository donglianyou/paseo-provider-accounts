// This helper runs only in the signed-in user's Windows session. It never
// sends system-wide input. OCR stays in memory and only reads the app's
// sidebar and account menu. A click is an attempt, never a receipt.
const panel = String.raw`
$ErrorActionPreference='Stop'
$expected='__ACCOUNT_HASH__'
$day='__DAY__'

$manual=__MANUAL__
$refreshOnly=__REFRESH_ONLY__
$submitted=$false
function Test-ActiveUser {
  $account=(Get-Content -LiteralPath "$HOME\.workbuddy\auth\workbuddy-desktop.info" -Raw -Encoding UTF8 | ConvertFrom-Json).account
  if(!$account.uid -or $account.enterpriseId -or $account.isCurrentOneIdEnterprise){return $false}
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
function Get-WorkBuddyWindow {
  $current=[Diagnostics.Process]::GetCurrentProcess().SessionId
  if(!$current -or !(Test-ActiveUser)){return}
  $apps=@(Get-Process -Name WorkBuddy-app -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $current})
  if(!$apps.Count){return}
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WbWindow {
  public delegate bool Callback(IntPtr h,IntPtr data);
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
  if(!$desktop.ToInt64()){return}
  [void][WbWindow]::CloseDesktop($desktop)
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
  [void][WbWindow]::EnumWindows($find,[IntPtr]::Zero)
  if($windows.Count -ne 1){return}
  $app=Get-Process -Id $windows[0].Id
  if(!$app.Path -or !(Test-Publisher $app.Path)){return}
  $windows[0]
}


$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null=[Windows.Globalization.Language, Windows.Globalization,ContentType=WindowsRuntime]
$ocr=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans-CN'))
$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {$_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Length -eq 1 -and $_.GetGenericArguments().Length -eq 1})[0]
function Wait-WbOperation($op,[Type]$type) {
  $task=$asTask.MakeGenericMethod($type).Invoke($null,@($op))
  $task.GetAwaiter().GetResult()
}
function Read-WbLines($image) {
  $stream=[IO.MemoryStream]::new()
  $large=[Drawing.Bitmap]::new($image,$image.Width*2,$image.Height*2)
  try {
    $large.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    $stream.Position=0
    $random=[IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($stream)
    $decoder=Wait-WbOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($random)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $software=Wait-WbOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result=Wait-WbOperation ($ocr.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult])
    foreach($line in $result.Lines){
      $words=@($line.Words); $first=$words[0].BoundingRect
      $last=$words[-1].BoundingRect
      [PSCustomObject]@{
        text=$line.Text -replace '\s',''
        x=[int](($first.X+$last.X+$last.Width)/4)
        y=[int](($first.Y+$first.Height/2)/2)
      }
    }
  }finally{
    if($software){$software.Dispose()}
    if($random){$random.Dispose()}
    $stream.Dispose()
    $large.Dispose()
  }
}

function Test-Target {
  $owner=0
  [void][WbWindow]::GetWindowThreadProcessId($hw,[ref]$owner)
  if($owner -ne $window.Id -or ![WbWindow]::IsWindowVisible($hw) -or [WbWindow]::IsIconic($hw)){return $false}
  $b=$window.Element.Current.BoundingRectangle
  return $b.Width -eq $width -and $b.Height -eq $height -and [WbWindow]::LastInput() -eq $inputAt -and (Test-ActiveUser)
}

function Read-Panel([int]$x,[int]$y,[int]$w,[int]$h) {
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
      Read-WbLines $crop | ForEach-Object {
        $_.x+=$x; $_.y+=$y
        $_
      }
    } finally {$crop.Dispose()}
  } finally {$image.Dispose()}
}

function Invoke-MenuItem($item) {
  if(!(Test-Target)){throw 'changed'}
  $at=[IntPtr](($item.y -shl 16) -bor $item.x)
  foreach($msg in 512,513,514){
    if(![WbWindow]::PostMessage($hw,$msg,[IntPtr]([int]($msg -eq 513)),$at)){throw 'unavailable'}
    Start-Sleep -Milliseconds 40
  }
  Start-Sleep -Milliseconds 550
}
function Test-CheckinAvailable {
  $lines=Get-Content -LiteralPath "$HOME\.workbuddy\logs\main.log" -Tail 350 -Encoding UTF8
  $account=(Get-Content -LiteralPath "$HOME\.workbuddy\auth\workbuddy-desktop.info" -Raw -Encoding UTF8|ConvertFrom-Json).account
  $start=$null; $available=$false; $reply=$false
  foreach($line in $lines){
    if(!$line.Contains('[Checkin]') -or $line.Length -gt 8192){continue}
    try {$event=$line|ConvertFrom-Json} catch {continue}
    if($event.scope -ne 'queue-diag' -or $event.level -ne 'info'){continue}
    $data=$event.message[1]
    switch($event.message[0]){
      '[Checkin] refreshStatus start' {
        $start=$null; $available=$false; $reply=$false
        if($data.accountUid -ceq $account.uid){$start=[DateTimeOffset]::Parse($event.timestamp).UtcDateTime}
      }
      '[Checkin] fetchCheckinStatus success' {
        $reply=$data.today_checked_in -is [bool] -and !$data.today_checked_in
      }
      '[Checkin] refreshStatus -> active' {
        $available=$reply -and $data.today_checked_in -is [bool] -and !$data.today_checked_in -and $data.uiState -ne 'claimed'
      }
    }
  }
  if(!$start -or !$available -or $start.AddHours(8).ToString('yyyy-MM-dd') -ne $day){return $false}
  $age=([DateTime]::UtcNow-$start).TotalMinutes
  return $age -ge 0 -and $age -lt 15 -and (Test-ActiveUser)
}


function Invoke-WorkBuddyCheckin {
  $window=Get-WorkBuddyWindow
  if(!$window){return 'unavailable'}
  $hw=$window.Handle
  $hidden=![WbWindow]::IsWindowVisible($hw)
  $minimized=[WbWindow]::IsIconic($hw)
  $inputAt=[WbWindow]::LastInput()
  if(!$manual -and (([Environment]::TickCount -band 0xffffffffL)-$inputAt) -lt 30000){return 'unavailable'}
  try {
    if($hidden -or $minimized -or $refreshOnly -or !(Test-CheckinAvailable)){
      $exe=(Get-Process -Id $window.Id).Path
      $launcher=Join-Path ([IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $exe) '..\..'))) 'WorkBuddy.exe'
      if(!(Test-Path -LiteralPath $launcher) -or !(Test-Publisher $launcher)){return 'unavailable'}
      Start-Process -FilePath $launcher -WindowStyle Hidden
      Start-Sleep -Milliseconds 2100
    }
    if($refreshOnly){return 'refresh'}
    $bounds=$window.Element.Current.BoundingRectangle
    $width=[int]$bounds.Width
    $height=[int]$bounds.Height
    if($width -lt 800 -or $height -lt 650 -or $width -gt 5120 -or $height -gt 4096 -or !(Test-Target)){return 'unavailable'}
    if(!(Test-CheckinAvailable)){return 'refresh'}
    $brand=@(Read-Panel 0 0 240 170 | Where-Object {$_.text -eq 'WorkBuddy' -and $_.x -lt 145})
    if($brand.Count -ne 1){return 'unavailable'}
    $scale=$brand[0].x/63.0
    if($scale -lt 0.85 -or $scale -gt 2.1 -or [Math]::Abs($brand[0].y-56*$scale) -gt 8*$scale){return 'unavailable'}
    $left=[int](365*$scale)
    $top=[Math]::Max(0,[int]($height-710*$scale))
    $chips=@(Read-Panel 0 ($height-[int](60*$scale)) $left ([int](60*$scale)) | Where-Object {
        $_.x -gt 54*$scale -and $_.x -lt 150*$scale -and [Math]::Abs($_.y-($height-28*$scale)) -lt 5*$scale -and $_.text.Length -ge 2
    })
    if($chips.Count -ne 1){return 'unavailable'}
    $profile=$chips[0]
    Invoke-MenuItem $profile
    $lines=@(Read-Panel 0 $top $left ($height-$top))
    $titles=@($lines | Where-Object {$_.text -ceq $profile.text -and $_.y -lt $height-440*$scale})
    if($titles.Count -ne 1 -or !($lines.text -match '退出登录$') -or !($lines.text -match '设置$') -or !($lines.text -match '购买积分$')){return 'unavailable'}
    try {
      $buttons=@($lines | Where-Object {$_.y -gt $titles[0].y -and $_.y -lt $height-100*$scale -and $_.text -match '^[^一-龥a-zA-Z0-9]*(?:今日|今天)?(?:立即签到|签到领(?:取)?\d{0,5}积分)$'})
      if($buttons.Count -ne 1 -or ($lines.text -match '验证|风控|已签到|已领取|明天再来') -or !(Test-CheckinAvailable)){return 'unavailable'}
      $again=@(Read-Panel 0 $top $left ($height-$top) | Where-Object {
          $_.text -ceq $buttons[0].text -and $_.x -eq $buttons[0].x -and $_.y -eq $buttons[0].y
      })
      if($again.Count -ne 1 -or !(Test-CheckinAvailable)){return 'unavailable'}
      $script:submitted=$true
      Invoke-MenuItem $buttons[0]
      Start-Sleep -Milliseconds 1400
      return 'submitted'
    } finally {
      if(!$script:submitted -and (Test-Target)){Invoke-MenuItem $profile}
    }
  } finally {
    if([WbWindow]::LastInput() -eq $inputAt){
      if($hidden){[void][WbWindow]::ShowWindowAsync($hw,0)}
      elseif($minimized){[void][WbWindow]::ShowWindowAsync($hw,6)}
    }
  }
}
try {Invoke-WorkBuddyCheckin} catch {if($submitted){'submitted'}else{'unavailable'}}
`;

export function workBuddyPanel(hash, day, manual, refreshOnly) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(hash) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error("Missing WorkBuddy account or check-in day.");
  }
  return panel
    .replace("__ACCOUNT_HASH__", hash)
    .replace("__DAY__", day)
    .replace("__MANUAL__", manual ? "$true" : "$false")
    .replace("__REFRESH_ONLY__", refreshOnly ? "$true" : "$false");
}
