# installer-opensource.ps1 — Open-source installer for loongsuite-pilot (Windows)
#
# Restrict collection by Git origin (JSON array or CSV). Use [] to deny all.
#   .\installer-opensource.ps1 install -IncludeRepositories 'git.example.org/team/*,*/pilot.git'
#
# Install (first time):
#   irm https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1 | iex
#   .\installer-opensource.ps1 install `
#     -SlsEndpoint "https://cn-hangzhou.log.aliyuncs.com" `
#     -SlsProject "my-project" `
#     -SlsLogstore "my-logstore" `
#     -SlsAkId "your-ak-id" `
#     -SlsAkSecret "your-ak-secret"
#   .\installer-opensource.ps1 install `
#     -SlsEndpoint "https://cn-hangzhou.log.aliyuncs.com" `
#     -SlsProject "my-project" `
#     -SlsLogstore "my-logstore" `
#     -SlsApiKey "your-api-key" `
#     -MultimodalMode all
#
# Install a specific version:
#   .\installer-opensource.ps1 install -Version 1.2.0
#
# Optional Dashboard port (default: 8765; preserve existing port on reinstall):
#   .\installer-opensource.ps1 install -DashboardPort 9000
#
# Upgrade (preserve config, auto-rollback on failure):
#   .\installer-opensource.ps1 upgrade
#
# Uninstall:
#   .\installer-opensource.ps1 uninstall
#   .\installer-opensource.ps1 uninstall -Purge

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet("install", "upgrade", "uninstall")]
    [string]$Command = "install",

    [string]$SlsEndpoint,
    [string]$SlsProject,
    [string]$SlsLogstore,
    [string]$SlsAkId,
    [string]$SlsAkSecret,
    [string]$SlsApiKey,
    [string]$PackageUrl,
    [string]$PackageOssEndpoint,
    [string]$DataDir,
    [string]$DashboardPort,
    [string]$LogLevel,
    [Alias("user.id")]
    [string]$UserId,
    [string]$Lang,
    [string]$Version,
    [string[]]$ExcludeWorkspace,
    [string]$IncludeRepositories,
    [string]$CollectLog,
    [string]$CollectTrace,
    [ValidateSet("true", "false")]
    [string]$EnableStatusBarApp,
    [string]$CmsLicenseKey,
    [string]$CmsEndpoint,
    [string]$CmsWorkspace,
    [string]$ServiceNamePrefix,
    [string]$Agents,
    [switch]$AllAgents,
    [AllowEmptyString()]
    [string]$MultimodalMode,
    [string]$MaskMode,
    [string]$MaskTypes,
    [string]$MaskReplacementMode,
    [string]$InterceptorMode,
    [ValidateSet("true", "false")]
    [string]$HookTamperProtection,
    [switch]$Purge,
    [switch]$PreferSystemNode
)

$ErrorActionPreference = "Stop"
$script:REPOSITORIES_EXPLICIT = $PSBoundParameters.Keys -contains 'IncludeRepositories'
$script:SCOPE_EXPLICIT = $script:REPOSITORIES_EXPLICIT -or ($PSBoundParameters.Keys -contains 'ExcludeWorkspace')
$script:REPOSITORIES_JSON = ''
if ($script:SCOPE_EXPLICIT -and $Command -ne 'install') {
    throw '-IncludeRepositories and -ExcludeWorkspace are install options; upgrade preserves the configured scope'
}
if ($script:REPOSITORIES_EXPLICIT -and -not $IncludeRepositories.Trim()) {
    throw '-IncludeRepositories requires a rule list or []'
}
# The ZIP hook passes a single value per named argument. A pipe cannot occur in a Windows path.
$ExcludeWorkspace = @($ExcludeWorkspace | Where-Object { $null -ne $_ } | ForEach-Object { $_ -split '\|' })
foreach ($excludedWorkspace in $ExcludeWorkspace) {
    if ($excludedWorkspace -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') {
        throw "-ExcludeWorkspace requires absolute local directories"
    }
}
# Wrap in try/catch: setting a static property on [Console] throws under Constrained
# Language Mode (WDAC), and with $ErrorActionPreference=Stop that would abort the whole
# script at load. Console encoding is cosmetic, so degrade silently.
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# ============================================================
# Constants
# ============================================================
$PACKAGE_NAME = "loongsuite-pilot"
$DEFAULT_PILOT_DIR = Join-Path $env:USERPROFILE ".loongsuite-pilot"
$CACHE_DIR = if ($env:LOONGSUITE_PILOT_CACHE_DIR) {
    $env:LOONGSUITE_PILOT_CACHE_DIR
} else {
    $DEFAULT_PILOT_DIR
}
$PERMANENT_DIR = Join-Path $CACHE_DIR "package"

$_OSS_BASE_URL = "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot"
# Managed Node.js runtime + prebuilt node_modules (downloaded from OSS at install time)
if ($env:LOONGSUITE_PILOT_NODE_VERSION) { $script:NODE_VERSION = $env:LOONGSUITE_PILOT_NODE_VERSION } else { $script:NODE_VERSION = "22.22.2" }
$script:NODE_DEPS_BASE = "https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node"
$script:NODE_MODULES_BASE = "https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node-modules"


# ============================================================
# Defaults
# ============================================================
if (-not $DataDir) {
    $DataDir = if ($env:LOONGSUITE_PILOT_DATA_DIR) {
        $env:LOONGSUITE_PILOT_DATA_DIR
    } else {
        $DEFAULT_PILOT_DIR
    }
}
$env:LOONGSUITE_PILOT_DATA_DIR = $DataDir
$env:LOONGSUITE_PILOT_CACHE_DIR = $CACHE_DIR
$env:AGENT_DATA_COLLECTION_CONFIG = Join-Path $DataDir "config.json"
if (-not $PackageUrl -and $env:LOONGSUITE_PILOT_PACKAGE_URL) {
    $PackageUrl = $env:LOONGSUITE_PILOT_PACKAGE_URL
}

# ============================================================
# Validate install options
# ============================================================
if ($PSBoundParameters.Keys -contains 'EnableStatusBarApp' -and $Command -ne 'install') {
    Write-Error "-EnableStatusBarApp is only supported with install"
    exit 1
}
if ($PSBoundParameters.Keys -contains 'HookTamperProtection' -and $Command -ne 'install') {
    Write-Error "-HookTamperProtection is only supported with install"
    exit 1
}
if ($PSBoundParameters.Keys -contains 'DashboardPort') {
    if ($DashboardPort -notmatch '\A[0-9]{1,5}\z' -or [int]$DashboardPort -lt 1 -or [int]$DashboardPort -gt 65535) {
        Write-Error "-DashboardPort must be an integer between 1 and 65535"
        exit 1
    }
}
if ($MaskMode) {
    if ($MaskMode -notin @("all", "none", "custom")) {
        Write-Error "Unknown mask mode: $MaskMode (use 'all', 'custom', or 'none')"
        exit 1
    }
}
if ($MaskMode -eq "custom" -and -not $MaskTypes) {
    Write-Error "--MaskTypes is required when -MaskMode custom"
    exit 1
}
if ($MaskTypes -and $MaskMode -ne "custom") {
    Write-Error "-MaskTypes can only be used with -MaskMode custom"
    exit 1
}
if ($MaskReplacementMode -and $MaskReplacementMode -notin @("placeholder", "preview")) {
    Write-Error "Unknown mask replacement mode: $MaskReplacementMode (use 'placeholder' or 'preview')"
    exit 1
}
if ($InterceptorMode) {
    if ($InterceptorMode -notin @("all", "none")) {
        Write-Error "Unknown interceptor mode: $InterceptorMode (use 'all' or 'none')"
        exit 1
    }
}
if ($SlsApiKey -and ($SlsAkId -or $SlsAkSecret)) {
    Write-Error "-SlsApiKey cannot be used with -SlsAkId or -SlsAkSecret"
    exit 1
}
if ($PSBoundParameters.Keys -contains 'MultimodalMode' -and -not $MultimodalMode) {
    Write-Error "-MultimodalMode requires 'none', 'input', 'output', or 'all'"
    exit 1
}
$script:MultimodalMode = $MultimodalMode
# Keep in sync with MULTIMODAL_SUPPORTED_AGENT_IDS.
$script:MultimodalSupportedAgents = "codex,qoder,qoder-cn,qwen-work-cn"
if ($MultimodalMode) {
    if ($MultimodalMode -notin @("none", "input", "output", "all")) {
        Write-Error "Unknown multimodal mode: $MultimodalMode (use 'none', 'input', 'output', or 'all')"
        exit 1
    }
}
if ($MultimodalMode -and $Command -ne "install") {
    Write-Error "-MultimodalMode is only supported with install (got $Command)"
    exit 1
}
if ($MultimodalMode -and $MultimodalMode -ne "none") {
    if ($SlsEndpoint -notmatch '\S' -or $SlsProject -notmatch '\S' -or $SlsLogstore -notmatch '\S' -or $SlsApiKey -notmatch '\S') {
        Write-Error "-MultimodalMode $MultimodalMode requires -SlsEndpoint, -SlsProject, -SlsLogstore, and -SlsApiKey"
        exit 1
    }
}

# ============================================================
# Resolve package URL
# ============================================================
# A mirror preserves release object paths and may have a bucket path prefix.
function Normalize-PackageOssEndpoint {
    param([string]$Endpoint)
    $value = $Endpoint.Trim()
    if (-not $value) { return "" }
    if ($value -notmatch '^[a-z][a-z0-9+.-]*://') { $value = "https://$value" }
    $parsed = [uri]$value
    if ($value -match '[\s?#\\]' -or
        $parsed.Scheme -notin @("http", "https") -or -not $parsed.Host -or $parsed.UserInfo) {
        throw "Expected an HTTP(S) host and optional bucket path"
    }
    return $parsed.AbsoluteUri.TrimEnd('/')
}

$script:UPDATE_OSS_ENDPOINT_SET = $PSBoundParameters.Keys -contains "PackageOssEndpoint"
try {
    $PackageOssEndpoint = Normalize-PackageOssEndpoint $PackageOssEndpoint
} catch {
    Write-Error "-PackageOssEndpoint requires an HTTP(S) host and optional bucket path"
    exit 1
}

# A configured mirror selects its package path from the release channel.
if ($PackageOssEndpoint -or -not $PackageUrl) {
    if ($Version) {
        $PackageUrl = "$_OSS_BASE_URL/$Version/$PACKAGE_NAME.zip"
    } else {
        $PackageUrl = "$_OSS_BASE_URL/latest/$PACKAGE_NAME.zip"
    }
}

if ($PackageOssEndpoint) {
    $mirrorRelease = "$PackageOssEndpoint/loongsuite-pilot"
    $packageVersion = if ($Version) { $Version } else { "latest" }
    $PackageUrl = "$mirrorRelease/$packageVersion/$PACKAGE_NAME.zip"
    $script:NODE_DEPS_BASE = "$PackageOssEndpoint/loongsuite-pilot/deps/node"
    $script:NODE_MODULES_BASE = "$mirrorRelease/deps/node-modules"
}

# ============================================================
# Language detection
# ============================================================
function Detect-Lang {
    if ($Lang) { return $Lang }
    if ($env:LOONGSUITE_PILOT_LANG) { return $env:LOONGSUITE_PILOT_LANG }
    # $PSUICulture is an automatic variable (no .NET static call), so it works under
    # Constrained Language Mode where [CultureInfo]::CurrentUICulture would throw.
    if ($PSUICulture -match "zh") { return "zh" }
    return "en"
}

$LANG_MODE = Detect-Lang

function Msg {
    param([string]$zh, [string]$en)
    if ($LANG_MODE -eq "zh") { Write-Host $zh } else { Write-Host $en }
}

function Test-CanPrompt {
    # Each .NET call below throws under Constrained Language Mode (WDAC); guard every one
    # and default to non-interactive (the safe degrade — irm|iex installs are non-interactive).
    try {
        $processArgs = [Environment]::GetCommandLineArgs()
        if ($processArgs -contains "-NonInteractive") { return $false }
    } catch {}
    try {
        if ([Console]::IsInputRedirected) { return $false }
    } catch {}
    try {
        return [Environment]::UserInteractive -and $null -ne $Host.UI.RawUI
    } catch { return $false }
}

# ============================================================
# Node.js resolution
# ============================================================
# node:sqlite is unflagged from 22.13 and 23.4. A major check accepts Node 20
# and 22.12, whose require('node:sqlite') throws, so install succeeds and
# SQLite collection does not. The require is the check.
# Native stderr under EAP=Stop becomes a terminating error and hides $LASTEXITCODE.
function Test-NodeSupportsSqlite {
    param([string]$bin)
    if (-not $bin -or -not (Test-Path -LiteralPath $bin)) { return $false }
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $code = 1
    try {
        $sqliteProbe = & $bin -e "require('node:sqlite')" 2>&1
        $code = $LASTEXITCODE
        if ($null -eq $code) { $code = 1 }
    } catch {
        $code = 1
    } finally {
        $ErrorActionPreference = $prevEAP
    }
    return ($code -eq 0)
}

function Test-NodeSuitable {
    param([string]$bin)
    return (Test-NodeSupportsSqlite $bin)
}

function Resolve-Node {
    $candidates = @()

    # Existing installations pin the exact Node binary used for deployment.
    #
    # The pin file holds one absolute path to node.exe, and for a managed runtime that
    # path sits under the data dir -- i.e. under %USERPROFILE%, which can be non-ASCII.
    # 5.1 defaults both Get-Content and Set-Content to the ANSI codepage, so an
    # unqualified write stored "C:\Users\??.HOST\..." and every reader then failed
    # Test-NodeSuitable and silently fell back to whatever node.exe the candidate search
    # found first -- on a shared machine that was another account's nvm install.
    # -Encoding UTF8 always emits a BOM on 5.1 (there is no utf8NoBOM), and U+FEFF is not
    # whitespace, so .Trim() alone leaves it in the path: strip it explicitly first.
    foreach ($pinFile in @(
        (Join-Path $DataDir "node-bin"),
        (Join-Path $CACHE_DIR "node-bin")
    )) {
        if (-not (Test-Path -LiteralPath $pinFile)) { continue }
        $pinned = ([string](Get-Content -LiteralPath $pinFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)).Trim([char]0xFEFF).Trim()
        if ($pinned) { $candidates += $pinned }
    }

    # nvm-windows. Both probes below must be non-fatal. NVM_HOME is often a *machine*
    # level variable pointing into another account's profile
    # (C:\Users\Administrator\AppData\Local\nvm was measured), and that directory's DACL
    # grants nothing to the current user: a bare Test-Path raises a PermissionDenied
    # UnauthorizedAccessException record, which the file header's
    # $ErrorActionPreference = "Stop" promotes to a terminating error. Resolve-Node is
    # called from uninstall before any cleanup runs, so one unreadable third-party node
    # manager aborted the entire uninstall and left config.json -- credentials included --
    # on disk even with -Purge. The Get-ChildItem calls were already guarded; these two
    # were not. -LiteralPath as well, because a version manager path may contain [ or ].
    $nvmHome = $env:NVM_HOME
    if ($nvmHome -and (Test-Path -LiteralPath $nvmHome -ErrorAction SilentlyContinue)) {
        $nvmDirs = Get-ChildItem $nvmHome -Directory -ErrorAction SilentlyContinue |
                   Sort-Object Name -Descending
        foreach ($d in $nvmDirs) {
            $candidates += Join-Path $d.FullName "node.exe"
        }
    }

    # fnm -- same unreadable-directory hazard as the nvm branch above.
    $fnmDir = Join-Path $env:USERPROFILE ".fnm\node-versions"
    if (Test-Path -LiteralPath $fnmDir -ErrorAction SilentlyContinue) {
        $fnmDirs = Get-ChildItem $fnmDir -Directory -ErrorAction SilentlyContinue |
                   Sort-Object Name -Descending
        foreach ($d in $fnmDirs) {
            $candidates += Join-Path $d.FullName "installation\node.exe"
        }
    }

    # Volta
    $voltaNode = Join-Path $env:USERPROFILE ".volta\bin\node.exe"
    $candidates += $voltaNode

    # Common install paths
    $candidates += "C:\Program Files\nodejs\node.exe"
    $candidates += "C:\Program Files (x86)\nodejs\node.exe"

    # PATH lookup
    $pathNode = Get-Command node -ErrorAction SilentlyContinue
    if ($pathNode) { $candidates += $pathNode.Source }

    foreach ($c in $candidates) {
        if (Test-NodeSuitable $c) {
            return $c
        }
    }
    return $null
}

# >>> managed-node-runtime >>>
# Managed Node.js runtime + prebuilt node_modules, downloaded from OSS.
function Get-ManagedNodePlatform {
    $archRaw = $env:PROCESSOR_ARCHITEW6432
    if (-not $archRaw) { $archRaw = $env:PROCESSOR_ARCHITECTURE }
    switch ($archRaw) {
        "AMD64" { return [pscustomobject]@{ Os = "win"; Arch = "x64" } }
        "ARM64" {
            Msg "    ⚠️ 托管 Node.js 无 win-arm64 产物，回退系统 node + npm install" `
                "    ⚠️ No win-arm64 managed Node.js artifact, falling back to system node + npm install"
            return $null
        }
        default {
            Msg "    ⚠️ 托管 Node.js 不支持架构 $archRaw，回退系统 node + npm install" `
                "    ⚠️ Managed Node.js does not support arch $archRaw, falling back to system node + npm install"
            return $null
        }
    }
}

# >>> pilot-short-path >>>
# 8.3 short paths: why every delete and move below goes through a helper.
#
# Windows hands out %TEMP% in 8.3 short form whenever the profile name does not fit 8.3,
# which a dot in an account name is often enough to do: C:\Users\zhang.wang becomes
# C:\Users\ZHANG~1.WAN, the four characters after the dot being one too many for an 8.3
# extension. %USERPROFILE% stays long, so a single install sees both forms. Reading such a
# path works everywhere (Test-Path, Get-Item, Get-ChildItem, Get-Content, Set-Content,
# Add-Content, New-Item, Out-File and Copy-Item all resolve it, and so does a Move-Item
# destination), but Remove-Item, Move-Item, Rename-Item, Set-Location and Push-Location
# fail with
#
#     An object at the specified path C:\Users\ZHANG~1.WAN does not exist.
#
# naming the prefix their walk broke on rather than the path that was passed in.
#
# It is one guard in FileSystemProvider.NormalizeThePath, which is what the .NET stack
# trace on the PSArgumentException names. That walk accumulates currentPath in the form you
# typed it and, for each segment, compares the resolved item against it:
#
#     if (fsinfo.FullName.Length < currentPath.Length)
#         throw NewArgumentException("path", ItemDoesNotExist, currentPath);
#     if (fsinfo.Name.Length >= childName.Length)
#         childName = fsinfo.Name;          // "Expand the short file name"
#
# The guard is aimed at a child name of two or more dots, which .NET resolves to the parent
# and so hands back shorter. An 8.3 name longer than the name it stands for is the other way
# to make resolved shorter than typed, and the guard cannot tell the two apart -- note that
# the very next line expands a short name only when doing so would not shorten it.
#
# So the trigger is not "a segment is in 8.3 form". Measured on 5.1.26100 over 13 profile
# names and 7 nesting cases, it is a length comparison on every prefix:
#
#     zhang.wang     -> ZHANG~1.WAN    11 > 10   throws
#     abcd.wang      -> ABCD~1.WAN     10 >  9   throws
#     ab.wang        -> ABxxxx~1.WAN   12 >  7   throws (<=2 chars of base get a hash)
#     wang.zhang     -> WANG~1.ZHA     10 = 10   works
#     zhangsan.wang  -> ZHANGS~1.WAN   12 < 13   works
#     zhang.san      -> no short name at all     works
#
# It takes a short base with an over-long extension, which is why it looks rare in the
# field. Depth is not irrelevant either: the first prefix whose typed length exceeds its
# resolved length is the one that throws, so an earlier segment resolving much longer masks
# a later offender (VERYLO~1\ZHANG~1.WAN is fine) while those same two segments in the other
# order still throw (ZHANG~1.WAN\VERYLO~1 breaks on the first one). -LiteralPath behaves
# identically to -Path, so quoting is not the fix, and neither is Convert-Path or
# Resolve-Path -- both hand the short form straight back. Get-Item .FullName expands it.
function Get-PilotLongPath {
    param([string]$Path)
    if (-not $Path) { return $Path }
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.FullName) { return $item.FullName }
    } catch {
        # Not there, or not there yet -- a Move-Item destination is the common case. Only
        # an existing directory can carry a short name, so expanding the parent is enough.
        try {
            $parent = Split-Path -Parent $Path
            $leaf = Split-Path -Leaf $Path
            if ($parent -and $leaf) {
                $parentItem = Get-Item -LiteralPath $parent -Force -ErrorAction Stop
                if ($parentItem.FullName) { return (Join-Path $parentItem.FullName $leaf) }
            }
        } catch {}
    }
    return $Path
}

# Best-effort delete, for cleanup only. Every caller is a catch or a finally, where an
# exception is not merely unhelpful but destructive, so this has to be incapable of
# raising one: -ErrorAction SilentlyContinue covers the ordinary non-terminating half (a
# file a virus scanner still holds open) and the catch covers everything else, the
# binding failure above included. Deliberately returns nothing -- a caller that needs to
# know whether the path is gone asks Test-Path.
function Remove-PilotPathQuietly {
    param([string]$Path)
    if (-not $Path) { return }
    try {
        Remove-Item -LiteralPath (Get-PilotLongPath $Path) -Recurse -Force -ErrorAction SilentlyContinue
    } catch {}
}
# <<< pilot-short-path <<<

# >>> pilot-ascii-temp >>>
# Temp root guaranteed to be ASCII, for the two tar.exe staging dirs only.
#
# PowerShell hands native command arguments to CreateProcessW as UTF-16, but bsdtar
# (%SystemRoot%\System32\tar.exe) enters through the ANSI CRT and converts them back
# through the machine's ANSI codepage, so on an en-US box every character that page
# cannot represent reaches tar as a literal "?": with $env:TEMP under a non-ASCII
# %USERPROFILE% (e.g. C:\Users\<CJK name>\AppData\Local\Temp) both -f and -C pointed at
# paths that do not exist and extraction failed with "Failed to open ...", which is what
# stalled the install right after the download. Measured on that box: neither
# [Console]::OutputEncoding = UTF8 nor `chcp 65001` changes it (they affect stdio
# decoding, not argv conversion), and the 8.3 short name works but only where 8dot3
# creation is still enabled, so it cannot be relied on.
#
# Callers keep the archive and the extraction dir inside this root and only then
# Move-Item the result into the real (possibly non-ASCII) destination -- Move-Item is
# pure Win32 and Unicode-safe. This root can be machine-wide (%SystemRoot%\Temp), so it
# is for downloaded archives only: never stage credentials or config here, use $DataDir.
#
# The base resolution repeats Get-PilotTempRoot's fallback chain instead of calling it,
# so this block stays byte-identical across the installers -- installer-opensource.ps1
# has no Get-PilotTempRoot. Keep the two chains in sync. Environment variables only:
# [System.IO.Path]::GetTempPath() is a static call on an off-list type and throws under
# ConstrainedLanguage (WDAC / Device Guard).
$script:PILOT_ASCII_TEMP_ROOT = ""
function Get-PilotAsciiTempRoot {
    if ($script:PILOT_ASCII_TEMP_ROOT) { return $script:PILOT_ASCII_TEMP_ROOT }
    $root = "C:\Windows\Temp"
    if ($env:TEMP) { $root = $env:TEMP }
    elseif ($env:TMP) { $root = $env:TMP }
    elseif ($env:SystemRoot) { $root = (Join-Path $env:SystemRoot "Temp") }
    # 8.3 TEMP (ZHANG~1.WAN) is ASCII, so a charset check on $root used to
    # return it as-is and skip the long-name expand that Remove-Item /
    # Move-Item need. Expanding is still required -- but only keep the
    # expanded form when it is still ASCII. A CJK profile (short base +
    # over-long extension) hands out an ASCII 8.3 TEMP that Get-PilotLongPath
    # turns back into the long CJK path; tar.exe then fails with
    # "Failed to open 'C:\Users\??.HOST\...'". In that case keep $root as
    # the 8.3 form, try the machine-wide ASCII candidates below, and if
    # none of those are writable return the 8.3 so tar still has a path
    # it can open. Remove-Item / Move-Item callers wrap Get-PilotLongPath
    # themselves.
    $expanded = Get-PilotLongPath $root
    if ($expanded -notmatch '[^\x20-\x7E]') {
        $script:PILOT_ASCII_TEMP_ROOT = $expanded
        return $expanded
    }
    $candidates = @()
    if ($env:SystemRoot) { $candidates += (Join-Path $env:SystemRoot "Temp") }
    if ($env:SystemDrive) { $candidates += ($env:SystemDrive + "\loongsuite-pilot-tmp") }
    $candidates += "C:\Windows\Temp"
    foreach ($candidate in $candidates) {
        if ($candidate -match '[^\x20-\x7E]') { continue }
        # Probe by writing: %SystemRoot%\Temp grants Users write by default, but a
        # hardened host may not, and Test-Path cannot tell us that.
        try {
            if (-not (Test-Path -LiteralPath $candidate)) {
                New-Item -ItemType Directory -Path $candidate -Force -ErrorAction Stop | Out-Null
            }
            $probe = Join-Path $candidate ("pilot-w-" + $PID + ".tmp")
            Set-Content -LiteralPath $probe -Value "1" -ErrorAction Stop
            Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
            $script:PILOT_ASCII_TEMP_ROOT = $candidate
            return $candidate
        } catch {}
    }
    # Nothing writable: prefer the original ASCII 8.3 over the expanded CJK
    # long name. If $root itself is already CJK there is no ASCII option
    # left; return $expanded (same as $root) rather than failing here.
    if ($root -notmatch '[^\x20-\x7E]') {
        $script:PILOT_ASCII_TEMP_ROOT = $root
        return $root
    }
    $script:PILOT_ASCII_TEMP_ROOT = $expanded
    return $expanded
}

# Re-inherit the destination's ACL on a tree that was Move-Item'd out of the ASCII root.
#
# Move-Item is a rename, and a rename carries the source's ACEs along unchanged --
# they keep their "inherited" flag but now describe a parent that no longer supplies
# them, so the tree does not pick up the ACL of its new parent. Everything staged in
# %SystemRoot%\Temp therefore lands in the profile with %SystemRoot%\Temp's permissions:
# Users get (S,WD,AD,X), which is write and traverse but *not read*, and the read grant
# comes from CREATOR OWNER. Run elevated -- an admin account, or "Run as administrator"
# -- the owner of a new file is BUILTIN\Administrators, so CREATOR OWNER resolves to
# Administrators and the moved tree ends up with no ACE for the user at all (measured:
# node_modules\pino\package.json had exactly Administrators:(I)(F) and SYSTEM:(I)(F)).
# The install then looks fine and the collector still cannot start, because the
# scheduled task runs with a filtered token where Administrators is deny-only: node
# cannot read the package.json it found and reports the confusing
#   ERR_MODULE_NOT_FOUND: Cannot find package 'pino' imported from ...\dist\index.js
# in logs\last-startup-crash.json, while the same tree reads fine from an elevated
# shell -- which is where anyone reproducing it by hand would look first.
#
# Copy-Item is not affected: a copy creates new files, which do inherit normally. Only
# the Move-Item paths out of Get-PilotAsciiTempRoot need this.
#
# icacls, unlike tar.exe, handles a non-ASCII path correctly (verified against a CJK
# profile: "Successfully processed 31950 files"), so the destination goes straight
# through. Get-Acl / Set-Acl cannot express this: re-enabling inheritance needs
# $acl.SetAccessRuleProtection(), a method call on an off-list type that CLM blocks.
function Reset-PilotInheritedAcl {
    param([string]$Path)
    $script:PILOT_LAST_ACL_ERR = ""
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
        $script:PILOT_LAST_ACL_ERR = "path not found: $Path"
        return $false
    }
    # /T all descendants, /C keep going past a single failure, /Q stay quiet. Native
    # commands do not throw on a nonzero exit, so $LASTEXITCODE is the signal; the try
    # only covers icacls failing to launch, which $ErrorActionPreference = "Stop" would
    # otherwise turn into a terminating error.
    try {
        $aclOut = & icacls $Path /reset /T /C /Q 2>&1
        if ($LASTEXITCODE -eq 0) { return $true }
        $script:PILOT_LAST_ACL_ERR = "icacls (exit $LASTEXITCODE): $(($aclOut | Out-String).Trim())"
        return $false
    } catch {
        $script:PILOT_LAST_ACL_ERR = "icacls failed to run: $($_.Exception.Message)"
        return $false
    }
}
# <<< pilot-ascii-temp <<<

# Extract a .tar.gz into $DestDir. Returns $true on success; on failure the last
# error text is left in $script:PILOT_LAST_TAR_ERR for the caller to surface.
#
# Never invoke a bare `tar` on Windows. On a machine with Git for Windows
# installed, PATH normally resolves `tar` to Git's bundled GNU tar (MSYS), and GNU
# tar reads the colon in `-f C:\...\archive.tar.gz` as rsh host:path syntax: it
# treats "C" as a remote host and dies with "Cannot connect to C: resolve failed"
# (older builds hang instead). Windows' own bsdtar
# (%SystemRoot%\System32\tar.exe, Win10 1803+ / Server 2019+) parses drive-letter
# paths correctly, so try it first and only then fall back to PATH's tar with
# --force-local, which is what makes GNU tar read the colon as part of a local
# filename. Do not pass --force-local to bsdtar: it rejects the unknown flag and
# exits immediately, which is why it is attached to the PATH candidate only.
function Expand-PilotTarGz {
    param([string]$ArchivePath, [string]$DestDir)

    $script:PILOT_LAST_TAR_ERR = ""
    $exes = @()
    if ($env:SystemRoot) {
        # Inside a 32-bit PowerShell on 64-bit Windows, System32 is redirected to
        # SysWOW64, which ships no tar.exe; Sysnative reaches the real System32.
        foreach ($dir in @("System32", "Sysnative")) {
            $candidate = Join-Path $env:SystemRoot "$dir\tar.exe"
            if (Test-Path $candidate) { $exes += $candidate }
        }
    }
    # Everything from this index on is an unknown tar and needs --force-local.
    $nativeCount = $exes.Count
    # Require .Source: a `tar` that resolves to an alias or function has none, and
    # only an external binary can be invoked with an argument array. -notcontains
    # compares strings case-insensitively, so a PATH hit that is already the
    # System32 binary under different casing is not retried.
    $pathTar = Get-Command tar -ErrorAction SilentlyContinue
    if ($pathTar -and $pathTar.Source -and ($exes -notcontains $pathTar.Source)) {
        $exes += $pathTar.Source
    }

    if ($exes.Count -eq 0) {
        $script:PILOT_LAST_TAR_ERR = "tar not found (looked in %SystemRoot%\System32, Sysnative and PATH)"
        return $false
    }

    for ($i = 0; $i -lt $exes.Count; $i++) {
        $exe = $exes[$i]
        $tarArgs = @('-xzf', $ArchivePath, '-C', $DestDir)
        if ($i -ge $nativeCount) { $tarArgs = @('--force-local') + $tarArgs }
        # Naming the binary is the whole diagnostic: "Cannot connect to C: resolve
        # failed" only makes sense once you can see it came from Git's tar. Msg wraps
        # Write-Host, so this never lands in the return value.
        Msg "    tar: $exe" "    tar: $exe"
        # Native commands do not throw on a nonzero exit, so $LASTEXITCODE is the
        # only signal; the try only covers a binary that fails to launch at all,
        # which $ErrorActionPreference = "Stop" would otherwise make terminating.
        try {
            $tarOut = & $exe @tarArgs 2>&1
            if ($LASTEXITCODE -eq 0) { return $true }
            $script:PILOT_LAST_TAR_ERR = "$exe (exit $LASTEXITCODE): $(($tarOut | Out-String).Trim())"
        } catch {
            $script:PILOT_LAST_TAR_ERR = "$exe : $_"
        }
        Msg "    ⚠️  tar 解包失败: $($script:PILOT_LAST_TAR_ERR)" `
            "    ⚠️  tar failed: $($script:PILOT_LAST_TAR_ERR)"
    }
    return $false
}

function Invoke-ManagedNodeDownload {
    param([string]$Url, [string]$Dest)
    try {
        $prevProgress = $ProgressPreference
        $ProgressPreference = "SilentlyContinue"
        if ($PackageOssEndpoint) {
            Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing -TimeoutSec 600 -MaximumRedirection 0 -ErrorAction Stop
        } else {
            Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing -TimeoutSec 600
        }
        return $true
    } catch {
        return $false
    } finally {
        $ProgressPreference = $prevProgress
    }
}

function Test-ManagedNodeChecksum {
    param([string]$Archive, [string]$ShasumsFile, [string]$Name)
    try {
        $expected = $null
        foreach ($line in (Get-Content $ShasumsFile)) {
            if ($line -match ("^([0-9a-fA-F]{64})\s+\*?" + [regex]::Escape($Name) + "\s*$")) {
                $expected = $Matches[1].ToLower()
                break
            }
        }
        if (-not $expected) {
            Msg "    ❌ SHASUMS256.txt 中缺少 $Name 的校验和" "    ❌ SHASUMS256.txt has no entry for $Name"
            return $false
        }
        $actual = (Get-FileHash -Algorithm SHA256 -Path $Archive).Hash.ToLower()
        if ($actual -ne $expected) {
            Msg "    ❌ $Name sha256 校验失败 (expected $expected, got $actual)" "    ❌ sha256 mismatch for $Name (expected $expected, got $actual)"
            return $false
        }
        return $true
    } catch {
        return $false
    }
}

function Resolve-ManagedNodeBin {
    param([string]$NodeDir)
    # Prefer the bin/ layout; official Node.js win zips put node.exe at the root.
    $binLayout = Join-Path $NodeDir "bin\node.exe"
    if (Test-Path $binLayout) { return $binLayout }
    $officialLayout = Join-Path $NodeDir "node.exe"
    if (Test-Path $officialLayout) { return $officialLayout }
    return $null
}

function Ensure-ManagedNode {
    $platform = Get-ManagedNodePlatform
    if (-not $platform) { return $null }
    $runtimeDir = Join-Path $DataDir "runtime"
    $archive = "node-v$($script:NODE_VERSION)-$($platform.Os)-$($platform.Arch).zip"
    $nodeDir = Join-Path $runtimeDir "node-v$($script:NODE_VERSION)-$($platform.Os)-$($platform.Arch)"
    $nodeBin = Resolve-ManagedNodeBin $nodeDir

    if ($nodeBin) {
        try {
            $v = (& $nodeBin --version 2>$null)
            if ($v -eq "v$($script:NODE_VERSION)") { return $nodeBin }
        } catch { }
    }

    $base = $script:NODE_DEPS_BASE.TrimEnd('/') + "/$($script:NODE_VERSION)"
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("pilot-managed-node-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        Msg "==> 下载托管 Node.js v$($script:NODE_VERSION) (win-x64)..." "==> Downloading managed Node.js v$($script:NODE_VERSION) (win-x64)..."
        $archivePath = Join-Path $tmp $archive
        $shasumsPath = Join-Path $tmp "SHASUMS256.txt"
        if (-not (Invoke-ManagedNodeDownload "$base/$archive" $archivePath)) { return $null }
        if (-not (Invoke-ManagedNodeDownload "$base/SHASUMS256.txt" $shasumsPath)) { return $null }
        if (-not (Test-ManagedNodeChecksum $archivePath $shasumsPath $archive)) { return $null }

        if (Test-Path $nodeDir) { Remove-Item -LiteralPath (Get-PilotLongPath $nodeDir) -Recurse -Force }
        if (-not (Test-Path $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }
        Expand-Archive -Path $archivePath -DestinationPath $runtimeDir -Force
        $nodeBin = Resolve-ManagedNodeBin $nodeDir
        if (-not $nodeBin) {
            Msg "    ❌ 解压产物中未找到 node.exe（bin\ 或根目录布局）" "    ❌ No node.exe found in extracted archive (bin\ or root layout)"
            Remove-PilotPathQuietly $nodeDir
            return $null
        }
        return $nodeBin
    } catch {
        Remove-PilotPathQuietly $nodeDir
        return $null
    } finally {
        Remove-PilotPathQuietly $tmp
    }
}

function Ensure-NodeModules {
    param([string]$AppVersion = "latest", [string]$VersionDir = $script:PERMANENT_DIR)
    $platform = Get-ManagedNodePlatform
    if (-not $platform) { return $false }

    $modulesDir = Join-Path $VersionDir "node_modules"
    $marker = Join-Path $modulesDir ".pilot-modules-version"
    $stamp = "$AppVersion $($platform.Os) $($platform.Arch)"
    if ((Test-Path $modulesDir) -and (Test-Path $marker)) {
        $existing = (Get-Content $marker -ErrorAction SilentlyContinue | Out-String).Trim()
        if ($existing -eq $stamp) { return $true }
    }

    $archive = "node-modules-$($platform.Os)-$($platform.Arch).tar.gz"
    $base = $script:NODE_MODULES_BASE.TrimEnd('/') + "/$AppVersion"
    # ASCII temp root: the archive is unpacked with tar.exe, which cannot see a
    # non-ASCII path (see Get-PilotAsciiTempRoot). Move-Item below lands it in the
    # real, possibly non-ASCII, install dir.
    $tmp = Join-Path (Get-PilotAsciiTempRoot) ("pilot-node-modules-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        Msg "==> 下载预编译 node_modules (win-x64, app v$AppVersion)..." "==> Downloading prebuilt node_modules (win-x64, app v$AppVersion)..."
        $archivePath = Join-Path $tmp $archive
        $shasumsPath = Join-Path $tmp "SHASUMS256.txt"
        if (-not (Invoke-ManagedNodeDownload "$base/$archive" $archivePath)) { return $false }
        if (-not (Invoke-ManagedNodeDownload "$base/SHASUMS256.txt" $shasumsPath)) { return $false }
        if (-not (Test-ManagedNodeChecksum $archivePath $shasumsPath $archive)) { return $false }

        $stage = Join-Path $tmp "stage"
        New-Item -ItemType Directory -Path $stage -Force | Out-Null
        # Expand-PilotTarGz already logged which tar ran and how it failed; name what
        # that cost so the "prebuilt node_modules unavailable, falling back to npm
        # install" notice below is not misread as "OSS has no artifact for this
        # version". A local tar conflict and a missing archive used to look identical.
        if (-not (Expand-PilotTarGz $archivePath $stage)) {
            Msg "    ⚠️  预编译 node_modules 解压失败" `
                "    ⚠️  Failed to extract prebuilt node_modules"
            return $false
        }
        $stagedModules = Join-Path $stage "node_modules"
        if (-not (Test-Path $stagedModules)) {
            Msg "    ⚠️  预编译包中缺少 node_modules 目录" `
                "    ⚠️  Extracted archive contains no node_modules directory"
            return $false
        }

        Set-Content -Path (Join-Path $stagedModules ".pilot-modules-version") -Value $stamp
        if (Test-Path $modulesDir) { Remove-Item -LiteralPath (Get-PilotLongPath $modulesDir) -Recurse -Force }
        # $stagedModules sits under the ASCII temp root, i.e. under whatever %TEMP%
        # gave us, and Move-Item cannot see an 8.3 segment either -- without this the
        # prebuilt tree silently lost every install on such a profile to npm install.
        Move-Item (Get-PilotLongPath $stagedModules) $modulesDir
        # The move brought the ASCII root's ACL with it, which can leave the tree
        # unreadable to the non-elevated scheduled task -- see Reset-PilotInheritedAcl.
        # If that cannot be repaired, throw the prebuilt tree away rather than deploy
        # dependencies the collector will not be able to read: returning $false falls
        # back to npm install, which creates node_modules in place and inherits normally.
        if (-not (Reset-PilotInheritedAcl $modulesDir)) {
            Msg "    ⚠️  预编译 node_modules 权限修复失败: $script:PILOT_LAST_ACL_ERR" `
                "    ⚠️  Could not reset permissions on prebuilt node_modules: $script:PILOT_LAST_ACL_ERR"
            Remove-PilotPathQuietly $modulesDir
            return $false
        }
        return $true
    } catch {
        return $false
    } finally {
        Remove-PilotPathQuietly $tmp
    }
}
# <<< managed-node-runtime <<<

# ============================================================
# Check dependencies
# ============================================================
$script:NODE_BIN = ""
$script:NPM_BIN = ""

function Write-NodePin {
    # Pin node binary path. -Encoding UTF8 is required, not cosmetic: the path can sit
    # under a non-ASCII %USERPROFILE% and the 5.1 default (ANSI) would store "??" there,
    # see the note on Resolve-Node.
    if (-not (Test-Path $CACHE_DIR)) { New-Item -ItemType Directory -Path $CACHE_DIR -Force | Out-Null }
    Set-Content -LiteralPath (Join-Path $CACHE_DIR "node-bin") -Value $script:NODE_BIN -Encoding UTF8
    # Hook entrypoints can always derive DataDir from their deployed location,
    # while GUI agents do not necessarily inherit the installer's CacheDir.
    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    Set-Content -LiteralPath (Join-Path $DataDir "node-bin") -Value $script:NODE_BIN -Encoding UTF8
}

function Check-Deps {
    Msg "==> 检查依赖..." "==> Checking dependencies..."

    $script:NODE_BIN = ""
    if ($PreferSystemNode) {
        $script:NODE_BIN = Resolve-Node
        if (-not $script:NODE_BIN) {
            Msg "    ⚠️ 系统 Node.js 不可用或无法加载 node:sqlite（需要 22.13+ 或 23.4+），改用托管运行时" `
                "    ⚠️ System Node.js is missing or cannot load node:sqlite (need 22.13+ or 23.4+); using the managed runtime"
            $script:NODE_BIN = Ensure-ManagedNode
        }
    } else {
        $script:NODE_BIN = Ensure-ManagedNode
        if (-not $script:NODE_BIN) {
            Msg "    ⚠️ 托管 Node.js 不可用（平台不支持或下载失败），回退系统 node" `
                "    ⚠️ Managed Node.js unavailable (unsupported platform or download failed), falling back to system node"
            $script:NODE_BIN = Resolve-Node
        }
    }
    if (-not $script:NODE_BIN) {
        Msg "❌ 缺少可用的 Node.js：需要能加载 node:sqlite 的版本（22.13+ / 23.4+），或成功下载托管运行时" `
            "❌ No usable Node.js: node:sqlite must load (22.13+ / 23.4+), or the managed runtime must download"
        exit 1
    }

    if (-not (Test-NodeSupportsSqlite $script:NODE_BIN)) {
        $nodeVer = "unknown"
        $prevEAP = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $verOut = & $script:NODE_BIN --version 2>&1
            $code = $LASTEXITCODE
            if ($code -eq 0 -and $verOut) { $nodeVer = "$verOut".Trim() }
        } catch {
            $nodeVer = "unknown"
        } finally {
            $ErrorActionPreference = $prevEAP
        }
        Msg "❌ 当前 Node.js 无法加载 node:sqlite（$nodeVer）。需要 22.13+ 或 23.4+（无需 --experimental-sqlite），或托管运行时。" `
            "❌ This Node.js cannot load node:sqlite ($nodeVer). Need 22.13+ or 23.4+ (unflagged), or the managed runtime."
        exit 1
    }

    if (-not $PackageOssEndpoint) { Write-NodePin }

    # Derive npm
    $npmPath = Join-Path (Split-Path $script:NODE_BIN) "npm.cmd"
    if (Test-Path $npmPath) {
        $script:NPM_BIN = $npmPath
    } else {
        $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
        if ($npmCmd) {
            $script:NPM_BIN = $npmCmd.Source
        } else {
            Msg "❌ 缺少依赖: npm，请先安装后重试" "❌ Missing dependency: npm — please install it first"
            exit 1
        }
    }

    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $nodeVer = & $script:NODE_BIN --version
    $npmVer = & $script:NPM_BIN --version
    $ErrorActionPreference = $prevEAP
    Msg "    ✅ node $nodeVer  npm $npmVer" "    ✅ node $nodeVer  npm $npmVer"
    Msg "    node pinned: $($script:NODE_BIN)" "    node pinned: $($script:NODE_BIN)"
    Write-Host ""
}

# ============================================================
# Download and extract package
# ============================================================
$script:INSTALL_SRC = ""

function Download-AndExtract {
    $tmpDir = Join-Path $env:TEMP "loongsuite-pilot-install-$(Get-Random)"
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    $script:TMP_DIR = $tmpDir

    $archivePath = Join-Path $tmpDir "package.zip"

    Msg "==> 下载安装包: $PackageUrl" "==> Downloading: $PackageUrl"

    try {
        if ($PackageOssEndpoint) {
            if (-not (Invoke-ManagedNodeDownload $PackageUrl $archivePath)) {
                throw "Failed to download the package from the OSS mirror"
            }
        } elseif (Test-Path -LiteralPath $PackageUrl) {
            Copy-Item -LiteralPath $PackageUrl -Destination $archivePath -Force
        } elseif ($PackageUrl -match '^file://') {
            # Strip the file:// scheme with string ops instead of casting to [Uri], which is
            # forbidden under Constrained Language Mode (WDAC). Handles file:///C:/x and
            # file://C:/x; forward slashes are normalized to backslashes.
            $localPackagePath = ($PackageUrl -replace '^file:/{2,3}', '') -replace '/', '\'
            Copy-Item -LiteralPath $localPackagePath -Destination $archivePath -Force
        } else {
            # Best-effort TLS1.2 bump; setting this static property throws under Constrained
            # Language Mode (WDAC), so swallow it (modern Windows defaults to TLS1.2 anyway).
            try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
            Invoke-WebRequest -Uri $PackageUrl -OutFile $archivePath -UseBasicParsing
        }
    } catch {
        Msg "❌ 下载失败: $_" "❌ Download failed: $_"
        exit 1
    }
    Msg "    ✅ 下载完成" "    ✅ Downloaded"
    Write-Host ""

    Msg "==> 解压安装包..." "==> Extracting..."

    try {
        Expand-Archive -Path $archivePath -DestinationPath $tmpDir -Force
    } catch {
        Msg "❌ 解压失败: $_" "❌ Extraction failed: $_"
        exit 1
    }

    $pkgDir = Join-Path $tmpDir $PACKAGE_NAME
    if (Test-Path $pkgDir) {
        $script:INSTALL_SRC = $pkgDir
    } elseif (Test-Path (Join-Path $tmpDir "package.json")) {
        $script:INSTALL_SRC = $tmpDir
    } else {
        $found = Get-ChildItem $tmpDir -Recurse -Depth 2 -Filter "package.json" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) {
            $script:INSTALL_SRC = $found.DirectoryName
        } else {
            Msg "❌ 解压后未找到 package.json，安装包结构异常" "❌ package.json not found — unexpected package structure"
            exit 1
        }
    }
    if ($PackageOssEndpoint) {
        $packageVersion = Get-VersionFromDir $script:INSTALL_SRC
        if (-not $packageVersion) { $packageVersion = if ($Version) { $Version } else { "latest" } }
        if (-not (Ensure-NodeModules $packageVersion $script:INSTALL_SRC)) {
            Msg "❌ OSS 镜像缺少可用的预编译 node_modules" "❌ No usable prebuilt node_modules were available from the OSS mirror"
            exit 1
        }
    }
    $selector = Join-Path $script:INSTALL_SRC "scripts/select-trae-agent.mjs"
    if (Test-Path -LiteralPath $selector) {
        & $script:NODE_BIN $selector $script:INSTALL_SRC $CACHE_DIR
        if ($LASTEXITCODE -ne 0) { throw "Failed to select trae-agent collector" }
    }
    Msg "    ✅ 解压完成" "    ✅ Extracted"
    Write-Host ""
}

# ============================================================
# Agent probe
# ============================================================
$script:PROBE_RESULT = "[]"

function Probe-Agents {
    Msg "==> 探测 AI Agent..." "==> Probing AI Agents..."
    $probeScript = Join-Path $script:INSTALL_SRC "dist\cli-probe.cjs"
    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    if (Test-Path $probeScript) {
        try {
            $raw = & $script:NODE_BIN $probeScript --installer --config-path (Join-Path $DataDir 'config.json') 2>$null
            if ($raw) {
                $script:PROBE_RESULT = if ($raw -is [array]) { $raw -join "" } else { $raw }
            }
        } catch {
            Msg "    ⚠️  Agent 探测失败，将跳过选择" "    ⚠️  Agent probe failed, skipping selection"
            $script:PROBE_RESULT = "[]"
        }
    }
    $count = $script:PROBE_RESULT | & $script:NODE_BIN -e "const r=JSON.parse(require('fs').readFileSync(0,'utf-8'));process.stdout.write(String(r.length))" 2>$null
    $ErrorActionPreference = $prevEAP
    if (-not $count) { $count = "0" }
    Msg "    ✅ 探测到 ${count} 个 Agent 定义" "    ✅ Found ${count} agent definitions"
    Write-Host ""
}

# ============================================================
# Agent selection
# ============================================================
$script:SELECTED_AGENTS = $Agents
$script:AGENT_SELECTION_EXPLICIT = if ($Agents) { '1' } else { '0' }

function Select-Agents {
    # -AllAgents: collect every agent. Skip selection entirely and leave no gate
    # in config (other agent settings survive), so pilot auto-detects all
    # agents at runtime -- including ones installed after this run.
    if ($AllAgents) {
        if ($script:SELECTED_AGENTS) {
            Msg "    ⚠️  -AllAgents 已启用，忽略 -Agents 指定的列表" `
                "    ⚠️  -AllAgents is set; ignoring the -Agents list"
            $script:SELECTED_AGENTS = ""
        }
        Msg "    采集全部 Agent (不写入选择，由 pilot 运行时自动探测)" `
            "    Collecting all agents (no selection written; pilot auto-detects at runtime)"
        Write-Host ""
        return
    }

    if ($script:SELECTED_AGENTS) {
        Msg "    使用指定的 Agent: $($script:SELECTED_AGENTS)" "    Using specified agents: $($script:SELECTED_AGENTS)"
        Write-Host ""
        return
    }

    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $agentCount = $script:PROBE_RESULT | & $script:NODE_BIN -e "const r=JSON.parse(require('fs').readFileSync(0,'utf-8'));process.stdout.write(String(r.length))" 2>$null
    $ErrorActionPreference = $prevEAP
    if (-not $agentCount -or $agentCount -eq "0") { return }

    # Non-interactive detection
    $isInteractive = Test-CanPrompt
    if (-not $isInteractive) {
        $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
        $script:SELECTED_AGENTS = $script:PROBE_RESULT | & $script:NODE_BIN -e @'
const r = JSON.parse(require('fs').readFileSync(0,'utf-8'));
const detected = r.filter(a => a.detected).map(a => a.id);
process.stdout.write(detected.join(','));
'@ 2>$null
        $ErrorActionPreference = $prevEAP
        Msg "    (非交互模式) 自动选择已检测到的 Agent: $($script:SELECTED_AGENTS)" `
            "    (non-interactive) Auto-selected detected agents: $($script:SELECTED_AGENTS)"
        Write-Host ""
        return
    }

    # Interactive menu
    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $script:PROBE_RESULT | & $script:NODE_BIN -e @'
const r = JSON.parse(require('fs').readFileSync(0,'utf-8'));
const lang = process.argv[1];
const defaults = [];
for (let i = 0; i < r.length; i++) {
  const a = r[i];
  const status = lang === 'zh'
    ? (a.detected ? '已检测到: ' + a.reason : '未检测到' + (a.reason ? ': ' + a.reason : ''))
    : (a.detected ? 'detected: ' + a.reason : 'not detected' + (a.reason ? ': ' + a.reason : ''));
  console.log('    [' + (i+1) + '] ' + a.displayName.padEnd(16) + '(' + status + ')');
  if (a.detected) defaults.push(i+1);
}
console.log('');
if (lang === 'zh') {
  console.log('    默认选择已检测到的 Agent: ' + defaults.join(','));
  console.log('    输入要启用的编号 (逗号分隔)，直接回车使用默认:');
} else {
  console.log('    Default selection (detected): ' + defaults.join(','));
  console.log('    Enter numbers to enable (comma-separated), press Enter for default:');
}
'@ $LANG_MODE
    $ErrorActionPreference = $prevEAP

    $rawSelection = Read-Host "    >"
    $selectInput = if ($null -eq $rawSelection) { "" } else { $rawSelection.Trim() }
    $selectInput = $selectInput -replace '[，、；]', ','
    if ($selectInput) { $script:AGENT_SELECTION_EXPLICIT = '1' }

    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $script:SELECTED_AGENTS = $script:PROBE_RESULT | & $script:NODE_BIN -e @'
const r = JSON.parse(require('fs').readFileSync(0,'utf-8'));
const input = (process.argv[1] || '').replace(/[，、；]/g, ',');
let indices;
if (!input.trim()) {
  indices = r.map((a, i) => a.detected ? i : -1).filter(i => i >= 0);
} else {
  indices = [...new Set(input.trim().split(/[\s,]+/).map(Number).filter(n => n >= 1 && n <= r.length))].map(n => n - 1);
}
const ids = indices.sort((a,b) => a-b).map(i => r[i].id);
process.stdout.write(ids.join(','));
'@ $selectInput 2>$null
    $ErrorActionPreference = $prevEAP

    if ($script:SELECTED_AGENTS) {
        Msg "    已选择: $($script:SELECTED_AGENTS)" "    Selected: $($script:SELECTED_AGENTS)"
    } else {
        Msg "    未选择任何 Agent" "    No agents selected"
    }
    Write-Host ""
}

# ============================================================
# Prompt for userId
# ============================================================
function Prompt-UserId {
    if ($UserId) { return }
    $configFile = Join-Path $DataDir "config.json"
    $existingUid = ""
    if (Test-Path $configFile) {
        try {
            $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
            $existingUid = & $script:NODE_BIN -e @'
try { const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf-8')); process.stdout.write(c.userId||''); } catch {}
'@ $configFile 2>$null
            $ErrorActionPreference = $prevEAP
        } catch {}
    }

    # Reinstall preserves the existing identity without prompting. To change it,
    # callers must pass -UserId explicitly; this keeps scripted installs fully
    # non-interactive and avoids Read-Host failures in Windows PowerShell 5.1.
    if ($existingUid) {
        $script:UserId = $existingUid
        return
    }

    $isInteractive = Test-CanPrompt
    if (-not $isInteractive) {
        return
    }

    Write-Host ""
    if ($existingUid) {
        Msg "    当前 userId: $existingUid" "    Current userId: $existingUid"
        Msg "    直接回车保留，或输入新值:" "    Press Enter to keep, or type a new value:"
    } else {
        Msg "    请输入你的 userId（用于数据归属，可直接回车跳过）:" `
            "    Enter your userId (for data attribution, press Enter to skip):"
    }
    $rawInput = Read-Host "    >"
    $input = if ($null -eq $rawInput) { "" } else { $rawInput.Trim() }
    if ($input) {
        $script:UserId = $input
    } elseif ($existingUid) {
        $script:UserId = $existingUid
    }
}

# ============================================================
# Confirm config overwrite
# ============================================================
function Confirm-ConfigOverwrite {
    $configFile = Join-Path $DataDir "config.json"
    if (-not (Test-Path $configFile)) { return }

    $slsModeForDiff = ""
    if ($SlsApiKey) {
        $slsModeForDiff = "apiKey"
    } elseif ($SlsAkId -and $SlsAkSecret) {
        $slsModeForDiff = "ak"
    }
    $jsonArg = @{
        slsEndpoint = $SlsEndpoint
        slsProject = $SlsProject
        slsLogstore = $SlsLogstore
        slsMode = $slsModeForDiff
        cmsLicenseKey = $CmsLicenseKey
        cmsEndpoint = $CmsEndpoint
        cmsWorkspace = $CmsWorkspace
        serviceNamePrefix = $ServiceNamePrefix
        dashboardPort = $DashboardPort
        maskMode = $MaskMode
        maskTypes = $MaskTypes
        maskReplacementMode = $MaskReplacementMode
        interceptorMode = $InterceptorMode
        multimodalMode = $script:MultimodalMode
    } | ConvertTo-Json -Compress

    $prevEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $diffs = & $script:NODE_BIN -e @'
const fs = require('fs');
let old = {};
try { old = JSON.parse(fs.readFileSync(process.argv[1], 'utf-8')); } catch { process.exit(0); }
const newVals = JSON.parse(process.argv[2]);
const normalizeCsv = value => String(value || '').split(',').map(v => v.trim()).filter(Boolean).join(',');
const INTERCEPTOR_MASK_TYPES = ['cloudAccessKey', 'apiKey', 'privateKey', 'databaseUrl'];
const parseTypeCsv = value => String(value || '').split(',').map(v => v.trim()).filter(Boolean);
const uniqueTypes = list => [...new Set(list)];
const interceptorModeFinal = newVals.interceptorMode || (old.interceptor||{}).mode || '';
const interceptorTypesFinal = interceptorModeFinal === 'all' ? INTERCEPTOR_MASK_TYPES.slice() : [];
const maskModeFinal = newVals.maskMode || (old.mask||{}).mode || '';
const maskTypesFinal = maskModeFinal === 'custom'
  ? parseTypeCsv(newVals.maskMode ? newVals.maskTypes : ((old.mask||{}).types||[]).join(','))
  : [];
const coveredMaskMode = interceptorTypesFinal.length && maskModeFinal !== 'all' ? 'custom' : maskModeFinal;
const coveredMaskTypes = coveredMaskMode === 'custom' ? uniqueTypes(maskTypesFinal.concat(interceptorTypesFinal)) : [];
const slsModeOf = sls => {
  if (!sls) return '';
  if (sls.mode) return sls.mode;
  if (sls.apiKey) return 'apiKey';
  if (sls.accessKeyId || sls.accessKeySecret) return 'ak';
  return '';
};
const checks = [
  { label: 'sls.endpoint',      oldVal: (old.sls||{}).endpoint||'',      newVal: newVals.slsEndpoint },
  { label: 'sls.project',       oldVal: (old.sls||{}).project||'',       newVal: newVals.slsProject },
  { label: 'sls.logstore',      oldVal: (old.sls||{}).logstore||'',      newVal: newVals.slsLogstore },
  { label: 'sls.mode',          oldVal: slsModeOf(old.sls),              newVal: newVals.slsMode },
  { label: 'cms.licenseKey',    oldVal: (old.cms||{}).licenseKey||'',    newVal: newVals.cmsLicenseKey },
  { label: 'cms.endpoint',      oldVal: (old.cms||{}).endpoint||'',      newVal: newVals.cmsEndpoint },
  { label: 'cms.workspace',     oldVal: (old.cms||{}).workspace||'',     newVal: newVals.cmsWorkspace },
  { label: 'serviceNamePrefix', oldVal: old.serviceNamePrefix||'',       newVal: newVals.serviceNamePrefix },
  { label: 'dashboard.port',    oldVal: (old.dashboard||{}).port||'',   newVal: newVals.dashboardPort ? Number(newVals.dashboardPort) : '' },
  { label: 'mask.mode',         oldVal: (old.mask||{}).mode||'',         newVal: coveredMaskMode },
  { label: 'mask.types',        oldVal: (old.mask||{}).mode === 'custom' && Array.isArray((old.mask||{}).types) ? normalizeCsv(old.mask.types.join(',')) : '', newVal: coveredMaskTypes.join(',') },
  { label: 'mask.replacementMode', oldVal: (old.mask||{}).replacementMode||'', newVal: newVals.maskReplacementMode },
  { label: 'interceptor.mode',  oldVal: (old.interceptor||{}).mode||'',  newVal: newVals.interceptorMode },
  { label: 'multimodal.storage.type', oldVal: (old.multimodal && old.multimodal.storage && old.multimodal.storage.type) || '', newVal: (newVals.multimodalMode && newVals.multimodalMode !== 'none' && newVals.slsEndpoint && newVals.slsProject && newVals.slsLogstore && newVals.slsMode === 'apiKey') ? 'sls' : '' },
];
const changed = checks.filter(c => c.newVal && c.oldVal && c.newVal !== c.oldVal);
if (!changed.length) process.exit(0);
for (const c of changed) {
  console.log(c.label + ': ' + c.oldVal + ' -> ' + c.newVal);
}
'@ $configFile $jsonArg 2>$null
    } finally {
        $ErrorActionPreference = $prevEAP
    }

    if (-not $diffs) { return }

    Write-Host ""
    Msg "⚠️  以下配置将被覆盖:" "⚠️  The following config will be overwritten:"
    $diffs | ForEach-Object { Write-Host "    $_" }

    $isInteractive = Test-CanPrompt
    if ($isInteractive) {
        Write-Host ""
        Msg "    确认覆盖? (y/N):" "    Confirm overwrite? (y/N):"
        $answer = Read-Host "    >"
        if ($answer -notin @("y", "Y", "yes", "YES")) {
            Msg "已取消安装" "Installation cancelled"
            exit 0
        }
    } else {
        Msg "    (非交互模式) 继续覆盖" "    (non-interactive) Proceeding with overwrite"
    }
}

# ============================================================
# Deploy bootstrap scripts
# ============================================================
function Deploy-BootstrapScripts {
    $srcDir = Join-Path $script:PERMANENT_DIR "scripts"
    $bootDir = Join-Path $CACHE_DIR "bin"
    if (-not (Test-Path $bootDir)) { New-Item -ItemType Directory -Path $bootDir -Force | Out-Null }
    Copy-Item (Join-Path $srcDir "collector-daemon.js") $bootDir -Force
}

# ============================================================
# Deploy package to versions/ directory
# ============================================================
function Deploy-Package {
    param([string]$src)

    $cacheDir = $CACHE_DIR
    $versionsDir = Join-Path $cacheDir "versions"
    $currentFile = Join-Path $cacheDir "current"
    $previousFile = Join-Path $cacheDir "previous"

    $ver = ""; $commit = ""
    $versionFile = Join-Path $src "VERSION"
    if (Test-Path $versionFile) {
        $content = Get-Content $versionFile
        foreach ($line in $content) {
            if ($line -match "^version=(.+)") { $ver = $Matches[1] }
            if ($line -match "^git_commit=(.+)") { $commit = $Matches[1] }
        }
    }

    $deployedDirName = ""
    $oldDir = ""
    if ($ver -and $commit) {
        if (Test-Path $currentFile) {
            $oldDir = (Get-Content $currentFile -ErrorAction SilentlyContinue).Trim()
        }

        $baseDirName = "${ver}_${commit}"
        $deployedDirName = $baseDirName
        $target = Join-Path $versionsDir $deployedDirName
        if (Test-Path -LiteralPath $target) {
            # Never overwrite a version directory in place. A collector may still
            # have native modules loaded from it, especially when replacing an old
            # S4U task that the current shell cannot terminate.
            $suffix = "$(Get-Date -Format 'yyyyMMddHHmmss')_$(Get-Random -Minimum 1000 -Maximum 9999)"
            $deployedDirName = "${baseDirName}_${suffix}"
            $target = Join-Path $versionsDir $deployedDirName
        }

        Msg "==> 部署到 $target ..." "==> Deploying to $target ..."
        if (-not (Test-Path $versionsDir)) { New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null }
        Copy-Item $src $target -Recurse

        $script:PERMANENT_DIR = $target
    } else {
        Msg "==> 部署到 $($script:PERMANENT_DIR) ..." "==> Deploying to $($script:PERMANENT_DIR) ..."
        $parentDir = Split-Path $script:PERMANENT_DIR
        if (-not (Test-Path $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }
        if (Test-Path $script:PERMANENT_DIR) { Remove-Item $script:PERMANENT_DIR -Recurse -Force }
        Copy-Item $src $script:PERMANENT_DIR -Recurse
    }
    Msg "    ✅ 部署完成" "    ✅ Deployed"
    Write-Host ""

    Msg "==> 安装依赖..." "==> Installing dependencies..."
    $modulesVer = $ver
    if (-not $modulesVer) { if ($Version) { $modulesVer = $Version } else { $modulesVer = "latest" } }
    $modulesFromOss = $PackageOssEndpoint -or (Ensure-NodeModules $modulesVer)
    if (-not $modulesFromOss) {
        Msg "    ⚠️ 预编译 node_modules 不可用，回退 npm install" "    ⚠️ Prebuilt node_modules unavailable, falling back to npm install"
        $nodeDir = Split-Path $script:NODE_BIN
        $savedPath = $env:PATH
        if ($env:PATH -notlike "*$nodeDir*") { $env:PATH = "$nodeDir;$env:PATH" }
        Push-Location $script:PERMANENT_DIR
        try {
            $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
            & $script:NPM_BIN install --omit=dev --omit=optional 2>&1 | Select-Object -Last 1
            $npmExit = $LASTEXITCODE
            $ErrorActionPreference = $prevEAP
        } finally {
            Pop-Location
            $env:PATH = $savedPath
        }
        if ($npmExit -ne 0) {
            Msg "❌ 依赖安装失败 (exit=$npmExit)，请检查 npm 日志" "❌ Dependencies installation failed (exit=$npmExit), check npm logs"
            exit 1
        }
    }

    if ($PackageOssEndpoint) { Write-NodePin }

    if ($modulesFromOss) {
        Msg "    ✅ 依赖安装完成（预编译 node_modules）" "    ✅ Dependencies installed (prebuilt node_modules)"
    } else {
        Msg "    ✅ 依赖安装完成" "    ✅ Dependencies installed"
    }
    Write-Host ""

    Invoke-PilotPostinstall
    if (-not $script:PILOT_POSTINSTALL_ERR) {
        Deploy-BootstrapScripts
        if ($deployedDirName) {
            if ($oldDir -and $oldDir -ne $deployedDirName) {
                Set-Content -Path $previousFile -Value $oldDir
            }
            Set-Content -Path $currentFile -Value $deployedDirName
        }
    }
    Write-Host ""
}

function Invoke-PilotPostinstall {
    # >>> pilot-postinstall-exit-check >>>
    Msg "==> 部署 hook 脚本..." "==> Deploying hook scripts..."
    $postinstallScript = Join-Path $script:PERMANENT_DIR "scripts\postinstall.js"
    $postinstallExit = 0
    $postinstallPartial = $false
    # Empty means "nothing went wrong". The caller aborts on a non-empty value -- the policy
    # lives at the call sites so this block stays byte-identical across the installers, same
    # split as $script:PILOT_LAST_RESTART_ERR.
    $script:PILOT_POSTINSTALL_ERR = ""
    if (Test-Path $postinstallScript) {
        # postinstall.js resolves its target as LOONGSUITE_PILOT_DATA_DIR, falling back to
        # $env:USERPROFILE\.loongsuite-pilot. Unset, an install started with -DataDir would
        # put hooks/skills/plugins in the default tree while its config lives elsewhere, and
        # the collector would then find no hooks at all. Set for this child only and
        # restored afterwards: the rest of the installer must keep seeing what it had.
        $hadPostinstallDataDir = Test-Path Env:LOONGSUITE_PILOT_DATA_DIR
        $priorPostinstallDataDir = if ($hadPostinstallDataDir) {
            (Get-Item Env:LOONGSUITE_PILOT_DATA_DIR).Value
        } else { $null }
        $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
        try {
            $env:LOONGSUITE_PILOT_DATA_DIR = $DataDir
            # Captured rather than streamed because the per-tree verdict is in the output and
            # nowhere else (see below). 2>&1 because postinstall.js reports it on stderr.
            $postinstallOut = & $script:NODE_BIN $postinstallScript 2>&1
            $postinstallExit = $LASTEXITCODE
            $postinstallOut | ForEach-Object { Write-Host $_ }
            if (($postinstallOut | Out-String) -match "failed asset tree|Post-install failed") { $postinstallPartial = $true }
        } finally {
            $ErrorActionPreference = $prevEAP
            if ($hadPostinstallDataDir) {
                Set-Item Env:LOONGSUITE_PILOT_DATA_DIR -Value $priorPostinstallDataDir
            } else {
                Remove-Item Env:LOONGSUITE_PILOT_DATA_DIR -ErrorAction SilentlyContinue
            }
        }
    }
    # Never print the check mark for a postinstall that did not finish. That is exactly how
    # the hooks/skills/plugins trees went missing on every Windows install without a word:
    # fs.cpSync fail-fasts with 0xC0000409 on the bundled Node, killing the script before it
    # copied anything, and this line printed "Hook scripts deployed" regardless.
    #
    # Three distinct outcomes, and the exit code only covers the first. postinstall.js
    # deliberately exits 0 after a per-tree failure -- a non-zero exit would abort the npm
    # install fallback above -- and announces it as "N failed asset tree(s)" instead; its
    # top-level catch is the same story, printing "Post-install failed: <reason>" and still
    # exiting 0. So a non-zero code means the process died outright, while the other two are
    # legible only in the output. Keying the check mark off the exit code alone printed it over
    # an install that had just reported a tree it could not copy.
    #
    # An install with no hooks/plugins is not an install: the collector finds nothing to load
    # and every collection cycle fails on a plugin that was never written. The caller aborts
    # (install) or rolls back (upgrade) on $script:PILOT_POSTINSTALL_ERR.
    if ($postinstallExit -ne 0) {
        $script:PILOT_POSTINSTALL_ERR = "postinstall.js (exit $postinstallExit)"
        Msg "    ❌ Hook 脚本部署失败 (exit=$postinstallExit)，hooks/plugins 缺失" `
            "    ❌ Hook script deployment failed (exit=$postinstallExit); hooks/plugins are missing"
    } elseif ($postinstallPartial) {
        $script:PILOT_POSTINSTALL_ERR = "postinstall.js reported a failed asset tree"
        Msg "    ❌ Hook 脚本部分部署失败（见上方输出），hooks/plugins 缺失" `
            "    ❌ Some hook asset trees failed to deploy (see the output above); hooks/plugins are missing"
    } else {
        Msg "    ✅ Hook 脚本已部署" "    ✅ Hook scripts deployed"
    }
    # <<< pilot-postinstall-exit-check <<<
}

# ============================================================
# Migrate legacy layout
# ============================================================
function Migrate-LegacyLayout {
    $cacheDir = $CACHE_DIR
    $currentFile = Join-Path $cacheDir "current"
    $legacyDir = Join-Path $cacheDir "package"
    $versionsDir = Join-Path $cacheDir "versions"

    if (Test-Path $currentFile) { return }
    if (-not (Test-Path (Join-Path $legacyDir "dist\index.js"))) { return }

    Msg "==> 迁移旧版本目录结构..." "==> Migrating legacy directory layout..."

    $ver = "0.0.0"; $commit = "legacy"
    $versionFile = Join-Path $legacyDir "VERSION"
    if (Test-Path $versionFile) {
        $content = Get-Content $versionFile
        foreach ($line in $content) {
            if ($line -match "^version=(.+)") { $ver = $Matches[1] }
            if ($line -match "^git_commit=(.+)") { $commit = $Matches[1] }
        }
    }

    $dirName = "${ver}_${commit}"
    $target = Join-Path $versionsDir $dirName

    if (-not (Test-Path $versionsDir)) { New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null }
    Copy-Item $legacyDir $target -Recurse
    Set-Content -Path $currentFile -Value $dirName

    $script:PERMANENT_DIR = $target
    Msg "    ✅ 已迁移到 $target" "    ✅ Migrated to $target"
    Write-Host ""
}

function Get-HostSerial {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $values = @()
        try {
            $bios = Get-CimInstance -ClassName Win32_BIOS -OperationTimeoutSec 5 -ErrorAction Stop
            if ($bios.SerialNumber) { $values += [string]$bios.SerialNumber }
        } catch {}
        try {
            $product = Get-CimInstance -ClassName Win32_ComputerSystemProduct -OperationTimeoutSec 5 -ErrorAction Stop
            if ($product.IdentifyingNumber) { $values += [string]$product.IdentifyingNumber }
        } catch {}
        foreach ($raw in $values) {
            $value = "$raw".Trim()
            if (-not $value) { continue }
            $lower = $value.ToLower()
            if ($lower -eq 'none' -or $lower -eq 'default string' -or $lower -eq 'to be filled by o.e.m.' -or $lower -eq 'system serial number' -or $lower -eq 'not specified' -or $lower -eq '0') { continue }
            $byteLength = $value.Length
            try { $byteLength = [System.Text.Encoding]::UTF8.GetByteCount($value) } catch {}
            if ($byteLength -gt 128) { continue }
            if ($value -notmatch '^[A-Za-z0-9._: -]{1,128}$') { continue }
            return $value
        }
        return ""
    } finally {
        $ErrorActionPreference = $prevEAP
    }
}

# ============================================================
# Write config.json
# ============================================================
function Write-Config {
    $configFile = Join-Path $DataDir "config.json"
    Msg "==> 写入配置文件 $configFile ..." "==> Writing config to $configFile ..."
    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }

    $hostSn = ""
    try { $hostSn = Get-HostSerial } catch { $hostSn = "" }

    # Bundle all params as JSON to avoid PowerShell dropping empty-string args to native commands
    $cfgArgs = @{
        includeRepositoriesJson = $script:REPOSITORIES_JSON
        configPath        = $configFile
        dataDir           = $DataDir
        dashboardPort     = "$DashboardPort"
        updateOssEndpoint = "$PackageOssEndpoint"
        updateOssEndpointSet = [bool]$script:UPDATE_OSS_ENDPOINT_SET
        slsEndpoint       = "$SlsEndpoint"
        slsProject        = "$SlsProject"
        slsLogstore       = "$SlsLogstore"
        slsAkId           = "$SlsAkId"
        slsAkSecret       = "$SlsAkSecret"
        slsApiKey         = "$SlsApiKey"
        logLevel          = "$LogLevel"
        userId            = "$($script:UserId)"
        excludeWorkspaces = @($ExcludeWorkspace | Where-Object { $null -ne $_ })
        collectLog        = "$CollectLog"
        collectTrace      = "$CollectTrace"
        enableStatusBarApp = "$EnableStatusBarApp"
        cmsLicenseKey     = "$CmsLicenseKey"
        cmsEndpoint       = "$CmsEndpoint"
        cmsWorkspace      = "$CmsWorkspace"
        serviceNamePrefix = "$ServiceNamePrefix"
        selectedAgents    = "$($script:SELECTED_AGENTS)"
        allAgentsMode     = $(if ($AllAgents) { "1" } else { "" })
        multimodalMode    = "$($script:MultimodalMode)"
        multimodalSupportedAgents = "$($script:MultimodalSupportedAgents)"
        agentSelectionExplicit = "$($script:AGENT_SELECTION_EXPLICIT)"
        maskMode          = "$MaskMode"
        maskTypes         = "$MaskTypes"
        maskReplacementMode = "$MaskReplacementMode"
        interceptorMode   = "$InterceptorMode"
        hookTamperProtection = "$HookTamperProtection"
        probeResult       = "$($script:PROBE_RESULT)"
        hostSn            = "$hostSn"
    }
    $cfgJson = $cfgArgs | ConvertTo-Json -Compress

    # Stage the JSON through a temp file rather than piping it to node's stdin. Under Windows
    # PowerShell 5.1 a string piped to a native command is encoded with $OutputEncoding (default
    # ASCII), so any non-ASCII value (Chinese serviceNamePrefix/userId, a Chinese username in the
    # path, custom mask types...) would be mangled to "?" before node ever sees it. Set-Content
    # -Encoding UTF8 is CLM-safe (no forbidden .NET calls) and encodes UTF-8 correctly regardless
    # of $OutputEncoding; it prepends a BOM in PS5.1, which node strips below before JSON.parse.
    $cfgTmp = Join-Path $env:TEMP ("lp-config-" + (Get-Random) + ".json")
    Set-Content -LiteralPath $cfgTmp -Value $cfgJson -Encoding UTF8 -NoNewline
    # Native node does not throw; read $LASTEXITCODE on the next line so a JSON
    # or write failure cannot print "Config written" and keep installing.
    $cfgExit = 1
    $prevEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & $script:NODE_BIN -e @'
const fs = require('fs');
let raw = fs.readFileSync(process.argv[1], 'utf-8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const opts = JSON.parse(raw);

let existing = {};
try { existing = JSON.parse(fs.readFileSync(opts.configPath, 'utf-8').replace(/^\uFEFF/, '')); }
catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read or parse config.json'); }

const config = {
  ...existing,
  enabled: true,
  dataDir: opts.dataDir,
};
if (opts.includeRepositoriesJson) {
  config.privacy = { ...config.privacy, includeRepositories: JSON.parse(opts.includeRepositoriesJson) };
}
if (Array.isArray(opts.excludeWorkspaces) && opts.excludeWorkspaces.length > 0) {
  if (opts.excludeWorkspaces.some(value => typeof value !== 'string' || !require('path').win32.isAbsolute(value))) {
    throw new Error('-ExcludeWorkspace requires absolute local directories');
  }
  config.privacy = { ...config.privacy, excludeWorkspaces: opts.excludeWorkspaces };
}
if (!config.dashboard || typeof config.dashboard !== 'object' || Array.isArray(config.dashboard)) {
  config.dashboard = {};
}
if (opts.dashboardPort) config.dashboard.port = Number(opts.dashboardPort);
if (config.dashboard.port === undefined) config.dashboard.port = 8765;
delete config.internal;
if (config.userId === undefined && config['user.id'] !== undefined) {
  config.userId = config['user.id'];
}
delete config['user.id'];

if (opts.slsEndpoint || opts.slsProject || opts.slsLogstore || opts.slsApiKey) {
  config.sls = config.sls || {};
  delete config.sls.destinationOverride;
  if (opts.slsEndpoint) config.sls.endpoint = opts.slsEndpoint;
  if (opts.slsApiKey) {
    config.sls.mode = 'apiKey';
    config.sls.apiKey = opts.slsApiKey;
    delete config.sls.accessKeyId;
    delete config.sls.accessKeySecret;
  } else if (opts.slsAkId && opts.slsAkSecret) {
    config.sls.mode = 'ak';
    config.sls.accessKeyId = opts.slsAkId;
    config.sls.accessKeySecret = opts.slsAkSecret;
    delete config.sls.apiKey;
  } else if (opts.slsEndpoint || opts.slsProject || opts.slsLogstore) {
    config.sls.mode = 'webtracking';
    delete config.sls.apiKey;
    delete config.sls.accessKeyId;
    delete config.sls.accessKeySecret;
  }
  if (opts.slsProject && opts.slsLogstore) {
    config.sls.project = opts.slsProject;
    config.sls.logstore = opts.slsLogstore;
    delete config.sls.endpoints;
  }
}
if (opts.logLevel) config.logLevel = opts.logLevel;
if (opts.userId) { config.userId = opts.userId; delete config.identity; }
if (opts.hostSn) config.hostSn = opts.hostSn;
if (opts.collectLog) config.collectLog = opts.collectLog === 'true';
if (opts.collectTrace) config.collectTrace = opts.collectTrace === 'true';
if (opts.enableStatusBarApp) config.enableStatusBarApp = opts.enableStatusBarApp.toLowerCase() === 'true';
if (opts.cmsLicenseKey || opts.cmsEndpoint || opts.cmsWorkspace) {
  config.cms = config.cms || {};
  if (opts.cmsLicenseKey) config.cms.licenseKey = opts.cmsLicenseKey;
  if (opts.cmsEndpoint) config.cms.endpoint = opts.cmsEndpoint;
  if (opts.cmsWorkspace) config.cms.workspace = opts.cmsWorkspace;
}
if (opts.serviceNamePrefix) config.serviceNamePrefix = opts.serviceNamePrefix;
if (opts.maskMode) {
  config.mask = config.mask || {};
  config.mask.mode = opts.maskMode;
  if (opts.maskMode === 'custom') {
    config.mask.types = opts.maskTypes.split(',').map(t => t.trim()).filter(Boolean);
  } else { delete config.mask.types; }
}
if (opts.maskReplacementMode) {
  config.mask = config.mask || {};
  config.mask.replacementMode = opts.maskReplacementMode;
}
if (opts.hookTamperProtection) {
  if (!config.hookWatchdog || typeof config.hookWatchdog !== 'object' || Array.isArray(config.hookWatchdog)) {
    config.hookWatchdog = {};
  }
  if (!config.hookWatchdog.tamperProtection || typeof config.hookWatchdog.tamperProtection !== 'object' || Array.isArray(config.hookWatchdog.tamperProtection)) {
    config.hookWatchdog.tamperProtection = {};
  }
  config.hookWatchdog.tamperProtection.enabled = opts.hookTamperProtection.toLowerCase() === 'true';
}
if (opts.interceptorMode) {
  config.interceptor = config.interceptor || {};
  config.interceptor.mode = opts.interceptorMode;
  delete config.interceptor.types;
}
const INTERCEPTOR_MASK_TYPES = ['cloudAccessKey', 'apiKey', 'privateKey', 'databaseUrl'];
(function ensureMaskCoversInterceptor(config) {
  const interceptor = config.interceptor || {};
  const extra = interceptor.mode === 'all' ? INTERCEPTOR_MASK_TYPES.slice() : [];
  if (extra.length === 0) return;
  if ((config.mask || {}).mode === 'all') return;
  const current = (config.mask || {}).mode === 'custom' && Array.isArray((config.mask || {}).types)
    ? config.mask.types.filter(type => typeof type === 'string' && type.trim())
    : [];
  config.mask = config.mask && typeof config.mask === 'object' && !Array.isArray(config.mask)
    ? config.mask
    : {};
  config.mask.mode = 'custom';
  config.mask.types = [...new Set(current.concat(extra))];
})(config);
const allAgents = JSON.parse(opts.probeResult || '[]');
if (opts.allAgentsMode === '1') {
  // Clear enable gates, not metadata such as a persisted OpenClaw entry.
  for (const agent of Object.values(config.agents || {})) delete agent.enabled;
} else if (opts.selectedAgents) {
  config.agents = config.agents || {};
  const previousOpenclaw = config.agents.openclaw;
  const selected = opts.selectedAgents.split(',').map(s => s.trim()).filter(Boolean);
  for (const agent of allAgents) {
    config.agents[agent.id] = config.agents[agent.id] || {};
    // A transient discovery miss is not consent to uninstall a live plugin.
    if (agent.id === 'openclaw' && !agent.detected && opts.agentSelectionExplicit !== '1'
        && previousOpenclaw !== undefined) {
      console.log('OpenClaw: detection unavailable; preserving previous enabled state and entry');
      continue;
    }
    config.agents[agent.id].enabled = selected.includes(agent.id);
  }
}
const openclaw = allAgents.find(agent => agent.id === 'openclaw');
if (openclaw && openclaw.detected && openclaw.openclawCliPath
    && (opts.allAgentsMode === '1' || (config.agents && config.agents.openclaw && config.agents.openclaw.enabled !== false))) {
  config.agents = config.agents || {};
  config.agents.openclaw = config.agents.openclaw || {};
  const previousEntry = config.agents.openclaw.cliPath;
  if (typeof previousEntry === 'string' && previousEntry !== openclaw.openclawCliPath) {
    console.log('OpenClaw: updating launch entry ' + JSON.stringify(previousEntry) + ' -> ' + JSON.stringify(openclaw.openclawCliPath));
  }
  config.agents.openclaw.cliPath = openclaw.openclawCliPath;
}
if (opts.multimodalMode) {
  config.agents = config.agents || {};
  const supported = String(opts.multimodalSupportedAgents || '').split(',').map(s => s.trim()).filter(Boolean);
  const selected = new Set(String(opts.selectedAgents || '').split(',').map(s => s.trim()).filter(Boolean));
  const allSupported = opts.allAgentsMode === '1' && opts.multimodalMode !== 'none';
  for (const id of supported) {
    if (allSupported) config.agents[id] = config.agents[id] || {};
    else if (!config.agents[id]) continue;
    if (opts.multimodalMode === 'none') {
      delete config.agents[id].multimodal;
      continue;
    }
    const prev = (config.agents[id].multimodal && typeof config.agents[id].multimodal === 'object')
      ? config.agents[id].multimodal
      : {};
    config.agents[id].multimodal = { ...prev, uploadMode: (allSupported || selected.has(id)) ? opts.multimodalMode : 'none' };
  }
}

if (opts.multimodalMode && opts.multimodalMode !== 'none' && opts.slsEndpoint && opts.slsProject && opts.slsLogstore && opts.slsApiKey) {
  config.multimodal = {
    storage: {
      type: 'sls',
      target: { endpoint: opts.slsEndpoint, project: opts.slsProject, logstore: opts.slsLogstore },
    },
  };
}

if (opts.updateOssEndpointSet) {
  config.autoUpdate ??= {};
  if (typeof config.autoUpdate !== 'object' || Array.isArray(config.autoUpdate)) {
    throw new Error('config.autoUpdate must be an object');
  }
  const ossEndpoint = (opts.updateOssEndpoint || '').trim();
  const manifestFor = (endpoint, channel = 'loongsuite-pilot') => endpoint + '/' + channel + '/latest/latest.json';
  if (ossEndpoint) {
    config.autoUpdate.ossEndpoint = ossEndpoint;
    delete config.autoUpdate.packageUrl;
    // Keep the effective manifest available to older installed updaters.
    config.autoUpdate.manifestUrl = manifestFor(ossEndpoint);
  } else {
    // A separate manifest can share the same host. Only remove an installer-generated URL.
    const { ossEndpoint: previous, ossReleasePath, manifestUrl } = config.autoUpdate;
    if (previous && (manifestUrl === manifestFor(previous) ||
        (ossReleasePath && manifestUrl === manifestFor(previous, ossReleasePath)))) {
      delete config.autoUpdate.manifestUrl;
    }
    delete config.autoUpdate.ossEndpoint;
  }
  // The open-source installer always uses loongsuite-pilot, even on reinstall.
  delete config.autoUpdate.ossReleasePath;
}

fs.writeFileSync(opts.configPath, JSON.stringify(config, null, 2) + '\n');
'@ $cfgTmp
        $cfgExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEAP
        Remove-PilotPathQuietly $cfgTmp
    }
    if ($cfgExit -ne 0) {
        Msg "❌ 配置写入失败 (exit=$cfgExit)" "❌ Failed to write config (exit=$cfgExit)"
        exit 1
    }

    Msg "    ✅ 配置已写入" "    ✅ Config written"
    Write-Host ""
}

# reg.exe removes overrides under CLM; the guarded .NET call notifies Explorer.
function Get-PilotRuntimeOverride {
    param([string]$Name)
    $prevEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $regOut = reg.exe query "HKCU\Environment" /v $Name 2>$null
        $regExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEAP
    }
    if ($regExitCode -ne 0) { return "" }
    foreach ($line in $regOut) {
        if (($line -match '^\s*(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$') -and $Matches[1] -ieq $Name) {
            return $Matches[2].Trim()
        }
    }
    return ""
}

function Remove-PilotRuntimeOverride {
    param([string]$Name)
    reg.exe delete "HKCU\Environment" /v $Name /f 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to remove $Name" }
    try {
        [Environment]::SetEnvironmentVariable($Name, $null, 'User')
        return $true
    } catch {
        return $false
    }
}

function Retire-PilotRuntimeOverride {
    param([string]$Name, [string]$WrapperPath)
    $current = Get-PilotRuntimeOverride -Name $Name
    if (-not $current) { return }
    # Pilot-owned only: a third-party override must survive untouched.
    if (($current -ieq $WrapperPath) -or ($current -like '*loongsuite-pilot*')) {
        $broadcasted = Remove-PilotRuntimeOverride -Name $Name
        if (-not $broadcasted) { $script:RUNTIME_ENV_BROADCAST_FAILED = $true }
        Msg "    ✅ 已退役 $Name" "    ✅ Retired $Name"
    }
}

function Retire-QoderworkRuntimeOverrides {
    $wrapperPath = Join-Path $DataDir "hooks\qoderwork-runtime-wrapper.mjs"
    $script:RUNTIME_ENV_BROADCAST_FAILED = $false
    Retire-PilotRuntimeOverride -Name 'QW_QODER_WORKER_RUNTIME_PATH' -WrapperPath $wrapperPath
    Retire-PilotRuntimeOverride -Name 'QODER_WORKER_RUNTIME_PATH' -WrapperPath $wrapperPath

    if ($script:RUNTIME_ENV_BROADCAST_FAILED) {
        Msg "    环境变量已清理，但无法通知 Explorer；请注销并重新登录 Windows" `
            "    Environment overrides removed but Explorer could not be notified; sign out and back in"
    } else {
        Msg "    请完全退出并重新打开对应应用以生效" `
            "    Fully quit and restart the corresponding apps for changes to take effect"
    }
    Write-Host ""
}

# ============================================================
# Install loongsuite-pilot command (batch wrapper)
# ============================================================
function Install-Command {
    Msg "==> 安装服务管理脚本..." "==> Installing service management script..."
    $binDir = Join-Path $env:USERPROFILE ".local\bin"
    if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }

    # Copy the PowerShell service management script. Deploy it as loongsuite-pilot-service.ps1,
    # NOT loongsuite-pilot.ps1: in PowerShell a bare `loongsuite-pilot` resolves an on-PATH .ps1
    # (ExternalScript) BEFORE the .cmd shim, and a directly-run .ps1 obeys the session
    # ExecutionPolicy (often Restricted) instead of the shim's -ExecutionPolicy Bypass. A
    # non-colliding name keeps the .cmd the only match for the bare command name.
    $ps1File = Join-Path $binDir "loongsuite-pilot-service.ps1"
    $ps1Src = Join-Path $script:PERMANENT_DIR "scripts\loongsuite-pilot.ps1"
    if (Test-Path $ps1Src) {
        Copy-Item $ps1Src $ps1File -Force
    }
    # Remove any stale same-name script from older installs that would shadow the .cmd shim.
    $legacyPs1 = Join-Path $binDir "loongsuite-pilot.ps1"
    if (Test-Path $legacyPs1) { Remove-Item $legacyPs1 -Force -ErrorAction SilentlyContinue }
    $layoutFile = Join-Path $binDir "loongsuite-pilot-layout.json"
    $layout = [ordered]@{
        dataDir = $DataDir
        cacheDir = $CACHE_DIR
    } | ConvertTo-Json
    # loongsuite-pilot.ps1 reads this back with Get-Content -Encoding UTF8 | ConvertFrom-Json,
    # which tolerates a BOM, so Set-Content is fine here (and CLM-safe, unlike WriteAllText).
    Set-Content -LiteralPath $layoutFile -Value $layout -Encoding UTF8

    # Create a .cmd shim that forwards to the PowerShell script
    $cmdFile = Join-Path $binDir "loongsuite-pilot.cmd"
    $cmdContent = @'
@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0loongsuite-pilot-service.ps1" %*
'@
    Set-Content -Path $cmdFile -Value $cmdContent -Encoding ASCII
    Msg "    ✅ 已安装: $cmdFile" "    ✅ Installed: $cmdFile"

    # Add to user PATH if not already there. The persistent write uses reg.exe (a native command,
    # CLM-safe) rather than [Environment]::SetEnvironmentVariable (a .NET static call WDAC forbids)
    # or Set-ItemProperty. Two hazards this avoids:
    #   1. Set-ItemProperty writes plain REG_SZ by default, DOWNGRADING a REG_EXPAND_SZ Path.
    #   2. Get-ItemProperty returns Path already EXPANDED; writing that back FREEZES
    #      %USERPROFILE%/%SystemRoot% tokens into literal paths.
    # So we read the RAW (unexpanded) value and its type via `reg query`, then write it back with
    # `reg add /t <type>` to preserve REG_EXPAND_SZ and the tokens. The presence check still uses
    # the EXPANDED value so a bin dir already present via a %VAR% token is not added twice.
    $expandedPath = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
    if ($expandedPath -notlike "*$binDir*") {
        $pathType = 'REG_EXPAND_SZ'
        $rawUserPath = ''
        $regOut = reg query "HKCU\Environment" /v Path 2>$null
        if ($LASTEXITCODE -eq 0) {
            foreach ($line in $regOut) {
                if ($line -match '^\s*Path\s+(REG_(?:EXPAND_)?SZ)\s+(.*)$') {
                    $pathType = $Matches[1]
                    $rawUserPath = $Matches[2]
                    break
                }
            }
        }
        # Never drop the existing PATH: if reg query yielded nothing usable, fall back to the
        # expanded value (worst case re-freezes tokens, but preserves all entries).
        if (-not $rawUserPath -and $expandedPath) { $rawUserPath = $expandedPath }
        $newPath = if ($rawUserPath) { "$binDir;$rawUserPath" } else { $binDir }
        reg add "HKCU\Environment" /v Path /t $pathType /d "$newPath" /f | Out-Null
        # Best-effort broadcast so already-open Explorer-spawned terminals refresh their PATH
        # without a re-login: [Environment]::SetEnvironmentVariable persists AND sends
        # WM_SETTINGCHANGE. It is a .NET static call CLM forbids, so swallow failures — the reg add
        # above already persisted the typed value. $newPath still carries raw %VAR% tokens, so on
        # non-CLM hosts .NET also writes REG_EXPAND_SZ (no downgrade).
        try { [Environment]::SetEnvironmentVariable('Path', $newPath, 'User') } catch {}
        Msg "    已将 $binDir 添加到用户 PATH" "    Added $binDir to user PATH"
        $env:Path = "$binDir;$env:Path"
    }
    Write-Host ""
}

# ============================================================
# Version helpers
# ============================================================
function Get-InstalledVersion {
    $cacheDir = $CACHE_DIR
    $currentFile = Join-Path $cacheDir "current"
    $versionsDir = Join-Path $cacheDir "versions"

    if (Test-Path $currentFile) {
        $dir = (Get-Content $currentFile -ErrorAction SilentlyContinue).Trim()
        $vf = Join-Path $versionsDir "$dir\VERSION"
        if ($dir -and (Test-Path $vf)) {
            $content = Get-Content $vf
            foreach ($line in $content) {
                if ($line -match "^version=(.+)") { return $Matches[1] }
            }
        }
    }

    $vf = Join-Path $script:PERMANENT_DIR "VERSION"
    if (Test-Path $vf) {
        $content = Get-Content $vf
        foreach ($line in $content) {
            if ($line -match "^version=(.+)") { return $Matches[1] }
        }
    }
    return ""
}

function Get-VersionFromDir {
    param([string]$dir)
    $vf = Join-Path $dir "VERSION"
    if (Test-Path $vf) {
        $content = Get-Content $vf
        foreach ($line in $content) {
            if ($line -match "^version=(.+)") { return $Matches[1] }
        }
    }
    return ""
}

function Get-CommitFromDir {
    param([string]$dir)
    $vf = Join-Path $dir "VERSION"
    if (Test-Path $vf) {
        $content = Get-Content $vf
        foreach ($line in $content) {
            if ($line -match "^git_commit=(.+)") { return $Matches[1] }
        }
    }
    return ""
}

function Show-VersionInfo {
    param([string]$dir)
    $vf = Join-Path $dir "VERSION"
    if (Test-Path $vf) {
        $v = ""; $c = ""; $t = ""
        $content = Get-Content $vf
        foreach ($line in $content) {
            if ($line -match "^version=(.+)") { $v = $Matches[1] }
            if ($line -match "^git_commit=(.+)") { $c = $Matches[1] }
            if ($line -match "^build_time=(.+)") { $t = $Matches[1] }
        }
        return "v${v} (${c}, ${t})"
    }
    return "unknown"
}

# ============================================================
# Print summary
# ============================================================
function Print-Summary {
    param([string]$action)
    $configFile = Join-Path $DataDir "config.json"
    Write-Host "============================================================"
    $ver = Show-VersionInfo $script:PERMANENT_DIR
    switch ($action) {
        "install" { Msg "✅ 安装完成！版本: $ver" "✅ Installation complete! Version: $ver" }
        "upgrade" { Msg "✅ 升级完成！版本: $ver" "✅ Upgrade complete! Version: $ver" }
    }
    Write-Host ""
    Msg "配置文件: $configFile" "Config file: $configFile"
    Msg "数据目录: $DataDir" "Data directory: $DataDir"
    Msg "Hook 目录: $DataDir\hooks" "Hooks directory: $DataDir\hooks"
    Write-Host ""

    if ($SlsEndpoint) {
        Msg "SLS 后端: $SlsEndpoint" "SLS backend: $SlsEndpoint"
        if ($SlsProject)  { Msg "   项目: $SlsProject" "   Project: $SlsProject" }
        if ($SlsLogstore) { Msg "   日志库: $SlsLogstore" "   Logstore: $SlsLogstore" }
        Write-Host ""
    }

    Msg "命令:" "Commands:"
    Write-Host "   loongsuite-pilot          # 查看状态 / Status"
    Write-Host "   loongsuite-pilot info     # 版本与配置 / Version & config"
    Write-Host ""
    Msg "提示: 请新开一个终端后再使用 loongsuite-pilot 命令 (WDAC/受限环境可能需注销重登)。" `
        "Tip: open a NEW terminal before using the loongsuite-pilot command (a WDAC/locked-down environment may require signing out and back in)."
    Write-Host "============================================================"
}

# >>> pilot-restart-stale-collector >>>
# Displace a collector that outlived Stop-PilotService and therefore still serves the
# PREVIOUS version dir. `start` is deliberately a no-op when a collector is already
# running, and on a re-install one usually is: Stop-PilotService only ends the current
# task instance, and Task Scheduler (or the updater's own collector watchdog) relaunches
# it within seconds -- while `current` still names the old version dir, because
# Deploy-Package writes the new one only after Ensure-NodeModules. collector-daemon.js
# resolves `current` exactly once at startup, so that survivor keeps running the old
# dist forever, while `status` reads `current` and confidently reports the NEW version.
# Nothing crashes and nothing logs: the install says "Service started" and the bytes the
# user just installed are simply never loaded. Measured on a re-install where the
# survivor started 30s before the new version dir even existed.
#
# This became silent only once re-installs stopped overwriting the live version dir (pinned
# by tests/unit/deploy/installer-version-dir-not-overwritten.test.mjs): while Deploy-Package still
# did Remove-Item on it, the same survivor died with ERR_MODULE_NOT_FOUND and got restarted
# onto the new version, so the bug announced itself. Keeping the old dir is right; this is
# the other half of it.
#
# restart-collector (not restart) is what the updater uses after deploying a version: it
# stops the collector unconditionally, kills orphans, then re-registers and starts it, and
# it leaves the updater alone. Skipped when $priorVersion is empty -- a fresh install has
# no survivor to displace, and `start` just launched the collector from the new `current`.
#
# Skipped again when `start` did not say "already running". That line (Cmd-Start, off
# Get-CollectorRuntime or the pid file) is the only evidence a survivor was there; without
# it `start` launched the collector itself, from the new `current`, and there is nothing
# stale to displace. The bounce is not free either: replacing a task the running principal
# cannot write to is denied, and because callers treat a failed displacement as a failed
# deploy, an unnecessary one can roll back an upgrade whose collector had come up correctly.
# Callers pass the captured start output, hence Out-String -- it arrives as lines. Passing
# nothing would silently turn this whole block back into a no-op, so every call site has to
# pass a variable it filled from `start`, pinned by
# tests/unit/deploy/installer-restart-stale-collector.test.mjs.
#
# $serviceEntry is whichever entry point the caller already resolved: the .ps1 needs
# powershell.exe -File, the .cmd wrapper is invoked directly. Branching here rather than at
# the call sites keeps this block byte-identical across the three installers.
#
# Returns $true when there is nothing to displace or the displacement succeeded, $false with
# the reason in $script:PILOT_LAST_RESTART_ERR otherwise. Native commands do not throw on a
# nonzero exit, so $LASTEXITCODE is the only signal there is -- and discarding it put the
# failure right back where this block came from. Cmd-RestartCollector exits 1 when the node
# runtime cannot be resolved, when the bootstrap entry is missing, and when the service
# manager refuses to restart a non-degraded install; in every one of those the survivor is
# still running the OLD version dir. Callers must not print success on a $false: `status`
# resolves `current`, which the survivor answers to exactly as well as the new collector
# would, so "is running" cannot tell the two apart. That is the entire bug.
function Restart-StaleCollector {
    param([string]$serviceEntry, [string]$priorVersion, $startOutput = "")
    $script:PILOT_LAST_RESTART_ERR = ""
    if (-not $priorVersion) { return $true }
    if (-not $serviceEntry) { return $true }
    if (-not (Test-Path $serviceEntry)) { return $true }
    if (($startOutput | Out-String) -notmatch "already running") { return $true }
    # Locally forced to Continue: with 2>&1 in effect a caller left on Stop turns the first
    # stderr line into a NativeCommandError, which would report a successful restart as a
    # failure. restart-collector writes progress to stderr on purpose.
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($serviceEntry -match '\.ps1$') {
            $restartOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $serviceEntry restart-collector 2>&1
        } else {
            $restartOut = & $serviceEntry restart-collector 2>&1
        }
        if ($LASTEXITCODE -eq 0) { return $true }
        $script:PILOT_LAST_RESTART_ERR = "restart-collector (exit $LASTEXITCODE): $(($restartOut | Out-String).Trim())"
        return $false
    } catch {
        $script:PILOT_LAST_RESTART_ERR = "restart-collector failed to run: $($_.Exception.Message)"
        return $false
    } finally {
        $ErrorActionPreference = $prevEAP
    }
}
# <<< pilot-restart-stale-collector <<<

# ============================================================
# Stop matching daemons and their launchers
# ============================================================
function Get-PilotDaemonProcesses {
    $root = (Convert-Path -LiteralPath $CACHE_DIR).TrimEnd('\') + '\'
    $trackedPids = foreach ($file in @('loongsuite-pilot.pid', 'loongsuite-pilot-updater.pid')) {
        $pidFile = Join-Path $DataDir $file
        if (Test-Path -LiteralPath $pidFile) { ([string](Get-Content -LiteralPath $pidFile -Raw)).Trim() }
    }
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'wscript.exe' OR Name = 'powershell.exe'" -ErrorAction Stop) {
        $commandLine = [string]$process.CommandLine
        if (-not $commandLine -and "$($process.ProcessId)" -in $trackedPids) {
            throw "Cannot verify the command line of tracked Pilot process $($process.ProcessId)."
        }
        $entryPattern = if ($process.Name -ieq 'powershell.exe') {
            '(?:^|\s)-File\s+(?:"([^"]+)"|(\S+))\s*$'
        } else {
            '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s*$'
        }
        if ($commandLine -notmatch $entryPattern) { continue }
        $entry = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        $entry = $entry.Replace('/', '\')
        if (-not $entry.ToLower().StartsWith($root.ToLower())) { continue }
        $relative = $entry.Substring($root.Length)
        $owned = switch ($process.Name) {
            'node.exe' { $relative -match '^(?:bin\\(?:collector|updater)-daemon\.js|(?:package|versions\\[^\\]+)\\(?:scripts\\(?:collector|updater)-daemon\.js|dist\\(?:updater\\)?index\.js))$' }
            'wscript.exe' { $relative -match '^bin\\(?:collector|updater)-launch\.vbs$' }
            'powershell.exe' { $relative -match '^bin\\(?:(?:collector|updater)-background|restart-updater-delayed)\.ps1$' }
        }
        if ($owned) { $process }
    }
}

function Stop-PilotService {
    $deadline = (Get-Date).AddSeconds(15)
    do {
        $processes = @(Get-PilotDaemonProcesses)
        if ($processes.Count -eq 0) { return }
        foreach ($process in $processes) {
            try {
                Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
            } catch {
                if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) { throw }
            }
        }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    throw "Pilot collector/updater or launcher is still running. Installation files were preserved."
}

# Export after Stop-PilotService, before Deploy-Package can replace the current
# version. Unlike Unix, this installer stops processes without calling the CLI.
function Export-PilotCheckpoint {
    if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'logs/input-state.json.changes') -ErrorAction Stop)) { return }
    $current = (Get-Content -LiteralPath (Join-Path $CACHE_DIR 'current') -Raw -ErrorAction Stop).Trim()
    $helper = Join-Path $CACHE_DIR "versions/$current/dist/checkpoint-export.cjs"
    if (-not (Test-Path -LiteralPath $helper)) { throw "Missing outgoing checkpoint exporter" }
    & $script:NODE_BIN $helper $DataDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to export input checkpoint before deployment" }
}

function Enter-PilotInstallationGuard {
    $directory = Join-Path $CACHE_DIR 'installation-in-progress'
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $marker = Join-Path $directory "$PID"
    New-Item -ItemType File -Path $marker -Force | Out-Null
    try {
        $processIds = @(Get-Process | ForEach-Object { "$($_.Id)" })
        $otherInstaller = Get-ChildItem -LiteralPath $directory -File |
            Where-Object { $_.Name -ne "$PID" -and $_.Name -in $processIds }
        if ($otherInstaller) { throw "Another Pilot installer is running. Wait for it to finish." }
        return $marker
    } catch {
        Remove-PilotPathQuietly $marker
        throw
    }
}

# >>> pilot-hold-tasks-during-deploy >>>
# Stop-PilotService only ends the current task instance. The updater task has a
# repeating trigger every 5 minutes plus RestartCount, so it comes back while
# Deploy-Package is still filling a versions/ directory that neither current nor
# previous names. gcOldVersions then deletes that directory. Disable-ScheduledTask
# writes Enabled=false on the task definition and actually holds that relaunch;
# Stop-ScheduledTask does not.
#
# Callers Disable BEFORE Stop-PilotService. Disable does not kill a running
# instance, so Stop is still required, but Stop-Process -Force while the task
# is still Enabled can arm RestartCount (collector interval is 1 minute).
# Closing the definition first means a stop cannot be scheduled as a restart.
#
# Disable is a write, so it can fail with Access is denied: a -RunLevel Limited
# task grants its own principal only Read, Synchronize, and an elevated first
# install leaves the tasks owned by Administrators (same ACL that makes uninstall
# fail to delete them). A failed disable aborts before deployment. Track only
# names we actually disabled so Enable cannot turn on a task we never held.
#
# Enable lives in finally and is idempotent. Start stays on the success path: a
# failed postinstall must not launch a collector whose hooks were never written.
# Keep this block byte-identical across every .ps1 installer that carries it.
$script:PILOT_HELD_TASKS = @()

function Get-PilotDeployTaskNames {
    $userTag = Get-PilotUserTag
    @("LoongsuitePilot-$userTag", "LoongsuitePilotUpdater-$userTag")
}

function Disable-PilotScheduledTasksDuringDeploy {
    $tasks = @(Get-PilotOwnedScheduledTasks)
    foreach ($task in $tasks) {
        if ($task.Settings.Enabled -eq $false) { continue }
        try {
            Disable-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction Stop | Out-Null
            $script:PILOT_HELD_TASKS += $task
        } catch {
            throw "Could not disable scheduled task $($task.TaskName): $($_.Exception.Message). If access is denied, run uninstall in an elevated PowerShell under the same account, then run install in a regular PowerShell."
        }
    }
    foreach ($task in @(Get-PilotOwnedScheduledTasks)) {
        if ($task.Settings.Enabled -ne $false) {
            throw "Scheduled task $($task.TaskName) is still enabled. Installation files were preserved."
        }
        $wasActive = $tasks | Where-Object {
            $_.TaskName -eq $task.TaskName -and $_.TaskPath -eq $task.TaskPath -and $_.State -in @('Running', 'Queued')
        }
        if ($wasActive -or $task.State -in @('Running', 'Queued')) {
            Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction Stop | Out-Null
        }
    }
    if ($script:PILOT_HELD_TASKS.Count -gt 0) {
        $taskNames = $script:PILOT_HELD_TASKS.TaskName -join ', '
        Msg "    已禁用计划任务（部署期间）: $taskNames" "    Disabled scheduled tasks: $taskNames"
    }
}

function Enable-PilotScheduledTasksAfterDeploy {
    $stillHeld = @()
    foreach ($task in $script:PILOT_HELD_TASKS) {
        try {
            Enable-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction Stop | Out-Null
        } catch {
            Msg "    ⚠️  无法重新启用计划任务 $($task.TaskName): $($_.Exception.Message)" `
                "    ⚠️  Could not re-enable scheduled task $($task.TaskName): $($_.Exception.Message)"
            $stillHeld += $task
        }
    }
    $script:PILOT_HELD_TASKS = $stillHeld
}
# <<< pilot-hold-tasks-during-deploy <<<

# ============================================================
# GC old versions
# ============================================================
function GC-OldVersions {
    $cacheDir = $CACHE_DIR
    $versionsDir = Join-Path $cacheDir "versions"
    $currentFile = Join-Path $cacheDir "current"
    $previousFile = Join-Path $cacheDir "previous"

    if (-not (Test-Path $versionsDir)) { return }

    $keepCurrent = ""; $keepPrevious = ""
    if (Test-Path $currentFile) { $keepCurrent = (Get-Content $currentFile -ErrorAction SilentlyContinue).Trim() }
    if (Test-Path $previousFile) { $keepPrevious = (Get-Content $previousFile -ErrorAction SilentlyContinue).Trim() }

    Get-ChildItem $versionsDir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Name -ne $keepCurrent -and $_.Name -ne $keepPrevious) {
            Remove-Item $_.FullName -Recurse -Force
        }
    }
}

# ============================================================
# Remove hook configs
# ============================================================
# Qwen Code accepts comments and trailing commas. Use the current package's
# JSONC editor and delete only the matching commands inside mixed hook groups.
function Remove-QwenCodeHooks {
    $cfg = Join-Path $env:USERPROFILE ".qwen\settings.json"
    if (-not (Test-Path -LiteralPath $cfg -PathType Leaf)) { return }
    if (-not (Select-String -LiteralPath $cfg -SimpleMatch 'qwen-code-cli-loongsuite-pilot-hook.' -Quiet -ErrorAction Stop)) { return }
    if (-not $script:NODE_BIN) { throw "Node.js is required to remove Pilot hooks from Qwen Code." }
    $packageDir = Join-Path $CACHE_DIR 'package'
    $pointer = Join-Path $CACHE_DIR 'current'
    if (Test-Path -LiteralPath $pointer) {
        $name = (Get-Content -LiteralPath $pointer -Raw -ErrorAction Stop).Trim()
        if (-not $name -or $name -match '[/\\]' -or $name -in @('.', '..')) { throw "Invalid current pointer" }
        $packageDir = Join-Path $CACHE_DIR "versions\$name"
    }
    $global:LASTEXITCODE = 1
    & $script:NODE_BIN -e @'
const fs = require('fs');
const path = require('path');
const [file, pkg] = process.argv.slice(1);
const raw = fs.readFileSync(file, 'utf8');
const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
let text = raw.slice(bom.length);
const parser = path.join(pkg, 'node_modules', 'jsonc-parser');
const jsonc = fs.existsSync(parser) ? require(parser) : null;
function parse(source) {
  if (!jsonc) return JSON.parse(source);
  const errors = [];
  const data = jsonc.parse(source, errors, {allowTrailingComma: true});
  if (errors.length) throw new Error('Invalid Qwen Code settings');
  return data;
}
const data = parse(text);
const owned = hook => typeof hook?.command === 'string' &&
  /(?:^|[\\/])qwen-code-cli-loongsuite-pilot-hook\.(?:ps1|sh)(?=[\x22'\s]|$)/i.test(hook.command);
function remove(keys, values, index) {
  if (jsonc) {
    // Remove the value and just one comma. Keep adjacent comments and
    // handle a final item with or without a trailing comma.
    const array = jsonc.findNodeAtLocation(jsonc.parseTree(text, [], {allowTrailingComma: true}), keys);
    const node = array.children[index];
    const edits = [{offset: node.offset, length: node.length, content: ''}];
    const scanner = jsonc.createScanner(text, true);
    scanner.setPosition(node.offset + node.length);
    if (scanner.scan() === jsonc.SyntaxKind.CommaToken) {
      edits.push({offset: scanner.getTokenOffset(), length: 1, content: ''});
    } else if (index > 0) {
      const previous = array.children[index - 1];
      scanner.setPosition(previous.offset + previous.length);
      if (scanner.scan() !== jsonc.SyntaxKind.CommaToken) throw new Error('Missing JSONC separator');
      edits.push({offset: scanner.getTokenOffset(), length: 1, content: ''});
    }
    text = jsonc.applyEdits(text, edits);
  }
  values.splice(index, 1);
}
let changed = false;
for (const [event, entries] of Object.entries(data?.hooks ?? {})) {
  if (!Array.isArray(entries)) continue;
  for (let i = entries.length - 1; i >= 0; i--) {
    const nested = Array.isArray(entries[i]?.hooks) ? entries[i].hooks : [];
    if (owned(entries[i]) || (nested.length && nested.every(owned))) {
      remove(['hooks', event], entries, i);
      changed = true;
    } else {
      for (let j = nested.length - 1; j >= 0; j--) {
        if (!owned(nested[j])) continue;
        remove(['hooks', event, i, 'hooks'], nested, j);
        changed = true;
      }
    }
  }
}
if (changed) {
  if (!jsonc) text = JSON.stringify(data, null, 2) + '\n';
  parse(text);
  if (fs.readFileSync(file, 'utf8') !== raw) throw new Error('Qwen Code settings changed during cleanup');
  fs.writeFileSync(file, bom + text);
}
'@ $cfg $packageDir
    if ($LASTEXITCODE -ne 0) { throw "Uninstallation incomplete. Qwen Code hook cleanup failed. Installation files retained." }
}

function Remove-HookConfigs {
    Remove-QwenCodeHooks
    $hookNames = @('-loongsuite-pilot-hook.', 'interceptor-hook.', 'interceptor-qwenworkcn-hook.')
    $configs = @(
        (Join-Path $env:USERPROFILE ".cursor\hooks.json"),
        (Join-Path $env:USERPROFILE ".qoder\settings.json"),
        (Join-Path $env:USERPROFILE ".qoder-cn\settings.json"),
        (Join-Path $env:USERPROFILE ".qoderwork\settings.json"),
        (Join-Path $env:USERPROFILE ".qoderworkcn\settings.json"),
        (Join-Path $env:USERPROFILE ".qwenworkcn\settings.json"),
        (Join-Path $env:USERPROFILE ".claude\settings.json"),
        (Join-Path $env:USERPROFILE ".kiro\agents\pilot-kiro.json"),
        (Join-Path $env:USERPROFILE ".trae-cn\hooks.json"),
        (Join-Path $env:USERPROFILE ".workbuddy\settings.json")
    )

    foreach ($cfg in $configs) {
        if (-not (Test-Path $cfg)) { continue }
        $short = $cfg.Replace($env:USERPROFILE, "~")
        # Same guard Remove-OpenClawPlugin and Remove-OtelPlugin already carry, and the
        # reason uninstall may now reach this function without a Node: without it the
        # call below runs as & "" against a hook config that then goes unreported.
        if (-not (Select-String -LiteralPath $cfg -SimpleMatch -Pattern $hookNames -Quiet -ErrorAction Stop)) { continue }
        if (-not $script:NODE_BIN) {
            throw "Uninstallation incomplete: Node.js is required to remove Pilot hooks from $short. Installation files were preserved."
        }

        # Saved and restored around the try, not inside it: a throw from the native call
        # (an install-dir node-bin pin that no longer exists, say) used to skip the
        # restore and leave the whole rest of uninstall running at "Continue", where the
        # later fail-fast checks stop failing fast.
        $prevEAP = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $script:NODE_BIN -e @'
const fs = require('fs');
const [cfg, dataDir, home] = process.argv.slice(1);
try {
  const raw = fs.readFileSync(cfg, 'utf-8');
  const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  // Match the command generated by HookStrategy, not paths mentioned in other commands.
  const normalize = value => value.replace(/\\/g, '/').toLowerCase();
  const roots = [dataDir, home + '/.loongsuite-pilot', '~/.loongsuite-pilot']
    .map(dir => normalize(dir).replace(/\/+$/, '') + '/hooks/');
  const wrapper = /^(?:(?:claude-code|cursor|kiro-cli|qoder|qodercn|qoderwork|qoderworkcn|qwenworkcn|trae-cn|workbuddy)-loongsuite-pilot-hook|interceptor(?:-qwenworkcn)?-hook)[.](?:ps1|sh)(?=[\x22'\s]|$)/;
  const owned = command => {
    if (typeof command !== 'string') return false;
    const script = normalize(command.trimStart())
      .replace(/^powershell(?:[.]exe)?\s+(?:-noprofile\s+)?(?:-noninteractive\s+)?(?:-executionpolicy\s+bypass\s+)?-file\s+/, '')
      .replace(/^[\x22']/, '');
    return roots.some(root => script.startsWith(root) && wrapper.test(script.slice(root.length)));
  };
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== 'object') process.exit(0);
  let changed = false;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const filtered = entries.filter(e => {
      if (!e || typeof e !== 'object') return true;
      if (owned(e.command)) { changed = true; return false; }
      if (!Array.isArray(e.hooks)) return true;
      const kept = e.hooks.filter(h => !owned(h && h.command));
      if (kept.length === e.hooks.length) return true;
      changed = true;
      e.hooks = kept;
      return kept.length > 0;
    });
    if (filtered.length === 0) { delete hooks[event]; changed = true; }
    else hooks[event] = filtered;
  }
  if (Object.keys(hooks).length === 0) {
    delete data.hooks;
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(cfg, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  }
} catch(e) { process.stderr.write(e.message); process.exit(1); }
'@ $cfg $DataDir $env:USERPROFILE 2>$null
            if ($LASTEXITCODE -ne 0) { throw "Node exited with code $LASTEXITCODE" }
            Msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short"
        } catch {
            throw "Uninstallation incomplete: could not remove Pilot hooks from $short. Installation files were preserved. $($_.Exception.Message)"
        } finally {
            $ErrorActionPreference = $prevEAP
        }
    }
}

function Remove-WorkBuddyAIHookConfig {
    $cfg = Join-Path $env:USERPROFILE ".workbuddy-ai\settings.json"
    if (-not (Test-Path -LiteralPath $cfg)) { return }
    if (-not (Select-String -LiteralPath $cfg -SimpleMatch "workbuddy-loongsuite-pilot-hook.ps1" -Quiet)) { return }
    if (-not $script:NODE_BIN) { throw "WorkBuddy AI hook cleanup requires Node.js" }
    $wrapper = Join-Path $DataDir "hooks\workbuddy-loongsuite-pilot-hook.ps1"
    # The standalone installer can uninstall versions that predate WorkBuddy AI.
    # Pass ASCII source on stdin to avoid PowerShell 5.1 native argument quoting.
    $cleanup = @'
const { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const [config, wrapper, platform] = process.argv.slice(2);

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

/** Match only this installation's WorkBuddy AI wrapper and arguments. */
function removeWorkBuddyAIHooks(data, script, windows) {
  if (!data?.hooks || typeof data.hooks !== 'object') return false;
  if (windows) script = script.replace(/\\/g, '/');
  const posix = /^[a-zA-Z0-9_./:-]+$/.test(script) ? script : `'${script.replace(/'/g, `'"'"'`)}'`;
  const prefix = windows
    ? `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}"`
    : posix;
  let changed = false;
  for (const event of EVENTS) {
    const groups = data.hooks[event];
    if (!Array.isArray(groups)) continue;
    const subcommand = event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    const owned = new Set([prefix, script,
      ...(windows ? [`powershell -NoProfile -ExecutionPolicy Bypass -File ${script}`] : []),
    ].map(command => `${command} workbuddy-ai ${subcommand}`));
    const next = groups.flatMap(group => {
      if (!Array.isArray(group?.hooks)) return [group];
      const keep = group.hooks.filter(h => !owned.has(h?.command));
      if (keep.length === group.hooks.length) return [group];
      changed = true;
      return keep.length ? [{ ...group, hooks: keep }] : [];
    });
    if (next.length) data.hooks[event] = next;
    else if (groups.length) delete data.hooks[event];
  }
  if (changed && Object.keys(data.hooks).length === 0) delete data.hooks;
  return changed;
}

const target = realpathSync(config);
const data = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
if (removeWorkBuddyAIHooks(data, wrapper, platform === 'win32')) {
  const temporary = `${target}.pilot-cleanup-${randomUUID()}`;
  const mode = statSync(target).mode & 0o777;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, target);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
'@
    $cleanup | & $script:NODE_BIN - $cfg $wrapper win32
    if ($LASTEXITCODE -ne 0) { throw "WorkBuddy AI hook cleanup failed" }
}

# CodeBuddy CLI registers five fail-open hooks in ~/.codebuddy/settings.json
# (nested format, kebab-case subcommands). Remove only the commands this
# installation wrote — third-party hooks in the same file must survive. Stable
# wrapper-name matching keeps custom LOONGSUITE_PILOT_DATA_DIR installs
# uninstallable; the nested-group shape mirrors Remove-WorkBuddyAIHookConfig.
function Remove-CodeBuddyHookConfig {
    $cfg = Join-Path $env:USERPROFILE ".codebuddy\settings.json"
    if (-not (Test-Path -LiteralPath $cfg)) { return }
    if (-not (Select-String -LiteralPath $cfg -SimpleMatch "codebuddy-loongsuite-pilot-hook" -Quiet)) { return }
    if (-not $script:NODE_BIN) { throw "CodeBuddy hook cleanup requires Node.js" }
    # The manifest's hookCommand is the .sh wrapper on every platform
    # (agents.d/codebuddy.json has no winShell); formatHookCommand appends the
    # kebab-case subcommand to it verbatim on Windows too, so settings.json
    # carries `<data>/hooks/codebuddy-loongsuite-pilot-hook.sh <sub>` — no
    # powershell prefix, no agent-id argument.
    $wrapper = Join-Path $DataDir "hooks\codebuddy-loongsuite-pilot-hook.sh"
    $cleanup = @'
const { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const [config, wrapper, platform] = process.argv.slice(2);

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

/** Match only this installation's CodeBuddy wrapper and arguments. */
function removeCodeBuddyHooks(data, script, windows) {
  if (!data?.hooks || typeof data.hooks !== 'object') return false;
  // The deploy side writes the bare wrapper path plus the kebab-case
  // subcommand (formatHookCommand leaves the .sh hookCommand untouched on
  // Windows; the manifest has no winShell). $PILOT_DATA expands to a
  // backslash path there, so both separator spellings are the installed
  // command; anything else (quoting, prefixes, extra arguments) is not ours
  // to touch.
  const owned = new Set();
  for (const event of EVENTS) {
    const subcommand = event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    owned.add(`${script} ${subcommand}`);
    if (windows) owned.add(`${script.replace(/\\/g, '/')} ${subcommand}`);
  }
  let changed = false;
  for (const event of EVENTS) {
    const groups = data.hooks[event];
    if (!Array.isArray(groups)) continue;
    const next = groups.flatMap(group => {
      if (!Array.isArray(group?.hooks)) return [group];
      const keep = group.hooks.filter(h => {
        const command = h?.command;
        if (typeof command !== 'string') return true;
        // Exact owned commands only; a third-party command that merely
        // mentions the wrapper survives.
        return !owned.has(command);
      });
      if (keep.length === group.hooks.length) return [group];
      changed = true;
      return keep.length ? [{ ...group, hooks: keep }] : [];
    });
    if (next.length) data.hooks[event] = next;
    else if (groups.length) delete data.hooks[event];
  }
  if (changed && Object.keys(data.hooks).length === 0) delete data.hooks;
  return changed;
}

const target = realpathSync(config);
const data = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
if (removeCodeBuddyHooks(data, wrapper, platform === 'win32')) {
  const temporary = `${target}.pilot-cleanup-${randomUUID()}`;
  const mode = statSync(target).mode & 0o777;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, target);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
'@
    $cleanup | & $script:NODE_BIN - $cfg $wrapper win32
    if ($LASTEXITCODE -ne 0) { throw "CodeBuddy hook cleanup failed" }
}

# Grok Build's hook file is Pilot-owned, but still preserve any third-party
# entries that may have been added to it. Stable script-name matching also
# works when Pilot was installed with a custom data directory.
function Remove-GrokBuildHookConfig {
    $grokHome = if ($env:GROK_HOME) { $env:GROK_HOME } else { Join-Path $env:USERPROFILE ".grok" }
    $cfg = Join-Path $grokHome "hooks\loongsuite-pilot.json"
    $stateFile = Join-Path $DataDir "deployed-agents.json"
    if ($script:NODE_BIN -and (Test-Path -LiteralPath $stateFile)) {
        $prevEAP = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            $persisted = & $script:NODE_BIN -e @'
const fs = require("fs");
const path = require("path");
try {
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const value = state?.["grok-build"]?.hookSettingsPath;
  if (typeof value === "string" && path.isAbsolute(value)) process.stdout.write(value);
} catch {}
'@ $stateFile 2>$null
        } finally {
            $ErrorActionPreference = $prevEAP
        }
        if ($persisted) { $cfg = [string]$persisted }
    }
    if (-not (Test-Path -LiteralPath $cfg)) { return }
    if (-not $script:NODE_BIN) {
        Msg "    ⚠️  跳过: ~/.grok/hooks/loongsuite-pilot.json (无 Node.js，请手动清理 Grok Build Pilot hook)" `
            "    ⚠️  Skipped: ~/.grok/hooks/loongsuite-pilot.json (Node.js unavailable; remove the Grok Build Pilot hook manually)"
        return
    }

    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $result = & $script:NODE_BIN -e @'
const fs = require("fs");
const cfg = process.argv[1];
const owned = value => typeof value === "string"
  && /(?:^|[\\/])grok-build-loongsuite-pilot-hook\.(?:sh|ps1)(?:"|\s|$)/i.test(value);
try {
  const data = JSON.parse(fs.readFileSync(cfg, "utf8"));
  const hooks = data && typeof data.hooks === "object" && data.hooks ? data.hooks : null;
  if (!hooks) { process.stdout.write("nochange"); process.exit(0); }
  let changed = false;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept = [];
    for (const entry of entries) {
      if (owned(entry && entry.command)) { changed = true; continue; }
      if (entry && Array.isArray(entry.hooks)) {
        const nested = entry.hooks.filter(hook => !owned(hook && hook.command));
        if (nested.length !== entry.hooks.length) changed = true;
        if (entry.hooks.length > 0 && nested.length === 0) continue;
        kept.push({ ...entry, hooks: nested });
      } else {
        kept.push(entry);
      }
    }
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (!changed) { process.stdout.write("nochange"); process.exit(0); }
  if (Object.keys(hooks).length === 0) delete data.hooks;
  if (Object.keys(data).length === 0) {
    fs.unlinkSync(cfg);
  } else {
    const tmp = `${cfg}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, cfg);
  }
  process.stdout.write("cleaned");
} catch (error) {
  process.stderr.write(error.message); process.exit(1);
}
'@ $cfg 2>$null
    $exitCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEAP
    $result = ([string]($result -join "")).Trim()

    if ($exitCode -eq 0 -and $result -in @("cleaned", "nochange")) {
        Msg "    ✅ 已清理: ~/.grok/hooks/loongsuite-pilot.json" `
            "    ✅ Cleaned: ~/.grok/hooks/loongsuite-pilot.json"
    } else {
        Msg "    ⚠️  跳过: ~/.grok/hooks/loongsuite-pilot.json (需手动清理)" `
            "    ⚠️  Skipped: ~/.grok/hooks/loongsuite-pilot.json (manual cleanup needed)"
    }
}

# ============================================================
# Remove plugin-inject specs (OpenCode)
# ============================================================
# OpenCode uses deployMode "plugin-inject": a spec is written into its own
# config file's plugin array, not a shared settings.json. Remove-HookConfigs
# does not cover it, so clean it here to avoid a dangling spec.
function Remove-OpenCodePlugin {
    $configs = @(
        (Join-Path $env:USERPROFILE ".config\opencode\opencode.jsonc"),
        (Join-Path $env:USERPROFILE ".config\opencode\opencode.json"),
        (Join-Path $env:USERPROFILE ".config\opencode\config.json")
    )

    foreach ($cfg in $configs) {
        if (-not (Test-Path $cfg)) { continue }
        $short = $cfg.Replace($env:USERPROFILE, "~")

        if (-not $script:NODE_BIN) {
            Msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        }

        $result = & $script:NODE_BIN -e @'
const fs = require('fs');
const f = process.argv[1];
// Match legacy plugins/opencode/plugin.mjs only under this installation.
const normalize = value => {
  if (typeof value !== 'string') return '';
  let plain = value;
  if (plain.startsWith('file://')) {
    try {
      const url = new URL(plain);
      plain = decodeURIComponent(url.pathname);
      if (plain[0] === '/' && plain[2] === ':') plain = plain.slice(1);
      if (url.hostname && url.hostname !== 'localhost') {
        if (process.platform !== 'win32') return '';
        plain = '//' + url.hostname + plain;
      }
    } catch { return ''; }
  }
  plain = plain.split(String.fromCharCode(92)).join('/');
  while (plain.endsWith('/')) plain = plain.slice(0, -1);
  return process.platform === 'win32' ? plain.toLowerCase() : plain;
};
const dataDir = normalize(process.argv[2]);
const managed = dataDir ? dataDir + '/plugins/opencode' : null;
const isOurs = s => typeof s === 'string' && (
  s === 'loongsuite-pilot-opencode' || s.startsWith('loongsuite-pilot-opencode@') ||
  (managed !== null && (normalize(s) === managed || normalize(s) === managed + '/plugin.mjs'))
);
const entryStr = e => typeof e === 'string' ? e : (Array.isArray(e) ? String(e[0]) : (e?.package ?? ''));
const stripJsonc = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/[ \t]+\/\/.*$/gm, '');
try {
  const raw = fs.readFileSync(f, 'utf-8');
  let data, hadComments = false;
  try { data = JSON.parse(raw); }
  catch { data = JSON.parse(stripJsonc(raw)); hadComments = true; }
  let removed = 0;
  for (const key of ['plugin', 'plugins']) {
    if (!Array.isArray(data[key])) continue;
    const before = data[key].length;
    data[key] = data[key].filter(e => !isOurs(entryStr(e)));
    removed += before - data[key].length;
  }
  if (!removed) { process.stdout.write('nochange'); process.exit(0); }
  if (hadComments) fs.writeFileSync(f + '.bak', raw, 'utf-8');
  fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  process.stdout.write(hadComments ? 'cleaned-bak' : 'cleaned');
} catch (e) { process.stderr.write(e.message); process.exit(1); }
'@ $cfg $DataDir 2>$null

        switch ($result) {
            "cleaned"     { Msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" }
            "cleaned-bak" { Msg "    ✅ 已清理: $short (含注释,原文件备份为 $short.bak)" "    ✅ Cleaned: $short (had comments, original backed up to $short.bak)" }
            "nochange"    { }
            default       { Msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" }
        }
    }
}

function Remove-HermesPlugin {
    $candidates = @((Join-Path $script:PERMANENT_DIR 'dist/hermes-cleanup.cjs'))
    $currentFile = Join-Path $CACHE_DIR 'current'
    if (Test-Path -LiteralPath $currentFile) {
        $version = (Get-Content -LiteralPath $currentFile -Raw -Encoding UTF8).Trim()
        $candidates = @((Join-Path $CACHE_DIR "versions/$version/dist/hermes-cleanup.cjs")) + $candidates
    }
    foreach ($helper in $candidates) {
        if (-not (Test-Path -LiteralPath $helper)) { continue }
        $nodeBin = $script:NODE_BIN
        if (-not $nodeBin) {
            $node = Get-Command node -ErrorAction SilentlyContinue
            if ($node) { $nodeBin = $node.Source }
        }
        # Hermes keeps copies in its own homes; do not block uninstall or purge
        # when this optional cleanup cannot run.
        if (-not $nodeBin) {
            Write-Warning 'Hermes profile cleanup skipped: no usable Node.js; check for leftover managed Hermes plugins'
            return
        }
        $savedPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            & $nodeBin $helper $DataDir uninstall
            $cleanupExit = $LASTEXITCODE
        } finally { $ErrorActionPreference = $savedPreference }
        if ($cleanupExit -ne 0) {
            Write-Warning 'Hermes profile cleanup incomplete; check for leftover managed Hermes plugins'
        }
        return
    }

    # Legacy releases have no multi-profile cleanup helper.
    $hermesHome = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:USERPROFILE ".hermes" }
    $pluginDir = Join-Path $hermesHome "plugins\loongsuite-pilot"
    $stateFile = Join-Path $DataDir "deployed-agents.json"
    if (Test-Path $stateFile) {
        try {
            $state = Get-Content $stateFile -Raw | ConvertFrom-Json
            $recorded = $state.'hermes-agent'.targetDir
            if ($recorded -and [System.IO.Path]::IsPathRooted([string]$recorded)) {
                $pluginDir = [string]$recorded
            }
        } catch {
            # Fall back to the current HERMES_HOME-derived path.
        }
    }
    $marker = Join-Path $pluginDir ".loongsuite-pilot-managed.json"
    if (-not (Test-Path $marker)) { return }

    try {
        $meta = Get-Content $marker -Raw | ConvertFrom-Json
        if ($meta.owner -ne "loongsuite-pilot" -or $meta.agentId -ne "hermes-agent") {
            Msg "    ⚠️  保留未受 Pilot 管理的 Hermes 插件: $pluginDir" `
                "    ⚠️  Preserved unmanaged Hermes plugin: $pluginDir"
            return
        }
        $hermesCli = if ($env:HERMES_CLI) {
            $env:HERMES_CLI
        } else {
            Join-Path $hermesHome "hermes-agent\venv\Scripts\hermes.exe"
        }
        if (-not (Test-Path $hermesCli)) {
            $hermesCommand = Get-Command hermes -ErrorAction SilentlyContinue
            if ($hermesCommand) { $hermesCli = $hermesCommand.Source }
        }
        if (Test-Path $hermesCli) {
            & $hermesCli plugins disable loongsuite-pilot *> $null
        }
        Remove-Item $pluginDir -Recurse -Force
        Msg "    ✅ 已清理: $pluginDir" "    ✅ Cleaned: $pluginDir"
    } catch {
        Msg "    ⚠️  跳过: $pluginDir (需手动清理)" `
            "    ⚠️  Skipped: $pluginDir (manual cleanup needed)"
    }
}

# ============================================================
# Remove Pi Coding Agent extension injection
# ============================================================
function Remove-PiCodingAgentExtension {
    $piAgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $env:USERPROFILE ".pi\agent" }
    $cfg = Join-Path $piAgentDir "settings.json"
    $stateFile = Join-Path $DataDir "deployed-agents.json"
    if ($script:NODE_BIN -and (Test-Path -LiteralPath $stateFile)) {
        $prevEAP = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            $persisted = & $script:NODE_BIN -e @'
const fs = require("fs");
const path = require("path");
try {
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const value = state?.["pi-coding-agent"]?.pluginInjectConfigPath;
  if (typeof value === "string" && path.isAbsolute(value)) process.stdout.write(value);
} catch {}
'@ $stateFile 2>$null
        } finally {
            $ErrorActionPreference = $prevEAP
        }
        if ($persisted) { $cfg = [string]$persisted }
    }
    $short = $cfg.Replace($env:USERPROFILE, "~")

    if (-not $script:NODE_BIN) {
        Msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
        return
    }

    $result = & $script:NODE_BIN -e @'
const fs = require('fs');
const path = require('path');
const defaultConfig = process.argv[1];
const dataDir = process.argv[2];
const targets = [{ configPath: defaultConfig, markers: ['loongsuite-pilot-pi-coding-agent', 'plugins/pi-coding-agent/index.mjs'] }];
const resolveValue = value => typeof value === 'string'
  ? value.replace(/^~(?=[\\/])/, process.env.USERPROFILE || '').replaceAll('$PILOT_DATA', dataDir)
  : value;
const stripJsoncComments = text => {
  let result = '';
  let index = 0;
  let inString = false;
  let escape = false;
  while (index < text.length) {
    const ch = text[index];
    if (inString) {
      result += ch;
      if (escape) escape = false;
      else if (ch.charCodeAt(0) === 92) escape = true;
      else if (ch === '"') inString = false;
      index++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      index++;
      continue;
    }
    if (ch === '/' && text[index + 1] === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n') index++;
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      index += 2;
      while (index + 1 < text.length && !(text[index] === '*' && text[index + 1] === '/')) index++;
      index += 2;
      continue;
    }
    result += ch;
    index++;
  }
  return result;
};
const comparable = value => typeof value === 'string'
  ? value.split(String.fromCharCode(92)).join('/')
  : '';
const localDir = path.join(dataDir, 'agents.d.local');
try {
  for (const name of fs.existsSync(localDir) ? fs.readdirSync(localDir) : []) {
    if (!name.endsWith('.json')) continue;
    let def;
    try { def = JSON.parse(fs.readFileSync(path.join(localDir, name), 'utf8')); } catch { continue; }
    if (def?.piSdk?.schemaVersion !== 1 || !def?.pluginInject?.pluginId?.startsWith('loongsuite-pilot-pi-sdk-')) continue;
    const spec = resolveValue(def.pluginInject.pluginSpec);
    for (const configPath of def.pluginInject.configPaths || []) {
      targets.push({
        configPath: resolveValue(configPath),
        markers: [def.pluginInject.pluginId, spec, 'plugins/pi-coding-agent/agents/'].filter(Boolean),
      });
    }
  }
  let cleaned = 0;
  let skipped = 0;
  for (const target of targets) {
    if (!target.configPath || !fs.existsSync(target.configPath)) continue;
    try {
      const raw = fs.readFileSync(target.configPath, 'utf-8');
      const data = JSON.parse(stripJsoncComments(raw));
      if (!Array.isArray(data.extensions)) continue;
      const before = data.extensions.length;
      data.extensions = data.extensions.filter(entry => {
        const value = comparable(entry);
        return !target.markers.some(marker => value === comparable(marker) || value.includes(comparable(marker)));
      });
      if (data.extensions.length === before) continue;
      if (raw !== JSON.stringify(data, null, 2) + '\n') {
        try {
          fs.copyFileSync(target.configPath, target.configPath + '.bak', fs.constants.COPYFILE_EXCL);
        } catch (e) {
          if (e?.code !== 'EEXIST') throw e;
        }
      }
      fs.writeFileSync(target.configPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
      cleaned++;
    } catch {
      skipped++;
    }
  }
  process.stdout.write(cleaned > 0 ? (skipped > 0 ? 'partial' : 'cleaned') : (skipped > 0 ? 'skipped' : 'nochange'));
} catch (e) { process.stderr.write(e.message); process.exit(1); }
'@ $cfg $DATA_DIR 2>$null

    switch ($result) {
        "cleaned"  { Msg "    ✅ 已清理 Pi / PI SDK Agent 扩展配置" "    ✅ Cleaned Pi / PI SDK Agent extension configs" }
        "partial"  { Msg "    ⚠️  已清理可读取的 Pi 配置，部分损坏配置需手动清理" `
                         "    ⚠️  Cleaned readable Pi configs; some invalid configs need manual cleanup" }
        "skipped"  { Msg "    ⚠️  Pi 配置损坏，需手动清理" "    ⚠️  Invalid Pi configs skipped (manual cleanup needed)" }
        "nochange" { }
        default    { Msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" }
    }
}

# ============================================================
# Remove plugin-inject specs (MiMo Code)
# ============================================================
# MiMo Code uses deployMode "plugin-inject": a spec is written into its own
# config file's plugin array. Same shape as Remove-OpenCodePlugin but for
# ~/.config/mimocode/mimocode.json[c]. Without this, the spec survives
# uninstall and points at a (possibly purged) plugin.mjs.
function Remove-MimoCodePlugin {
    $configs = @(
        (Join-Path $env:USERPROFILE ".config\mimocode\mimocode.jsonc"),
        (Join-Path $env:USERPROFILE ".config\mimocode\mimocode.json")
    )

    foreach ($cfg in $configs) {
        if (-not (Test-Path $cfg)) { continue }
        $short = $cfg.Replace($env:USERPROFILE, "~")

        if (-not $script:NODE_BIN) {
            Msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        }

        $result = & $script:NODE_BIN -e @'
const fs = require('fs');
const f = process.argv[1];
const isOurs = s => typeof s === 'string' && (s.includes('loongsuite-pilot-mimo-code') || s.includes('plugins/mimo-code/plugin.mjs'));
const entryStr = e => typeof e === 'string' ? e : (Array.isArray(e) ? String(e[0]) : '');
const stripJsonc = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/[ \t]+\/\/.*$/gm, '');
try {
  const raw = fs.readFileSync(f, 'utf-8');
  let data, hadComments = false;
  try { data = JSON.parse(raw); }
  catch { data = JSON.parse(stripJsonc(raw)); hadComments = true; }
  const key = Array.isArray(data.plugins) ? 'plugins' : (Array.isArray(data.plugin) ? 'plugin' : null);
  if (!key) { process.stdout.write('nochange'); process.exit(0); }
  const before = data[key].length;
  data[key] = data[key].filter(e => !isOurs(entryStr(e)));
  if (data[key].length === before) { process.stdout.write('nochange'); process.exit(0); }
  if (hadComments) fs.writeFileSync(f + '.bak', raw, 'utf-8');
  fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  process.stdout.write(hadComments ? 'cleaned-bak' : 'cleaned');
} catch (e) { process.stderr.write(e.message); process.exit(1); }
'@ $cfg 2>$null

        switch ($result) {
            "cleaned"     { Msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" }
            "cleaned-bak" { Msg "    ✅ 已清理: $short (含注释,原文件备份为 $short.bak)" "    ✅ Cleaned: $short (had comments, original backed up to $short.bak)" }
            "nochange"    { }
            default       { Msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" }
        }
    }
}

# ============================================================
# Remove OpenClaw's nested plugin entry and load path.
# ============================================================
function Remove-OpenClawPlugin {
    $stateDir = if ($env:OPENCLAW_STATE_DIR) {
        $env:OPENCLAW_STATE_DIR
    } else {
        Join-Path $env:USERPROFILE ".openclaw"
    }
    $configs = @()
    if ($env:OPENCLAW_CONFIG_PATH) { $configs += $env:OPENCLAW_CONFIG_PATH }
    $configs += @(
        (Join-Path $stateDir "openclaw.json"),
        (Join-Path $stateDir "config.json"),
        (Join-Path $env:USERPROFILE ".openclaw\openclaw.json"),
        (Join-Path $env:USERPROFILE ".openclaw\config.json")
    )
    $managedPath = Join-Path $DataDir "plugins\openclaw"
    $cleanupScript = @'
const fs = require('fs');
const f = process.env.PILOT_OC_CONFIG;
const managed = process.env.PILOT_OC_MANAGED.replaceAll('\\', '/');
const entryStr = value => typeof value === 'string'
  ? value
  : (Array.isArray(value) && typeof value[0] === 'string' ? value[0] : '');
const isOurs = value => {
  const normalized = entryStr(value).replaceAll('\\', '/');
  const plain = normalized.startsWith('file://') ? normalized.slice('file://'.length) : normalized;
  return plain === managed ||
    plain === managed + '/plugin.mjs' ||
    normalized.includes('loongsuite-pilot-openclaw') ||
    normalized.includes('plugins/openclaw/plugin.mjs') && plain.includes('.loongsuite-pilot/');
};
try {
  const data = JSON.parse(fs.readFileSync(f, 'utf-8'));
  let changed = false;
  for (const key of ['plugin', 'plugins']) {
    if (!Array.isArray(data[key])) continue;
    const filtered = data[key].filter(value => !isOurs(value));
    if (filtered.length !== data[key].length) { data[key] = filtered; changed = true; }
  }
  const plugins = data.plugins && typeof data.plugins === 'object' && !Array.isArray(data.plugins)
    ? data.plugins
    : null;
  if (plugins) {
    if (plugins.load && typeof plugins.load === 'object' && Array.isArray(plugins.load.paths)) {
      const filtered = plugins.load.paths.filter(value => !isOurs(value));
      if (filtered.length !== plugins.load.paths.length) { plugins.load.paths = filtered; changed = true; }
    }
    if (plugins.entries && typeof plugins.entries === 'object' && !Array.isArray(plugins.entries) &&
        Object.prototype.hasOwnProperty.call(plugins.entries, 'loongsuite-pilot-openclaw')) {
      delete plugins.entries['loongsuite-pilot-openclaw'];
      changed = true;
    }
  }
  if (!changed) { process.stdout.write('nochange'); process.exit(0); }
  fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  process.stdout.write('cleaned');
} catch (e) { process.stderr.write(e.message); process.exit(1); }
'@

    foreach ($cfg in ($configs | Select-Object -Unique)) {
        if (-not (Test-Path $cfg)) { continue }
        $short = $cfg.Replace($env:USERPROFILE, "~")
        if (-not $script:NODE_BIN) {
            Msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        }

        $hadConfigEnv = Test-Path Env:PILOT_OC_CONFIG
        $hadManagedEnv = Test-Path Env:PILOT_OC_MANAGED
        $previousConfigEnv = $env:PILOT_OC_CONFIG
        $previousManagedEnv = $env:PILOT_OC_MANAGED
        try {
            $env:PILOT_OC_CONFIG = $cfg
            $env:PILOT_OC_MANAGED = $managedPath
            $result = $cleanupScript | & $script:NODE_BIN 2>$null
            if ($LASTEXITCODE -ne 0) { $result = "error" }
        } finally {
            if ($hadConfigEnv) { $env:PILOT_OC_CONFIG = $previousConfigEnv }
            else { Remove-Item Env:PILOT_OC_CONFIG -ErrorAction SilentlyContinue }
            if ($hadManagedEnv) { $env:PILOT_OC_MANAGED = $previousManagedEnv }
            else { Remove-Item Env:PILOT_OC_MANAGED -ErrorAction SilentlyContinue }
        }

        switch ($result) {
            "cleaned"  { Msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" }
            "nochange" { }
            default    { Msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" }
        }
    }
}

# ============================================================
# Remove legacy Claude OTel plugin
# ============================================================
function Remove-OtelPlugin {
    $OTEL_CLAUDE_DIR = Join-Path $env:USERPROFILE ".cache\opentelemetry.instrumentation.claude"

    # Clean Claude settings.json hooks
    $claudeSettings = Join-Path $env:USERPROFILE ".claude\settings.json"
    if ((Test-Path $claudeSettings) -and $script:NODE_BIN) {
        $content = Get-Content $claudeSettings -Raw -ErrorAction SilentlyContinue
        if ($content -match "otel-claude-hook|hook-entry") {
            $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
            & $script:NODE_BIN -e @'
const fs = require('fs');
const f = process.argv[1];
const isOurs = c => c.includes('otel-claude-hook') || c.includes('hook-entry.sh');
try {
  const d = JSON.parse(fs.readFileSync(f, 'utf-8'));
  if (d && d.hooks) {
    for (const ev of Object.keys(d.hooks)) {
      if (!Array.isArray(d.hooks[ev])) continue;
      d.hooks[ev] = d.hooks[ev].map(m => {
        if (!Array.isArray(m.hooks)) return m;
        m.hooks = m.hooks.filter(h => !(h.command && isOurs(h.command)));
        return m.hooks.length > 0 ? m : null;
      }).filter(Boolean);
      if (d.hooks[ev].length === 0) delete d.hooks[ev];
    }
    if (Object.keys(d.hooks).length === 0) delete d.hooks;
    fs.writeFileSync(f, JSON.stringify(d, null, 2) + '\n');
  }
} catch {}
'@ $claudeSettings 2>$null
            $ErrorActionPreference = $prevEAP
            Msg "    ✅ settings.json hooks 已清理" "    ✅ settings.json hooks cleaned"
        }
    }

    # Remove plugin directories
    foreach ($dir in @($OTEL_CLAUDE_DIR)) {
        if (Test-Path $dir) {
            if ($Purge) {
                Remove-Item $dir -Recurse -Force
                Msg "    ✅ 插件目录已完全删除 (--Purge): $dir" "    ✅ Plugin directory fully removed (-Purge): $dir"
            } else {
                Get-ChildItem $dir -ErrorAction SilentlyContinue |
                    Where-Object { $_.Name -ne "sessions" } |
                    ForEach-Object { Remove-Item $_.FullName -Recurse -Force }
                Msg "    ✅ 插件文件已删除（sessions/ 已保留）" "    ✅ Plugin files removed (sessions/ preserved)"
            }
        }
    }
}

function Start-PilotAndWait {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ScriptPath,
        [string]$PriorVersion = "",
        [int]$TimeoutSeconds = 30
    )

    if (-not (Test-Path -LiteralPath $ScriptPath)) { return $false }

    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $startOutput = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ScriptPath start 2>&1
    $startExit = $LASTEXITCODE
    $startOutput | ForEach-Object { Write-Host $_ }
    $staleOk = Restart-StaleCollector $ScriptPath $PriorVersion $startOutput
    if (-not $staleOk) {
        Write-Host "   $script:PILOT_LAST_RESTART_ERR" -ForegroundColor Yellow
    }

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        $statusOutput = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ScriptPath status 2>$null
        if ($statusOutput -match "is running") {
            $ErrorActionPreference = $prevEAP
            # Deliberately $staleOk, not $true: a collector that outlived the deploy answers
            # "is running" from the old version dir just as convincingly as the new one.
            return $staleOk
        }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)

    $ErrorActionPreference = $prevEAP
    if ($startExit -ne 0) {
        Write-Host "   start command exited with code $startExit" -ForegroundColor Yellow
    }
    return $false
}

# ============================================================
# CMD: install
# ============================================================
function Assert-SingleSlsConfig {
    $configFile = Join-Path $DataDir "config.json"
    if (-not (Test-Path -LiteralPath $configFile)) { return }

    $prevEAP = $ErrorActionPreference
    $configExit = 1
    $global:LASTEXITCODE = 1
    $nodeOut = $null
    try {
        $ErrorActionPreference = "Continue"
        # Windows PowerShell 5.1 strips embedded double quotes in native arguments.
        $nodeOut = & $script:NODE_BIN -e @'
const fs = require('fs');
try {
  const config = JSON.parse(fs.readFileSync(process.argv[1], 'utf8').replace(/^\uFEFF/, ''));
  process.exit(Array.isArray(config?.sls) ? 12 : 0);
} catch { process.exit(13); }
'@ $configFile 2>&1
        $configExit = $global:LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEAP
    }
    if ($configExit -eq 12) {
        Msg "❌ 配置包含多个 SLS flusher；安装器不支持修改，请手动编辑 config.json" `
            "❌ Multiple SLS flushers found; the installer cannot modify them. Edit config.json manually."
        exit 1
    }
    if ($configExit -ne 0) {
        $detail = (($nodeOut | Out-String).Trim())
        Msg "❌ 无法检查现有 config.json，请检查文件后重试`n$detail" `
            "❌ Cannot inspect existing config.json; check the file and retry.`n$detail"
        exit 1
    }
}

# Validate the selected package before stopping services. Older packages
# shipped the same module but accepted only bare repository names.
function Assert-PilotCollectionScope {
    param([switch]$Rollback)
    $file = Join-Path $DataDir 'config.json'
    if (-not $script:SCOPE_EXPLICIT -and -not (Test-Path -LiteralPath $file)) { return }

    # A UTF-8 file preserves JSON quotes and non-ASCII paths on Windows PowerShell 5.1.
    if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    $temp = Join-Path $DataDir ("scope-" + $PID + "-" + (Get-Random) + ".json")
    $options = @{
        file = $file
        source = $script:INSTALL_SRC
        cache = $CACHE_DIR
        rollback = [bool]$Rollback
        requested = [bool]$script:REPOSITORIES_EXPLICIT
        rules = $IncludeRepositories
        excluding = [bool]$ExcludeWorkspace
        mode = $InterceptorMode
    }
    try {
        Set-Content -LiteralPath $temp -Value (ConvertTo-Json -InputObject $options -Compress) -Encoding UTF8 -NoNewline
        $result = & $script:NODE_BIN --input-type=module -e @'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const read = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const opts = JSON.parse(read(process.argv[1]));
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
let config = {};
try { config = JSON.parse(read(opts.file)); }
catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Cannot read or parse config.json');
}
if (!object(config) || (config.privacy !== undefined && !object(config.privacy))) {
  throw new Error('Expected a valid config and privacy object');
}
const privacy = config.privacy || {};
const requested = !opts.rollback && opts.requested;
const excluding = (!opts.rollback && opts.excluding) || privacy.excludeWorkspaces?.length;
if (!requested && privacy.includeRepositories === undefined && !excluding) process.exit(0);
let source = opts.source;
if (opts.rollback) {
  const previous = read(path.join(opts.cache, 'previous')).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(previous) || previous === '.' || previous === '..') {
    throw new Error('Invalid rollback version');
  }
  source = path.join(opts.cache, 'versions', previous);
}
const shared = path.join(source, 'assets/hooks/shared');
if (excluding && !fs.existsSync(path.join(shared, 'workspace-privacy.mjs'))) {
  throw new Error('The selected package does not support workspace exclusions');
}
if (requested || privacy.includeRepositories !== undefined) {
  const mode = (!opts.rollback && opts.mode) || config.interceptor?.mode || 'none';
  if (mode !== 'none' || process.env.LOONGSUITE_PILOT_INTERCEPTOR_MODE?.trim() === 'all') {
    throw new Error('Repository rules require interceptor.mode=none');
  }
  let rules = privacy.includeRepositories;
  if (requested) {
    const raw = opts.rules.trim();
    try { rules = raw.startsWith('[') ? JSON.parse(raw) : raw.split(',').map(s => s.trim()); }
    catch { throw new Error('Invalid -IncludeRepositories JSON array'); }
  }
  if (!Array.isArray(rules) || rules.some(s => typeof s !== 'string' || !s.includes('/'))) {
    throw new Error('Use explicit Git origin rules such as git.example.org/team/* or */repo.git');
  }
  try {
    const policy = await import(pathToFileURL(path.join(shared, 'repository-allowlist.mjs')).href);
    const validated = policy.validateIncludedRepositories(rules);
    if (requested) process.stdout.write(JSON.stringify(validated));
  } catch { throw new Error('The selected Pilot package cannot enforce these privacy.includeRepositories rules'); }
}
'@ $temp
        if ($LASTEXITCODE -ne 0) { throw "Pilot collection scope validation failed" }
        if ($script:REPOSITORIES_EXPLICIT -and -not $Rollback) {
            if (-not $result) { throw "Missing validated Git repository rules" }
            $script:REPOSITORIES_JSON = $result
        }
    } finally {
        Remove-PilotPathQuietly $temp
    }
}

function Cmd-Install {
    Msg "==> 开始安装 $PACKAGE_NAME ..." "==> Installing $PACKAGE_NAME ..."
    Write-Host ""

    # Before anything is downloaded or registered, so Ctrl+C is still cheap.
    Warn-ElevatedInstall

    Check-Deps
    Assert-SingleSlsConfig

    $curVer = Get-InstalledVersion
    if ($curVer) {
        Msg "⚠️  检测到已安装版本 v${curVer}，将执行重新安装" "⚠️  Existing installation v${curVer} detected, re-installing"
        Write-Host ""
    }

    try {
        # A failed download or dependency verification must leave the running version active.
        Download-AndExtract
        Assert-PilotCollectionScope

        Disable-PilotScheduledTasksDuringDeploy
        Stop-PilotService
        Export-PilotCheckpoint
        # Changing just the scope must not reset previously selected Agents.
        if (-not ($script:SCOPE_EXPLICIT -and (Test-Path -LiteralPath (Join-Path $DataDir 'config.json')) -and
            -not $Agents -and -not $AllAgents -and -not $MultimodalMode)) {
            Probe-Agents
            Select-Agents
            Prompt-UserId
        }
        Confirm-ConfigOverwrite
        Migrate-LegacyLayout
        Deploy-Package $script:INSTALL_SRC
        # Nothing downstream can repair this: postinstall.js is the only thing that fills
        # $DataDir\{hooks,skills,plugins}, and a collector with no hooks collects nothing.
        # Better to stop with the reason on screen than to finish and report success.
        if ($script:PILOT_POSTINSTALL_ERR) {
            Msg "❌ 安装中止：$script:PILOT_POSTINSTALL_ERR" `
                "❌ Install aborted: $script:PILOT_POSTINSTALL_ERR"
            Msg "   请检查上方输出后重试安装" "   Check the output above and re-run the install"
            exit 1
        }
        Write-Config
        Install-Command
        Retire-QoderworkRuntimeOverrides

        Enable-PilotScheduledTasksAfterDeploy
        if ($script:PILOT_HELD_TASKS.Count) { throw "Pilot tasks remain disabled. Check Task Scheduler permissions and rerun install under the same account." }
        Msg "==> 启动服务..." "==> Starting service..."
        $ps1Path = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot-service.ps1"
        $started = Start-PilotAndWait -ScriptPath $ps1Path -PriorVersion $curVer
        if (-not $started) {
            if ($curVer -and (Test-Path (Join-Path $CACHE_DIR "previous"))) {
                Assert-PilotCollectionScope -Rollback
                Msg "⚠️  新安装未产生运行心跳，正在恢复 previous 版本..." `
                    "⚠️  The new installation produced no runtime heartbeat; restoring the previous version..."
                $prevEAP = $ErrorActionPreference
                $ErrorActionPreference = "Continue"
                & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ps1Path rollback 2>$null
                $ErrorActionPreference = $prevEAP
            }
            throw "Collector failed to produce a runtime heartbeat after installation."
        }
        Msg "    ✅ 服务已启动" "    ✅ Service started"
        Write-Host ""
        Print-Summary "install"
    } finally {
        Enable-PilotScheduledTasksAfterDeploy
        Remove-PilotPathQuietly $script:TMP_DIR
    }
}

# ============================================================
# CMD: upgrade
# ============================================================
function Restore-PilotAfterUpgradeFailure {
    param([bool]$WasRunning)
    $reason = $script:PILOT_POSTINSTALL_ERR
    # The failed candidate never became current. Restore the shared
    # assets from the active package without swapping the pointers.
    try {
        $current = (Get-Content -LiteralPath (Join-Path $CACHE_DIR 'current') -Raw -ErrorAction Stop).Trim()
        if (-not $current -or $current -match '[/\\]' -or $current -in @('.', '..')) { throw "Invalid current pointer" }
        $script:PERMANENT_DIR = Join-Path $CACHE_DIR "versions\$current"
        if (-not (Test-Path -LiteralPath (Join-Path $script:PERMANENT_DIR 'scripts\postinstall.js'))) {
            throw "Previous postinstall script is missing"
        }
        Invoke-PilotPostinstall
        if ($script:PILOT_POSTINSTALL_ERR) { throw $script:PILOT_POSTINSTALL_ERR }
        Enable-PilotScheduledTasksAfterDeploy
        if ($script:PILOT_HELD_TASKS.Count) { throw "Pilot tasks remain disabled" }
        if ($WasRunning) {
            $servicePath = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot-service.ps1"
            if (-not (Start-PilotAndWait -ScriptPath $servicePath)) { throw "Previous service did not start" }
        }
    } catch {
        throw "Upgrade stopped: $reason. Restoring the previous installation failed: $($_.Exception.Message)"
    }
    throw "Upgrade stopped: $reason. The previous installation was restored."
}

function Cmd-Upgrade {
    Msg "==> 开始升级 $PACKAGE_NAME ..." "==> Upgrading $PACKAGE_NAME ..."
    Write-Host ""

    $oldVer = Get-InstalledVersion
    if (-not $oldVer) {
        Msg "❌ 未检测到已安装的 loongsuite-pilot，请先执行 install" `
            "❌ No existing installation found. Please run install first."
        exit 1
    }

    Msg "   当前版本: $oldVer" "   Current version: $oldVer"
    Write-Host ""

    Check-Deps

    try {
        Download-AndExtract
        Assert-PilotCollectionScope

        $newVer = Get-VersionFromDir $script:INSTALL_SRC
        $newCommit = Get-CommitFromDir $script:INSTALL_SRC
        $oldCommit = Get-CommitFromDir $script:PERMANENT_DIR

        if ($newVer -and $newVer -eq $oldVer -and $newCommit -eq $oldCommit) {
            Msg "✅ 已是最新版本 v${newVer} (${newCommit})，无需升级" `
                "✅ Already at latest version v${newVer} (${newCommit}), nothing to do"
            exit 0
        }

        Msg "   新版本: ${newVer} (${newCommit})" "   New version: ${newVer} (${newCommit})"
        Write-Host ""

        Msg "==> 停止服务..." "==> Stopping service..."
        $wasRunning = @(Get-PilotDaemonProcesses | Where-Object { $_.Name -ieq 'node.exe' }).Count -gt 0
        Disable-PilotScheduledTasksDuringDeploy
        Stop-PilotService
        Export-PilotCheckpoint
        Write-Host ""

        Migrate-LegacyLayout
        Deploy-Package $script:INSTALL_SRC
        if ($script:PILOT_POSTINSTALL_ERR) {
            Restore-PilotAfterUpgradeFailure -WasRunning $wasRunning
        }
        Install-Command
        Retire-QoderworkRuntimeOverrides

        Enable-PilotScheduledTasksAfterDeploy
        if ($script:PILOT_HELD_TASKS.Count) { throw "Pilot tasks remain disabled. Check Task Scheduler permissions and rerun install under the same account." }
        Msg "==> 启动新版本..." "==> Starting new version..."
        $ps1Path = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot-service.ps1"
        $started = Start-PilotAndWait -ScriptPath $ps1Path -PriorVersion $oldVer
        if ($started) {
            Msg "    ✅ 新版本启动成功" "    ✅ New version started successfully"
            Write-Host ""
            GC-OldVersions
            Print-Summary "upgrade"
        }

        if (-not $started) {
            Write-Host ""
            Msg "⚠️  新版本启动失败，正在回滚..." "⚠️  New version failed to start, rolling back..."
            if (Test-Path $ps1Path) {
                Assert-PilotCollectionScope -Rollback
                $prevEAP = $ErrorActionPreference; $ErrorActionPreference = "Continue"
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ps1Path stop 2>$null
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ps1Path rollback 2>$null
                $ErrorActionPreference = $prevEAP
            }
            Msg "❌ 升级失败，已回滚到 v${oldVer}" "❌ Upgrade failed, rolled back to v${oldVer}"
            Msg "   请检查日志: loongsuite-pilot log" "   Check logs: loongsuite-pilot log"
            exit 1
        }
    } finally {
        Enable-PilotScheduledTasksAfterDeploy
        Remove-PilotPathQuietly $script:TMP_DIR
    }
}

# Write UTF-8 *without BOM* in a way that works under Constrained Language Mode (WDAC),
# where [System.IO.File]::WriteAllText / New-Object UTF8Encoding are forbidden. We stage the
# content through a temp file (Set-Content prepends a BOM) and let node rewrite it BOM-free,
# because these files (.codex/hooks.json, config.toml) are read by node/Codex, which choke
# on a BOM. Falls back to Set-Content (with BOM) only if node is somehow unavailable.
function Write-FileUtf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    if (-not $script:NODE_BIN) {
        Set-Content -LiteralPath $Path -Value $Content -Encoding UTF8 -NoNewline
        return
    }
    $tmp = Join-Path $env:TEMP ("lp-write-" + (Get-Random) + ".tmp")
    Set-Content -LiteralPath $tmp -Value $Content -Encoding UTF8 -NoNewline
    # Windows PowerShell 5.1 strips nested double quotes while marshalling a
    # single-quoted -e argument to a native executable. Keep the JavaScript in a
    # here-string and use JS single-quoted literals so node receives the quotes.
    $rewriteScript = @'
const fs = require('fs');
let content = fs.readFileSync(process.argv[1], 'utf-8');
if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
fs.writeFileSync(process.argv[2], content);
'@
    $rewriteExit = 1
    $prevEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & $script:NODE_BIN -e $rewriteScript $tmp $Path
        $rewriteExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEAP
        Remove-PilotPathQuietly $tmp
    }
    if ($rewriteExit -ne 0) { throw "Failed to write UTF-8 file: $Path" }
}

function Test-IsPilotCodexHookCommand {
    param([object]$Command)
    if ($null -eq $Command) { return $false }
    return ([string]$Command) -match '(?i)(?:^|[\/\\"''\s])codex-loongsuite-pilot-hook\.(?:mjs|sh|ps1)(?:["''\s]|$)'
}

function Remove-CodexHookConfig {
    $configPath = Join-Path $env:USERPROFILE ".codex\hooks.json"
    if (-not (Test-Path -LiteralPath $configPath)) { return }

    try {
        # Get-Content -Encoding UTF8 handles both BOM and no-BOM files and is CLM-safe,
        # unlike [System.IO.File]::ReadAllText.
        $raw = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
        $data = $raw | ConvertFrom-Json
        if (-not $data.hooks -or
            $null -eq $data.hooks.PSObject -or
            $null -eq $data.hooks.PSObject.Properties) {
            return
        }

        $changed = $false
        $eventProperties = @(
            $data.hooks.PSObject.Properties |
                Where-Object { $null -ne $_ -and -not [string]::IsNullOrWhiteSpace($_.Name) }
        )
        if ($eventProperties.Count -eq 0) { return }

        foreach ($eventProperty in $eventProperties) {
            $eventName = $eventProperty.Name
            $entries = @($eventProperty.Value)
            $keptEntries = @()

            foreach ($entry in $entries) {
                # Preserve malformed or extension-owned null/scalar entries. They
                # are not Pilot commands and uninstall must not fail on them.
                if ($null -eq $entry -or $null -eq $entry.PSObject) {
                    $keptEntries += ,$entry
                    continue
                }

                $commandProperty = $entry.PSObject.Properties["command"]
                $directCommand = if ($commandProperty) { $commandProperty.Value } else { $null }
                if (Test-IsPilotCodexHookCommand $directCommand) {
                    $changed = $true
                    continue
                }

                $nestedProperty = $entry.PSObject.Properties["hooks"]
                if ($nestedProperty -and $null -ne $nestedProperty.Value) {
                    $nestedHooks = @($nestedProperty.Value)
                    $keptNestedHooks = @(
                        $nestedHooks | Where-Object {
                            if ($null -eq $_ -or $null -eq $_.PSObject) {
                                return $true
                            }
                            $nestedCommandProperty = $_.PSObject.Properties["command"]
                            $nestedCommand = if ($nestedCommandProperty) {
                                $nestedCommandProperty.Value
                            } else {
                                $null
                            }
                            -not (Test-IsPilotCodexHookCommand $nestedCommand)
                        }
                    )
                    if ($keptNestedHooks.Count -ne $nestedHooks.Count) {
                        $changed = $true
                        $entry.hooks = @($keptNestedHooks)
                    }
                    if ($nestedHooks.Count -gt 0 -and $keptNestedHooks.Count -eq 0) {
                        continue
                    }
                }

                $keptEntries += ,$entry
            }

            if ($keptEntries.Count -eq 0) {
                $data.hooks.PSObject.Properties.Remove($eventName)
            } else {
                $data.hooks.$eventName = @($keptEntries)
            }
        }

        if ($changed) {
            $updated = ($data | ConvertTo-Json -Depth 100) + "`r`n"
            Write-FileUtf8NoBom -Path $configPath -Content $updated
        }

        # Do not report success until the resulting config is independently
        # checked for both direct and nested Pilot commands.
        $verifyData = (
            Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 |
                ConvertFrom-Json
        )
        if ($verifyData.hooks) {
            $verifyEventProperties = @(
                $verifyData.hooks.PSObject.Properties |
                    Where-Object { $null -ne $_ -and -not [string]::IsNullOrWhiteSpace($_.Name) }
            )
            foreach ($eventProperty in $verifyEventProperties) {
                foreach ($entry in @($eventProperty.Value)) {
                    if ($null -eq $entry -or $null -eq $entry.PSObject) { continue }

                    $commandProperty = $entry.PSObject.Properties["command"]
                    $directCommand = if ($commandProperty) { $commandProperty.Value } else { $null }
                    if (Test-IsPilotCodexHookCommand $directCommand) {
                        throw "Pilot Codex hook command is still present"
                    }

                    $nestedProperty = $entry.PSObject.Properties["hooks"]
                    $nestedHooks = if ($nestedProperty) { @($nestedProperty.Value) } else { @() }
                    foreach ($nestedHook in $nestedHooks) {
                        if ($null -eq $nestedHook -or $null -eq $nestedHook.PSObject) { continue }
                        $nestedCommandProperty = $nestedHook.PSObject.Properties["command"]
                        $nestedCommand = if ($nestedCommandProperty) {
                            $nestedCommandProperty.Value
                        } else {
                            $null
                        }
                        if (Test-IsPilotCodexHookCommand $nestedCommand) {
                            throw "Pilot Codex nested hook command is still present"
                        }
                    }
                }
            }
        }

        if ($changed) {
            Msg "    ✅ 已清理: ~\.codex\hooks.json" `
                "    ✅ Cleaned: ~\.codex\hooks.json"
        }
    } catch {
        throw "Failed to clean Pilot hooks from $configPath`: $($_.Exception.Message)"
    }
}

function Remove-OnePilotScheduledTask {
    param(
        [Parameter(Mandatory = $true)]
        [string]$TaskName,
        [Parameter(Mandatory = $true)]
        [string]$TaskPath
    )

    $unregisterError = $null
    try {
        Unregister-ScheduledTask `
            -TaskName $TaskName `
            -TaskPath $TaskPath `
            -Confirm:$false `
            -ErrorAction Stop
    } catch {
        $unregisterError = $_.Exception.Message
        $fullTaskName = "$($TaskPath.TrimEnd('\'))\$TaskName"
        # Locally forced to Continue for the native call below. On Windows PowerShell 5.1
        # a native command that writes stderr *while a 2> redirection is in effect*
        # raises a NativeCommandError, and the file header's
        # $ErrorActionPreference = "Stop" promotes that to a terminating error whose
        # Message is nothing but the raw stderr line. schtasks.exe prints
        # "ERROR: Access is denied." there on exactly the failure this branch exists to
        # report, so the throw below -- the only place that tells the user why the task
        # survived and what to do about it -- was unreachable: the user saw the bare
        # stderr line and nothing else. Restored in finally so the rest of uninstall
        # keeps failing fast. $schtasksExit starts at 1 so a schtasks.exe that cannot
        # launch at all is treated as failure rather than inheriting a stale
        # $LASTEXITCODE of 0.
        $schtasksExit = 1
        $schtasksOut = ""
        $prevEAP = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $schtasksOut = & schtasks.exe /Delete /TN $fullTaskName /F 2>&1
            $schtasksExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEAP
        }
        if ($schtasksExit -ne 0) {
            # Each element here is an ErrorRecord, not a string: at "Continue" the
            # NativeCommandError still goes to the error stream and 2>&1 merges the record
            # itself, so Out-String rendered the whole PowerShell error block -- source
            # line, squiggle line, CategoryInfo, FullyQualifiedErrorId -- into the middle
            # of the sentence below. Measured on a 5.1 box: schtasks.exe emits two records
            # for one stderr line, the second one empty. .Exception.Message is a property
            # get, so it stays CLM-safe, and it is the raw stderr text and nothing else.
            $schtasksLines = @()
            foreach ($schtasksLine in $schtasksOut) {
                $lineText = ""
                if ($schtasksLine.Exception) { $lineText = [string]$schtasksLine.Exception.Message }
                else { $lineText = [string]$schtasksLine }
                $lineText = $lineText.Trim()
                if ($lineText) { $schtasksLines += $lineText }
            }
            $schtasksDetail = $schtasksLines -join " "
            throw "Failed to remove scheduled task $fullTaskName (Unregister-ScheduledTask: $unregisterError; schtasks exit: $schtasksExit): $schtasksDetail. If that says access is denied, this instance's scheduled tasks are owned by BUILTIN\Administrators, which is what registering them from an elevated session produces -- uninstall itself does not need administrator rights. Re-run uninstall from an elevated PowerShell, or reinstall without elevation."
        }
    }

    $remaining = Get-ScheduledTask -ErrorAction Stop |
        Where-Object { $_.TaskName -eq $TaskName -and $_.TaskPath -eq $TaskPath }
    if ($remaining) {
        $fullTaskName = "$($TaskPath.TrimEnd('\'))\$TaskName"
        throw "Scheduled task still exists after deletion: $fullTaskName"
    }
}

# >>> pilot-account-identity >>>
# Windows account identity, DOMAIN\user, without whoami. On 5.1 a native command's
# stdout is decoded with [Console]::OutputEncoding -- the console codepage, 437 on an
# en-US box -- so `whoami` returns "host\??" for a non-ASCII account name: every
# character the codepage cannot represent arrives as a literal U+003F, measured on a
# C:\Users\<CJK name> profile. That corrupted string used to reach
# New-ScheduledTaskPrincipal -UserId, where Task Scheduler rejected the registration
# with "No mapping between account names and security IDs was done" (HRESULT
# 0x80131500), so such a user never got an autostart task at all; it also collapsed
# every non-ASCII account to the same "___" task-name tag.
#
# The environment variables carry the real UTF-16 string and are CLM-safe, unlike
# [Security.Principal.WindowsIdentity]::GetCurrent() (CLM: "Method invocation is
# supported only on core types") and unlike [Environment]::UserName. USERDOMAIN is not
# always an account domain: under some logon providers (OpenSSH sshd among them) it is
# the literal "WORKGROUP", which maps to no SID either, so fall back to the machine
# name -- which is also what whoami prints for a local account, keeping the tag below
# byte-identical for ASCII users who upgrade in place.
function Get-PilotAccountName {
    $user = [string]$env:USERNAME
    if (-not $user) { return "" }
    $domain = [string]$env:USERDOMAIN
    if ((-not $domain) -or ($domain -eq "WORKGROUP")) { $domain = [string]$env:COMPUTERNAME }
    if ($domain) { return ($domain + "\" + $user) }
    return $user
}

# Task names are per-user: multiple users can run on one machine, each with their
# own data dir under %USERPROFILE%. A global task name would collide -- the second
# user cannot delete or overwrite the first user's task (Access is denied), so it
# would fail with "already exists" and drop to the background fallback. The shared
# \LoongsuitePilot folder stays cross-user writable; only the task name is scoped.
# Tag from the full DOMAIN\user identity, not $env:USERNAME alone (bare SAM name):
# two same-named accounts from different domains (CORP\alice vs DEV\alice) would
# otherwise share one task name and re-introduce the cross-user "already exists"
# collision this scoping is meant to prevent. Task names live in the file system, so
# everything outside [A-Za-z0-9._-] becomes "_" -- which turns a non-ASCII account
# name into a row of underscores that two such users on one machine would fight over,
# hence the short deterministic digest appended in that case only. ASCII installs keep
# the exact tag they already have, so their registered tasks stay upgradeable in place.
function Get-PilotUserTag {
    $name = (Get-PilotAccountName).ToLower()
    $tag = $name -replace '[^A-Za-z0-9._-]', '_'
    if ($name -match '[^\x20-\x7E]') {
        $hash = 0
        foreach ($ch in $name.ToCharArray()) { $hash = ($hash * 31 + [int]$ch) % 1000000007 }
        $tag = $tag + "-" + $hash
    }
    return $tag
}
# <<< pilot-account-identity <<<

# >>> pilot-elevation-warning >>>
# "Run as administrator" is the reflex a lot of Windows users have for an installer, and
# here it quietly costs them the ability to uninstall. The scheduled tasks are registered
# with -RunLevel Limited into the shared \LoongsuitePilot folder, and the only reason a
# standard user can delete them again is that folder's inherited CREATOR OWNER :
# FullControl ACE. Under an elevated token CREATOR OWNER resolves to
# BUILTIN\Administrators, so the tasks come out owned by Administrators and the same
# account's ordinary session keeps only Read, Synchronize -- schtasks /Delete answers
# "ERROR: Access is denied." and uninstall cannot remove them. Same mechanism as the file
# ACLs that Reset-PilotInheritedAcl already repairs with icacls /reset; the task side has
# no equivalent yet, so for now all we can do is say so before the user commits.
#
# The probe is best-effort by construction: both the cast and GetCurrent() are "supported
# only on core types" under Constrained Language Mode, so under WDAC this throws and we
# report not-elevated. Losing the hint is acceptable; failing an install over a hint is
# not.
function Test-PilotElevated {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = [Security.Principal.WindowsPrincipal]$identity
        return [bool]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Warn-ElevatedInstall {
    if (-not (Test-PilotElevated)) { return }
    Msg "⚠️  当前是提权(管理员)会话" "⚠️  This is an elevated (administrator) session"
    Msg "    这样注册出来的计划任务归 BUILTIN\Administrators，本账号的普通会话之后删不掉" "    Scheduled tasks registered from it are owned by BUILTIN\Administrators, and this account's ordinary sessions cannot delete them afterwards"
    Msg "    继续安装的话，卸载(-Uninstall)也必须在提权会话里执行" "    If you continue, uninstall (-Uninstall) will have to run elevated as well"
    Msg "    想让普通会话自己就能卸载：Ctrl+C 退出，在非提权 PowerShell 里重新安装" "    To keep uninstall working without elevation: press Ctrl+C and re-run the install from a non-elevated PowerShell"
    Write-Host ""
}
# <<< pilot-elevation-warning <<<

function Remove-PilotScheduledTasks {
    foreach ($task in @(Get-PilotOwnedScheduledTasks)) {
        Remove-OnePilotScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath
        $script:PILOT_HELD_TASKS = @($script:PILOT_HELD_TASKS | Where-Object {
            $_.TaskName -ne $task.TaskName -or $_.TaskPath -ne $task.TaskPath
        })
    }
    if (@(Get-PilotOwnedScheduledTasks).Count -gt 0) { throw "Pilot scheduled tasks are still present." }
}

function Get-PilotOwnedScheduledTasks {
    $currentIdentity = Get-PilotAccountName
    if (-not $currentIdentity) { throw "Cannot identify the original Windows account." }
    $currentUser = ($currentIdentity -split '\\')[-1]
    $currentUserTasks = @(Get-PilotDeployTaskNames)
    $legacyTasks = @("LoongsuitePilot", "LoongsuitePilotUpdater")
    $owners = @($currentIdentity, $currentUser)
    $ownerSid = $null
    foreach ($task in Get-ScheduledTask -ErrorAction Stop) {
        if ($task.TaskPath -notin @('\LoongsuitePilot\', '\')) { continue }
        if ($task.TaskName -notin ($currentUserTasks + $legacyTasks)) { continue }
        # Only SID principals need a lookup. CIM also works in ConstrainedLanguage.
        if ($task.Principal.UserId -match '^S-\d+-' -and -not $ownerSid) {
            $self = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop
            $ownerSid = (Invoke-CimMethod -InputObject $self -MethodName GetOwnerSid -ErrorAction Stop).Sid
            if ($ownerSid -notmatch '^S-\d+-') { throw "Cannot verify the current account SID for Pilot scheduled tasks." }
            $owners += $ownerSid
        }
        if ($task.Principal.UserId -notin $owners) {
            if ($task.TaskName -in $currentUserTasks) {
                throw "Cannot verify the account for scheduled task $($task.TaskPath)$($task.TaskName)."
            }
            continue
        }
        $task
    }
}

function Assert-SafePilotDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,
        [Parameter(Mandatory = $true)]
        [string]$Purpose
    )

    # CLM-safe path normalization: Convert-Path resolves the absolute path without the
    # forbidden [System.IO.Path]::GetFullPath; fall back to the raw path if it can't be
    # resolved (e.g. it no longer exists). Split-Path -Qualifier gives the drive root ("C:").
    $fullPath = $Path
    try { $fullPath = (Convert-Path -LiteralPath $Path -ErrorAction Stop) } catch { $fullPath = $Path }
    $fullPath = $fullPath.TrimEnd('\')
    $rootPath = (Split-Path -Qualifier $fullPath -ErrorAction SilentlyContinue)
    $profilePath = $env:USERPROFILE.TrimEnd('\')
    if (-not $fullPath -or $fullPath -ieq $rootPath -or $fullPath -ieq "$rootPath\" -or $fullPath -ieq $profilePath) {
        throw "Refusing to use unsafe $Purpose directory: $Path"
    }
    return $fullPath
}

function ConvertTo-ExtendedLengthPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    $fullPath = $Path
    try { $fullPath = (Convert-Path -LiteralPath $Path -ErrorAction Stop) } catch { $fullPath = $Path }
    if ($fullPath.StartsWith("\\?\")) { return $fullPath }
    if ($fullPath.StartsWith("\\")) {
        return "\\?\UNC\$($fullPath.Substring(2))"
    }
    return "\\?\$fullPath"
}

function Remove-PilotPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path)) { return }
    $extendedPath = ConvertTo-ExtendedLengthPath -Path $Path
    $lastError = $null
    $isFullLanguage = $ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage'
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            if ($isFullLanguage) {
                # Fast path: .NET calls handle the \\?\ extended-length path (deep node_modules
                # trees that exceed MAX_PATH). Available only under Full Language Mode.
                if ([System.IO.Directory]::Exists($extendedPath)) {
                    [System.IO.Directory]::Delete($extendedPath, $true)
                } elseif ([System.IO.File]::Exists($extendedPath)) {
                    [System.IO.File]::SetAttributes($extendedPath, [System.IO.FileAttributes]::Normal)
                    [System.IO.File]::Delete($extendedPath)
                }
            } else {
                # Constrained Language Mode (WDAC): the .NET calls above are forbidden. Fall
                # back to Remove-Item on the original path — covers all but pathological >260-char
                # paths, which are rare and can be cleaned manually if they ever surface.
                Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            }
            return
        } catch {
            $lastError = $_
            if ($attempt -lt 3) { Start-Sleep -Milliseconds (100 * $attempt) }
        }
    }
    throw $lastError
}

function Remove-PilotInstallationFiles {
    $cachePath = Assert-SafePilotDirectory -Path $CACHE_DIR -Purpose "cache"
    $dataPath = Assert-SafePilotDirectory -Path $DataDir -Purpose "data"
    $cachePrefix = $cachePath + '\'
    $cacheContainsData = $dataPath.ToLower().StartsWith($cachePrefix.ToLower())

    if ($cachePath -ine $dataPath -and -not $cacheContainsData) {
        if (Test-Path -LiteralPath $cachePath) {
            # Keep the active marker until command and data cleanup have finished.
            foreach ($item in Get-ChildItem -LiteralPath $cachePath -Force -ErrorAction Stop) {
                if ($item.Name -ne 'installation-in-progress') {
                    Remove-PilotPath -Path $item.FullName
                }
            }
        }
    } else {
        foreach ($relativePath in @(
            "versions",
            "bin",
            "package",
            "current",
            "previous",
            "node-bin"
        )) {
            $target = Join-Path $cachePath $relativePath
            if (Test-Path -LiteralPath $target) {
                Remove-PilotPath -Path $target
            }
        }
    }

    foreach ($relativePath in @("hooks", "skills", "plugins")) {
        $target = Join-Path $dataPath $relativePath
        if (Test-Path -LiteralPath $target) {
            Remove-PilotPath -Path $target
        }
    }
}

# >>> dsh-unpatch-refusal >>>
# Would removing the plugin assets leave a reference behind? Only a patch file that still
# carries our managed block would, so that is the one question worth refusing over.
#
# Consulted only on the paths that would otherwise refuse to continue, never on the
# working path: this reads a file owned by a third-party tool, and an unreadable one must
# not be able to turn a healthy uninstall into a failing one. Unreadable is answered
# "still managed" on purpose -- we cannot prove nothing dangles, so we keep the
# conservative answer and let the caller refuse.
function Test-DshPatchStillManaged {
    param([string]$PatchPath)
    if (-not $PatchPath) { return $false }
    if (-not (Test-Path -LiteralPath $PatchPath -ErrorAction SilentlyContinue)) { return $false }
    try {
        return [bool](Select-String -LiteralPath $PatchPath -SimpleMatch "# BEGIN PILOT-OBSERVABILITY-MANAGED" -Quiet)
    } catch {
        return $true
    }
}
# <<< dsh-unpatch-refusal <<<

# ============================================================
# Remove the Pilot-owned DeepSeek Harness YAML patch before plugin assets.
# Unix and Windows both execute assets/plugins/dsh/cleanup.mjs.
# ============================================================
function Remove-DshYamlPatch {
    $pluginDir = Join-Path $DataDir "plugins\dsh"
    $cleanupScript = Join-Path $pluginDir "cleanup.mjs"
    $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
    $patchPath = Join-Path $dshHome "cordis.patch.yml"

    # DSH_HOME may differ between install and uninstall. Prefer the exact path
    # persisted by DeploymentManager, with the current environment as a legacy fallback.
    $stateFile = Join-Path $DataDir "deployed-agents.json"
    if (Test-Path -LiteralPath $stateFile) {
        try {
            $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
            $persistedPatch = $state.dsh.dshPatchPath
            if ($persistedPatch -and ([string]$persistedPatch -match '^(?:[A-Za-z]:[\\/]|\\\\)')) {
                $patchPath = [string]$persistedPatch
            }
        } catch {
            # Preserve compatibility with missing or legacy state and use the fallback above.
        }
    }

    if (-not (Test-Path -LiteralPath $cleanupScript)) {
        if (Test-DshPatchStillManaged -PatchPath $patchPath) {
            throw "DSH cleanup helper is missing; refusing to remove plugin assets still referenced by $patchPath"
        }
        return
    }
    if (-not $script:NODE_BIN) {
        # Gated the same way as the branch above, which it was not. Resolve-Node returns
        # $null when no candidate is suitable, so this throw has always been reachable,
        # and uninstall now also arrives here after a failed Node probe instead of dying
        # inside Resolve-Node itself. Refusing unconditionally aborted the entire
        # uninstall -- Cmd-Uninstall calls this before every other cleanup step, and
        # -Purge, the step that deletes config.json and the reporting credentials in it,
        # is the last thing in the function -- on machines where DSH was never patched and
        # there was nothing to protect. Refuse only when something would really dangle.
        if (Test-DshPatchStillManaged -PatchPath $patchPath) {
            throw "No usable Node.js; cannot safely remove the DSH YAML patch at $patchPath"
        }
        Msg "    ⚠️  跳过: 无可用 node,且 $patchPath 里没有 Pilot 托管块,无需 unpatch" `
            "    ⚠️  Skipped: no usable node, and $patchPath carries no Pilot-managed block, so there is nothing to unpatch"
        return
    }

    & $script:NODE_BIN $cleanupScript --patch $patchPath --plugin-dir $pluginDir
    if ($LASTEXITCODE -ne 0) {
        throw "DSH YAML patch cleanup failed; Pilot assets were preserved"
    }
    Msg "    ✅ 已清理 DSH YAML patch" "    ✅ Cleaned DSH YAML patch"
}

# ============================================================
# CMD: uninstall
# ============================================================
function Remove-CopilotPlugin {
    $copilotHome = Join-Path $env:USERPROFILE '.copilot'
    if (-not (Test-Path -LiteralPath $copilotHome)) { return }
    $helper = $null
    $candidates = @((Join-Path $script:PERMANENT_DIR 'dist/copilot-cleanup.cjs'))
    $currentFile = Join-Path $CACHE_DIR 'current'
    if (Test-Path -LiteralPath $currentFile) {
        $version = (Get-Content -LiteralPath $currentFile -Raw -Encoding UTF8).Trim()
        $candidates = @((Join-Path $CACHE_DIR "versions/$version/dist/copilot-cleanup.cjs")) + $candidates
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { $helper = $candidate; break }
    }
    if (-not $script:NODE_BIN -or -not $helper) {
        Write-Warning 'Copilot cleanup skipped: safe Node JSONC helper unavailable; config and plugin assets preserved'
        return
    }
    $savedPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $script:NODE_BIN $helper $copilotHome
        $cleanupExit = $LASTEXITCODE
    } finally { $ErrorActionPreference = $savedPreference }
    if ($cleanupExit -ne 0) { Write-Warning 'Copilot cleanup incomplete; config and plugin assets preserved for retry' }
}

function Remove-CopilotOtelEnvironment {
    # Best-effort legacy cleanup: Copilot automatic deployment is Unix-only.
    # A profile access/CLM failure must not interrupt other agents or -Purge.
    foreach ($relative in @('Documents/PowerShell/Microsoft.PowerShell_profile.ps1', 'Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1')) {
        $tmp = $null
        try {
            $profilePath = Join-Path $env:USERPROFILE $relative
            if (-not (Test-Path -LiteralPath $profilePath)) { continue }
            $before = Get-Content -LiteralPath $profilePath -Raw -Encoding UTF8
            $after = $before -replace '(?s)\r?\n?# >>> loongsuite-pilot copilot otel >>>.*?# <<< loongsuite-pilot copilot otel <<<\r?\n?', "`n"
            if ($before -ne $after) {
                $tmp = "$profilePath.pilot-$PID.tmp"
                Set-Content -LiteralPath $tmp -Value $after -Encoding UTF8 -NoNewline
                Move-Item -LiteralPath (Get-PilotLongPath $tmp) -Destination (Get-PilotLongPath $profilePath) -Force
            }
        } catch { Write-Warning "Copilot profile cleanup incomplete; continuing uninstall" }
        finally { if ($tmp) { Remove-PilotPathQuietly $tmp } }
    }
    Remove-Item -LiteralPath (Join-Path $DATA_DIR 'state/copilot/otel-enabled') -Force -ErrorAction SilentlyContinue
}

function Cmd-Uninstall {
    Msg "🗑️  开始卸载 $PACKAGE_NAME ..." "🗑️  Uninstalling $PACKAGE_NAME ..."
    Write-Host ""

    Msg "==> 停止服务..." "==> Stopping service..."
    try {
        Disable-PilotScheduledTasksDuringDeploy
        Stop-PilotService
        Remove-PilotScheduledTasks
    } catch {
        Msg "❌ 卸载未完成，已保留安装文件与配置。" "❌ Uninstallation incomplete. Installation files and configuration were retained."
        throw
    } finally {
        Enable-PilotScheduledTasksAfterDeploy
    }
    Msg "    ✅ 服务已停止" "    ✅ Service stopped"
    Write-Host ""

    Msg "    ✅ 已移除计划任务" "    ✅ Removed scheduled tasks"

    # Resolve the pinned runtime before installation files (including node-bin)
    # are removed. JSON config cleanup must also work when Node is absent from PATH.
    if (-not $script:NODE_BIN) {
        try {
            $script:NODE_BIN = Resolve-Node
        } catch {
            # Non-fatal on purpose. Resolve-Node probes third-party version-manager
            # directories, and under the file header's $ErrorActionPreference = "Stop"
            # any unexpected error record in there becomes terminating. Unguarded, that
            # aborted Cmd-Uninstall right here -- before plugin cleanup, before the
            # install directory was deleted, and before -Purge -- so config.json
            # survived on disk with its credentials in it. Every step below that needs
            # Node already checks $script:NODE_BIN and reports what it skipped.
            $script:NODE_BIN = ""
            Msg "    ⚠️  解析 Node 失败: $($_.Exception.Message)" `
                "    ⚠️  Resolving Node failed: $($_.Exception.Message)"
        }
    }
    if (-not $script:NODE_BIN) {
        Msg "    ⚠️  未解析到可用的 Node;依赖 Node 的清理步骤会逐项跳过并提示,其余步骤继续" `
            "    ⚠️  No usable Node resolved; each Node-dependent cleanup step will be skipped with a notice, the rest continues"
    }

    Msg "==> 清理 DSH YAML patch..." "==> Cleaning up DSH YAML patch..."
    Remove-DshYamlPatch
    Write-Host ""

    # Read the persisted target before the default data/install directory is removed.
    Msg "==> 清理 Hermes 插件..." "==> Cleaning up Hermes plugin..."
    Remove-HermesPlugin
    Write-Host ""

    Msg "==> 清理 OpenClaw 插件配置..." "==> Cleaning up OpenClaw plugin config..."
    Remove-OpenClawPlugin
    Write-Host ""

    # This cleanup executes Node.js. Run it before installation assets or a
    # pinned runtime can disappear, matching the POSIX uninstall ordering.
    Msg "==> 清理 Grok Build hook 配置..." "==> Cleaning up Grok Build hook config..."
    Remove-GrokBuildHookConfig
    try { Remove-CopilotOtelEnvironment } catch { Write-Warning "Copilot environment cleanup failed; continuing uninstall" }
    try { Remove-CopilotPlugin } catch { Write-Warning "Copilot plugin cleanup failed; continuing uninstall" }
    Write-Host ""

    Msg "==> 清理 hook 配置..." "==> Cleaning up hook configs..."
    Remove-WorkBuddyAIHookConfig
    try { Remove-CodeBuddyHookConfig } catch {
        Msg "    ⚠️  CodeBuddy hook 清理失败，继续卸载: $($_.Exception.Message)" `
            "    ⚠️  CodeBuddy hook cleanup failed; continuing uninstall: $($_.Exception.Message)"
    }
    Remove-HookConfigs
    try {
        Remove-CodexHookConfig
    } catch {
        Msg "    ⚠️  Codex hook 清理失败，继续卸载: $($_.Exception.Message)" `
            "    ⚠️  Codex hook cleanup failed; continuing uninstall: $($_.Exception.Message)"
    }
    Write-Host ""

    Msg "==> 清理 QoderWork 系列环境变量..." "==> Cleaning up QoderWork-family env vars..."
    $wrapperPath = Join-Path $DataDir "hooks\qoderwork-runtime-wrapper.mjs"
    $script:RUNTIME_ENV_BROADCAST_FAILED = $false
    $runtimeEnvCleanupFailed = $false
    foreach ($envName in @('QW_QODER_WORKER_RUNTIME_PATH', 'QODER_WORKER_RUNTIME_PATH')) {
        try {
            $currentRuntime = Get-PilotRuntimeOverride -Name $envName
            if ($currentRuntime -and $currentRuntime -ieq $wrapperPath) {
                $broadcasted = Remove-PilotRuntimeOverride -Name $envName
                if (-not $broadcasted) { $script:RUNTIME_ENV_BROADCAST_FAILED = $true }
                Msg "    ✅ 已移除 $envName" "    ✅ Removed $envName"
            }
        } catch {
            $runtimeEnvCleanupFailed = $true
            Msg "    ⚠️  清理 $envName 失败，已保留安装文件以便重试: $($_.Exception.Message)" `
                "    ⚠️  Failed to clean $envName; installation files will be preserved for retry: $($_.Exception.Message)"
        }
    }
    if ($script:RUNTIME_ENV_BROADCAST_FAILED) {
        Msg "    ⚠️  请注销并重新登录 Windows 以刷新 Explorer 环境" `
            "    ⚠️  Sign out and back in to refresh the Explorer environment"
    }
    Write-Host ""

    Msg "==> 清理 Claude 旧插件..." "==> Cleaning up legacy Claude plugin..."
    Remove-OtelPlugin
    Write-Host ""

    Msg "==> 清理 OpenCode 插件配置..." "==> Cleaning up OpenCode plugin config..."
    Remove-OpenCodePlugin
    Write-Host ""

    Msg "==> 清理 Pi Coding Agent Extension 配置..." "==> Cleaning up Pi Coding Agent extension config..."
    Remove-PiCodingAgentExtension
    Write-Host ""

    Msg "==> 清理 MiMo Code 插件配置..." "==> Cleaning up MiMo Code plugin config..."
    Remove-MimoCodePlugin
    Write-Host ""

    if ($runtimeEnvCleanupFailed) {
        throw "Runtime environment cleanup failed; installation files were preserved for retry"
    }

    # Keep the pinned node runtime and deployed helper assets available until
    # every external config and runtime override has been cleaned. In
    # particular, never leave a User env var pointing at a deleted wrapper.
    Msg "==> 删除安装目录..." "==> Removing installation..."
    Remove-PilotInstallationFiles
    Msg "    ✅ 已删除安装文件" "    ✅ Removed installation files"

    Msg "==> 删除 loongsuite-pilot 命令..." "==> Removing loongsuite-pilot command..."
    $cmdFile = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot.cmd"
    $ps1File = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot-service.ps1"
    $legacyPs1File = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot.ps1"
    $layoutFile = Join-Path $env:USERPROFILE ".local\bin\loongsuite-pilot-layout.json"
    if (Test-Path $cmdFile) { Remove-Item $cmdFile -Force }
    if (Test-Path $ps1File) { Remove-Item $ps1File -Force }
    if (Test-Path $legacyPs1File) { Remove-Item $legacyPs1File -Force }
    if (Test-Path $layoutFile) { Remove-Item $layoutFile -Force }
    Msg "    ✅ loongsuite-pilot 命令已删除" "    ✅ loongsuite-pilot command removed"
    Write-Host ""

    if ($Purge) {
        Msg "==> 删除数据目录 (-Purge)..." "==> Removing data directory (-Purge)..."
        $safeDataDir = Assert-SafePilotDirectory -Path $DataDir -Purpose "data"
        if (Test-Path -LiteralPath $safeDataDir) {
            Remove-PilotPath -Path $safeDataDir
        }
        Msg "    ✅ 已删除 $DataDir" "    ✅ Removed $DataDir"
    } else {
        Msg "📁 数据目录已保留: $DataDir" "📁 Data directory preserved: $DataDir"
        # Names the credentials rather than saying "config": this line is the only notice
        # a user gets that an uninstall they consider finished left an SLS AccessKeySecret
        # readable on disk, and "contains config and logs" does not read like that.
        Msg "   (包含配置和日志，其中 config.json 里有上报凭据；如需彻底删除请加 -Purge)" `
            "   (contains config and logs -- config.json holds reporting credentials; add -Purge to remove)"
    }
    Write-Host ""

    Write-Host "============================================================"
    Msg "✅ 卸载完成！" "✅ Uninstallation complete!"
    Write-Host "============================================================"
}

# ============================================================
# Main dispatcher
# ============================================================
$installationGuard = Enter-PilotInstallationGuard
try {
    switch ($Command) {
        "install"   { Cmd-Install }
        "upgrade"   { Cmd-Upgrade }
        "uninstall" { Cmd-Uninstall }
    }
} finally {
    Remove-PilotPathQuietly $installationGuard
}
