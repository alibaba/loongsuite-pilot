# Grok Build observability hook entrypoint for Windows.
#
# Registered command:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
#     -File "<pilot-data>\hooks\grok-build-loongsuite-pilot-hook.ps1" <subcommand>
#
# The hook is fail-open: it always returns one JSON object and exits zero.

param(
    [Parameter(Position = 0)]
    [string]$Subcommand = "unknown"
)

$ErrorActionPreference = "Stop"
$EMPTY_RESULT = '{}'
$AllowedSubcommands = @(
    "stop",
    "stop_failure",
    "user_prompt_submit",
    "session_end"
)

function Write-EmptyResult {
    Write-Output $EMPTY_RESULT
}

if ($AllowedSubcommands -notcontains $Subcommand) {
    Write-EmptyResult
    exit 0
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Processor = Join-Path $ScriptDir "grok-build-hook-processor.mjs"
$PilotDataDir = Split-Path -Parent $ScriptDir
# A shared install keeps these scripts outside the account directory.
if (Test-Path -LiteralPath (Join-Path $ScriptDir ".shared-hooks")) {
    $PilotDataDir = Join-Path $env:USERPROFILE ".loongsuite-pilot"
}
if (-not $env:LOONGSUITE_PILOT_DATA_DIR) {
    $env:LOONGSUITE_PILOT_DATA_DIR = $PilotDataDir
}

function Log-Error {
    param([string]$Stage, [string]$Message)
    try {
        $dataDir = if ($env:LOONGSUITE_PILOT_DATA_DIR) {
            $env:LOONGSUITE_PILOT_DATA_DIR
        } else {
            Join-Path $env:USERPROFILE ".loongsuite-pilot"
        }
        $day = Get-Date -Format "yyyy-MM-dd"
        $dir = Join-Path $dataDir "logs\grok-build\errors"
        if (-not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $file = Join-Path $dir "grok-build-error-$day.jsonl"
        $lock = "$file.lock"
        $locked = $false
        # New-Item fails when the lock file already exists. Constrained Language
        # cannot call [System.IO.File]::Open, so a failed claim still appends.
        try {
            New-Item -Path $lock -ItemType File -ErrorAction Stop | Out-Null
            $locked = $true
        } catch {
            $locked = $false
        }
        $record = @{
            time = (Get-Date).ToUniversalTime().ToString("o")
            "gen_ai.agent.type" = "grok-build"
            stage = $Stage
            "error.type" = "ps1_$Stage"
            "error.message" = $Message
        }
        Add-Content -LiteralPath $file -Value ($record | ConvertTo-Json -Compress) -Encoding UTF8
        if ($locked) {
            Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

function Convert-NodePath {
    param([string]$PathValue)
    if (-not $PathValue) { return $PathValue }

    $candidate = $PathValue.Trim().Trim('"')
    if ($candidate -match '^/([A-Za-z])/(.*)$') {
        $candidate = "$($Matches[1]):\$($Matches[2] -replace '/', '\')"
    }
    if (-not ($candidate -match '\.[^\\/.]+$') -and (Test-Path -LiteralPath "$candidate.exe")) {
        $candidate = "$candidate.exe"
    }
    return $candidate
}

$MIN_NODE_MAJOR = 18

# Managed runtimes live at <pilot-dir>\runtime\node-v<x>.<y>.<z>\node.exe (win zip layout)
# or ...\node-v<x>.<y>.<z>\bin\node.exe, extracted by the installer only after it verified
# SHASUMS256 and probed the binary itself, so the directory name is authoritative. Reading
# the major from the path skips a `node --version` launch that would otherwise run on the
# user's interactive path for every single event. Returns $null for anything that is not a
# managed runtime, which still gets probed. Split-Path/-match keep this CLM-safe.
function Get-ManagedNodeMajor {
    param([string]$bin)
    if (-not $bin) { return $null }
    $dir = Split-Path $bin -Parent
    if (-not $dir) { return $null }
    if ((Split-Path $dir -Leaf) -eq 'bin') {
        $dir = Split-Path $dir -Parent
        if (-not $dir) { return $null }
    }
    $parent = Split-Path $dir -Parent
    if (-not $parent -or (Split-Path $parent -Leaf) -ne 'runtime') { return $null }
    if ((Split-Path $dir -Leaf) -match '^node-v([0-9]+)') { return [int]$Matches[1] }
    return $null
}

function Test-NodeSuitable {
    param([string]$Bin)
    $resolved = Convert-NodePath $Bin
    if (-not $resolved -or -not (Test-Path -LiteralPath $resolved)) { return $false }
    $managedMajor = Get-ManagedNodeMajor $resolved
    if ($null -ne $managedMajor) { return $managedMajor -ge $MIN_NODE_MAJOR }
    try {
        $version = & $resolved --version 2>$null
        if (-not $version) { return $false }
        $major = [int](($version -replace '^v', '').Split('.')[0])
        return $major -ge $MIN_NODE_MAJOR
    } catch {
        return $false
    }
}

function Resolve-NodeBin {
    $dataDir = if ($env:LOONGSUITE_PILOT_DATA_DIR) {
        $env:LOONGSUITE_PILOT_DATA_DIR
    } else {
        Join-Path $env:USERPROFILE ".loongsuite-pilot"
    }
    $pinFile = Join-Path $dataDir "node-bin"
    if (Test-Path -LiteralPath $pinFile) {
        # PowerShell 5.1 defaults Get-Content to the active ANSI code page and
        # Set-Content -Encoding UTF8 writes a BOM. Preserve non-ASCII install
        # paths while stripping the BOM before resolving the executable.
        $pinContent = Get-Content -LiteralPath $pinFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
        $pinned = Convert-NodePath (([string]$pinContent).Trim([char]0xFEFF))
        if (Test-NodeSuitable $pinned) { return $pinned }
    }

    $candidates = @()
    if ($env:NVM_HOME -and (Test-Path -LiteralPath $env:NVM_HOME)) {
        $nvmDirs = Get-ChildItem -LiteralPath $env:NVM_HOME -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending
        foreach ($dir in $nvmDirs) {
            $candidates += Join-Path $dir.FullName "node.exe"
        }
    }

    $fnmDir = Join-Path $env:USERPROFILE ".fnm\node-versions"
    if (Test-Path -LiteralPath $fnmDir) {
        $fnmDirs = Get-ChildItem -LiteralPath $fnmDir -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending
        foreach ($dir in $fnmDirs) {
            $candidates += Join-Path $dir.FullName "installation\node.exe"
        }
    }

    $candidates += Join-Path $env:USERPROFILE ".volta\bin\node.exe"
    $candidates += "C:\Program Files\nodejs\node.exe"
    $candidates += "C:\Program Files (x86)\nodejs\node.exe"
    $pathNode = Get-Command node -ErrorAction SilentlyContinue
    if ($pathNode) { $candidates += $pathNode.Source }

    foreach ($candidate in $candidates) {
        $resolved = Convert-NodePath $candidate
        if (Test-NodeSuitable $resolved) { return $resolved }
    }
    return $null
}

if (-not [Console]::IsInputRedirected) {
    Write-EmptyResult
    exit 0
}

if (-not (Test-Path -LiteralPath $Processor)) {
    Log-Error "missing_processor" "hook processor not found"
    Write-EmptyResult
    exit 0
}

try {
    $nodeBin = Resolve-NodeBin
    if (-not $nodeBin) {
        Log-Error "missing_node" "node >= $MIN_NODE_MAJOR not found"
        Write-EmptyResult
        exit 0
    }

    # CLM/WDAC-safe passthrough: node inherits stdin and decodes the original
    # bytes itself. This avoids PowerShell 5.1 code-page conversion as well as
    # non-core .NET APIs that fail in Constrained Language Mode. BOM removal and
    # UTF-8/GBK recovery are handled by shared/decode-payload.mjs in node.
    $result = & $nodeBin $Processor $Subcommand 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "processor exited with code $LASTEXITCODE"
    }
    $result = ($result | Out-String).Trim()

    if ($result) {
        Write-Output $result
    } else {
        Write-EmptyResult
    }
} catch {
    Log-Error "processor_failed" $_.Exception.Message
    Write-EmptyResult
}

exit 0
