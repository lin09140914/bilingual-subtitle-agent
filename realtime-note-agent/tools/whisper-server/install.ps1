<#
  安裝本機 STT 伺服器（WhisperLiveKit + faster-whisper，CUDA）。
  用法（在 PowerShell）：  .\install.ps1            # 預設 CUDA 12.9 的 PyTorch
                           .\install.ps1 -CudaTag cu126   # 驅動較舊時改用較舊的 CUDA 版本
  需要：uv（https://docs.astral.sh/uv/）。Python 由 uv 管理，Windows 的 `python` 別名不影響。
  注意：WhisperLiveKit 文件列出的 Python 範圍是 3.11–3.13；這裡用 3.12。
#>
param(
  [string]$CudaTag = 'cu129',
  [string]$PythonVersion = '3.12'
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  throw '找不到 uv。請先安裝：https://docs.astral.sh/uv/getting-started/installation/'
}

Write-Host "==> 建立虛擬環境 .venv（Python $PythonVersion）"
uv venv .venv --python $PythonVersion
$py = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'

Write-Host "==> 安裝 PyTorch（$CudaTag）"
uv pip install --python $py torch torchaudio --index-url "https://download.pytorch.org/whl/$CudaTag"

Write-Host '==> 安裝 WhisperLiveKit、faster-whisper、websockets（benchmark 用）'
uv pip install --python $py whisperlivekit faster-whisper websockets

Write-Host '==> 驗證 CUDA'
& $py -c "import torch; print('torch', torch.__version__, '| cuda available:', torch.cuda.is_available(), '|', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'no GPU')"

Write-Host ''
Write-Host '完成。下一步：'
Write-Host '  1. .\.venv\Scripts\wlk.exe serve --help     （確認可用參數與模型名稱，記進 docs/decisions.md）'
Write-Host '  2. .\start.ps1                            （啟動伺服器）'
Write-Host '  3. 瀏覽器開 http://localhost:8000 用內建網頁對喇叭說話，確認 4060 上能即時出字（Phase 0-a）'
