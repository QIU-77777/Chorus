# CHORUS 卸载脚本（Windows PowerShell 5.1 / PowerShell 7）。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File uninstall.ps1 [--keep-data | --remove-data] [--yes] [--dry-run]
#
# 做的事：停止守护进程 → 移除开机自启（任务计划程序）→ npm 卸载本包 → 清理安装脚本加入的用户 PATH 与内置 Node →
# 询问是否保留数据目录（成员配置、会话记录、DPAPI 加密的成员密钥都在其中）。
# 不停止、不修改任何其他软件，不需要管理员权限。
#
# 本文件保存为 UTF-8（带 BOM），Windows PowerShell 5.1 才能正确显示中文。

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---- 常量。更名品牌时与 src/brand.js 一起修改（test/product/install-scripts.test.mjs 会校验）
$ChorusCommand = 'chorus'
$ChorusDisplayName = 'Chorus'
$ChorusNpmName = '@qiu77777/chorus'
$ChorusAppDataDirName = 'chorus'
$ChorusTaskName = 'Chorus Daemon'

$DryRun = ($env:CHORUS_INSTALL_DRY_RUN -eq '1')
$DataChoice = ''   # keep | remove | 空（询问）
$AssumeYes = $false
$AppData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }
$HomeDir = if ($env:CHORUS_HOME) { $env:CHORUS_HOME } else { Join-Path $AppData $ChorusAppDataDirName }

foreach ($a in $args) {
    switch (([string]$a).ToLowerInvariant().TrimStart('-')) {
        'keep-data' { $DataChoice = 'keep' }
        'keepdata' { $DataChoice = 'keep' }
        'remove-data' { $DataChoice = 'remove' }
        'removedata' { $DataChoice = 'remove' }
        { $_ -in 'y', 'yes' } { $AssumeYes = $true }
        'dry-run' { $DryRun = $true }
        'dryrun' { $DryRun = $true }
        { $_ -in 'h', 'help' } {
            Write-Host '用法：uninstall.ps1 [--keep-data | --remove-data] [--yes] [--dry-run]'
            return
        }
        default { throw "不认识的选项：$a" }
    }
}

function Say([string]$text) { Write-Host $text }
function Step([string]$text) { Write-Host ''; Write-Host "==> $text" }
function Warn([string]$text) { Write-Warning $text }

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

function Find-Chorus {
    foreach ($d in @((Join-Path $HomeDir 'runtime\node'), (Join-Path $HomeDir 'npm'), (Join-Path $AppData 'npm'))) {
        $p = Join-Path $d "$ChorusCommand.cmd"
        if (Test-Path -LiteralPath $p) { return $p }
    }
    $c = Get-Command "$ChorusCommand.cmd" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c -and $c.Source -ne (Join-Path $HomeDir "bin\$ChorusCommand.cmd")) { return $c.Source }
    return $null
}

$script:OcbCmd = $null

function Stop-Daemon {
    Step '停止守护进程'
    if (-not $script:OcbCmd) { Say "没有找到 $ChorusCommand 命令，跳过"; return }
    if ($DryRun) { Say "  [dry-run] $ChorusCommand stop"; return }
    $r = Invoke-Native $script:OcbCmd @('stop')
    if ($r.Code -ne 0) { Warn "没能正常停止守护进程。可以执行 $ChorusCommand stop --force 后重新运行本脚本。" }
}

function Remove-Autostart {
    Step '移除开机自启'
    if ($script:OcbCmd -and -not $DryRun) {
        $r = Invoke-Native $script:OcbCmd @('autostart', 'disable')
        if ($r.Code -eq 0) { return }
        Warn '通过命令移除自启失败，改为直接删除计划任务。'
    }
    if ($DryRun) { Say "  [dry-run] schtasks /Delete /TN `"$ChorusTaskName`" /F"; return }
    # 命令不可用（已被卸载过一次）时直接删除任务，保证脚本可以重复执行
    Invoke-Native 'schtasks' @('/Delete', '/TN', $ChorusTaskName, '/F') -Capture | Out-Null
}

function Remove-Package {
    Step '卸载 npm 包'
    if (-not $script:OcbCmd) { Say "没有找到已安装的 $ChorusCommand，跳过"; return }
    $dir = Split-Path -Parent $script:OcbCmd
    $npm = Join-Path $dir 'npm.cmd'
    $npmArgs = @('uninstall', '-g')
    if (-not (Test-Path -LiteralPath $npm)) {
        $found = Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $found) { Say '没有找到 npm，跳过'; return }
        $npm = $found.Source
        # 安装脚本在 npm 全局目录不可写时使用数据目录下的 npm 目录
        if ($dir -eq (Join-Path $HomeDir 'npm')) { $npmArgs += @('--prefix', $dir) }
    }
    else { $npmArgs += @('--prefix', $dir) }
    if ($DryRun) { Say "  [dry-run] npm $($npmArgs -join ' ') $ChorusNpmName"; return }
    $r = Invoke-Native $npm ($npmArgs + @($ChorusNpmName))
    if ($r.Code -ne 0) { Warn "npm 卸载失败，请手动执行 npm uninstall -g $ChorusNpmName" }
}

function Remove-UserPathEntries {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not $userPath) { return }
    $entries = @($userPath -split ';' | Where-Object { $_ })
    $ours = @((Join-Path $HomeDir 'runtime\node'), (Join-Path $HomeDir 'npm'), (Join-Path $HomeDir 'bin'))
    $keep = @($entries | Where-Object { $ours -notcontains $_ })
    if ($keep.Count -eq $entries.Count) { return }
    Step '清理用户 PATH 里安装脚本加入的目录'
    if ($DryRun) { Say '  [dry-run] 修改用户环境变量 Path'; return }
    [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')
}

function Remove-CliShim {
    $shim = Join-Path $HomeDir "bin\$ChorusCommand.cmd"
    if (-not (Test-Path -LiteralPath $shim)) { return }
    Step '移除用户级命令入口'
    if ($DryRun) { Say "  [dry-run] 删除 $shim"; return }
    Remove-Item -LiteralPath $shim -Force
    $dir = Split-Path -Parent $shim
    if (@(Get-ChildItem -LiteralPath $dir -Force).Count -eq 0) { Remove-Item -LiteralPath $dir -Force }
}

function Choose-Data {
    if (-not (Test-Path -LiteralPath $HomeDir)) { $script:DataChoice = 'none'; return }
    if ($DataChoice) { return }
    if ($AssumeYes -or -not [Environment]::UserInteractive) { $script:DataChoice = 'keep'; return }
    $answer = Read-Host "是否保留数据目录 $HomeDir（成员配置与会话记录）？[Y/n]"
    $script:DataChoice = if ($answer -match '^(n|no)$') { 'remove' } else { 'keep' }
}

function Handle-Data {
    Step '数据目录'
    switch ($DataChoice) {
        'none' { Say "数据目录 $HomeDir 不存在，无需处理" }
        'keep' {
            # 内置 Node 只服务于本产品，可以删除；其余数据保留
            $rt = Join-Path $HomeDir 'runtime'
            if (Test-Path -LiteralPath $rt) {
                if ($DryRun) { Say "  [dry-run] 删除 $rt" } else { Remove-Item -LiteralPath $rt -Recurse -Force }
            }
            Say "已保留数据目录 $HomeDir（重新安装后成员配置仍然可用）"
        }
        'remove' {
            if ($DryRun) { Say "  [dry-run] 删除 $HomeDir（含 DPAPI 加密的成员密钥）" }
            else {
                Remove-Item -LiteralPath $HomeDir -Recurse -Force
                Say "已删除数据目录 $HomeDir"
            }
        }
    }
}

try {
    if ($DryRun) { Say 'dry-run 模式：只显示步骤，不修改系统' }
    $script:OcbCmd = Find-Chorus
    Choose-Data
    Stop-Daemon
    Remove-Autostart
    Remove-Package
    Remove-UserPathEntries
    Remove-CliShim
    Handle-Data
    Write-Host ''
    Write-Host "$ChorusDisplayName 已卸载。"
}
catch {
    Write-Host ''
    Write-Host "卸载失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
