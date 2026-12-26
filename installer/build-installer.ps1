$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$SrcDir = Join-Path $PSScriptRoot "src"
$AssetsDir = Join-Path $PSScriptRoot "assets"
$DistDir = Join-Path $Root "dist"
$IcoPath = Join-Path $AssetsDir "yacrossfade.ico"
$LogoPng = Join-Path $Root "public\assets\default-logo.png"
$Csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$NodeExe = (Get-Command node -ErrorAction Stop).Source

if (-not (Test-Path $Csc)) {
  throw "Не найден компилятор C#: $Csc"
}

New-Item -ItemType Directory -Force -Path $AssetsDir | Out-Null
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Build-IcoFromPng {
  param([string]$PngPath, [string]$OutIco)
  $srcImg = [System.Drawing.Image]::FromFile($PngPath)
  try {
    $sizes = @(16, 32, 48, 64, 128, 256)
    $pngBlobs = New-Object System.Collections.Generic.List[byte[]]
    foreach ($sz in $sizes) {
      $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.Clear([System.Drawing.Color]::Transparent)
      # Preserve aspect ratio centered in square
      $ratio = [Math]::Min($sz / $srcImg.Width, $sz / $srcImg.Height)
      $drawW = [int][Math]::Round($srcImg.Width * $ratio)
      $drawH = [int][Math]::Round($srcImg.Height * $ratio)
      $x = [int](($sz - $drawW) / 2)
      $y = [int](($sz - $drawH) / 2)
      $g.DrawImage($srcImg, $x, $y, $drawW, $drawH)
      $g.Dispose()

      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $pngBlobs.Add($ms.ToArray())
      $ms.Dispose()
      $bmp.Dispose()
    }

    $fs = [System.IO.File]::Create($OutIco)
    $bw = New-Object System.IO.BinaryWriter($fs)
    # ICONDIR header
    $bw.Write([uint16]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]$sizes.Count)

    $offset = 6 + (16 * $sizes.Count)
    for ($i = 0; $i -lt $sizes.Count; $i++) {
      $sz = $sizes[$i]
      $blob = $pngBlobs[$i]
      $bw.Write([byte]($(if ($sz -eq 256) { 0 } else { $sz })))
      $bw.Write([byte]($(if ($sz -eq 256) { 0 } else { $sz })))
      $bw.Write([byte]0)
      $bw.Write([byte]0)
      $bw.Write([uint16]1)
      $bw.Write([uint16]32)
      $bw.Write([uint32]$blob.Length)
      $bw.Write([uint32]$offset)
      $offset += $blob.Length
    }
    foreach ($blob in $pngBlobs) {
      $bw.Write($blob)
    }
    $bw.Dispose()
    $fs.Dispose()
  }
  finally {
    $srcImg.Dispose()
  }
}

Write-Host "[1/5] Генерация иконки yacrossfade.ico..."
if (Test-Path $LogoPng) {
  Build-IcoFromPng -PngPath $LogoPng -OutIco $IcoPath
  Copy-Item -Force $IcoPath (Join-Path $Root "public\favicon.ico")
} else {
  throw "Не найден логотип: $LogoPng"
}

$Stage = Join-Path $env:TEMP ("yacrossfade-stage-" + [Guid]::NewGuid().ToString("N"))
$ZipPath = Join-Path $env:TEMP ("yacrossfade-payload-" + [Guid]::NewGuid().ToString("N") + ".zip")

try {
  New-Item -ItemType Directory -Force -Path $Stage | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $Stage "runtime") | Out-Null

  Write-Host "[2/5] Компиляция YaCrossfade.exe и Uninstall.exe..."
  $LauncherOut = Join-Path $Stage "YaCrossfade.exe"
  & $Csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    /win32icon:$IcoPath `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    /out:$LauncherOut (Join-Path $SrcDir "Launcher.cs")
  if ($LASTEXITCODE -ne 0) { throw "Ошибка компиляции Launcher.cs" }

  $UninstOut = Join-Path $Stage "Uninstall.exe"
  & $Csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    /win32icon:$IcoPath `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    /out:$UninstOut (Join-Path $SrcDir "Uninstaller.cs")
  if ($LASTEXITCODE -ne 0) { throw "Ошибка компиляции Uninstaller.cs" }

  Write-Host "[3/5] Копирование файлов приложения и встроенного Node.js (без data/)..."
  Copy-Item -Recurse -Force (Join-Path $Root "server") (Join-Path $Stage "server")
  Copy-Item -Recurse -Force (Join-Path $Root "public") (Join-Path $Stage "public")
  Copy-Item -Recurse -Force (Join-Path $Root "node_modules") (Join-Path $Stage "node_modules")
  Copy-Item -Force (Join-Path $Root "package.json") (Join-Path $Stage "package.json")
  if (Test-Path (Join-Path $Root "package-lock.json")) {
    Copy-Item -Force (Join-Path $Root "package-lock.json") (Join-Path $Stage "package-lock.json")
  }
  $batSrc = Join-Path $Root "Запустить YaCrossfade.bat"
  if (Test-Path $batSrc) {
    Copy-Item -Force $batSrc (Join-Path $Stage "Запустить YaCrossfade.bat")
  }
  Copy-Item -Force $NodeExe (Join-Path $Stage "runtime\node.exe")

  Write-Host "[4/5] Упаковка архива полезной нагрузки..."
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $Stage,
    $ZipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
  )

  Write-Host "[5/5] Сборка dist\YaCrossfade-Setup.exe..."
  $SetupOut = Join-Path $DistDir "YaCrossfade-Setup.exe"
  & $Csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    /win32icon:$IcoPath `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll `
    /r:Microsoft.CSharp.dll `
    /resource:$ZipPath,YaCrossfade.payload.zip `
    /out:$SetupOut (Join-Path $SrcDir "Setup.cs")
  if ($LASTEXITCODE -ne 0) { throw "Ошибка компиляции Setup.cs" }

  $item = Get-Item $SetupOut
  $hash = (Get-FileHash -Algorithm SHA256 $SetupOut).Hash
  Write-Host ""
  Write-Host ("ГОТОВО: {0}" -f $SetupOut) -ForegroundColor Green
  Write-Host ("Размер: {0:0.00} MB" -f ($item.Length / 1MB))
  Write-Host ("SHA256: {0}" -f $hash)
}
finally {
  if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage -ErrorAction SilentlyContinue }
  if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue }
}
