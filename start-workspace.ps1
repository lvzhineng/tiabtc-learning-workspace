param(
    [ValidateSet("review", "learning", "cfd", "bitlang", "positions", "dashboard")]
    [string]$Page = "learning",
    [switch]$NoBrowser,
    [switch]$RestartBackend
)

$ErrorActionPreference = "Stop"
$workspaceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$webRoot = Join-Path $workspaceRoot "web"
$runtimeRoot = Join-Path $workspaceRoot ".run"
$apiPort = if ($env:TIA_API_PORT) { [int]$env:TIA_API_PORT } else { 8765 }
$webPort = if ($env:TIA_WEB_PORT) { [int]$env:TIA_WEB_PORT } else { 3000 }
$backendUrl = "http://127.0.0.1:${apiPort}/api/health"
$serverPath = Join-Path $workspaceRoot "study_server.py"

function Get-ExpectedBackendVersionNeedle {
    $match = Select-String -LiteralPath $serverPath -Pattern '^\s*API_VERSION\s*=\s*(\d+)\s*$' |
        Select-Object -First 1
    if (-not $match) {
        throw "无法从 study_server.py 读取 API_VERSION"
    }
    $version = $match.Matches[0].Groups[1].Value
    return '"version": ' + $version + ','
}

$expectedBackendVersion = Get-ExpectedBackendVersionNeedle
$frontendBaseUrl = "http://127.0.0.1:${webPort}/"
# Windows PowerShell 5.1 may misdecode UTF-8 HTML without an HTTP charset.
# Match the app entry instead of the localized page title.
# Vite may append an HMR timestamp (?t=...) to the entry URL.
$frontendEntryNeedle = 'src="/src/main.tsx'
$frontendUrl = if ($Page -eq "review") {
    "${frontendBaseUrl}?tab=review"
} elseif ($Page -eq "bitlang") {
    "${frontendBaseUrl}?tab=bitlang"
} elseif ($Page -eq "cfd") {
    "${frontendBaseUrl}?tab=cfd"
} elseif ($Page -eq "positions") {
    "${frontendBaseUrl}?tab=positions"
} elseif ($Page -eq "dashboard") {
    "${frontendBaseUrl}?tab=positions&view=dashboard"
} else {
    $frontendBaseUrl
}

function Test-Endpoint {
    param(
        [string]$Uri,
        [string]$ExpectedText
    )
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 2
        return $response.StatusCode -eq 200 -and
            $response.Content.Contains($ExpectedText)
    } catch {
        return $false
    }
}

function Wait-Endpoint {
    param(
        [string]$Uri,
        [string]$ExpectedText,
        [int]$TimeoutSeconds = 30
    )
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (Test-Endpoint -Uri $Uri -ExpectedText $ExpectedText) {
            return
        }
        Start-Sleep -Milliseconds 300
    }
    throw "服务启动超时：$Uri"
}

function Stop-OwnedProcess {
    param(
        [AllowNull()]
        [System.Diagnostics.Process]$Process
    )
    if ($null -eq $Process -or $Process.HasExited) {
        return
    }
    & taskkill.exe /PID $Process.Id /T /F *> $null
}

function Test-LegacyBackendDirectory {
    param([int]$ProcessId)
    # Older launchers passed a relative script name. Verify that process's
    # working directory even if its original PowerShell window is gone.
    $helper = Join-Path $runtimeRoot "launcher"
    if (-not (Test-Path -LiteralPath (Join-Path $helper "psutil/__init__.py"))) {
        Write-Host "正在安装旧版进程目录检查工具..." -ForegroundColor Yellow
        & $pythonCommand.Source -m pip install --only-binary=:all: --no-deps --target $helper "psutil>=5.9,<8" | Out-Host
        if ($LASTEXITCODE -ne 0) { return $false }
    }
    & $pythonCommand.Source -I -c "import os,sys; sys.path.insert(0,sys.argv[1]); import psutil; p=psutil.Process(int(sys.argv[2])); sys.exit(0 if os.path.samefile(p.cwd(),sys.argv[3]) else 1)" $helper $ProcessId $workspaceRoot
    return $LASTEXITCODE -eq 0
}

function Request-WorkspaceBackendRestart {
    $listener = Get-NetTCPConnection `
        -LocalAddress "127.0.0.1" `
        -LocalPort $apiPort `
        -State Listen `
        -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $listener) {
        return $false
    }

    $processInfo = Get-CimInstance `
        -ClassName Win32_Process `
        -Filter "ProcessId = $($listener.OwningProcess)" `
        -ErrorAction SilentlyContinue
    $command = [string]$processInfo.CommandLine
    $scriptPattern = '^\s*(?:"[^"]+"|\S+)\s+"?' + [regex]::Escape($serverPath) + '"?\s*$'
    $legacyPattern = '^\s*(?:"[^"]+"|\S+)\s+"?(?:\.\\)?study_server\.py"?\s*$'
    if ($processInfo.Name -ne 'python.exe' -or
        ($command -notmatch $scriptPattern -and
         ($command -notmatch $legacyPattern -or -not (Test-LegacyBackendDirectory $listener.OwningProcess)))) {
        throw "无法确认 ${apiPort} 端口属于当前项目，未停止 PID $($listener.OwningProcess)。请关闭旧版启动窗口后再试。"
    }
    $old = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    if (-not $old) { return $false }
    if ([Math]::Abs(($old.StartTime - $processInfo.CreationDate).TotalSeconds) -gt 0.01) {
        throw "数据服务进程已变更，请重新运行启动脚本。"
    }
    if (Get-NetTCPConnection -LocalPort $apiPort -State Established -OwningProcess $old.Id -ErrorAction SilentlyContinue) {
        throw "数据服务正在处理请求，请等待保存或同步结束后重试。"
    }
    Write-Host "正在重启本项目的数据服务 (PID $($old.Id))..." -ForegroundColor Yellow
    # Let the original launcher replace its own backend and keep Vite running.
    $signal = $null
    if ([System.Threading.EventWaitHandle]::TryOpenExisting("Local\TiaBTC-Restart-$($old.Id)", [ref]$signal)) {
        try { [void]$signal.Set() } finally { $signal.Dispose() }
        if (-not $old.WaitForExit(10000)) { throw "旧数据服务未能按时退出。" }
        Wait-Endpoint -Uri $backendUrl -ExpectedText $expectedBackendVersion
        return $true
    }
    # No supervising launcher remains.
    Stop-Process -InputObject $old
    if (-not $old.WaitForExit(5000)) { throw "旧数据服务未能按时退出。" }
    return $false
}

function Start-WorkspaceBackend {
    Write-Host "正在启动数据服务..." -ForegroundColor Cyan
    $process = Start-Process `
        -FilePath $pythonCommand.Source `
        -ArgumentList ('"' + $serverPath + '"') `
        -WorkingDirectory $workspaceRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $runtimeRoot "backend.out.log") `
        -RedirectStandardError (Join-Path $runtimeRoot "backend.err.log") `
        -PassThru
    try {
        Wait-Endpoint -Uri $backendUrl -ExpectedText (Get-ExpectedBackendVersionNeedle)
        if ($process.HasExited) { throw "数据服务意外退出，请查看 .run/backend.err.log" }
        Write-Host "数据服务已就绪 (PID $($process.Id))。" -ForegroundColor Green
        return $process
    } catch {
        Stop-OwnedProcess -Process $process
        throw
    }
}

$pythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
if (-not $pythonCommand) {
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
}
$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
}

if (-not $pythonCommand) {
    throw "未找到 Python。请安装 Python 3.9+，并确保 python 命令可用。"
}
if (-not $npmCommand -or -not $nodeCommand) {
    throw "未找到 Node.js / npm。请安装 Node.js 18+，并确保 node 与 npm 命令可用。"
}

$prevErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    & $pythonCommand.Source -c "import sys; assert sys.version_info >= (3, 9)" 2>$null
    $pythonVersionExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prevErrorAction
}
if ($pythonVersionExit -ne 0) {
    throw "Python 版本过低，请安装 Python 3.9 或更高版本。"
}
$nodeMajor = [int]((& $nodeCommand.Source -p "process.versions.node.split('.')[0]") -replace '[^0-9]', '')
if ($nodeMajor -lt 18) {
    throw "Node.js 版本过低（当前 v$nodeMajor），请安装 Node.js 18 或更高版本。"
}

New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null

$depCheckScript = "import ccxt, cryptography, requests, tzdata; assert tuple(map(int, ccxt.__version__.split('.')[:3])) >= (4, 5, 56)"
$venvDir = Join-Path $workspaceRoot ".venv"
$venvPython = Join-Path $venvDir "Scripts\python.exe"
$pythonExe = $pythonCommand.Source

function Test-PythonDependencies {
    param([string]$Executable)
    $oldAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Executable -c $depCheckScript 2>$null
        return ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $oldAction
    }
}

if (Test-Path $venvPython) {
    $pythonExe = $venvPython
    if (-not (Test-PythonDependencies -Executable $pythonExe)) {
        Write-Host "正在虚拟环境 (.venv) 中安装或更新后端 Python 依赖..." -ForegroundColor Yellow
        & $pythonExe -m pip install -r (Join-Path $workspaceRoot "requirements.txt")
        if ($LASTEXITCODE -ne 0) {
            throw "后端 Python 依赖安装失败。"
        }
    }
} else {
    if (-not (Test-PythonDependencies -Executable $pythonExe)) {
        Write-Host "全局 Python 缺少依赖，正在创建隔离虚拟环境 (.venv)..." -ForegroundColor Yellow
        & $pythonExe -m venv $venvDir
        if ($LASTEXITCODE -eq 0 -and (Test-Path $venvPython)) {
            $pythonExe = $venvPython
        }
        Write-Host "正在安装或更新后端 Python 依赖..." -ForegroundColor Yellow
        & $pythonExe -m pip install -r (Join-Path $workspaceRoot "requirements.txt")
        if ($LASTEXITCODE -ne 0) {
            throw "后端 Python 依赖安装失败。"
        }
    }
}
$pythonCommand = Get-Command $pythonExe -ErrorAction Stop

if (-not (Test-Path (Join-Path $webRoot "node_modules/@tradecanvas/chart/package.json")) -or
    -not (Test-Path (Join-Path $webRoot "node_modules/@tradecanvas/core/package.json"))) {
    Write-Host "首次运行，正在安装前端依赖..." -ForegroundColor Yellow
    Push-Location $webRoot
    try {
        & $npmCommand.Source install
        if ($LASTEXITCODE -ne 0) {
            throw "前端依赖安装失败。"
        }
    } finally {
        Pop-Location
    }
}

$backendProcess = $null
$frontendProcess = $null
$restartSignal = $null

try {
    if (-not $RestartBackend -and (Test-Endpoint -Uri $backendUrl -ExpectedText $expectedBackendVersion)) {
        Write-Host "后端已经运行，直接复用 ${apiPort} 端口。" -ForegroundColor DarkGray
    } elseif (Request-WorkspaceBackendRestart) {
        Write-Host "原启动窗口已完成后端重启。" -ForegroundColor Green
    } else {
        $backendProcess = Start-WorkspaceBackend
        $restartSignal = [System.Threading.EventWaitHandle]::new($false, 'AutoReset', "Local\TiaBTC-Restart-$($backendProcess.Id)")
    }

    if (Test-Endpoint -Uri $frontendBaseUrl -ExpectedText $frontendEntryNeedle) {
        Write-Host "前端已经运行，直接复用 ${webPort} 端口。" -ForegroundColor DarkGray
    } else {
        Write-Host "正在启动复盘界面..." -ForegroundColor Cyan
        $frontendProcess = Start-Process `
            -FilePath $npmCommand.Source `
            -ArgumentList @(
                "run", "dev", "--",
                "--host", "127.0.0.1",
                "--port", "$webPort",
                "--strictPort"
            ) `
            -WorkingDirectory $webRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $runtimeRoot "frontend.out.log") `
            -RedirectStandardError (Join-Path $runtimeRoot "frontend.err.log") `
            -PassThru
        Wait-Endpoint `
            -Uri $frontendBaseUrl `
            -ExpectedText $frontendEntryNeedle
    }

    Write-Host ""
    Write-Host "工作台已经启动：$frontendUrl" -ForegroundColor Green
    if (-not $NoBrowser) {
        Start-Process $frontendUrl
    }

    if ($null -eq $backendProcess -and $null -eq $frontendProcess) {
        return
    }

    Write-Host "关闭本窗口或按 Ctrl+C，将停止本次启动的服务。" -ForegroundColor DarkGray
    while ($true) {
        if ($restartSignal -and $restartSignal.WaitOne(1000)) {
            $restartSignal.Dispose()
            Stop-OwnedProcess -Process $backendProcess
            if (-not $backendProcess.WaitForExit(5000)) { throw "旧数据服务未能按时退出。" }
            $backendProcess = Start-WorkspaceBackend
            $restartSignal = [System.Threading.EventWaitHandle]::new($false, 'AutoReset', "Local\TiaBTC-Restart-$($backendProcess.Id)")
        }
        if ($backendProcess -and $backendProcess.HasExited) {
            throw "数据服务意外退出，请查看 .run/backend.err.log"
        }
        if ($frontendProcess -and $frontendProcess.HasExited) {
            throw "前端服务意外退出，请查看 .run/frontend.err.log"
        }
        if (-not $restartSignal) { Start-Sleep -Seconds 1 }
    }
} finally {
    if ($restartSignal) { $restartSignal.Dispose() }
    Stop-OwnedProcess -Process $frontendProcess
    Stop-OwnedProcess -Process $backendProcess
}
