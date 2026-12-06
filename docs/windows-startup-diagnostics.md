# Windows 启动诊断

当 Chorus for Windows 安装成功但没有窗口时，把下面的提示词交给 Windows 上的诊断 Agent。它会收集启动失败证据，不会修改系统。

```text
你是 Windows 故障诊断 Agent。请只读排查 Chorus 桌面版“安装成功但启动无窗口/无反应”的问题。

限制：
1. 不要安装、卸载、修复或重新安装 Chorus。
2. 不要删除文件、目录、注册表项、任务计划程序或防火墙规则。
3. 不要结束 Chorus、Node、Electron 或其他进程。
4. 不要停止守护进程，不要清理端口占用。
5. 如果已经有 Chorus.exe 进程，不要再次启动 Chorus。
6. 不要输出 token、cookie、secret、DPAPI 文件内容、auth 目录内容或成员环境变量值。
7. 所有命令只执行读取操作。需要启动 Chorus 时，仅在当前没有任何 Chorus.exe 进程的情况下启动一次，并开启 Electron 日志。
8. 如果命令需要管理员权限，只记录权限不足，不要提权。

请收集：

一、Windows 信息
- Windows 产品名、版本、Build、架构。
- 当前用户名、是否为管理员、时区和系统时间。
命令：
Get-ComputerInfo -Property WindowsProductName,WindowsVersion,OsBuildNumber,OsArchitecture
whoami
whoami /groups
Get-TimeZone | Select-Object Id,DisplayName
Get-Date

二、Chorus 安装信息
- 找到 Chorus.exe 绝对路径。
- 记录文件版本、产品版本、大小、最后写入时间。
- 记录 Authenticode 签名状态。
- 确认 resources\app.asar 是否存在及大小。
命令：
$exe = (Get-Process Chorus -ErrorAction SilentlyContinue | Select-Object -First 1).Path
if (-not $exe) {
  $candidates = @(
    "$env:LOCALAPPDATA\Programs\Chorus\Chorus.exe",
    "$env:ProgramFiles\Chorus\Chorus.exe",
    (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Chorus\Chorus.exe')
  )
  $exe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $exe) {
  $shortcuts = Get-ChildItem "$env:APPDATA\Microsoft\Windows\Start Menu\Programs","$env:ProgramData\Microsoft\Windows\Start Menu\Programs" -Filter '*Chorus*.lnk' -Recurse -ErrorAction SilentlyContinue
  foreach ($lnk in $shortcuts) {
    $target = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk.FullName).TargetPath
    if (Test-Path $target) { $exe = $target; break }
  }
}
$exe
if ($exe) {
  Get-Item $exe | Select-Object FullName,Length,LastWriteTime,@{n='FileVersion';e={$_.VersionInfo.FileVersion}},@{n='ProductVersion';e={$_.VersionInfo.ProductVersion}}
  Get-AuthenticodeSignature $exe | Format-List Status,StatusMessage,SignerCertificate
  Get-Item (Join-Path (Split-Path $exe) 'resources\app.asar') -ErrorAction SilentlyContinue | Select-Object FullName,Length,LastWriteTime
}

三、进程和窗口状态
命令：
Get-Process Chorus -ErrorAction SilentlyContinue | Select-Object Id,Path,MainWindowTitle,MainWindowHandle,StartTime
Get-CimInstance Win32_Process -Filter "Name='Chorus.exe'" | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath

四、事件查看器
收集最近 48 小时内与 Chorus、Electron、Application Error、Windows Error Reporting 相关的事件。重点看事件 ID 1000、1001、异常模块和故障包名。
命令：
Get-WinEvent -FilterHashtable @{LogName='Application';StartTime=(Get-Date).AddHours(-48)} -ErrorAction SilentlyContinue |
  Where-Object { $_.ProviderName -match 'Application Error|Windows Error Reporting|Electron|Chorus' -or $_.Message -match 'Chorus|Electron' } |
  Select-Object -First 80 TimeCreated,ProviderName,Id,LevelDisplayName,Message | Format-List

五、Electron 日志
如果当前没有 Chorus.exe 进程，启动一次并收集日志，不要关闭该进程。如果已有进程，只记录“已有进程，未采集新 Electron 日志”。
命令：
if (-not (Get-Process Chorus -ErrorAction SilentlyContinue)) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $electronLog = "$env:TEMP\chorus-electron-$stamp.log"
  $stdoutLog = "$env:TEMP\chorus-stdout-$stamp.log"
  $stderrLog = "$env:TEMP\chorus-stderr-$stamp.log"
  $env:ELECTRON_ENABLE_LOGGING = 'true'
  $env:ELECTRON_LOG_FILE = $electronLog
  $p = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
  Start-Sleep -Seconds 30
  Get-Process -Id $p.Id -ErrorAction SilentlyContinue | Select-Object Id,Path,MainWindowTitle,MainWindowHandle,StartTime
  Get-Content $electronLog,$stdoutLog,$stderrLog -ErrorAction SilentlyContinue
  Select-String -Path $electronLog,$stdoutLog,$stderrLog -Pattern 'preload|Cannot use import|SyntaxError|Unable to load|DidFailLoad|ERR_|render-process-gone|checkForUpdates|自动更新|桌面应用启动失败' -ErrorAction SilentlyContinue
  Remove-Item Env:ELECTRON_ENABLE_LOGGING -ErrorAction SilentlyContinue
  Remove-Item Env:ELECTRON_LOG_FILE -ErrorAction SilentlyContinue
}

六、Chorus 数据与守护进程
列出目录内容，但不要读取 auth、secrets、DPAPI 或成员环境变量。
命令：
$dirs = @("$env:APPDATA\chorus","$env:LOCALAPPDATA\chorus","$env:LOCALAPPDATA\Programs\Chorus","$env:LOCALAPPDATA\CrashDumps")
foreach ($dir in $dirs) {
  "=== $dir ==="
  if (Test-Path $dir) { Get-ChildItem $dir -Recurse -Force -ErrorAction SilentlyContinue | Select-Object -First 500 FullName,Length,LastWriteTime } else { 'NOT_FOUND' }
}
Get-Content "$env:APPDATA\chorus\daemon.json" -Raw -ErrorAction SilentlyContinue
Get-Content "$env:APPDATA\chorus\settings.json" -Raw -ErrorAction SilentlyContinue
Get-Content "$env:APPDATA\chorus\logs\daemon.log" -Tail 300 -ErrorAction SilentlyContinue
Get-Content "$env:APPDATA\chorus\logs\daemon.log.1" -Tail 100 -ErrorAction SilentlyContinue

七、CLI、健康检查和端口
不要运行 start、stop、open、install 或 uninstall。
命令：
$cmd = Get-Command chorus -ErrorAction SilentlyContinue
if ($cmd) { $cmd | Format-List Name,Source,Version; & $cmd.Source status; "chorus_status_exit=$LASTEXITCODE" } else { 'chorus command not found' }
$port = 18733
$djPath = "$env:APPDATA\chorus\daemon.json"
if (Test-Path $djPath) { $dj = Get-Content $djPath -Raw | ConvertFrom-Json; if ($dj.port) { $port = [int]$dj.port } }
"healthz_port=$port"
try { Invoke-RestMethod "http://127.0.0.1:$port/healthz" -TimeoutSec 5 | ConvertTo-Json -Depth 5 } catch { $_.Exception.Message }
Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess
netstat -ano | Select-String ":$port"

八、Electron RunAsNode 运行时
命令：
Get-Command node -ErrorAction SilentlyContinue | Format-List Source,Version
node --version
if ($exe) {
  $cli = Join-Path (Split-Path $exe) 'resources\app.asar\bin\chorus.js'
  $old = $env:ELECTRON_RUN_AS_NODE
  $env:ELECTRON_RUN_AS_NODE = '1'
  & $exe $cli --version
  "chorus_version_exit=$LASTEXITCODE"
  & $exe $cli status
  "packed_status_exit=$LASTEXITCODE"
  & $exe -e "console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,arch:process.arch,platform:process.platform}))"
  "electron_runtime_exit=$LASTEXITCODE"
  if ($null -eq $old) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $old }
}

最终输出：
1. Chorus.exe 绝对路径和应用版本。
2. Windows 版本与架构。
3. 是否存在 Chorus.exe 进程；若有，PID、MainWindowHandle、MainWindowTitle。
4. 事件查看器第一条相关错误。
5. Electron 日志第一条错误。
6. daemon.log 最后 50 行。
7. daemon.json 内容。
8. chorus status 输出与退出码。
9. /healthz 输出。
10. 端口占用情况。
11. 系统 Node 版本。
12. Electron RunAsNode 模式下的 Node/Electron 版本。
13. 打包 CLI --version 是否正常。
14. 是否出现 preload、Cannot use import、DidFailLoad、ERR_、checkForUpdates is not a function。
15. 只根据证据给出最可能的失败位置，不要提前提出修复方案。
```
