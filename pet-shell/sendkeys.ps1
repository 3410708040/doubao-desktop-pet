# sendkeys.ps1 -- bring a desktop client to front, then paste (and optionally press Enter).
# ASCII only on purpose: cmd/powershell 5.1 reads BOM-less UTF8 badly.
# Usage:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File sendkeys.ps1 -Proc Doubao -Mode paste
#   powershell.exe ... -Proc Codex -Mode send -WaitMs 400
# Exit codes: 0 ok | 2 no window | 3 could not take foreground | 4 sendkeys failed
param(
  [Parameter(Mandatory = $true)][string]$Proc,
  [ValidateSet('paste', 'send')][string]$Mode = 'paste',
  [int]$WaitMs = 320
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
try { Add-Type -AssemblyName Microsoft.VisualBasic } catch { }

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PetWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@

# Accept "Doubao" or "Doubao.exe"
$name = $Proc
if ($name.ToLower().EndsWith('.exe')) { $name = $name.Substring(0, $name.Length - 4) }

$p = $null
try {
  $p = Get-Process -Name $name -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Select-Object -First 1
} catch { }

if (-not $p) {
  Write-Output "BLOCK no-window $name"
  exit 2
}

$h = $p.MainWindowHandle
if ([PetWin]::IsIconic($h)) { [void][PetWin]::ShowWindow($h, 9) }  # SW_RESTORE
[void][PetWin]::SetForegroundWindow($h)

$activated = $false
try {
  [void][Microsoft.VisualBasic.Interaction]::AppActivate($p.Id)
  $activated = $true
} catch { }
if (-not $activated) { [void][PetWin]::SetForegroundWindow($h) }

Start-Sleep -Milliseconds $WaitMs

$fg = [PetWin]::GetForegroundWindow()
$fgPid = [uint32]0
[void][PetWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)
$fgName = ''
try { $fgName = (Get-Process -Id ([int]$fgPid) -ErrorAction SilentlyContinue).ProcessName } catch { }

if ($fgName -ne $p.ProcessName) {
  Write-Output "BLOCK foreground=$fgName want=$($p.ProcessName)"
  exit 3
}

try {
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  if ($Mode -eq 'send') {
    Start-Sleep -Milliseconds 420
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  }
} catch {
  Write-Output ("FAIL " + $_.Exception.Message)
  exit 4
}

Write-Output "OK $($p.ProcessName) $Mode"
exit 0
