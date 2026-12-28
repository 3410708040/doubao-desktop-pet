# 把 pet-shell 打成一个可以直接双击的 Windows 程序：<项目根>\豆包桌宠\豆包桌宠.exe
# 思路：Electron 允许 exe 改名，只要 resources\app 在旁边就会被当成应用加载。
# 这样不用联网装 electron-builder，也不打 asar（main.js 靠 __dirname 找路径，asar 里会失效）。

$ErrorActionPreference = 'Stop'
$root = 'E:\project\doubao-desktop-pet'
$shell = Join-Path $root 'pet-shell'
$dist = Join-Path $root 'DoubaoPet'
$electron = Join-Path $shell 'node_modules\electron\dist'

if (-not (Test-Path -LiteralPath (Join-Path $electron 'electron.exe'))) {
  throw "找不到 electron.exe：$electron"
}

Write-Output "1/4 复制 Electron 运行时 ..."
if (Test-Path -LiteralPath $dist) {
  # 只删我们自己生成的产物，别动用户别的东西
  Remove-Item -LiteralPath $dist -Recurse -Force
}
New-Item -ItemType Directory -Path $dist -Force | Out-Null
Copy-Item -Path (Join-Path $electron '*') -Destination $dist -Recurse -Force

Write-Output "2/4 改名 exe ..."
Move-Item -LiteralPath (Join-Path $dist 'electron.exe') -Destination (Join-Path $dist 'DoubaoPet.exe') -Force

Write-Output "3/4 放入应用代码 ..."
$app = Join-Path $dist 'resources\app'
if (Test-Path -LiteralPath $app) { Remove-Item -LiteralPath $app -Recurse -Force }
New-Item -ItemType Directory -Path $app -Force | Out-Null

$keep = @(
  'main.js', 'memory.js', 'preload.js', 'side.js', 'console-preload.js',
  'package.json', 'pet.css', 'work.js',
  'companion.html', 'console.html', 'menu.html', 'taskcard.html',
  'sendkeys.ps1', 'office.py'
)
foreach ($f in $keep) {
  $src = Join-Path $shell $f
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination (Join-Path $app $f) -Force
  } else {
    Write-Output "  ! 缺少 $f"
  }
}

# 默认的 app 占位目录会抢主入口，删掉
$defaultApp = Join-Path $dist 'resources\default_app.asar'
if (Test-Path -LiteralPath $defaultApp) { Remove-Item -LiteralPath $defaultApp -Force }

# icon assets (tray.png + doubao-pet.ico); main.js resolves __dirname\assets
$assetSrc = 'E:\project\doubao-desktop-pet\pet-shell\assets'
if (Test-Path -LiteralPath $assetSrc) {
  Copy-Item -LiteralPath $assetSrc -Destination (Join-Path $app 'assets') -Recurse -Force
  Write-Output "  + assets (tray.png / doubao-pet.ico)"
} else {
  Write-Output "  ! missing assets, tray icon will be blank"
}

# 鼠标钩子脚本跟着 exe 走，打包版不依赖源码树
$hookSrc = 'E:\project\doubao-desktop-pet\scripts'
$hookDst = Join-Path $dist 'scripts'
if (Test-Path -LiteralPath $hookSrc) {
  New-Item -ItemType Directory -Path $hookDst -Force | Out-Null
  foreach ($h in @('right-hook.ps1','kill-right-hook.ps1')) {
    $p = Join-Path $hookSrc $h
    if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination (Join-Path $hookDst $h) -Force }
  }
  Write-Output "  + scripts (mouse hook)"
}

Write-Output "4/4 完成"
$exe = Join-Path $dist 'DoubaoPet.exe'
$size = [math]::Round(((Get-ChildItem -LiteralPath $dist -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
Write-Output "EXE = $exe"
Write-Output "总大小 = $size MB"
