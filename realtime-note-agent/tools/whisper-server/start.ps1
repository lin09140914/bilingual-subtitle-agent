<#
  啟動本機 STT 伺服器（WhisperLiveKit，faster-whisper 後端 + LocalAgreement 串流策略）。
  擴充功能固定以 s16le 16kHz PCM 送音訊，所以必須帶 --pcm-input。
  用法：  .\start.ps1
          .\start.ps1 -Model medium -Language ja
          .\start.ps1 -ExtraArgs '--no-vac'        # 其他參數請看 `.\.venv\Scripts\wlk.exe serve --help`

  注意：要用 `wlk serve`（帶完整參數）。`wlk run` 只接受一個位置參數（模型名稱），不接受 --model 等旗標。
  （首次啟動會下載模型，需要一些時間；之後會快取。）
#>
param(
  [string]$Model = 'small',
  [string]$Language = 'auto',
  [string]$ListenHost = 'localhost',
  [int]$Port = 8000,
  [string]$Backend = 'faster-whisper',
  [string]$BackendPolicy = 'localagreement',
  [string[]]$ExtraArgs = @()
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$wlk = Join-Path $PSScriptRoot '.venv\Scripts\wlk.exe'
if (-not (Test-Path $wlk)) { throw '找不到 .venv，請先執行 .\install.ps1' }

Write-Host "啟動 whisper-server：model=$Model language=$Language backend=$Backend/$BackendPolicy ws://${ListenHost}:$Port/asr（--pcm-input）"
& $wlk serve --model $Model --lan $Language --host $ListenHost --port $Port --backend $Backend --backend-policy $BackendPolicy --pcm-input @ExtraArgs
