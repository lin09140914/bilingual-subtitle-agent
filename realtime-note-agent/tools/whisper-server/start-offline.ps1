<#
  啟動「離線辨識」服務（給擴充功能的「先錄後處理」模式）。與即時模式的 start.ps1 是不同的服務、不同的埠，可以同時開著。
  用法：  .\start-offline.ps1
          .\start-offline.ps1 -Model small            # 顯存較少時
  第一次用 large-v3 會從快取載入（若沒有快取會下載約 3GB）；模型在第一次請求時才載入，閒置 5 分鐘後釋放顯存。
#>
param(
  [string]$Model = 'large-v3',
  [string]$Compute = 'int8_float16',
  [string]$ListenHost = 'localhost',
  [int]$Port = 8002
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$py = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { throw '找不到 .venv，請先執行 .\install.ps1' }
Write-Host "啟動離線辨識服務：model=$Model compute=$Compute http://${ListenHost}:$Port"
& $py -X utf8 offline_server.py --model $Model --compute $Compute --host $ListenHost --port $Port
