# 清掉所有残留的右键钩子进程。
# 每次外壳启动前跑一遍：钩子是常驻低级鼠标钩子，多实例会互相抢事件，
# 旧实例还在吞右键但已经没有接收者，表现就是「右键点了没反应」。
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*right-hook.ps1*' } |
  ForEach-Object {
    try {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop
      Write-Output ("killed " + $_.ProcessId)
    } catch { }
  }
Write-Output "done"
