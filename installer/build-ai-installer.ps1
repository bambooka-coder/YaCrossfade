$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$SrcDir = Join-Path $PSScriptRoot "src"
$AssetsDir = Join-Path $PSScriptRoot "assets"
$DistDir = Join-Path $Root "dist"
$IcoPath = Join-Path $AssetsDir "yacrossfade.ico"
$Csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$PyEmbedZip = Join-Path $AssetsDir "python-3.14.4-embed-amd64.zip"
$PyEmbedUrl = "https://www.python.org/ftp/python/3.14.4/python-3.14.4-embed-amd64.zip"
$VenvSitePkg = Join-Path $Root ".venv-ai\Lib\site-packages"
$ModelSrc = Join-Path $Root "ai\models\UVR-MDX-NET-Inst_HQ_3.onnx"
$ScriptSrc = Join-Path $Root "ai\separate_vocals.py"

if (-not (Test-Path $Csc)) { throw "Не найден компилятор C#: $Csc" }
if (-not (Test-Path $IcoPath)) { throw "Не найдена иконка: $IcoPath" }
if (-not (Test-Path $VenvSitePkg)) { throw "Не найден .venv-ai: $VenvSitePkg" }
if (-not (Test-Path $ModelSrc)) { throw "Не найдена модель ONNX: $ModelSrc" }
if (-not (Test-Path $ScriptSrc)) { throw "Не найден скрипт: $ScriptSrc" }

New-Item -ItemType Directory -Force -Path $AssetsDir | Out-Null
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem

Write-Host "[1/5] Проверка портативного Python 3.14 embeddable..."
if (-not (Test-Path $PyEmbedZip) -or (Get-Item $PyEmbedZip).Length -lt 8000000) {
  Write-Host "Скачиваю $PyEmbedUrl ..."
  curl.exe -L --fail --progress-bar -o $PyEmbedZip $PyEmbedUrl
  if ($LASTEXITCODE -ne 0) { throw "Не удалось скачать Python 3.14 embeddable" }
}

$Stage = Join-Path $env:TEMP ("yacrossfade-ai-stage-" + [Guid]::NewGuid().ToString("N"))
$ZipPath = Join-Path $env:TEMP ("yacrossfade-ai-payload-" + [Guid]::NewGuid().ToString("N") + ".zip")

try {
  $AiRoot = Join-Path $Stage "ai"
  $RtDir = Join-Path $AiRoot "runtime"
  $RtSitePkg = Join-Path $RtDir "Lib\site-packages"
  $ModelsDir = Join-Path $AiRoot "models"
  New-Item -ItemType Directory -Force -Path $RtSitePkg, $ModelsDir | Out-Null

  Write-Host "[2/5] Подготовка портативного окружения ai\runtime и модели MDX-Net..."
  [System.IO.Compression.ZipFile]::ExtractToDirectory($PyEmbedZip, $RtDir)

  # Enable Lib\site-packages in embedded Python
  $pthPath = Join-Path $RtDir "python314._pth"
  @(
    "python314.zip",
    ".",
    "Lib\site-packages",
    "import site"
  ) | Set-Content -Path $pthPath -Encoding ASCII

  # Copy all runtime packages except pip / caches / dist-info
  Get-ChildItem -Path $VenvSitePkg | ForEach-Object {
    $n = $_.Name
    if ($n -like "pip*" -or $n -eq "__pycache__" -or $n -like "*.dist-info") {
      return
    }
    Copy-Item -Recurse -Force $_.FullName (Join-Path $RtSitePkg $n)
  }

  # Strip nested __pycache__ folders to keep installer lean
  Get-ChildItem -Path $RtSitePkg -Directory -Recurse -Filter "__pycache__" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  Copy-Item -Force $ScriptSrc (Join-Path $AiRoot "separate_vocals.py")
  Copy-Item -Force $ModelSrc (Join-Path $ModelsDir "UVR-MDX-NET-Inst_HQ_3.onnx")

  Write-Host "[3/5] Самопроверка портативного Python + ONNX + FFmpeg..."
  $PortablePy = Join-Path $RtDir "python.exe"
  $PortableModel = Join-Path $ModelsDir "UVR-MDX-NET-Inst_HQ_3.onnx"
  & $PortablePy -c "import onnxruntime as ort, soundfile, imageio_ffmpeg, numpy; s=ort.InferenceSession(r'$PortableModel', providers=['CPUExecutionProvider']); print('PORTABLE_AI_OK', len(s.get_inputs()), imageio_ffmpeg.get_ffmpeg_exe())"
  if ($LASTEXITCODE -ne 0) { throw "Самопроверка портативного ИИ-модуля не прошла!" }

  Write-Host "[4/5] Упаковка архива ИИ-модуля..."
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $Stage,
    $ZipPath,
    [System.IO.Compression.CompressionLevel]::Fastest,
    $false
  )
  $zipMb = (Get-Item $ZipPath).Length / 1MB
  Write-Host ("Размер payload zip: {0:0.00} MB" -f $zipMb)

  Write-Host "[5/5] Сборка dist\YaCrossfade-AI-Karaoke-Setup.exe..."
  $SetupOut = Join-Path $DistDir "YaCrossfade-AI-Karaoke-Setup.exe"
  & $Csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    /win32icon:$IcoPath `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll `
    /r:Microsoft.CSharp.dll `
    /resource:$ZipPath,YaCrossfadeAI.payload.zip `
    /out:$SetupOut (Join-Path $SrcDir "SetupAI.cs")
  if ($LASTEXITCODE -ne 0) { throw "Ошибка компиляции SetupAI.cs" }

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
