# CHORUS 安装脚本（Windows PowerShell 5.1 / PowerShell 7）。
#
#   iwr -useb https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.ps1 -OutFile "$env:TEMP\chorus-install.ps1"
#   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\chorus-install.ps1"
#
# 选项（追加在命令末尾）：--dry-run  --no-open  --no-autostart  --package <安装来源>
#
# 做的事：确认 Node >= 20（没有就下载官方 Node 到数据目录，不需要管理员权限）→ npm 全局安装本包 →
# 启动守护进程 → 用任务计划程序注册开机自启 → 打开管理页面。可以重复执行：重复执行等于升级并重启。
# 不需要管理员权限，不读取也不写入任何密钥。
#
# 环境变量：CHORUS_PACKAGE（安装来源）、CHORUS_HOME（数据目录）、CHORUS_NODE_MIRROR（Node 下载镜像）、
#           CHORUS_NO_MODIFY_PATH=1（不修改用户 PATH）、CHORUS_INSTALL_DRY_RUN=1（等同 --dry-run）。
#
# 本文件保存为 UTF-8（带 BOM），Windows PowerShell 5.1 才能正确显示中文。

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---- 常量。更名品牌时与 src/brand.js 一起修改（test/product/install-scripts.test.mjs 会校验）
$ChorusCommand = 'chorus'
$ChorusDisplayName = 'Chorus'
$ChorusReleaseUrl = 'https://github.com/QIU-77777/Chorus/releases/latest/download/chorus.tgz'
$ChorusAppDataDirName = 'chorus'
$NodeMinMajor = 20
$NodeLtsLine = 'v22.x'

$DryRun = ($env:CHORUS_INSTALL_DRY_RUN -eq '1')
$OpenBrowser = $true
$Autostart = $true
$Package = if ($env:CHORUS_PACKAGE) { $env:CHORUS_PACKAGE } else { $ChorusReleaseUrl }
$NodeMirror = if ($env:CHORUS_NODE_MIRROR) { $env:CHORUS_NODE_MIRROR.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$AppData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }
$HomeDir = if ($env:CHORUS_HOME) { $env:CHORUS_HOME } else { Join-Path $AppData $ChorusAppDataDirName }
$RuntimeDir = Join-Path $HomeDir 'runtime'
$script:OriginalPathEntries = @($env:Path -split ';' | Where-Object { $_ })

for ($i = 0; $i -lt $args.Count; $i++) {
    switch (([string]$args[$i]).ToLowerInvariant().TrimStart('-')) {
        'dry-run' { $DryRun = $true }
        'dryrun' { $DryRun = $true }
        'no-open' { $OpenBrowser = $false }
        'noopen' { $OpenBrowser = $false }
        'no-autostart' { $Autostart = $false }
        'noautostart' { $Autostart = $false }
        'package' {
            if ($i + 1 -ge $args.Count) { throw '--package 需要一个参数' }
            $i++
            $Package = [string]$args[$i]
        }
        { $_ -in 'h', 'help' } {
            Write-Host '用法：install.ps1 [--dry-run] [--no-open] [--no-autostart] [--package <安装来源>]'
            return
        }
        default { throw "不认识的选项：$($args[$i])" }
    }
}

function Say([string]$text) { Write-Host $text }
function Step([string]$text) { Write-Host ''; Write-Host "==> $text" }
function Warn([string]$text) { Write-Warning $text }

# 运行原生命令，不让 stderr 输出触发 $ErrorActionPreference = 'Stop'（Windows PowerShell 5.1 会把它当作错误）
function Invoke-Native([string]$Exe, [string[]]$Arguments, [switch]$Capture) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = ''
        if ($Capture) { $out = (& $Exe @Arguments 2>&1 | Out-String) } else { & $Exe @Arguments }
        return @{ Code = $LASTEXITCODE; Output = $out }
    }
    finally { $ErrorActionPreference = $old }
}

function Get-NodeMajor([string]$Exe) {
    if (-not (Test-Path -LiteralPath $Exe)) { return 0 }
    $r = Invoke-Native $Exe @('-p', 'process.versions.node.split(".")[0]') -Capture
    if ($r.Code -ne 0) { return 0 }
    $n = 0
    if ([int]::TryParse($r.Output.Trim(), [ref]$n)) { return $n }
    return 0
}

function Test-DirWritable([string]$Dir) {
    try {
        New-Item -ItemType Directory -Force -Path $Dir | Out-Null
        $probe = Join-Path $Dir ('.chorus-write-test-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType File -Path $probe | Out-Null
        Remove-Item -LiteralPath $probe -Force
        return $true
    }
    catch { return $false }
}

# ---- Node ----
$script:NodeDir = $null
$script:NodeFromRuntime = $false

function Find-ExistingNode {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and (Get-NodeMajor $cmd.Source) -ge $NodeMinMajor) {
        $script:NodeDir = Split-Path -Parent $cmd.Source
        Say "已找到 Node（$($cmd.Source)）"
        return $true
    }
    $rt = Join-Path $RuntimeDir 'node\node.exe'
    if ((Get-NodeMajor $rt) -ge $NodeMinMajor) {
        $script:NodeDir = Join-Path $RuntimeDir 'node'
        $script:NodeFromRuntime = $true
        Say "使用已安装的 Node（$rt）"
        return $true
    }
    return $false
}

function Install-NodeDownload {
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    switch ($arch) {
        'AMD64' { $narch = 'x64' }
        'ARM64' { $narch = 'arm64' }
        default { throw "不支持的处理器架构：$arch" }
    }
    $base = "$NodeMirror/latest-$NodeLtsLine"
    Say "从 $NodeMirror 下载官方 Node 到 $RuntimeDir（不需要管理员权限）"
    if ($DryRun) {
        Say "  [dry-run] 下载 $base/node-v22.*-win-$narch.zip，校验 SHA256 后解压"
        $script:NodeDir = Join-Path $RuntimeDir 'node'
        $script:NodeFromRuntime = $true
        return
    }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('chorus-install-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
        try { $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$base/SHASUMS256.txt").Content }
        catch { throw "无法下载 Node 校验文件（$base/SHASUMS256.txt）：$($_.Exception.Message)。请检查网络，或设置 CHORUS_NODE_MIRROR 使用镜像，也可以先自行安装 Node $NodeMinMajor 或更新版本后重新运行。" }
        $line = ($sums -split "`n" | Where-Object { $_ -match "node-v[\d.]+-win-$narch\.zip\s*$" } | Select-Object -First 1)
        if (-not $line) { throw "校验文件里没有 win-$narch 的 Node 安装包。" }
        $parts = $line.Trim() -split '\s+'
        $want = $parts[0].ToLowerInvariant()
        $file = $parts[1].TrimStart('*')
        $zip = Join-Path $tmp $file
        try { Invoke-WebRequest -UseBasicParsing -Uri "$base/$file" -OutFile $zip }
        catch { throw "下载 Node 失败（$base/$file）：$($_.Exception.Message)。请检查网络后重试。" }
        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
        if ($got -ne $want) { throw "Node 安装包校验失败（期望 $want，实际 $got）。已放弃安装，请重试。" }
        New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
        $target = Join-Path $RuntimeDir 'node'
        if (Test-Path -LiteralPath $target) {
            try { Remove-Item -LiteralPath $target -Recurse -Force }
            catch { throw "无法替换旧的内置 Node（$target），可能有程序正在使用它。请先执行 $ChorusCommand stop，再重新运行本脚本。" }
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
        Move-Item -LiteralPath (Join-Path $tmp ([IO.Path]::GetFileNameWithoutExtension($file))) -Destination $target
        if ((Get-NodeMajor (Join-Path $target 'node.exe')) -lt $NodeMinMajor) { throw '解压后的 Node 无法运行。' }
        $script:NodeDir = $target
        $script:NodeFromRuntime = $true
        Say '已安装内置 Node'
    }
    finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

function Ensure-Node {
    Step "检查 Node（需要 $NodeMinMajor 或更新版本）"
    if (Find-ExistingNode) { return }
    Say '没有找到可用的 Node，开始安装'
    Install-NodeDownload
}

# ---- 安装本包 ----
$script:OcbBinDir = $null
$script:OcbCmd = $null
$script:ShimDir = Join-Path $HomeDir 'bin'
$script:ShimCmd = Join-Path $script:ShimDir "$ChorusCommand.cmd"

function Install-Package {
    Step "安装 $ChorusDisplayName（来源：$Package）"
    $env:Path = "$($script:NodeDir);$env:Path"
    if ($DryRun) {
        Say "  [dry-run] npm install -g $Package"
        $script:OcbBinDir = $script:NodeDir
        $script:OcbCmd = Join-Path $script:OcbBinDir "$ChorusCommand.cmd"
        return
    }
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $npm) { throw 'Node 自带的 npm 不可用，请重新安装 Node。' }
    $npmArgs = @('install', '-g', '--no-fund', '--no-audit')
    if ($script:NodeFromRuntime) {
        # 内置 Node 的全局目录就是 Node 目录本身，chorus.cmd 与 node.exe 在同一处
        $prefix = $script:NodeDir
        $npmArgs += @('--prefix', $prefix)
    }
    else {
        $r = Invoke-Native $npm.Source @('config', 'get', 'prefix') -Capture
        $prefix = $r.Output.Trim()
        if (-not $prefix -or -not (Test-DirWritable $prefix)) {
            # 全局目录不可写：改装到数据目录下，避免要求管理员权限
            $prefix = Join-Path $HomeDir 'npm'
            Say "npm 全局目录当前用户不可写，改为安装到 $prefix"
            $npmArgs += @('--prefix', $prefix)
        }
    }
    $script:OcbBinDir = $prefix
    $r = Invoke-Native $npm.Source ($npmArgs + @($Package)) -Capture
    if ($r.Code -ne 0) {
        ($r.Output -split "`n" | Select-Object -Last 20) | ForEach-Object { Write-Host $_ }
        throw "npm 安装失败（上面是日志末尾）。请检查网络和安装来源：$Package"
    }
    $script:OcbCmd = Join-Path $script:OcbBinDir "$ChorusCommand.cmd"
    if (-not (Test-Path -LiteralPath $script:OcbCmd)) { throw "安装完成但找不到命令 $($script:OcbCmd)。" }
    $v = Invoke-Native $script:OcbCmd @('--version') -Capture
    Say "已安装 $ChorusDisplayName $($v.Output.Trim())"
}

function Install-CliShim {
    Step "创建稳定的 $ChorusCommand 命令入口（$script:ShimCmd）"
    if ($DryRun) {
        Say "  [dry-run] 写入 $script:ShimCmd，指向 $script:OcbCmd"
        return
    }
    New-Item -ItemType Directory -Force -Path $script:ShimDir | Out-Null
    $content = "@echo off`r`ncall `"$($script:OcbCmd)`" %*`r`n"
    Set-Content -LiteralPath $script:ShimCmd -Value $content -Encoding ASCII
    $v = Invoke-Native $script:ShimCmd @('--version') -Capture
    if ($v.Code -ne 0) { throw "命令入口创建失败：$script:ShimCmd" }
}

# ---- 用户 PATH（不需要管理员权限）----
function Ensure-UserPath {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @(if ($userPath) { $userPath -split ';' | Where-Object { $_ } })
    $candidates = @($script:ShimDir)
    # 已经在用户 PATH 或安装前的会话 PATH 里的目录不重复添加
    $dirs = @($candidates | Select-Object -Unique | Where-Object { ($entries -notcontains $_) -and ($script:OriginalPathEntries -notcontains $_) })
    if ($dirs.Count -eq 0) { return }
    if ($env:CHORUS_NO_MODIFY_PATH -eq '1') {
        Warn "$ChorusCommand 所在目录不在 PATH 中。请自行把 $($dirs -join '；') 加入用户 PATH。"
        return
    }
    Step "把 $($dirs -join '；') 加入用户 PATH"
    if ($DryRun) { Say '  [dry-run] 修改用户环境变量 Path'; return }
    [Environment]::SetEnvironmentVariable('Path', (($entries + $dirs) -join ';'), 'User')
    Say "新打开的终端里即可直接使用 $ChorusCommand 命令"
}

# ---- 启动 ----
function Start-Daemon {
    Step "启动 $ChorusDisplayName"
    if ($DryRun) {
        Say "  [dry-run] $ChorusCommand stop（如果旧版本正在运行）"
        Say "  [dry-run] $ChorusCommand start --no-open"
        return
    }
    $st = Invoke-Native $script:OcbCmd @('status') -Capture
    if ($st.Code -eq 0) {
        Say '检测到正在运行的旧版本，重启以加载新版本'
        $r = Invoke-Native $script:OcbCmd @('stop')
        if ($r.Code -ne 0) { throw "无法停止正在运行的守护进程。请执行 $ChorusCommand stop --force 后重新运行本脚本。" }
    }
    $r = Invoke-Native $script:OcbCmd @('start', '--no-open') -Capture
    if ($r.Code -ne 0) {
        Write-Host $r.Output
        throw "守护进程没有启动成功。日志：$(Join-Path $HomeDir 'logs\daemon.log')"
    }
    Say '守护进程已启动'
}

function Enable-Autostart {
    if (-not $Autostart) { return }
    Step '注册开机自启（登录后自动启动）'
    if ($DryRun) { Say "  [dry-run] $ChorusCommand autostart enable"; return }
    $r = Invoke-Native $script:OcbCmd @('autostart', 'enable')
    if ($r.Code -ne 0) { Warn "开机自启没有注册成功，不影响使用。以后可以在管理页面「设置」里打开，或执行 $ChorusCommand autostart enable。" }
}

function Open-Page {
    if (-not $OpenBrowser) { return }
    Step '打开管理页面'
    if ($DryRun) { Say "  [dry-run] $ChorusCommand open"; return }
    $r = Invoke-Native $script:OcbCmd @('open')
    if ($r.Code -ne 0) { Warn "没能自动打开浏览器。执行 $ChorusCommand open --no-open 可得到页面链接。" }
}

try {
    if ($PSVersionTable.PSVersion.Major -lt 5) { throw '需要 PowerShell 5.1 或更新版本。' }
    if ($DryRun) { Say 'dry-run 模式：只显示步骤，不修改系统' }
    Ensure-Node
    Install-Package
    Install-CliShim
    Ensure-UserPath
    Say "命令入口：$script:ShimCmd"
    Say "如果当前终端仍找不到命令，请重新打开终端。"
    Start-Daemon
    Enable-Autostart
    Open-Page
    Write-Host ''
    Write-Host "$ChorusDisplayName 已就绪。常用命令："
    Write-Host "  $ChorusCommand open     打开管理页面"
    Write-Host "  $ChorusCommand status   查看运行状态"
    Write-Host "  $ChorusCommand stop     停止"
}
catch {
    Write-Host ''
    Write-Host "安装失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
