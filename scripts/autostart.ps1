# Autostart toggle for DoubaoPet (no Chinese literals: PowerShell 5.1 reads .ps1 as ANSI and mangles UTF-8)
#   powershell -File autostart.ps1 on
#   powershell -File autostart.ps1 off
param([string]$mode = 'on')

$exe = 'E:\project\doubao-desktop-pet\DoubaoPet\DoubaoPet.exe'
$dir = 'E:\project\doubao-desktop-pet\DoubaoPet'
$startup = [Environment]::GetFolderPath('Startup')
$lnk = Join-Path $startup 'DoubaoPet.lnk'

if ($mode -eq 'off') {
  if (Test-Path -LiteralPath $lnk) {
    Remove-Item -LiteralPath $lnk -Force
    Write-Output "autostart OFF: $lnk"
  } else {
    Write-Output "autostart was already OFF: $lnk"
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $exe)) {
  Write-Output "EXE not found: $exe (run build-exe.ps1 first)"
  exit 1
}

$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = $exe
$s.WorkingDirectory = $dir
$s.Description = 'Doubao Desktop Pet - start with Windows'
$s.WindowStyle = 1
$s.Save()

$desktop = [Environment]::GetFolderPath('Desktop')
$dlnk = Join-Path $desktop 'DoubaoPet.lnk'
$s2 = $ws.CreateShortcut($dlnk)
$s2.TargetPath = $exe
$s2.WorkingDirectory = $dir
$s2.Description = 'Doubao Desktop Pet'
$s2.Save()

Write-Output "autostart ON:  $lnk"
Write-Output "desktop link:  $dlnk"
