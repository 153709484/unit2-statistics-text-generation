# get-node.ps1 — 首次运行时自动获取便携版 Node（仅在系统里找不到 node 时才会被调用）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$ver = 'v22.14.0'
$zipName = "node-$ver-win-x64.zip"
$urls = @(
  "https://registry.npmmirror.com/-/binary/node/$ver/$zipName",
  "https://nodejs.org/dist/$ver/$zipName"
)

if (-not (Test-Path $runtime)) { New-Item -ItemType Directory -Path $runtime | Out-Null }
$zip = Join-Path $env:TEMP $zipName
$dir = Join-Path $env:TEMP "node-portable-$ver"

Write-Host "未检测到 Node.js，正在下载便携版（约 30MB，仅首次需要）..." -ForegroundColor Cyan
$ok = $false
foreach ($u in $urls) {
  try {
    Write-Host "  尝试 $u"
    Invoke-WebRequest -Uri $u -OutFile $zip -UseBasicParsing -TimeoutSec 120
    $ok = $true
    break
  } catch {
    Write-Host "  失败：$($_.Exception.Message)" -ForegroundColor DarkYellow
  }
}

if (-not $ok) {
  Write-Host "`n[失败] 无法自动下载 Node.js。" -ForegroundColor Red
  Write-Host "请任选一种方式后重试：" -ForegroundColor Yellow
  Write-Host "  1) 把 node.exe 复制到本目录的 runtime\ 文件夹（最省事）"
  Write-Host "  2) 到 https://nodejs.org 下载 Windows 安装包，装完后重新双击 start.bat"
  exit 1
}

Write-Host "  解压中..."
if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $dir -Force
$exe = Get-ChildItem -Path $dir -Recurse -Filter node.exe | Select-Object -First 1
if (-not $exe) {
  Write-Host "[失败] 压缩包里没有找到 node.exe" -ForegroundColor Red
  exit 1
}
Copy-Item $exe.FullName (Join-Path $runtime 'node.exe') -Force
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "  已就绪：runtime\node.exe" -ForegroundColor Green
exit 0
