// The panels use only windows owned by the signed-in user. Keep local OCR
// and interactive session selection identical across the two applications.
export const windowsOcr = String.raw`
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
function Read-WindowLines($image,[int]$factor=3) {
  $limit=[Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  $factor=[Math]::Min($factor,[int][Math]::Floor($limit/[Math]::Max($image.Width,$image.Height)))
  if($factor -lt 1){return}
  $stream=[IO.MemoryStream]::new()
  $large=[Drawing.Bitmap]::new($image,$image.Width*$factor,$image.Height*$factor)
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
        x=[int](($first.X+$last.X+$last.Width)/(2*$factor))
        y=[int](($first.Y+$first.Height/2)/$factor)
      }
    }
  }finally{
    if($software){$software.Dispose()}
    if($random){$random.Dispose()}
    $stream.Dispose()
    $large.Dispose()
  }
}
`;

const session = String.raw`
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0) {
  & $panel
  return
}

# Background Paseo service. Only run in a single existing desktop of this user.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$desktops = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object {
  $_.SessionId -gt 0 -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid -eq $identity.User.Value
} | Select-Object -ExpandProperty SessionId -Unique)
if ($desktops.Count -ne 1) { return 12 }
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $service.GetFolder('\')
$definition = $service.NewTask(0)
$definition.Principal.RunLevel = 0
$definition.Settings.DisallowStartIfOnBatteries = $false
$definition.Settings.StopIfGoingOnBatteries = $false
$definition.Settings.ExecutionTimeLimit = 'PT40S'
$action = $definition.Actions.Create(0)
$action.Path = Join-Path $PSHOME 'powershell.exe'
$command = 'try { exit (& {' + $panel.ToString() + '}) } catch { exit 16 }'
# The OCR helpers exceed the Windows command-line limit if encoded as UTF-16 base64.
$action.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command.Replace('"','\"') + '"'
$name = 'Paseo-__APPLICATION__-' + [Guid]::NewGuid().ToString('N')
try {
  $task = $folder.RegisterTaskDefinition($name,$definition,2,$identity.Name,$null,3)
} catch { return 12 }
try {
  $instance = $task.RunEx($null,4,[int]$desktops[0],$identity.Name)
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 200
    $status = $folder.GetTask($name)
    if ($status.State -notin 2,4 -and $status.LastTaskResult -ne 0x41303) {
      return $status.LastTaskResult
    }
  } while ($timer.ElapsedMilliseconds -lt 34000)
  return 16
} finally {
  $folder.DeleteTask($name,0)
}
`;

export function windowsCheckinSession(app) {
  if (app !== "MiniMax" && app !== "WorkBuddy") throw new Error("Invalid check-in app.");
  return session.replace("__APPLICATION__", app);
}
