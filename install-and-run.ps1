param(
  [switch]$SetupOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Set-Location -LiteralPath $PSScriptRoot

$nodeVersion = '20.20.2'
$runtimeRoot = Join-Path $PSScriptRoot '.runtime'
$nodeRoot = Join-Path $runtimeRoot "node-v$nodeVersion-win-x64"
$nodeExe = Join-Path $nodeRoot 'node.exe'
$npmCmd = Join-Path $nodeRoot 'npm.cmd'
$npxCmd = Join-Path $nodeRoot 'npx.cmd'
$browserRoot = Join-Path $runtimeRoot 'ms-playwright'

function Write-Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null

  if (-not (Test-Path -LiteralPath $nodeExe)) {
    Write-Step 'First run: downloading portable Node.js (no admin rights needed)'
    $archive = Join-Path $runtimeRoot "node-v$nodeVersion-win-x64.zip"
    $url = "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    Expand-Archive -LiteralPath $archive -DestinationPath $runtimeRoot -Force
    Remove-Item -LiteralPath $archive -Force
  }

  $env:Path = "$nodeRoot;$env:Path"
  $env:PLAYWRIGHT_BROWSERS_PATH = $browserRoot

  if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\playwright\package.json'))) {
    Write-Step 'First run: installing project dependencies'
    $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
    & $npmCmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
    Remove-Item Env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD -ErrorAction SilentlyContinue
  }

  $chromiumMarker = Get-ChildItem -LiteralPath $browserRoot -Directory -Filter 'chromium-*' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $chromiumMarker) {
    Write-Step 'First run: installing Chromium for automation'
    & $npxCmd playwright install chromium
    if ($LASTEXITCODE -ne 0) { throw "Chromium installation failed with exit code $LASTEXITCODE" }
  }

  if ($SetupOnly) {
    Write-Step 'Runtime setup validation completed'
    exit 0
  }

  Write-Step 'Starting Bilibili Auto Reply'
  Write-Host 'On first use, sign in to Bilibili in the opened browser. Press Ctrl+C to stop.' -ForegroundColor Yellow
  & $nodeExe (Join-Path $PSScriptRoot 'src\index.js')
  exit $LASTEXITCODE
}
catch {
  Write-Host "`nStartup failed: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Check access to nodejs.org, npmjs.com, and Playwright download services, then retry.' -ForegroundColor Yellow
  exit 1
}
