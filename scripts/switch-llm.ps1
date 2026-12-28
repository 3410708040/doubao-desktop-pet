param(
  [ValidateSet('ark', 'ollama', 'status')]
  [string]$Provider = 'ark'
)

$ErrorActionPreference = 'Stop'
$root = 'E:\project\doubao-desktop-pet\Open-LLM-VTuber'
$conf = Join-Path $root 'conf.yaml'
$keyFile = 'E:\project\doubao-desktop-pet\pet-shell\userdata\ark-key.txt'

if (-not (Test-Path $conf)) { "CONF-NOT-FOUND: $conf"; exit 2 }

$txt = [IO.File]::ReadAllText($conf, [Text.Encoding]::UTF8)
$cur = [regex]::Match($txt, "llm_provider:\s*'([^']+)'").Groups[1].Value
$model = [regex]::Match($txt, "openai_compatible_llm:\s*\r?\n\s+base_url:[^\r\n]*\r?\n\s+llm_api_key:\s*'([^']*)'").Groups[1].Value

if ($Provider -eq 'status') {
  "provider=$cur"
  "ark_key=" + ($(if ($model -and $model -notmatch 'PUT-YOUR') { 'set' } else { 'missing' }))
  exit 0
}

if ($Provider -eq 'ark') {
  if (-not (Test-Path $keyFile)) {
    "MISSING-KEY-FILE: $keyFile"
    "Create it and paste your Volcengine Ark API key inside, then run this script again."
    exit 3
  }
  $key = (Get-Content $keyFile -Raw).Trim()
  if (-not $key) {
    "EMPTY-KEY: paste your Ark API key into $keyFile"
    exit 3
  }
  $txt = [regex]::Replace($txt, "llm_api_key: '[^']*'", "llm_api_key: '$key'", 1)
  $txt = [regex]::Replace($txt, "llm_provider:\s*'[^']+'", "llm_provider: 'openai_compatible_llm'")
} else {
  $txt = [regex]::Replace($txt, "llm_provider:\s*'[^']+'", "llm_provider: 'ollama_llm'")
}

Copy-Item $conf "$conf.bak" -Force
[IO.File]::WriteAllText($conf, $txt, (New-Object Text.UTF8Encoding $false))
"DONE provider=$Provider"
