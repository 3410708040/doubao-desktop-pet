# One-shot chain test for sendkeys.ps1, isolated in Notepad so the user's own apps are untouched.
# Result file: logs\_sendprobe.txt
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$out = 'E:\project\doubao-desktop-pet\logs\_sendprobe.txt'
$lines = @()

$np = Start-Process notepad -PassThru
Start-Sleep -Milliseconds 1400

$token = 'PET_SENDKEY_PROBE_7391'
Set-Clipboard -Value $token
Start-Sleep -Milliseconds 300

$r = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'E:\project\doubao-desktop-pet\scripts\sendkeys.ps1' -Proc notepad -Mode paste 2>&1
$code = $LASTEXITCODE
$lines += "sendkeys exit=$code out=$($r -join ' |')"
Start-Sleep -Milliseconds 500

# read the text back: select all + copy inside notepad
try {
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 200
  [System.Windows.Forms.SendKeys]::SendWait('^c')
  Start-Sleep -Milliseconds 350
  $back = Get-Clipboard -Raw
  $lines += "readback=[$back]"
  $lines += if ($back -and $back.Contains($token)) { "RESULT=PASS" } else { "RESULT=FAIL" }
} catch {
  $lines += ("readback error: " + $_.Exception.Message)
  $lines += "RESULT=FAIL"
}

try { $np.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 600; if (-not $np.HasExited) { $np.Kill() } } catch { }
$lines | Out-File $out -Encoding UTF8
