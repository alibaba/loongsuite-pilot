#!/usr/bin/env bash
# installer-opensource.sh — Open-source installer for loongsuite-pilot
#
# Install (first time):
#   curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh | bash
#   curl -fsSL <URL>/installer.sh | bash -s -- install \
#     --sls-endpoint "https://cn-hangzhou.log.aliyuncs.com" \
#     --sls-project "my-project" \
#     --sls-logstore "my-logstore" \
#     --sls-ak-id "your-ak-id" \
#     --sls-ak-secret "your-ak-secret"
#   curl -fsSL <URL>/installer.sh | bash -s -- install \
#     --sls-endpoint "https://cn-hangzhou.log.aliyuncs.com" \
#     --sls-project "my-project" \
#     --sls-logstore "my-logstore" \
#     --sls-api-key "your-api-key" \
#     --multimodal-mode all
#
# Install a specific version:
#   curl -fsSL <URL>/installer.sh | bash -s -- install --version 1.2.0
#   curl -fsSL <URL>/installer.sh | bash -s -- install --package-oss-endpoint https://updates.example.com
#
# Optional Dashboard port (default: 8765; preserve existing port on reinstall):
#   curl -fsSL <URL>/installer.sh | bash -s -- install --dashboard-port 9000
#
# Restrict collection to repository short names:
#   bash installer.sh install --include-repositories '["robin","loongsuite-pilot"]'
#
# Upgrade (preserve config, auto-rollback on failure):
#   curl -fsSL <URL>/installer.sh | bash -s -- upgrade
#
# Uninstall:
#   curl -fsSL <URL>/installer.sh | bash -s -- uninstall
#   curl -fsSL <URL>/installer.sh | bash -s -- uninstall --purge

set -euo pipefail

# ============================================================
# Constants
# ============================================================
PACKAGE_NAME="loongsuite-pilot"
PERMANENT_DIR="$HOME/.loongsuite-pilot/package"
DEFAULT_DATA_DIR="$HOME/.loongsuite-pilot"

# OSS download base URL
_OSS_BASE_URL="https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot"
# Managed Node.js runtime + prebuilt node_modules (downloaded from OSS at install time)
NODE_VERSION="${LOONGSUITE_PILOT_NODE_VERSION:-22.22.2}"
NODE_DEPS_BASE="https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node"
NODE_MODULES_BASE="https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node-modules"


# ============================================================
# Parse sub-command
# ============================================================
COMMAND=""
PACKAGE_URL="${LOONGSUITE_PILOT_PACKAGE_URL:-}"
UPDATE_OSS_ENDPOINT=""
UPDATE_OSS_ENDPOINT_SET=0
INSTALL_VERSION=""
SLS_ENDPOINT=""
SLS_PROJECT=""
SLS_LOGSTORE=""
SLS_AK_ID=""
SLS_AK_SECRET=""
SLS_API_KEY=""
DATA_DIR="$DEFAULT_DATA_DIR"
DASHBOARD_PORT=""
DASHBOARD_PORT_SET=0
LOG_LEVEL=""
USER_ID=""
COLLECT_LOG=""
COLLECT_TRACE=""
ENABLE_STATUS_BAR_APP=""
CMS_LICENSE_KEY=""
CMS_ENDPOINT=""
CMS_WORKSPACE=""
SERVICE_NAME_PREFIX=""
MULTICA_COLLECTION_MODE="${LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE:-}"
START_SERVICE=1
SELECTED_AGENTS=""
HOOK_INSTALL_SCOPE=""
AGENT_SELECTION_EXPLICIT=0
ALL_AGENTS=0
MULTIMODAL_MODE=""
MULTIMODAL_MODE_SET=0
# Keep in sync with MULTIMODAL_SUPPORTED_AGENT_IDS.
MULTIMODAL_SUPPORTED_AGENTS="codex,qoder,qwen-work-cn"
EXCLUDE_WORKSPACES=()
INCLUDE_REPOSITORIES=()
INCLUDE_REPOSITORIES_SET=0
MASK_MODE=""
MASK_TYPES=""
MASK_REPLACEMENT_MODE=""
INTERCEPTOR_MODE=""
HOOK_TAMPER_PROTECTION=""
HOOK_TAMPER_PROTECTION_SET=0
HAS_SUDO=0
PURGE=0
PREFER_SYSTEM_NODE=0

# First arg is sub-command (or option -> default to install)
if [[ $# -gt 0 ]]; then
    case "$1" in
        install|upgrade|uninstall)
            COMMAND="$1"; shift ;;
        -*)
            COMMAND="install" ;;
        *)
            COMMAND="install" ;;
    esac
else
    COMMAND="install"
fi

add_included_repository() {
    local name="$1" LC_ALL=C
    if ! [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || [[ "$name" == "." || "$name" == ".." ]] || [ "${#name}" -gt 512 ]; then
        echo "--include-repository requires a repository short name (not a path or URL)" >&2
        exit 1
    fi
    INCLUDE_REPOSITORIES+=("$name")
    if [ "${#INCLUDE_REPOSITORIES[@]}" -gt 256 ]; then
        echo "--include-repository accepts at most 256 entries" >&2
        exit 1
    fi
}

add_included_repositories() {
    local remaining="$1" name format=csv
    remaining="${remaining#"${remaining%%[![:space:]]*}"}"
    remaining="${remaining%"${remaining##*[![:space:]]}"}"
    if [[ "$remaining" == \[* ]]; then
        if [[ "$remaining" != *\] ]]; then
            echo "--include-repositories requires a JSON string array or comma-separated short names" >&2
            exit 1
        fi
        format=json
        remaining="${remaining:1:${#remaining}-2}"
        remaining="${remaining#"${remaining%%[![:space:]]*}"}"
        remaining="${remaining%"${remaining##*[![:space:]]}"}"
    fi
    INCLUDE_REPOSITORIES_SET=1
    if [ -z "$remaining" ] && [ "$format" = json ]; then return; fi
    while :; do
        name="${remaining%%,*}"
        name="${name#"${name%%[![:space:]]*}"}"
        name="${name%"${name##*[![:space:]]}"}"
        if [ "$format" = json ]; then
            if [ "${#name}" -lt 2 ] || [[ "$name" != \"*\" ]]; then
                echo "--include-repositories requires a JSON string array" >&2
                exit 1
            fi
            name="${name:1:${#name}-2}"
        fi
        add_included_repository "$name"
        if [[ "$remaining" != *,* ]]; then break; fi
        remaining="${remaining#*,}"
    done
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --sls-endpoint)       SLS_ENDPOINT="$2"; shift 2 ;;
        --sls-endpoint=*)     SLS_ENDPOINT="${1#*=}"; shift ;;
        --sls-project)        SLS_PROJECT="$2"; shift 2 ;;
        --sls-project=*)      SLS_PROJECT="${1#*=}"; shift ;;
        --sls-logstore)       SLS_LOGSTORE="$2"; shift 2 ;;
        --sls-logstore=*)     SLS_LOGSTORE="${1#*=}"; shift ;;
        --sls-ak-id)          SLS_AK_ID="$2"; shift 2 ;;
        --sls-ak-id=*)        SLS_AK_ID="${1#*=}"; shift ;;
        --sls-ak-secret)      SLS_AK_SECRET="$2"; shift 2 ;;
        --sls-ak-secret=*)    SLS_AK_SECRET="${1#*=}"; shift ;;
        --sls-api-key)        SLS_API_KEY="$2"; shift 2 ;;
        --sls-api-key=*)      SLS_API_KEY="${1#*=}"; shift ;;
        --package-oss-endpoint)
            if [[ $# -lt 2 || "$2" == --* ]]; then
                echo "$1 requires a value" >&2
                exit 1
            fi
            set -- "$1=$2" "${@:3}" ;;
        --package-oss-endpoint=*) UPDATE_OSS_ENDPOINT="${1#*=}"; UPDATE_OSS_ENDPOINT_SET=1; shift ;;
        --package-url)        PACKAGE_URL="$2"; shift 2 ;;
        --package-url=*)      PACKAGE_URL="${1#--package-url=}"; shift ;;
        --data-dir)           DATA_DIR="$2"; shift 2 ;;
        --data-dir=*)         DATA_DIR="${1#*=}"; shift ;;
        --dashboard-port)
            if [ "$#" -lt 2 ] || [[ "$2" == --* ]]; then
                echo "--dashboard-port requires an integer between 1 and 65535" >&2
                exit 1
            fi
            DASHBOARD_PORT="$2"; DASHBOARD_PORT_SET=1; shift 2 ;;
        --dashboard-port=*)   DASHBOARD_PORT="${1#*=}"; DASHBOARD_PORT_SET=1; shift ;;
        --log-level)          LOG_LEVEL="$2"; shift 2 ;;
        --log-level=*)        LOG_LEVEL="${1#*=}"; shift ;;
        --userId|--user.id)   USER_ID="$2"; shift 2 ;;
        --userId=*|--user.id=*) USER_ID="${1#*=}"; shift ;;
        --lang)               export LOONGSUITE_PILOT_LANG="$2"; shift 2 ;;
        --lang=*)             export LOONGSUITE_PILOT_LANG="${1#--lang=}"; shift ;;
        --version)            INSTALL_VERSION="$2"; shift 2 ;;
        --version=*)          INSTALL_VERSION="${1#*=}"; shift ;;
        --include-repository|--include-repositories)
            if [ "$#" -lt 2 ] || [[ "$2" == --* ]]; then
                echo "--include-repository requires a repository short name" >&2
                exit 1
            fi
            add_included_repositories "$2"; shift 2 ;;
        --include-repository=*|--include-repositories=*) add_included_repositories "${1#*=}"; shift ;;
        --exclude-workspace)
            if [ "$#" -lt 2 ] || [[ "$2" != /* ]]; then
                echo "--exclude-workspace requires an absolute local directory" >&2
                exit 1
            fi
            EXCLUDE_WORKSPACES+=("$2"); shift 2 ;;
        --exclude-workspace=*)
            excluded_workspace="${1#*=}"
            if [[ "$excluded_workspace" != /* ]]; then
                echo "--exclude-workspace requires an absolute local directory" >&2
                exit 1
            fi
            EXCLUDE_WORKSPACES+=("$excluded_workspace"); shift ;;
        --collect-log)        COLLECT_LOG="$2"; shift 2 ;;
        --collect-log=*)      COLLECT_LOG="${1#*=}"; shift ;;
        --collect-trace)      COLLECT_TRACE="$2"; shift 2 ;;
        --collect-trace=*)    COLLECT_TRACE="${1#*=}"; shift ;;
        --enable-status-bar-app|--enable-status-bar-app=*)
            if [[ "$1" == *=* ]]; then
                ENABLE_STATUS_BAR_APP="${1#*=}"; shift
            else
                if [ "$#" -lt 2 ]; then
                    echo "--enable-status-bar-app requires true or false" >&2
                    exit 1
                fi
                ENABLE_STATUS_BAR_APP="$2"; shift 2
            fi
            case "$ENABLE_STATUS_BAR_APP" in
                true|false) ;;
                *) echo "--enable-status-bar-app requires true or false" >&2; exit 1 ;;
            esac ;;
        --cms-license-key)    CMS_LICENSE_KEY="$2"; shift 2 ;;
        --cms-license-key=*)  CMS_LICENSE_KEY="${1#*=}"; shift ;;
        --cms-endpoint)       CMS_ENDPOINT="$2"; shift 2 ;;
        --cms-endpoint=*)     CMS_ENDPOINT="${1#*=}"; shift ;;
        --cms-workspace)      CMS_WORKSPACE="$2"; shift 2 ;;
        --cms-workspace=*)    CMS_WORKSPACE="${1#*=}"; shift ;;
        --multica-collection-mode)
            if [ "$#" -lt 2 ] || [[ "$2" == --* ]]; then
                echo "--multica-collection-mode requires on or off" >&2
                exit 1
            fi
            MULTICA_COLLECTION_MODE="$2"; shift 2 ;;
        --multica-collection-mode=*) MULTICA_COLLECTION_MODE="${1#*=}"; shift ;;
        --no-start) START_SERVICE=0; shift ;;
        --service-name-prefix) SERVICE_NAME_PREFIX="$2"; shift 2 ;;
        --service-name-prefix=*) SERVICE_NAME_PREFIX="${1#*=}"; shift ;;
        --agents)             SELECTED_AGENTS="$2"; AGENT_SELECTION_EXPLICIT=1; shift 2 ;;
        --agents=*)           SELECTED_AGENTS="${1#*=}"; AGENT_SELECTION_EXPLICIT=1; shift ;;
        --scope)
            [ "$#" -ge 2 ] || { echo "--scope requires user or system" >&2; exit 1; }
            HOOK_INSTALL_SCOPE="$2"; shift 2 ;;
        --scope=*)            HOOK_INSTALL_SCOPE="${1#*=}"; shift ;;
        --all-agents)         ALL_AGENTS=1; shift ;;
        --multimodal-mode)    MULTIMODAL_MODE="${2-}"; MULTIMODAL_MODE_SET=1; shift 2 || shift ;;
        --multimodal-mode=*)  MULTIMODAL_MODE="${1#*=}"; MULTIMODAL_MODE_SET=1; shift ;;
        --mask-mode)          MASK_MODE="$2"; shift 2 ;;
        --mask-mode=*)        MASK_MODE="${1#*=}"; shift ;;
        --mask-types)         MASK_TYPES="$2"; shift 2 ;;
        --mask-types=*)       MASK_TYPES="${1#*=}"; shift ;;
        --mask-replacement-mode) MASK_REPLACEMENT_MODE="$2"; shift 2 ;;
        --mask-replacement-mode=*) MASK_REPLACEMENT_MODE="${1#*=}"; shift ;;
        --interceptor-mode)   INTERCEPTOR_MODE="$2"; shift 2 ;;
        --interceptor-mode=*) INTERCEPTOR_MODE="${1#*=}"; shift ;;
        --hook-tamper-protection) HOOK_TAMPER_PROTECTION="${2-}"; HOOK_TAMPER_PROTECTION_SET=1; shift 2 || shift ;;
        --hook-tamper-protection=*) HOOK_TAMPER_PROTECTION="${1#*=}"; HOOK_TAMPER_PROTECTION_SET=1; shift ;;
        --purge)              PURGE=1; shift ;;
        --prefer-system-node) PREFER_SYSTEM_NODE=1; shift ;;
        --prefer-system-node=*) PREFER_SYSTEM_NODE=1; shift ;;
        --system-service)
            echo "⚠️  --system-service is deprecated and ignored. Auto-detection is now the default." >&2
            shift ;;
        *)
            echo "Unknown option: $1" >&2
            exit 1 ;;
    esac
done

if [ "$INCLUDE_REPOSITORIES_SET" -eq 1 ] && [ "$COMMAND" != "install" ]; then
    echo "--include-repository is supported with install; upgrades preserve the configured scope" >&2
    exit 1
fi

if [ -n "$HOOK_INSTALL_SCOPE" ]; then
    case "$HOOK_INSTALL_SCOPE" in
        user|system) ;;
        *) echo "--scope requires user or system" >&2; exit 1 ;;
    esac
    if [ "$COMMAND" != "install" ]; then
        echo "--scope is only supported with install; upgrades preserve recorded hook scope" >&2
        exit 1
    fi
fi

if [ -n "$ENABLE_STATUS_BAR_APP" ] && [ "$COMMAND" != "install" ]; then
    echo "--enable-status-bar-app is only supported with install" >&2
    exit 1
fi

if [ "$HOOK_TAMPER_PROTECTION_SET" -eq 1 ]; then
    case "$HOOK_TAMPER_PROTECTION" in
        true|false) ;;
        *) echo "--hook-tamper-protection requires true or false" >&2; exit 1 ;;
    esac
    if [ "$COMMAND" != "install" ]; then
        echo "--hook-tamper-protection is only supported with install" >&2
        exit 1
    fi
fi

if [ "$DASHBOARD_PORT_SET" -eq 1 ]; then
    if ! [[ "$DASHBOARD_PORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$DASHBOARD_PORT < 1 || 10#$DASHBOARD_PORT > 65535 )); then
        echo "--dashboard-port must be an integer between 1 and 65535" >&2
        exit 1
    fi
fi

case "$MULTICA_COLLECTION_MODE" in
    ""|on|off) ;;
    *) echo "--multica-collection-mode requires on or off" >&2; exit 1 ;;
esac

if [ -n "$MASK_MODE" ]; then
    case "$MASK_MODE" in
        all|none|custom) ;;
        *)
            echo "❌ Unknown mask mode: $MASK_MODE (use 'all', 'custom', or 'none')" >&2
            exit 1 ;;
    esac
fi
if [ "$MASK_MODE" = "custom" ] && [ -z "$MASK_TYPES" ]; then
    echo "❌ --mask-types is required when --mask-mode custom" >&2
    exit 1
fi
if [ -n "$MASK_TYPES" ] && [ "$MASK_MODE" != "custom" ]; then
    echo "❌ --mask-types can only be used with --mask-mode custom" >&2
    exit 1
fi
if [ -n "$MASK_REPLACEMENT_MODE" ] && [ "$MASK_REPLACEMENT_MODE" != "placeholder" ] && [ "$MASK_REPLACEMENT_MODE" != "preview" ]; then
    echo "❌ Unknown mask replacement mode: $MASK_REPLACEMENT_MODE (use 'placeholder' or 'preview')" >&2
    exit 1
fi
if [ -n "$INTERCEPTOR_MODE" ]; then
    case "$INTERCEPTOR_MODE" in
        all|none) ;;
        *)
            echo "❌ Unknown interceptor mode: $INTERCEPTOR_MODE (use 'all' or 'none')" >&2
            exit 1 ;;
    esac
fi
if [ -n "$SLS_API_KEY" ] && { [ -n "$SLS_AK_ID" ] || [ -n "$SLS_AK_SECRET" ]; }; then
    echo "❌ --sls-api-key cannot be used with --sls-ak-id or --sls-ak-secret" >&2
    exit 1
fi
if [ "$MULTIMODAL_MODE_SET" -eq 1 ]; then
    if [ -z "$MULTIMODAL_MODE" ]; then
        echo "❌ --multimodal-mode requires 'none', 'input', 'output', or 'all'" >&2
        exit 1
    fi
    case "$MULTIMODAL_MODE" in
        none|input|output|all) ;;
            *)
            echo "❌ Unknown multimodal mode: $MULTIMODAL_MODE (use 'none', 'input', 'output', or 'all')" >&2
            exit 1 ;;
    esac
    if [ "$COMMAND" != "install" ]; then
        echo "❌ --multimodal-mode is only supported with install (got $COMMAND)" >&2
        exit 1
    fi
    if [ "$MULTIMODAL_MODE" != "none" ]; then
        if [[ "$SLS_ENDPOINT" != *[![:space:]]* ]] || [[ "$SLS_PROJECT" != *[![:space:]]* ]] \
            || [[ "$SLS_LOGSTORE" != *[![:space:]]* ]] || [[ "$SLS_API_KEY" != *[![:space:]]* ]]; then
            echo "❌ --multimodal-mode $MULTIMODAL_MODE requires --sls-endpoint, --sls-project, --sls-logstore, and --sls-api-key" >&2
            exit 1
        fi
    fi
fi

# Validate current user and sudo access on Linux
validate_install_user() {
    case "$(uname -s)" in
        Linux)
            local current_user
            current_user=$(whoami)
            if [ "$(id -u)" -eq 0 ]; then
                HAS_SUDO=1
                msg "   ✅ 以 root 身份安装（自动使用系统级服务）" \
                    "   ✅ Installing as root (auto system-level service)"
            else
                msg "   Install user: $current_user（服务类型将在启动时自动检测）" \
                    "   Install user: $current_user (service type auto-detected at start)"
            fi
            ;;
    esac
}

# A mirror preserves release object paths and may have a bucket path prefix.
normalize_package_oss_endpoint() {
    local endpoint="$1" authority
    endpoint="${endpoint#"${endpoint%%[![:space:]]*}"}"
    endpoint="${endpoint%"${endpoint##*[![:space:]]}"}"
    [ -n "$endpoint" ] || return 0
    case "$endpoint" in
        [Hh][Tt][Tt][Pp][Ss]://*) endpoint="https://${endpoint#*://}" ;;
        [Hh][Tt][Tt][Pp]://*)     endpoint="http://${endpoint#*://}" ;;
        *://*) return 1 ;;
        *) endpoint="https://$endpoint" ;;
    esac
    authority="${endpoint#*://}"
    authority="${authority%%/*}"
    local authority_pattern='^([[:alnum:]_.-]+|\[[[:xdigit:]:.]+\])(:([0-9]{1,5}))?$'
    if [[ "$endpoint" == *[[:space:]\?#\\]* || ! "$authority" =~ $authority_pattern ]]; then
        return 1
    fi
    local port="${BASH_REMATCH[3]}"
    if [ -n "$port" ] && [ "$((10#$port))" -gt 65535 ]; then return 1; fi
    while [[ "$endpoint" == */ ]]; do endpoint="${endpoint%/}"; done
    printf '%s' "$endpoint"
}

if ! UPDATE_OSS_ENDPOINT=$(normalize_package_oss_endpoint "$UPDATE_OSS_ENDPOINT"); then
    echo "--package-oss-endpoint requires an HTTP(S) host and optional bucket path" >&2
    exit 1
fi

# A configured mirror selects its package path from the release channel.
if [ -n "$UPDATE_OSS_ENDPOINT" ] || [ -z "$PACKAGE_URL" ]; then
    if [ -n "$INSTALL_VERSION" ]; then
        PACKAGE_URL="${_OSS_BASE_URL}/${INSTALL_VERSION}/${PACKAGE_NAME}.tar.gz"
    else
        PACKAGE_URL="${_OSS_BASE_URL}/latest/${PACKAGE_NAME}.tar.gz"
    fi
fi

if [ -n "$UPDATE_OSS_ENDPOINT" ]; then
    _mirror_release="$UPDATE_OSS_ENDPOINT/loongsuite-pilot"
    PACKAGE_URL="$_mirror_release/${INSTALL_VERSION:-latest}/$PACKAGE_NAME.tar.gz"
    NODE_DEPS_BASE="$UPDATE_OSS_ENDPOINT/loongsuite-pilot/deps/node"
    NODE_MODULES_BASE="$_mirror_release/deps/node-modules"
fi

# ============================================================
# Language detection
# ============================================================
detect_lang() {
    if [ -n "${LOONGSUITE_PILOT_LANG:-}" ]; then echo "$LOONGSUITE_PILOT_LANG"; return; fi
    for v in "${LANGUAGE:-}" "${LC_ALL:-}" "${LC_MESSAGES:-}" "${LANG:-}"; do
        if echo "$v" | grep -qi "zh"; then echo "zh"; return; fi
    done
    if [ "$(uname)" = "Darwin" ]; then
        local al
        al=$(defaults read -g AppleLanguages 2>/dev/null | grep -i "zh" | head -1 || true)
        if [ -n "$al" ]; then echo "zh"; return; fi
    fi
    echo "en"
}
LANG_MODE=$(detect_lang)
msg() { [ "$LANG_MODE" = "zh" ] && echo "$1" || echo "$2"; }

# ============================================================
# Common: check dependencies
# ============================================================
_resolve_realpath() {
    realpath "$1" 2>/dev/null || readlink -f "$1" 2>/dev/null || echo "$1"
}

_node_is_app_bundle() {
    local resolved
    resolved=$(_resolve_realpath "$1")
    case "$resolved" in
        /Applications/*.app/Contents/*|/System/Applications/*.app/Contents/*|"$HOME"/Applications/*.app/Contents/*)
            return 0
            ;;
    esac
    return 1
}

# node:sqlite is unflagged from 22.13 and 23.4. A major-version check accepts
# Node 20 and 22.12, whose require('node:sqlite') throws, so install would
# succeed and SQLite collection would not. The require is the check.
_node_supports_sqlite() {
    "$1" -e "require('node:sqlite')" >/dev/null 2>&1
}

_node_is_suitable() {
    local bin="$1"
    [ -x "$bin" ] || return 1
    _node_is_app_bundle "$bin" && return 1
    _node_supports_sqlite "$bin" || return 1
    return 0
}

resolve_node() {
    local _candidates=()

    local _nvm_candidates=("$HOME/.nvm/versions/node"/*/bin/node)
    local i
    for (( i=${#_nvm_candidates[@]}-1; i>=0; i-- )); do
        _candidates+=("${_nvm_candidates[i]}")
    done

    _candidates+=(
        "$HOME/.volta/bin/node"
        "$HOME/.fnm/aliases/default/bin/node"
        /opt/homebrew/bin/node
        /usr/local/bin/node
        "$HOME/.local/bin/node"
    )

    if command -v node >/dev/null 2>&1; then
        _candidates+=("$(command -v node)")
    fi

    for candidate in "${_candidates[@]}"; do
        if _node_is_suitable "$candidate"; then
            _resolve_realpath "$candidate"
            return 0
        fi
    done
    return 1
}

# >>> managed-node-runtime >>>
# Managed Node.js runtime + prebuilt node_modules, downloaded from OSS.
# Everything here logs to stderr only: ensure_managed_node is captured via
# $(...) and must print the node path — and nothing else — on stdout.
_mn_msg() {
    if [ "${LANG_MODE:-en}" = "zh" ]; then echo "$1" >&2; else echo "$2" >&2; fi
}

managed_node_platform() {
    local os arch
    case "$(uname -s)" in
        Darwin) os="darwin" ;;
        Linux) os="linux" ;;
        MINGW*|MSYS*|CYGWIN*) os="win" ;;
        *)
            echo "managed node: unsupported platform $(uname -s)" >&2
            return 1 ;;
    esac
    case "$(uname -m)" in
        arm64|aarch64) arch="arm64" ;;
        x86_64|amd64) arch="x64" ;;
        *)
            echo "managed node: unsupported architecture $(uname -m)" >&2
            return 1 ;;
    esac
    if [ "$os" = "win" ] && [ "$arch" = "arm64" ]; then
        _mn_msg "managed node: win-arm64 无托管产物，回退系统 node + npm install" \
                "managed node: no win-arm64 artifact, falling back to system node + npm install"
        return 1
    fi
    if [ "$os" = "linux" ] && managed_node_is_musl; then
        _mn_msg "managed node: linux musl (Alpine) 无托管产物，回退系统 node + npm install" \
                "managed node: no linux-musl artifact, falling back to system node + npm install"
        return 1
    fi
    echo "$os $arch"
}

managed_node_is_musl() {
    ls /lib/ld-musl-* >/dev/null 2>&1 && return 0
    ldd --version 2>&1 | grep -qi musl && return 0
    return 1
}

managed_node_download() {
    # managed_node_download <url> <dest>
    # Bounded timeouts mirror the .ps1 installer (-TimeoutSec 600); without
    # them a stalled TCP connection hangs the installer indefinitely.
    local curl_args=(-fsSL --retry 2 --connect-timeout 20 --max-time 600)
    local wget_args=(-O "$2")
    if [ -n "${UPDATE_OSS_ENDPOINT:-}" ]; then
        curl_args+=(--max-redirs 0)
        wget_args+=(--max-redirect=0)
    fi
    if command -v curl >/dev/null 2>&1; then
        curl "${curl_args[@]}" "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
        wget -q --tries=2 --timeout=20 "$1" "${wget_args[@]}"
    else
        return 1
    fi
}

managed_node_sha256() {
    if command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    elif command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        echo "managed node: neither shasum nor sha256sum available" >&2
        return 1
    fi
}

managed_node_verify() {
    # managed_node_verify <archive> <shasums-file> <archive-basename>
    local expected actual
    # [*]? accepts sha256sum binary-mode lines ("<hash> *<name>"), matching
    # the .ps1 installer's Test-ManagedNodeChecksum.
    expected=$(grep -E "[[:space:]][*]?${3}\$" "$2" 2>/dev/null | awk '{print $1}' | head -1)
    if [ -z "$expected" ]; then
        echo "managed node: SHASUMS256.txt has no entry for $3" >&2
        return 1
    fi
    actual=$(managed_node_sha256 "$1") || return 1
    if [ "$expected" != "$actual" ]; then
        echo "managed node: sha256 mismatch for $3 (expected $expected, got $actual)" >&2
        return 1
    fi
    return 0
}

managed_node_bin() {
    # managed_node_bin <node-dir> <os>
    # Prefer the bin/ layout; official Node.js win zips put node.exe at the root.
    local bin="$1/bin/node"
    [ "$2" = "win" ] && bin="$1/bin/node.exe"
    if [ -x "$bin" ]; then
        echo "$bin"
        return 0
    fi
    if [ "$2" = "win" ] && [ -x "$1/node.exe" ]; then
        echo "$1/node.exe"
        return 0
    fi
    return 1
}

ensure_managed_node() {
    local runtime_dir="$DATA_DIR/runtime"
    local tuple os arch
    tuple=$(managed_node_platform) || return 1
    os="${tuple% *}"; arch="${tuple#* }"

    local ext="tar.gz"
    [ "$os" = "win" ] && ext="zip"
    local archive="node-v${NODE_VERSION}-${os}-${arch}.${ext}"
    local node_dir="$runtime_dir/node-v${NODE_VERSION}-${os}-${arch}"
    local node_bin=""
    node_bin=$(managed_node_bin "$node_dir" "$os") || node_bin=""

    if [ -n "$node_bin" ] && [ "$("$node_bin" --version 2>/dev/null)" = "v${NODE_VERSION}" ]; then
        echo "$node_bin"
        return 0
    fi

    local base="${NODE_DEPS_BASE%/}/${NODE_VERSION}"
    local tmp
    tmp=$(mktemp -d) || return 1

    _mn_msg "==> 下载托管 Node.js v${NODE_VERSION} (${os}-${arch})..." \
            "==> Downloading managed Node.js v${NODE_VERSION} (${os}-${arch})..."
    if ! managed_node_download "$base/$archive" "$tmp/$archive" \
        || ! managed_node_download "$base/SHASUMS256.txt" "$tmp/SHASUMS256.txt" \
        || ! managed_node_verify "$tmp/$archive" "$tmp/SHASUMS256.txt" "$archive"; then
        rm -rf "$tmp"
        return 1
    fi

    mkdir -p "$runtime_dir"
    rm -rf "$node_dir"
    if [ "$ext" = "zip" ]; then
        if ! command -v unzip >/dev/null 2>&1 || ! unzip -q "$tmp/$archive" -d "$runtime_dir"; then
            rm -rf "$tmp" "$node_dir"
            return 1
        fi
    else
        if ! { tar --warning=no-unknown-keyword -xzf "$tmp/$archive" -C "$runtime_dir" 2>/dev/null \
                || tar -xzf "$tmp/$archive" -C "$runtime_dir"; }; then
            rm -rf "$tmp" "$node_dir"
            return 1
        fi
    fi
    rm -rf "$tmp"

    node_bin=$(managed_node_bin "$node_dir" "$os") || node_bin=""
    if [ -z "$node_bin" ]; then
        echo "managed node: extracted archive has no usable node binary under $node_dir (bin/node or node.exe)" >&2
        rm -rf "$node_dir"
        return 1
    fi
    if [ "$os" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
        xattr -dr com.apple.quarantine "$node_dir" 2>/dev/null || true
    fi
    echo "$node_bin"
}

ensure_node_modules() {
    # ensure_node_modules <app-version> [version-dir]
    local app_version="${1:-latest}" version_dir="${2:-$PERMANENT_DIR}"
    local tuple os arch
    tuple=$(managed_node_platform) || return 1
    os="${tuple% *}"; arch="${tuple#* }"

    local modules_dir="$version_dir/node_modules"
    local marker="$modules_dir/.pilot-modules-version"
    local stamp="${app_version} ${os} ${arch}"
    if [ -d "$modules_dir" ] && [ "$(cat "$marker" 2>/dev/null)" = "$stamp" ]; then
        return 0
    fi

    local archive="node-modules-${os}-${arch}.tar.gz"
    local base="${NODE_MODULES_BASE%/}/${app_version}"
    local tmp
    tmp=$(mktemp -d) || return 1

    _mn_msg "==> 下载预编译 node_modules (${os}-${arch}, app v${app_version})..." \
            "==> Downloading prebuilt node_modules (${os}-${arch}, app v${app_version})..."
    if ! managed_node_download "$base/$archive" "$tmp/$archive" \
        || ! managed_node_download "$base/SHASUMS256.txt" "$tmp/SHASUMS256.txt" \
        || ! managed_node_verify "$tmp/$archive" "$tmp/SHASUMS256.txt" "$archive"; then
        rm -rf "$tmp"
        return 1
    fi

    local stage="$tmp/stage"
    mkdir -p "$stage"
    if ! { tar --warning=no-unknown-keyword -xzf "$tmp/$archive" -C "$stage" 2>/dev/null \
            || tar -xzf "$tmp/$archive" -C "$stage"; }; then
        rm -rf "$tmp"
        return 1
    fi
    if [ ! -d "$stage/node_modules" ]; then
        rm -rf "$tmp"
        echo "managed node_modules: archive does not contain node_modules/" >&2
        return 1
    fi
    echo "$stamp" > "$stage/node_modules/.pilot-modules-version"
    rm -rf "$modules_dir"
    if ! mv "$stage/node_modules" "$modules_dir"; then
        rm -rf "$tmp"
        return 1
    fi
    rm -rf "$tmp"
    return 0
}

run_npm() {
    # npm shipped with the managed runtime is a symlink to npm-cli.js, whose
    # `#!/usr/bin/env node` shebang resolves node through PATH. The runtime's bin dir
    # is not on PATH, so calling "$NPM_BIN" directly dies with
    # "env: node: No such file or directory" on hosts without a system node — exactly
    # the hosts the managed runtime exists for. Mirrors the .ps1 npm fallback, which
    # already prepends the node dir.
    PATH="$(dirname "$NODE_BIN"):$PATH" "$NPM_BIN" "$@"
}
# <<< managed-node-runtime <<<

check_deps() {
    msg "==> 检查依赖..." "==> Checking dependencies..."

    NODE_BIN=""
    if [ "${PREFER_SYSTEM_NODE:-0}" -eq 1 ]; then
        NODE_BIN=$(resolve_node) || NODE_BIN=""
        if [ -z "$NODE_BIN" ]; then
            msg "    ⚠️ 系统 Node.js 不可用或无法加载 node:sqlite（需要 22.13+ 或 23.4+），改用托管运行时" \
                "    ⚠️ System Node.js is missing or cannot load node:sqlite (need 22.13+ or 23.4+); using the managed runtime"
            NODE_BIN=$(ensure_managed_node) || NODE_BIN=""
        fi
    else
        NODE_BIN=$(ensure_managed_node) || NODE_BIN=""
        if [ -z "$NODE_BIN" ]; then
            msg "    ⚠️ 托管 Node.js 不可用（平台不支持或下载失败），回退系统 node" \
                "    ⚠️ Managed Node.js unavailable (unsupported platform or download failed), falling back to system node"
            NODE_BIN=$(resolve_node) || NODE_BIN=""
        fi
    fi
    if [ -z "$NODE_BIN" ]; then
        msg "❌ 缺少可用的 Node.js：需要能加载 node:sqlite 的版本（22.13+ / 23.4+），或成功下载托管运行时" \
            "❌ No usable Node.js: node:sqlite must load (22.13+ / 23.4+), or the managed runtime must download"
        exit 1
    fi

    if ! _node_supports_sqlite "$NODE_BIN"; then
        local node_ver
        node_ver="$("$NODE_BIN" --version 2>/dev/null || echo unknown)"
        msg "❌ 当前 Node.js 无法加载 node:sqlite（${node_ver}）。需要 22.13+ 或 23.4+（无需 --experimental-sqlite），或托管运行时。" \
            "❌ This Node.js cannot load node:sqlite (${node_ver}). Need 22.13+ or 23.4+ (unflagged), or the managed runtime."
        exit 1
    fi

    # Pin the node binary path
    mkdir -p "$DATA_DIR" 2>/dev/null || true
    if [ -z "${UPDATE_OSS_ENDPOINT:-}" ]; then
        echo "$NODE_BIN" > "$DATA_DIR/node-bin"
    fi

    # Derive npm from the same installation
    NPM_BIN="$(dirname "$NODE_BIN")/npm"
    if [ ! -x "$NPM_BIN" ]; then
        if command -v npm &>/dev/null; then
            NPM_BIN=$(command -v npm)
        else
            msg "❌ 缺少依赖: npm，请先安装后重试" \
                "❌ Missing dependency: npm — please install it first"
            exit 1
        fi
    fi

    if [ "$(uname)" = "Darwin" ]; then
        local sys_arch; sys_arch=$(uname -m)
        local node_arch; node_arch=$("$NODE_BIN" -e "process.stdout.write(process.arch)")
        if [ "$sys_arch" = "arm64" ] && [ "$node_arch" = "x64" ]; then
            msg "⚠️  架构不匹配: 系统为 arm64 (Apple Silicon)，但 Node.js 为 x64 (Intel)" \
                "⚠️  Architecture mismatch: system is arm64 but Node.js is x64 (Intel)"
            msg "   原生模块可能无法正常加载，建议安装 arm64 版本的 Node.js" \
                "   Native modules may fail to load. Please install arm64 Node.js"
        fi
    fi

    if ! command -v curl &>/dev/null && ! command -v wget &>/dev/null; then
        msg "❌ 需要 curl 或 wget，请先安装" \
            "❌ curl or wget is required — please install one first"
        exit 1
    fi

    msg "    ✅ node $("$NODE_BIN" --version)  npm $(run_npm --version)" \
        "    ✅ node $("$NODE_BIN" --version)  npm $(run_npm --version)"
    msg "    node pinned: $NODE_BIN" "    node pinned: $NODE_BIN"
    echo ""
}

# ============================================================
# Common: download and extract package -> sets INSTALL_SRC
# ============================================================
download_and_extract() {
    TMP_DIR="$(mktemp -d)"
    # TMP_DIR cleanup is handled by the caller's trap

    msg "==> 下载安装包: $PACKAGE_URL" \
        "==> Downloading: $PACKAGE_URL"

    if [ -n "${UPDATE_OSS_ENDPOINT:-}" ]; then
        if ! managed_node_download "$PACKAGE_URL" "$TMP_DIR/package.tar.gz"; then
            msg "❌ OSS 镜像安装包下载失败" "❌ Failed to download the package from the OSS mirror"
            exit 1
        fi
    elif command -v curl &>/dev/null; then
        curl -fsSL "$PACKAGE_URL" -o "$TMP_DIR/package.tar.gz"
    else
        wget -q "$PACKAGE_URL" -O "$TMP_DIR/package.tar.gz"
    fi
    msg "    ✅ 下载完成" "    ✅ Downloaded"
    echo ""

    msg "==> 解压安装包..." "==> Extracting..."
    if tar --warning=no-unknown-keyword -xzf "$TMP_DIR/package.tar.gz" -C "$TMP_DIR" 2>/dev/null; then
        :
    else
        tar -xzf "$TMP_DIR/package.tar.gz" -C "$TMP_DIR"
    fi

    if [ -d "$TMP_DIR/$PACKAGE_NAME" ]; then
        INSTALL_SRC="$TMP_DIR/$PACKAGE_NAME"
    elif [ -f "$TMP_DIR/package.json" ]; then
        INSTALL_SRC="$TMP_DIR"
    else
        INSTALL_SRC=$(find "$TMP_DIR" -name "package.json" -maxdepth 2 -exec dirname {} \; | head -1 || true)
        if [ -z "$INSTALL_SRC" ]; then
            msg "❌ 解压后未找到 package.json，安装包结构异常" \
                "❌ package.json not found — unexpected package structure"
            exit 1
        fi
    fi
    if [ -n "${UPDATE_OSS_ENDPOINT:-}" ]; then
        local modules_ver
        modules_ver=$(get_version_from_dir "$INSTALL_SRC") || modules_ver=""
        if ! ensure_node_modules "${modules_ver:-${INSTALL_VERSION:-latest}}" "$INSTALL_SRC"; then
            msg "❌ OSS 镜像缺少可用的预编译 node_modules" \
                "❌ No usable prebuilt node_modules were available from the OSS mirror"
            exit 1
        fi
    fi
    if [ -f "$INSTALL_SRC/scripts/select-trae-agent.mjs" ]; then
        "$NODE_BIN" "$INSTALL_SRC/scripts/select-trae-agent.mjs" "$INSTALL_SRC" "$HOME/.loongsuite-pilot" || return 1
    fi
    msg "    ✅ 解压完成" "    ✅ Extracted"
    echo ""
}

# ============================================================
# Agent probe: detect available agents via Node.js CLI probe
# ============================================================
PROBE_RESULT="[]"

probe_agents() {
    msg "==> 探测 AI Agent..." "==> Probing AI Agents..."
    PROBE_RESULT=$("$NODE_BIN" "$INSTALL_SRC/dist/cli-probe.cjs" --installer --config-path "$DATA_DIR/config.json" 2>/dev/null) || {
        msg "    ⚠️  Agent 探测失败，将跳过选择" "    ⚠️  Agent probe failed, skipping selection"
        PROBE_RESULT="[]"
        return 0
    }
    local count
    count=$(printf '%s' "$PROBE_RESULT" | "$NODE_BIN" -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(String(r.length))" 2>/dev/null || echo "0")
    msg "    ✅ 探测到 ${count} 个 Agent 定义" "    ✅ Found ${count} agent definitions"
    echo ""
}

# ============================================================
# Agent selection: interactive menu or --agents flag
# ============================================================
select_agents() {
    # --all-agents: collect every agent. Skip selection entirely and leave no
    # enabled gate in config (other agent settings survive), so pilot auto-detects
    # all agents at runtime — including ones installed after this run.
    if [ "$ALL_AGENTS" = "1" ]; then
        if [ -n "$SELECTED_AGENTS" ]; then
            msg "    ⚠️  --all-agents 已启用，忽略 --agents 指定的列表" \
                "    ⚠️  --all-agents is set; ignoring the --agents list"
            SELECTED_AGENTS=""
        fi
        msg "    采集全部 Agent (不写入选择，由 pilot 运行时自动探测)" \
            "    Collecting all agents (no selection written; pilot auto-detects at runtime)"
        echo ""
        return 0
    fi

    if [ -n "$SELECTED_AGENTS" ]; then
        msg "    使用指定的 Agent: $SELECTED_AGENTS" "    Using specified agents: $SELECTED_AGENTS"
        echo ""
        return 0
    fi

    local agent_count
    agent_count=$(printf '%s' "$PROBE_RESULT" | "$NODE_BIN" -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(String(r.length))" 2>/dev/null || echo "0")
    if [ "$agent_count" = "0" ]; then
        return 0
    fi

    # Non-interactive: auto-select all detected agents
    if [ ! -t 0 ] || [ "$HOOK_INSTALL_SCOPE" = system ]; then
        SELECTED_AGENTS=$(printf '%s' "$PROBE_RESULT" | "$NODE_BIN" -e "
const r = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const detected = r.filter(a => a.detected).map(a => a.id);
process.stdout.write(detected.join(','));
" 2>/dev/null || true)
        msg "    自动选择已检测到的 Agent: $SELECTED_AGENTS" \
            "    Auto-selected detected agents: $SELECTED_AGENTS"
        echo ""
        return 0
    fi

    # Interactive menu
    printf '%s' "$PROBE_RESULT" | "$NODE_BIN" -e "
const r = JSON.parse(require('fs').readFileSync(0, 'utf8'));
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
" "$LANG_MODE"

    # Read user input (Node readline handles UTF-8 editing; normalize Chinese punctuation).
    # Prompt must go to stderr so it is visible and not captured by $().
    local select_input
    select_input=$("$NODE_BIN" -e "
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
rl.question('    > ', (answer) => {
  const normalized = answer.replace(/[，、；]/g, ',').trim();
  process.stdout.write(normalized);
  rl.close();
});
") || {
        printf "    > " >&2
        read -r select_input
        select_input=$(printf '%s' "$select_input" | sed 's/，/,/g; s/、/,/g; s/；/,/g')
    }

    # Compute final selection: empty input = detected agents, otherwise use exact input
    if [ -n "$select_input" ]; then AGENT_SELECTION_EXPLICIT=1; fi
    SELECTED_AGENTS=$(printf '%s' "$PROBE_RESULT" | "$NODE_BIN" -e "
const r = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const input = (process.argv[1] || '').replace(/[，、；]/g, ',');
let indices;
if (!input.trim()) {
  indices = r.map((a, i) => a.detected ? i : -1).filter(i => i >= 0);
} else {
  indices = [...new Set(input.trim().split(/[\s,]+/).map(Number).filter(n => n >= 1 && n <= r.length))].map(n => n - 1);
}
const ids = indices.sort((a,b) => a-b).map(i => r[i].id);
process.stdout.write(ids.join(','));
" "$select_input" 2>/dev/null || true)

    if [ -n "$SELECTED_AGENTS" ]; then
        msg "    已选择: $SELECTED_AGENTS" "    Selected: $SELECTED_AGENTS"
    else
        msg "    未选择任何 Agent" "    No agents selected"
    fi
    echo ""
}

# ============================================================
# Interactive: prompt for userId (skipped when --userId given or non-interactive)
# ============================================================
prompt_user_id() {
    if [ -n "$USER_ID" ]; then return 0; fi
    if [ ! -t 0 ]; then return 0; fi

    local existing_uid=""
    local config_file="$DATA_DIR/config.json"
    if [ -f "$config_file" ]; then
        existing_uid=$("$NODE_BIN" -e "
try { const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf-8')); process.stdout.write(c.userId||''); } catch {}
" -- "$config_file" 2>/dev/null || true)
    fi

    echo ""
    if [ -n "$existing_uid" ]; then
        msg "    当前 userId: $existing_uid" \
            "    Current userId: $existing_uid"
        msg "    直接回车保留，或输入新值:" \
            "    Press Enter to keep, or type a new value:"
    else
        msg "    请输入你的 userId（用于数据归属，可直接回车跳过）:" \
            "    Enter your userId (for data attribution, press Enter to skip):"
    fi
    printf "    > "
    local input
    read -r input
    input=$(echo "$input" | tr -d '[:space:]')
    if [ -n "$input" ]; then
        USER_ID="$input"
    elif [ -n "$existing_uid" ]; then
        USER_ID="$existing_uid"
    fi
}

# ============================================================
# Interactive: confirm config overwrite when key fields differ
# ============================================================
confirm_config_overwrite() {
    local config_file="$DATA_DIR/config.json"
    if [ ! -f "$config_file" ]; then return 0; fi

    local diffs
    diffs=$("$NODE_BIN" -e "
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
  { label: 'sls.endpoint',       oldVal: (old.sls||{}).endpoint||'',       newVal: newVals.slsEndpoint },
  { label: 'sls.project',        oldVal: (old.sls||{}).project||'',        newVal: newVals.slsProject },
  { label: 'sls.logstore',       oldVal: (old.sls||{}).logstore||'',       newVal: newVals.slsLogstore },
  { label: 'sls.mode',           oldVal: slsModeOf(old.sls),               newVal: newVals.slsMode },
  { label: 'cms.licenseKey',     oldVal: (old.cms||{}).licenseKey||'',     newVal: newVals.cmsLicenseKey },
  { label: 'cms.endpoint',       oldVal: (old.cms||{}).endpoint||'',       newVal: newVals.cmsEndpoint },
  { label: 'cms.workspace',      oldVal: (old.cms||{}).workspace||'',      newVal: newVals.cmsWorkspace },
  { label: 'serviceNamePrefix',  oldVal: old.serviceNamePrefix||'',        newVal: newVals.serviceNamePrefix },
  { label: 'dashboard.port',     oldVal: (old.dashboard||{}).port||'',    newVal: newVals.dashboardPort ? Number(newVals.dashboardPort) : '' },
  { label: 'mask.mode',          oldVal: (old.mask||{}).mode||'',          newVal: coveredMaskMode },
  { label: 'mask.types',         oldVal: (old.mask||{}).mode === 'custom' && Array.isArray((old.mask||{}).types) ? normalizeCsv(old.mask.types.join(',')) : '', newVal: coveredMaskTypes.join(',') },
  { label: 'mask.replacementMode', oldVal: (old.mask||{}).replacementMode||'', newVal: newVals.maskReplacementMode },
  { label: 'interceptor.mode',   oldVal: (old.interceptor||{}).mode||'',   newVal: newVals.interceptorMode },
  { label: 'multimodal.storage.type', oldVal: (old.multimodal && old.multimodal.storage && old.multimodal.storage.type) || '', newVal: (newVals.multimodalMode && newVals.multimodalMode !== 'none' && newVals.slsEndpoint && newVals.slsProject && newVals.slsLogstore && newVals.slsMode === 'apiKey') ? 'sls' : '' },
];

const changed = checks.filter(c => c.newVal && c.oldVal && c.newVal !== c.oldVal);
if (!changed.length) process.exit(0);

for (const c of changed) {
  console.log(c.label + ': ' + c.oldVal + ' -> ' + c.newVal);
}
" -- "$config_file" "$(printf '{"slsEndpoint":"%s","slsProject":"%s","slsLogstore":"%s","slsMode":"%s","cmsLicenseKey":"%s","cmsEndpoint":"%s","cmsWorkspace":"%s","serviceNamePrefix":"%s","dashboardPort":"%s","maskMode":"%s","maskTypes":"%s","maskReplacementMode":"%s","interceptorMode":"%s","multimodalMode":"%s"}' \
        "$SLS_ENDPOINT" "$SLS_PROJECT" "$SLS_LOGSTORE" "$([ -n "$SLS_API_KEY" ] && echo "apiKey" || { [ -n "$SLS_AK_ID" ] && [ -n "$SLS_AK_SECRET" ] && echo "ak" || true; })" "$CMS_LICENSE_KEY" "$CMS_ENDPOINT" "$CMS_WORKSPACE" "$SERVICE_NAME_PREFIX" "$DASHBOARD_PORT" "$MASK_MODE" "$MASK_TYPES" "$MASK_REPLACEMENT_MODE" "$INTERCEPTOR_MODE" "$MULTIMODAL_MODE")" 2>/dev/null || true)

    if [ -z "$diffs" ]; then return 0; fi

    echo ""
    msg "⚠️  以下配置将被覆盖:" "⚠️  The following config will be overwritten:"
    echo "$diffs" | while IFS= read -r line; do
        echo "    $line"
    done

    if [ -t 0 ]; then
        echo ""
        msg "    确认覆盖? (y/N):" "    Confirm overwrite? (y/N):"
        printf "    > "
        local answer
        read -r answer
        case "$answer" in
            y|Y|yes|YES) ;;
            *)
                msg "已取消安装" "Installation cancelled"
                exit 0
                ;;
        esac
    else
        msg "    (非交互模式) 继续覆盖" \
            "    (non-interactive) Proceeding with overwrite"
    fi
}

# ============================================================
# Common: deploy bootstrap scripts from the current version
# ============================================================
deploy_bootstrap_scripts() {
    local src_dir="$PERMANENT_DIR/scripts"
    local boot_dir="$HOME/.loongsuite-pilot/bin"
    mkdir -p "$boot_dir"
    cp -f "$src_dir/collector-daemon.js" "$boot_dir/"
    [ -f "$src_dir/updater-daemon.js" ] && cp -f "$src_dir/updater-daemon.js" "$boot_dir/" || true
}

# ============================================================
# Common: npm fallback diagnostics
# ============================================================
# npm's last stdout line is the debug-log path -- the one line that never says
# what broke. Piping the fallback through `tail -1` kept exactly that and threw
# away the actionable error (`gyp ERR! stack Error: not found: make`) that only
# exists inside the log it named. Keep the full output instead, then surface the
# lines a user can act on plus a hint for the common causes.
npm_fallback_log_path() {
    local log_dir="$DATA_DIR/logs"
    if ! mkdir -p "$log_dir" 2>/dev/null; then
        log_dir="${TMPDIR:-/tmp}"
    fi
    printf '%s/install-npm-%s.log' "$log_dir" "$(date +%Y%m%d-%H%M%S)"
}

# First match wins: a missing `make` also emits generic gyp errors, so the
# toolchain checks must run before the catch-all.
print_npm_fallback_hint() {
    local log_file="$1"
    if grep -qE 'not found: (make|g\+\+|gcc|c\+\+|cc1plus)|(make|g\+\+|gcc): command not found' "$log_file" 2>/dev/null; then
        msg "    提示: 缺少 C/C++ 构建工具链。Debian/Ubuntu: apt-get install -y build-essential python3；RHEL/CentOS: yum groupinstall -y \"Development Tools\"" \
            "    Hint: missing C/C++ build toolchain. Debian/Ubuntu: apt-get install -y build-essential python3; RHEL/CentOS: yum groupinstall -y \"Development Tools\""
    elif grep -qE "No module named '?distutils|distutils.*(not found|missing)" "$log_file" 2>/dev/null; then
        msg "    提示: Python distutils 缺失（Python 3.12+ 已移除）。安装 python3-setuptools，或改用 Python 3.10/3.11" \
            "    Hint: Python distutils is missing (removed in Python 3.12+). Install python3-setuptools, or use Python 3.10/3.11"
    elif grep -qE 'Python\.h|Could not find any Python installation' "$log_file" 2>/dev/null; then
        msg "    提示: 缺少 Python 开发环境。Debian/Ubuntu: apt-get install -y python3 python3-dev" \
            "    Hint: missing Python for node-gyp. Debian/Ubuntu: apt-get install -y python3 python3-dev"
    elif grep -qE 'EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ERR_SOCKET|socket hang up|registry\.npmjs\.org' "$log_file" 2>/dev/null; then
        msg "    提示: npm registry 不可达或超时。检查代理与镜像（npm config get registry；可改用 https://registry.npmmirror.com）" \
            "    Hint: the npm registry is unreachable or timing out. Check proxy/mirror settings (npm config get registry; https://registry.npmmirror.com is an alternative)"
    elif grep -qE 'EACCES|EPERM' "$log_file" 2>/dev/null; then
        msg "    提示: 权限不足。不要用 sudo 运行本安装器；检查 $PERMANENT_DIR 与 npm 缓存的属主" \
            "    Hint: permission denied. Do not run this installer with sudo; check ownership of $PERMANENT_DIR and the npm cache"
    elif grep -qE 'ENOSPC' "$log_file" 2>/dev/null; then
        msg "    提示: 磁盘空间不足。清理 $HOME/.npm 或 $DATA_DIR 后重试" \
            "    Hint: out of disk space. Free space under $HOME/.npm or $DATA_DIR and retry"
    elif grep -qE 'gyp (ERR|WARN)!' "$log_file" 2>/dev/null; then
        msg "    提示: 原生模块编译失败，请查看上方 gyp 错误" \
            "    Hint: a native module failed to build; see the gyp error above"
    fi
}

report_npm_fallback_diagnostics() {
    local log_file="$1"
    if [ ! -f "$log_file" ]; then
        msg "    未能写入 npm 日志: $log_file" "    Could not write the npm log: $log_file"
        return 0
    fi
    msg "    完整 npm 输出: $log_file" "    Full npm output: $log_file"
    local excerpt=""
    # npm >=7 prints `npm error` / `npm warn`; npm 6 printed `npm ERR!`. Matching
    # both keeps the excerpt meaningful whichever npm the fallback resolved.
    excerpt="$(grep -E 'npm (ERR|WARN)!|npm (error|warn)|gyp (ERR|WARN)!|ERR!' "$log_file" 2>/dev/null | tail -n 30 || true)"
    if [ -n "$excerpt" ]; then
        msg "    ---- npm/gyp 错误（最后 30 行）----" "    ---- npm/gyp errors (last 30 lines) ----"
    else
        msg "    ---- 最后 30 行输出 ----" "    ---- Last 30 lines of output ----"
        excerpt="$(tail -n 30 "$log_file" 2>/dev/null || true)"
    fi
    if [ -n "$excerpt" ]; then
        printf '%s\n' "$excerpt"
    fi
    print_npm_fallback_hint "$log_file"
}

# DEPLOY_FAILED_STAGE exists because every deploy_package failure -- including
# an npm/node-gyp failure -- used to be reported as "hook script deployment
# failed". The caller names the real stage instead of guessing.
deploy_failure_label() {
    case "${DEPLOY_FAILED_STAGE:-}" in
        dependencies) printf '%s\t%s' "依赖安装失败" "dependency installation failed" ;;
        hooks)        printf '%s\t%s' "hook 脚本部署失败" "hook script deployment failed" ;;
        files)        printf '%s\t%s' "文件部署失败" "file deployment failed" ;;
        *)            printf '%s\t%s' "部署失败" "deployment failed" ;;
    esac
}

# ============================================================
# Common: deploy package to versions/ directory
# ============================================================
deploy_package() {
    local src="$1"
    DEPLOY_FAILED_STAGE=""
    local cache_dir="$HOME/.loongsuite-pilot"
    local versions_dir="$cache_dir/versions"
    local current_file="$cache_dir/current"
    local previous_file="$cache_dir/previous"

    local ver="" commit=""
    if [ -f "$src/VERSION" ]; then
        ver=$(grep '^version=' "$src/VERSION" | cut -d= -f2)
        commit=$(grep '^git_commit=' "$src/VERSION" | cut -d= -f2)
    fi

    if [ -n "$ver" ] && [ -n "$commit" ]; then
        local dir_name="${ver}_${commit}"
        local target="$versions_dir/$dir_name"

        if [ -f "$current_file" ]; then
            local old_dir
            old_dir=$(cat "$current_file" 2>/dev/null | tr -d '[:space:]')
            if [ -n "$old_dir" ] && [ "$old_dir" != "$dir_name" ]; then
                echo "$old_dir" > "$previous_file"
            fi
        fi

        msg "==> 部署到 $target ..." "==> Deploying to $target ..."
        mkdir -p "$versions_dir"
        rm -rf "$target"
        if ! cp -r "$src" "$target"; then
            DEPLOY_FAILED_STAGE="files"
            msg "    ❌ 文件部署失败" "    ❌ File deployment failed"
            return 1
        fi

        PERMANENT_DIR="$target"
    else
        msg "==> 部署到 $PERMANENT_DIR ..." \
            "==> Deploying to $PERMANENT_DIR ..."
        mkdir -p "$(dirname "$PERMANENT_DIR")"
        rm -rf "$PERMANENT_DIR"
        if ! cp -r "$src" "$PERMANENT_DIR"; then
            DEPLOY_FAILED_STAGE="files"
            msg "    ❌ 文件部署失败" "    ❌ File deployment failed"
            return 1
        fi
    fi
    msg "    ✅ 部署完成" "    ✅ Deployed"
    echo ""

    deploy_bootstrap_scripts

    msg "==> 安装依赖..." "==> Installing dependencies..."
    local modules_ver="${ver:-${INSTALL_VERSION:-latest}}"
    if [ -n "${UPDATE_OSS_ENDPOINT:-}" ] || ensure_node_modules "$modules_ver"; then
        msg "    ✅ 依赖安装完成（预编译 node_modules）" "    ✅ Dependencies installed (prebuilt node_modules)"
    else
        msg "    ⚠️ 预编译 node_modules 不可用，回退 npm install" \
            "    ⚠️ Prebuilt node_modules unavailable, falling back to npm install"
        # npm's own last line is the debug-log path; the actionable error (a missing
        # make/g++/python, a registry timeout) is only inside that log. Capture the
        # whole output, then print the lines a user can act on -- see
        # report_npm_fallback_diagnostics.
        local npm_log
        npm_log="$(npm_fallback_log_path)"
        if ! (cd "$PERMANENT_DIR" && run_npm install --production --no-optional) >"$npm_log" 2>&1; then
            DEPLOY_FAILED_STAGE="dependencies"
            msg "    ❌ 依赖安装失败（npm 回退构建原生模块失败）" \
                "    ❌ Dependency installation failed (the npm fallback could not build the native modules)"
            report_npm_fallback_diagnostics "$npm_log"
            return 1
        fi
        msg "    ✅ 依赖安装完成" "    ✅ Dependencies installed"
    fi
    echo ""

    msg "==> 部署 hook 脚本..." "==> Deploying hook scripts..."
    if [ -f "$PERMANENT_DIR/scripts/postinstall.js" ]; then
        # postinstall.js falls back to $HOME/.loongsuite-pilot when this is unset, so
        # --data-dir would otherwise put hooks/skills/plugins in the default tree while
        # the config lives elsewhere.
        # Captured because two of the three failure modes are only in the output: a per-tree
        # failure and a thrown main() both exit 0 on purpose (a non-zero exit would abort the
        # npm install fallback above), announcing themselves as "N failed asset tree(s)" and
        # "Post-install failed: <reason>" instead. 2>&1 because both go to stderr.
        postinstall_exit=0
        postinstall_out="$(LOONGSUITE_PILOT_DATA_DIR="$DATA_DIR" \
            "$NODE_BIN" "$PERMANENT_DIR/scripts/postinstall.js" 2>&1)" || postinstall_exit=$?
        # `if`, not `[ -n ... ] && printf`: under set -e the latter aborts the function when
        # the output is empty.
        if [ -n "$postinstall_out" ]; then
            printf '%s\n' "$postinstall_out"
        fi
        if [ "$postinstall_exit" -ne 0 ]; then
            DEPLOY_FAILED_STAGE="hooks"
            msg "    ❌ Hook 脚本部署失败 (exit=$postinstall_exit)，hooks/plugins 缺失" \
                "    ❌ Hook script deployment failed (exit=$postinstall_exit); hooks/plugins are missing"
            return 1
        fi
        if printf '%s' "$postinstall_out" | grep -qE "failed asset tree|Post-install failed"; then
            DEPLOY_FAILED_STAGE="hooks"
            msg "    ❌ Hook 脚本部分部署失败（见上方输出），hooks/plugins 缺失" \
                "    ❌ Some hook asset trees failed to deploy (see the output above); hooks/plugins are missing"
            return 1
        fi
        msg "    ✅ Hook 脚本已部署" "    ✅ Hook scripts deployed"
        msg "    如使用 Codex 桌面版，首次启动需在桌面端手动信任 hooks" \
            "    If using Codex desktop app, please manually trust hooks on first launch"
    else
        msg "    ⚠️ postinstall.js 未找到，跳过 Hook 部署" \
            "    ⚠️ postinstall.js not found, skipping hook deployment"
    fi
    echo ""

    if [ -n "${UPDATE_OSS_ENDPOINT:-}" ]; then
        printf '%s\n' "$NODE_BIN" > "$DATA_DIR/node-bin" || return 1
    fi

    # Write current pointer only after all deploy steps succeed
    if [ -n "$ver" ] && [ -n "$commit" ]; then
        echo "$dir_name" > "$current_file.tmp"
        mv -f "$current_file.tmp" "$current_file"
    fi
}

# ============================================================
# Migrate legacy single-directory layout to versions/ layout
# ============================================================
migrate_legacy_layout() {
    local cache_dir="$HOME/.loongsuite-pilot"
    local current_file="$cache_dir/current"
    local legacy_dir="$cache_dir/package"
    local versions_dir="$cache_dir/versions"

    if [ -f "$current_file" ]; then
        return 0
    fi
    if [ ! -d "$legacy_dir" ] || [ ! -f "$legacy_dir/dist/index.js" ]; then
        return 0
    fi

    msg "==> 迁移旧版本目录结构..." "==> Migrating legacy directory layout..."

    local ver="" commit=""
    if [ -f "$legacy_dir/VERSION" ]; then
        ver=$(grep '^version=' "$legacy_dir/VERSION" | cut -d= -f2)
        commit=$(grep '^git_commit=' "$legacy_dir/VERSION" | cut -d= -f2)
    fi
    ver="${ver:-0.0.0}"
    commit="${commit:-legacy}"

    local dir_name="${ver}_${commit}"
    local target="$versions_dir/$dir_name"

    mkdir -p "$versions_dir"
    cp -r "$legacy_dir" "$target"
    echo "$dir_name" > "$current_file"

    PERMANENT_DIR="$target"
    msg "    ✅ 已迁移到 $target" "    ✅ Migrated to $target"
    echo ""
}

# ============================================================
# Common: write / merge config.json
# ============================================================
# An updated installer can be pointed at an older package. Do not let that
# package silently ignore a requested or previously configured allowlist.
validate_repository_package() {
    "$NODE_BIN" - "$DATA_DIR/config.json" "$INSTALL_SRC" "$INCLUDE_REPOSITORIES_SET" "$INTERCEPTOR_MODE" <<'NODE'
const fs = require('fs');
const path = require('path');
const [file, source, count, mode] = process.argv.slice(2);
const requested = count !== '0';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
let config = {};
try {
  config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
} catch (error) {
  if (requested && error.code !== 'ENOENT') {
    console.error('Cannot enable repository scope with an unreadable or invalid config.json');
    process.exit(1);
  }
}
const privacy = config?.privacy;
const configured = object(privacy) && Object.hasOwn(privacy, 'includeRepositories');
if (requested || configured) {
  if (!object(config) || (privacy !== undefined && !object(privacy))) {
    console.error('Cannot configure repository scope without a valid config and privacy object');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(source, 'assets/hooks/shared/repository-allowlist.mjs'))) {
    console.error('The selected Pilot package does not support repository collection scope');
    process.exit(1);
  }
  if ((mode || config.interceptor?.mode) === 'all' ||
      process.env.LOONGSUITE_PILOT_INTERCEPTOR_MODE?.trim() === 'all') {
    console.error('Repository allowlist requires interceptor.mode to be none');
    process.exit(1);
  }
}
NODE
}

write_config() {
    # Drop placeholders and values over 128 bytes. An empty result leaves the previous hostSn.
    # Spaces are kept: a VMware serial is "VMware-" plus hex bytes separated by spaces.
    normalize_host_sn() {
        local value lower bytes
        value=$(printf '%s' "${1-}" | tr -d '\r')
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        [ -n "$value" ] || return 0
        lower=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
        case "$lower" in
            none|default\ string|to\ be\ filled\ by\ o.e.m.|system\ serial\ number|not\ specified|0)
                return 0
                ;;
        esac
        bytes=$(printf '%s' "$value" | wc -c | tr -d '[:space:]')
        [ "$bytes" -le 128 ] || return 0
        case "$value" in
            *[!A-Za-z0-9._:\ -]*) return 0 ;;
        esac
        printf '%s' "$value"
    }

    # Run a command for at most N seconds. On expiry, kill it and return 1.
    # A failed or expired read leaves hostSn unset, so the previous value stays.
    run_bounded() {
        local secs="$1" outfile="$2"
        shift 2
        "$@" >"$outfile" 2>/dev/null &
        local pid=$!
        local i=0
        while [ "$i" -lt "$secs" ] && kill -0 "$pid" 2>/dev/null; do
            sleep 1
            i=$((i + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            sleep 1
            kill -9 "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
            return 1
        fi
        wait "$pid" 2>/dev/null || true
        return 0
    }

    read_host_sn() {
        local uname_s raw candidate path raw_file
        uname_s=$(uname -s 2>/dev/null || true)
        if [ "$uname_s" = "Darwin" ]; then
            raw=""
            raw_file=$(mktemp 2>/dev/null) || return 0
            if run_bounded 5 "$raw_file" ioreg -rd1 -c IOPlatformExpertDevice; then
                raw=$(tr -d '\r' < "$raw_file" 2>/dev/null || true)
            fi
            rm -f "$raw_file"
            candidate=$(printf '%s\n' "$raw" | sed -n 's/.*"IOPlatformSerialNumber" *= *"\([^"]*\)".*/\1/p' | head -n 1 || true)
            if [ "${#candidate}" -gt 128 ]; then
                candidate=""
            fi
            normalize_host_sn "$candidate"
            return 0
        fi
        if [ "$uname_s" = "Linux" ]; then
            for path in \
                /sys/class/dmi/id/product_serial \
                /sys/class/dmi/id/board_serial \
                /sys/class/dmi/id/chassis_serial
            do
                [ -r "$path" ] || continue
                raw=$(tr -d '\r' < "$path" 2>/dev/null || true)
                candidate=$(normalize_host_sn "$raw")
                if [ -n "$candidate" ]; then
                    printf '%s' "$candidate"
                    return 0
                fi
            done
        fi
        return 0
    }

    local config_file="$DATA_DIR/config.json"
    msg "==> 写入配置文件 $config_file ..." \
        "==> Writing config to $config_file ..."
    mkdir -p "$DATA_DIR"

    local excluded_workspaces_json=""
    if [ "${#EXCLUDE_WORKSPACES[@]}" -gt 0 ]; then
        excluded_workspaces_json=$("$NODE_BIN" -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "${EXCLUDE_WORKSPACES[@]}")
    fi
    local included_repositories_json=""
    if [ "$INCLUDE_REPOSITORIES_SET" -eq 1 ]; then
        included_repositories_json='[]'
        if [ "${#INCLUDE_REPOSITORIES[@]}" -gt 0 ]; then
            included_repositories_json=$("$NODE_BIN" -e 'console.log(JSON.stringify([...new Set(process.argv.slice(1))]))' -- "${INCLUDE_REPOSITORIES[@]}")
        fi
    fi
    local host_sn=""
    host_sn=$(read_host_sn 2>/dev/null || true)
    printf '%s' "$PROBE_RESULT" | \
        LP_HOST_SN="$host_sn" \
        LP_EXCLUDE_WORKSPACES="$excluded_workspaces_json" \
        LP_INCLUDE_REPOSITORIES="$included_repositories_json" \
        LP_UPDATE_OSS_ENDPOINT="${UPDATE_OSS_ENDPOINT:-}" LP_UPDATE_OSS_ENDPOINT_SET="${UPDATE_OSS_ENDPOINT_SET:-0}" \
        LP_SLS_API_KEY="$SLS_API_KEY" \
        LP_SELECTED_AGENTS="$SELECTED_AGENTS" \
        LP_AGENT_SELECTION_EXPLICIT="$AGENT_SELECTION_EXPLICIT" \
        LP_MULTIMODAL_MODE="$MULTIMODAL_MODE" \
        LP_MULTIMODAL_SUPPORTED_AGENTS="$MULTIMODAL_SUPPORTED_AGENTS" \
        LP_DASHBOARD_PORT="$DASHBOARD_PORT" \
        LP_ENABLE_STATUS_BAR_APP="$ENABLE_STATUS_BAR_APP" \
        LP_HOOK_TAMPER_PROTECTION="$HOOK_TAMPER_PROTECTION" \
        "$NODE_BIN" -e "
const fs = require('fs');
const path = '$config_file';

let existing = {};
try { existing = JSON.parse(fs.readFileSync(path, 'utf-8').replace(/^\uFEFF/, '')); }
catch (error) {
  if (process.env.LP_INCLUDE_REPOSITORIES && error.code !== 'ENOENT') {
    throw new Error('Cannot enable repository scope with an unreadable or invalid config.json');
  }
}

const config = {
  ...existing,
  enabled: true,
  dataDir: '$DATA_DIR',
};
if (!config.dashboard || typeof config.dashboard !== 'object' || Array.isArray(config.dashboard)) {
  config.dashboard = {};
}
if (process.env.LP_EXCLUDE_WORKSPACES) {
  config.privacy = { ...config.privacy, excludeWorkspaces: JSON.parse(process.env.LP_EXCLUDE_WORKSPACES) };
}
if (process.env.LP_INCLUDE_REPOSITORIES) {
  config.privacy = { ...config.privacy, includeRepositories: JSON.parse(process.env.LP_INCLUDE_REPOSITORIES) };
}
const dashboardPort = process.env.LP_DASHBOARD_PORT || '';
const enableStatusBarApp = process.env.LP_ENABLE_STATUS_BAR_APP || '';
if (enableStatusBarApp) config.enableStatusBarApp = enableStatusBarApp === 'true';
if (dashboardPort) config.dashboard.port = Number(dashboardPort);
if (config.dashboard.port === undefined) config.dashboard.port = 8765;
delete config.internal;
if (config.userId === undefined && config['user.id'] !== undefined) {
  config.userId = config['user.id'];
}
delete config['user.id'];

const slsEndpoint = '${SLS_ENDPOINT}';
const slsProject  = '${SLS_PROJECT}';
const slsLogstore = '${SLS_LOGSTORE}';
const slsAkId     = '${SLS_AK_ID}';
const slsAkSecret = '${SLS_AK_SECRET}';
const slsApiKey   = process.env.LP_SLS_API_KEY || '';
const logLevel    = '${LOG_LEVEL}';
const userId      = '${USER_ID}';

if (slsEndpoint || slsProject || slsLogstore || slsApiKey) {
  config.sls = config.sls || {};
  delete config.sls.destinationOverride;
  if (slsEndpoint) {
    config.sls.endpoint = slsEndpoint;
  }
  if (slsApiKey) {
    config.sls.mode = 'apiKey';
    config.sls.apiKey = slsApiKey;
    delete config.sls.accessKeyId;
    delete config.sls.accessKeySecret;
  } else if (slsAkId && slsAkSecret) {
    config.sls.mode = 'ak';
    config.sls.accessKeyId = slsAkId;
    config.sls.accessKeySecret = slsAkSecret;
    delete config.sls.apiKey;
  } else if (slsEndpoint || slsProject || slsLogstore) {
    config.sls.mode = 'webtracking';
    delete config.sls.apiKey;
    delete config.sls.accessKeyId;
    delete config.sls.accessKeySecret;
  }
  if (slsProject && slsLogstore) {
    config.sls.project = slsProject;
    config.sls.logstore = slsLogstore;
    delete config.sls.endpoints;
  }
}

if (logLevel) {
  config.logLevel = logLevel;
}

if (userId) {
  config.userId = userId;
  delete config.identity;
}

const hostSn = process.env.LP_HOST_SN || '';
if (hostSn) config.hostSn = hostSn;

const collectLog = '${COLLECT_LOG}';
const collectTrace = '${COLLECT_TRACE}';
const cmsLicenseKey = '${CMS_LICENSE_KEY}';
const cmsEndpoint = '${CMS_ENDPOINT}';
const cmsWorkspace = '${CMS_WORKSPACE}';
const serviceNamePrefix = '${SERVICE_NAME_PREFIX}';
const selectedAgents = process.env.LP_SELECTED_AGENTS || '';
const allAgentsMode = '${ALL_AGENTS}';
const multimodalMode = process.env.LP_MULTIMODAL_MODE || '';
const maskMode = '${MASK_MODE}';
const maskTypes = '${MASK_TYPES}';
const maskReplacementMode = '${MASK_REPLACEMENT_MODE}';
const interceptorMode = '${INTERCEPTOR_MODE}';

if (collectLog) config.collectLog = collectLog === 'true';
if (collectTrace) config.collectTrace = collectTrace === 'true';

if (cmsLicenseKey || cmsEndpoint || cmsWorkspace) {
  config.cms = config.cms || {};
  if (cmsLicenseKey) config.cms.licenseKey = cmsLicenseKey;
  if (cmsEndpoint) config.cms.endpoint = cmsEndpoint;
  if (cmsWorkspace) config.cms.workspace = cmsWorkspace;
}

if (serviceNamePrefix) config.serviceNamePrefix = serviceNamePrefix;
const multicaCollectionMode = '${MULTICA_COLLECTION_MODE}';
if (multicaCollectionMode) {
  config.pipeline = config.pipeline || {};
  config.pipeline.multica = config.pipeline.multica || {};
  config.pipeline.multica.mode = multicaCollectionMode;
}


if (maskMode) {
  config.mask = config.mask || {};
  config.mask.mode = maskMode;
  if (maskMode === 'custom') {
    config.mask.types = maskTypes
      .split(',')
      .map(type => type.trim())
      .filter(Boolean);
  } else {
    delete config.mask.types;
  }
}
if (maskReplacementMode) {
  config.mask = config.mask || {};
  config.mask.replacementMode = maskReplacementMode;
}

if (interceptorMode) {
  config.interceptor = config.interceptor || {};
  config.interceptor.mode = interceptorMode;
  delete config.interceptor.types;
}

const hookTamperProtection = process.env.LP_HOOK_TAMPER_PROTECTION || '';
if (hookTamperProtection) {
  if (!config.hookWatchdog || typeof config.hookWatchdog !== 'object' || Array.isArray(config.hookWatchdog)) {
    config.hookWatchdog = {};
  }
  if (!config.hookWatchdog.tamperProtection || typeof config.hookWatchdog.tamperProtection !== 'object' || Array.isArray(config.hookWatchdog.tamperProtection)) {
    config.hookWatchdog.tamperProtection = {};
  }
  config.hookWatchdog.tamperProtection.enabled = hookTamperProtection === 'true';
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

const allAgents = JSON.parse(fs.readFileSync(0, 'utf8') || '[]');
if (allAgentsMode === '1') {
  // Clear enable gates, not metadata such as a persisted OpenClaw entry.
  for (const agent of Object.values(config.agents || {})) delete agent.enabled;
} else if (selectedAgents) {
  config.agents = config.agents || {};
  const previousOpenclaw = config.agents.openclaw;
  const selected = selectedAgents.split(',').map(s => s.trim()).filter(Boolean);
  for (const agent of allAgents) {
    config.agents[agent.id] = config.agents[agent.id] || {};
    // A transient discovery miss is not consent to uninstall a live plugin.
    if (agent.id === 'openclaw' && !agent.detected && process.env.LP_AGENT_SELECTION_EXPLICIT !== '1'
        && previousOpenclaw !== undefined) {
      console.log('OpenClaw: detection unavailable; preserving previous enabled state and entry');
      continue;
    }
    config.agents[agent.id].enabled = selected.includes(agent.id);
  }
}
const openclaw = allAgents.find(agent => agent.id === 'openclaw');
if (openclaw && openclaw.detected && openclaw.openclawCliPath
    && (allAgentsMode === '1' || (config.agents && config.agents.openclaw && config.agents.openclaw.enabled !== false))) {
  config.agents = config.agents || {};
  config.agents.openclaw = config.agents.openclaw || {};
  const previousEntry = config.agents.openclaw.cliPath;
  if (typeof previousEntry === 'string' && previousEntry !== openclaw.openclawCliPath) {
    console.log('OpenClaw: updating launch entry ' + JSON.stringify(previousEntry) + ' -> ' + JSON.stringify(openclaw.openclawCliPath));
  }
  config.agents.openclaw.cliPath = openclaw.openclawCliPath;
}

if (multimodalMode) {
  config.agents = config.agents || {};
  const supported = (process.env.LP_MULTIMODAL_SUPPORTED_AGENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  const selected = new Set(selectedAgents.split(',').map(s => s.trim()).filter(Boolean));
  const allSupported = allAgentsMode === '1' && multimodalMode !== 'none';
  for (const id of supported) {
    if (allSupported) config.agents[id] = config.agents[id] || {};
    else if (!config.agents[id]) continue;
    if (multimodalMode === 'none') {
      delete config.agents[id].multimodal;
      continue;
    }
    const prev = (config.agents[id].multimodal && typeof config.agents[id].multimodal === 'object')
      ? config.agents[id].multimodal
      : {};
    config.agents[id].multimodal = { ...prev, uploadMode: (allSupported || selected.has(id)) ? multimodalMode : 'none' };
  }
}

if (multimodalMode && multimodalMode !== 'none' && slsEndpoint && slsProject && slsLogstore && slsApiKey) {
  config.multimodal = {
    storage: {
      type: 'sls',
      target: { endpoint: slsEndpoint, project: slsProject, logstore: slsLogstore },
    },
  };
}

if (process.env.LP_UPDATE_OSS_ENDPOINT_SET === '1') {
  config.autoUpdate ??= {};
  if (typeof config.autoUpdate !== 'object' || Array.isArray(config.autoUpdate)) {
    throw new Error('config.autoUpdate must be an object');
  }
  const ossEndpoint = (process.env.LP_UPDATE_OSS_ENDPOINT || '').trim();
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

fs.writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
"
    msg "    ✅ 配置已写入" "    ✅ Config written"
    echo ""
}

# ============================================================
# Common: install/update the loongsuite-pilot service management script
# ============================================================
install_loongsuite_pilot_command() {
    msg "==> 安装服务管理脚本..." "==> Installing service management script..."
    local global_bin_dir="$HOME/.local/bin"
    mkdir -p "$global_bin_dir"

    local loongsuite_pilot_cmd="$global_bin_dir/loongsuite-pilot"
    cp -f "$PERMANENT_DIR/scripts/loongsuite-pilot.sh" "$loongsuite_pilot_cmd"
    chmod +x "$loongsuite_pilot_cmd"
    msg "    ✅ 已安装: $loongsuite_pilot_cmd" "    ✅ Installed: $loongsuite_pilot_cmd"

    # If /usr/local/bin is writable (root), create a symlink for immediate PATH access
    if [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
        ln -sf "$loongsuite_pilot_cmd" /usr/local/bin/loongsuite-pilot
        msg "    ✅ 已链接到 /usr/local/bin/loongsuite-pilot" "    ✅ Linked to /usr/local/bin/loongsuite-pilot"
    else
        ensure_path_block() {
            local file="$1"
            if [ ! -f "$file" ]; then
                touch "$file" 2>/dev/null || return 0
            fi
            if [ ! -w "$file" ]; then
                msg "    ⚠️  $file 不可写，跳过" "    ⚠️  $file is not writable, skipping"
                return 0
            fi
            if grep -q '\.local/bin' "$file" 2>/dev/null; then return 0; fi
            # Ensure file ends with a newline before appending
            [ -s "$file" ] && [ "$(tail -c1 "$file" | wc -l)" -eq 0 ] && echo "" >> "$file"
            cat >> "$file" << 'PATHBLOCK'

# loongsuite-pilot: add ~/.local/bin to PATH
export PATH="$HOME/.local/bin:$PATH"
PATHBLOCK
            msg "    已将 ~/.local/bin 添加到 PATH ($file)" \
                "    Added ~/.local/bin to PATH ($file)"
        }

        case "${SHELL:-/bin/bash}" in
            */zsh)
                ensure_path_block "$HOME/.zshrc" || true
                ;;
            */bash)
                ensure_path_block "$HOME/.bashrc" || true
                # Do not create ~/.bash_profile just to add PATH. On Debian/Ubuntu
                # style accounts, its mere presence prevents bash login shells from
                # reading ~/.profile, which often sources ~/.bashrc and user aliases.
                if [ -f "$HOME/.bash_profile" ]; then
                    ensure_path_block "$HOME/.bash_profile" || true
                elif [ -f "$HOME/.bash_login" ]; then
                    ensure_path_block "$HOME/.bash_login" || true
                else
                    ensure_path_block "$HOME/.profile" || true
                fi
                ;;
            *)
                ensure_path_block "$HOME/.bashrc" || true
                ;;
        esac
    fi
    echo ""

    # Ensure loongsuite-pilot is on PATH for the rest of this script
    export PATH="$global_bin_dir:$PATH"
}

# ============================================================
# qodercli token intercept: inject/remove shell function
# ============================================================
_sed_inplace() {
    if [[ "$(uname)" == "Darwin" ]]; then
        sed -i '' "$@"
    else
        sed -i "$@"
    fi
}

# Is `needle` present INSIDE the begin/end marker region of `file`?
# Signature checks must be scoped this way rather than grepping the whole rc
# file: the qodercli and qoderclicn blocks both name the same wrapper script, so
# a file-wide match lets one block vouch for the other and a stale block never
# gets migrated. Mirrors extractMarkerBlock() in src/core/hook-watchdog.ts.
_rc_block_contains() {
    local file="$1" begin="$2" end="$3" needle="$4"
    sed -n "/$begin/,/$end/p" "$file" 2>/dev/null | grep -qF "$needle"
}

_qoder_rc_blocks_complete() {
    local file="$1" flavor="$2"
    awk -v begin="# loongsuite-pilot BEGIN $flavor-intercept" -v end="# loongsuite-pilot END $flavor-intercept" '
        /^# loongsuite-pilot BEGIN / {
            if (inside) damaged = 1
            inside = ($0 == begin)
        }
        $0 == end { inside = 0 }
        END { exit (inside || damaged) }
    ' "$file"
}

_qoder_rc_block_is_current() {
    local file="$1" flavor="$2" signature="$3" begin end block
    begin="# loongsuite-pilot BEGIN $flavor-intercept"
    end="# loongsuite-pilot END $flavor-intercept"
    [ "$(grep -xcF "$begin" "$file")" = "1" ] || return 1
    block=$(sed -n "/^${begin}\$/,/^${end}\$/p" "$file")
    [[ "$block" == *"$signature"* && "$block" == *qodercli-runtime-wrapper.sh* &&
       "$block" != *BUN_OPTIONS* && "$block" != *NODE_OPTIONS* ]]
}

_configure_qoder_rc() {
    local flavor="$1" configure="$2" active_rc file
    case "${SHELL:-/bin/bash}" in
        */zsh) active_rc="$HOME/.zshrc" ;;
        *)     active_rc="$HOME/.bashrc" ;;
    esac
    "$configure" "$active_rc"
    for file in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        if [ "$file" != "$active_rc" ] && [ -f "$file" ] && grep -qxF "# loongsuite-pilot BEGIN $flavor-intercept" "$file"; then
            "$configure" "$file"
        fi
    done
}

inject_qodercli_token_intercept() {
    # Not selected: clean up any stale block from a prior install, then bail.
    if [ "$ALL_AGENTS" != "1" ] && ! [[ $SELECTED_AGENTS =~ (^|,)[[:space:]]*qoder[[:space:]]*(,|$) ]]; then remove_qodercli_token_intercept; return 0; fi
    if ! command -v qodercli >/dev/null 2>&1; then return 0; fi

    local runtime_wrapper="$DATA_DIR/hooks/qodercli-runtime-wrapper.sh"
    if [ ! -f "$runtime_wrapper" ]; then return 0; fi

    msg "==> 检查 qodercli 启动配置..." "==> Checking the qodercli launcher..."

    _inject_to_rc() {
        local file="$1"
        if [ ! -f "$file" ]; then return 0; fi
        if [ ! -w "$file" ]; then
            msg "    ⚠️  $file 不可写，跳过" "    ⚠️  $file is not writable, skipping"
            return 0
        fi
        # Migrate-or-skip: our block may already be present. If it is the current
        # guard shape (signature line present) we're done; otherwise it is an
        # older released bare-function block sharing the same marker — remove it
        # so the new guarded block below replaces it (the old bare block
        # parse-errors under a user alias, which is exactly what we're fixing).
        if grep -q '^# loongsuite-pilot BEGIN qodercli-intercept$' "$file" 2>/dev/null; then
            if ! _qoder_rc_blocks_complete "$file" qodercli; then
                msg "    ⚠️  $file 中 Pilot qodercli 配置块不完整，保留原文件" "    ⚠️  Incomplete Pilot qodercli block in $file; left unchanged"
                return 0
            fi
            if _qoder_rc_block_is_current "$file" qodercli "eval 'qodercli() {"; then return 0; fi
            _sed_inplace '/^# loongsuite-pilot BEGIN qodercli-intercept$/,/^# loongsuite-pilot END qodercli-intercept$/d' "$file"
        fi
        [ -s "$file" ] && [ "$(tail -c1 "$file" | wc -l)" -eq 0 ] && echo "" >> "$file"
        # Double-quoted heredoc so $DATA_DIR expands at install time, honoring
        # --data-dir overrides. $@ is escaped to defer expansion to runtime.
        # The `if ! alias ... eval '...'` shape guards against clobbering a
        # user's own qodercli alias/function AND avoids a parse error: a bare
        # qodercli() token would fail to parse under an active alias (interactive
        # shells expand aliases at parse time, before the guard runs), so the
        # definition is deferred behind eval. Keep byte-identical to the
        # watchdog's blockFn (src/core/hook-watchdog.ts).
        cat >> "$file" << INTERCEPTBLOCK

# loongsuite-pilot BEGIN qodercli-intercept
if ! alias qodercli >/dev/null 2>&1 && ! typeset -f qodercli >/dev/null 2>&1; then
  eval 'qodercli() { "$DATA_DIR/hooks/qodercli-runtime-wrapper.sh" "\$@"; }'
fi
# loongsuite-pilot END qodercli-intercept
INTERCEPTBLOCK
        msg "    ✅ 已写入 $file (请执行 source $file 或打开新终端)" \
            "    ✅ Written to $file (run: source $file or open a new terminal)"
    }

    _configure_qoder_rc qodercli _inject_to_rc

    echo ""
}

remove_qodercli_token_intercept() {
    for file in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        if [ -f "$file" ] && grep -q '^# loongsuite-pilot BEGIN qodercli-intercept$' "$file" 2>/dev/null && _qoder_rc_blocks_complete "$file" qodercli; then
            _sed_inplace '/^# loongsuite-pilot BEGIN qodercli-intercept$/,/^# loongsuite-pilot END qodercli-intercept$/d' "$file"
            msg "    已清理 qodercli token intercept ($file)" \
                "    Cleaned up qodercli token intercept ($file)"
        fi
    done
}

# The CN line gets its own function rather than sharing the one above: that
# block's exact bytes are part of a released idempotency contract (the watchdog
# greps for them), so it is left untouched. Only the marker and the flavor
# variable differ here — both flavors use the same wrapper.
inject_qoderclicn_token_intercept() {
    # Not selected: clean up any stale block from a prior install, then bail.
    if [ "$ALL_AGENTS" != "1" ] && ! [[ $SELECTED_AGENTS =~ (^|,)[[:space:]]*qoder-cn[[:space:]]*(,|$) ]]; then remove_qoderclicn_token_intercept; return 0; fi
    if ! command -v qoderclicn >/dev/null 2>&1; then return 0; fi

    local runtime_wrapper="$DATA_DIR/hooks/qodercli-runtime-wrapper.sh"
    if [ ! -f "$runtime_wrapper" ]; then return 0; fi

    msg "==> 检查 qoderclicn 启动配置..." "==> Checking the qoderclicn launcher..."

    _inject_cn_to_rc() {
        local file="$1"
        if [ ! -f "$file" ]; then return 0; fi
        if [ ! -w "$file" ]; then
            msg "    ⚠️  $file 不可写，跳过" "    ⚠️  $file is not writable, skipping"
            return 0
        fi
        # Migrate-or-skip, same shape as the qodercli block: the signature is the
        # flavor assignment, since the wrapper name cannot tell the two apart.
        if grep -q '^# loongsuite-pilot BEGIN qoderclicn-intercept$' "$file" 2>/dev/null; then
            if ! _qoder_rc_blocks_complete "$file" qoderclicn; then
                msg "    ⚠️  $file 中 Pilot qoderclicn 配置块不完整，保留原文件" "    ⚠️  Incomplete Pilot qoderclicn block in $file; left unchanged"
                return 0
            fi
            if _qoder_rc_block_is_current "$file" qoderclicn "eval 'qoderclicn() { LOONGSUITE_QODERCLI_FLAVOR=qoderclicn "; then return 0; fi
            _sed_inplace '/^# loongsuite-pilot BEGIN qoderclicn-intercept$/,/^# loongsuite-pilot END qoderclicn-intercept$/d' "$file"
        fi
        [ -s "$file" ] && [ "$(tail -c1 "$file" | wc -l)" -eq 0 ] && echo "" >> "$file"
        # Double-quoted heredoc so $DATA_DIR expands at install time. $@ is
        # escaped to defer expansion to runtime. Keep byte-identical to the
        # watchdog's blockFn (src/core/hook-watchdog.ts, id qoderclicn-rc).
        cat >> "$file" << INTERCEPTBLOCK

# loongsuite-pilot BEGIN qoderclicn-intercept
if ! alias qoderclicn >/dev/null 2>&1 && ! typeset -f qoderclicn >/dev/null 2>&1; then
  eval 'qoderclicn() { LOONGSUITE_QODERCLI_FLAVOR=qoderclicn "$DATA_DIR/hooks/qodercli-runtime-wrapper.sh" "\$@"; }'
fi
# loongsuite-pilot END qoderclicn-intercept
INTERCEPTBLOCK
        msg "    ✅ 已写入 $file (请执行 source $file 或打开新终端)" \
            "    ✅ Written to $file (run: source $file or open a new terminal)"
    }

    _configure_qoder_rc qoderclicn _inject_cn_to_rc

    echo ""
}

remove_qoderclicn_token_intercept() {
    for file in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        if [ -f "$file" ] && grep -q '^# loongsuite-pilot BEGIN qoderclicn-intercept$' "$file" 2>/dev/null && _qoder_rc_blocks_complete "$file" qoderclicn; then
            _sed_inplace '/^# loongsuite-pilot BEGIN qoderclicn-intercept$/,/^# loongsuite-pilot END qoderclicn-intercept$/d' "$file"
            msg "    已清理 qoderclicn token intercept ($file)" \
                "    Cleaned up qoderclicn token intercept ($file)"
        fi
    done
}


# Restore app defaults without requiring the old wrapper, app, or agent selection to exist.
retire_qoderwork_runtime_overrides() {
    if [ "$(uname)" != "Darwin" ]; then return 0; fi

    local plist_path
    for plist_path in \
        "$HOME/Library/LaunchAgents/com.loongsuite-pilot.qoderwork-env.plist" \
        "$HOME/Library/LaunchAgents/com.loongsuite-pilot.qwenworkcn-env.plist"; do
        if [ -f "$plist_path" ]; then
            launchctl unload "$plist_path" 2>/dev/null || true
            rm -f "$plist_path"
        fi
    done

    local env_name current_runtime
    for env_name in QW_QODER_WORKER_RUNTIME_PATH QODER_WORKER_RUNTIME_PATH; do
        current_runtime=$(launchctl getenv "$env_name" 2>/dev/null || true)
        if [ "$current_runtime" = "$DATA_DIR/hooks/qoderwork-runtime-wrapper.mjs" ] || printf '%s' "$current_runtime" | grep -q 'loongsuite-pilot'; then
            launchctl unsetenv "$env_name"
            msg "    已清理 $env_name" "    Cleaned up $env_name"
        fi
    done
}

# ============================================================
# Claude Code fetch intercept: inject/remove shell function
#
# Why a shell wrapper instead of ~/.claude/settings.json env:
#   Claude Code is a Bun-compiled binary. Bun reads BUN_OPTIONS at runtime
#   startup (before any JS executes), so settings.json env values are too
#   late — they only affect Claude Code's child processes, not the Bun
#   preload of the main process. A shell wrapper that sets BUN_OPTIONS
#   before invoking `claude` is the only reliable injection point.
#
# The wrapper prepends our preload but preserves any existing BUN_OPTIONS
# the user (or qodercli wrapper, or launchd setenv) may have set.
# ============================================================
# Detect a user-defined <cli> alias/function OUTSIDE our managed block.
#   $1=cli name  $2=BEGIN marker substring  $3=END marker substring
# Returns 0 (true) when found. Our injected wrapper's `if ! alias ...` guard
# intentionally skips such users to avoid clobbering their setup — which means
# collection is silently off for them. This lets the installer surface a
# one-time, actionable hint at install time (rc is sourced too often to warn on
# every shell). Heuristic: scans common rc files with our block stripped; misses
# aliases defined in files those rc's source.
_rc_user_override_present() {
    local cli="$1" begin="$2" end="$3" file
    for file in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        [ -f "$file" ] || continue
        if sed "/$begin/,/$end/d" "$file" 2>/dev/null \
           | grep -Eq "^[[:space:]]*(alias[[:space:]]+$cli=|(function[[:space:]]+)?$cli[[:space:]]*\(\)|function[[:space:]]+$cli([[:space:]]|\{|\$))"; then
            return 0
        fi
    done
    return 1
}

inject_claude_code_fetch_intercept() {
    # Not selected: clean up any stale block from a prior install, then bail.
    if [ "$ALL_AGENTS" != "1" ] && ! echo "$SELECTED_AGENTS" | grep -q 'claude-code'; then remove_claude_code_fetch_intercept; return 0; fi
    if ! command -v claude >/dev/null 2>&1; then return 0; fi

    local intercept_script="$DATA_DIR/hooks/claude-code-fetch-intercept.mjs"
    if [ ! -f "$intercept_script" ]; then return 0; fi

    msg "==> 配置 claude-code fetch 拦截..." "==> Configuring claude-code fetch intercept..."

    _inject_to_rc() {
        local file="$1"
        if [ ! -f "$file" ]; then return 0; fi
        if [ ! -w "$file" ]; then
            msg "    ⚠️  $file 不可写，跳过" "    ⚠️  $file is not writable, skipping"
            return 0
        fi
        # Migrate-or-skip: our block may already be present. If it is the current
        # guard shape (signature line present) we're done; otherwise it is an
        # older released bare-function block sharing the same marker — remove it
        # so the new guarded block below replaces it (the old bare block
        # parse-errors under a user alias, which is exactly what we're fixing).
        if grep -q 'loongsuite-pilot BEGIN claude-code-intercept' "$file" 2>/dev/null; then
            if grep -qF 'if ! alias claude >/dev/null 2>&1' "$file"; then return 0; fi
            _sed_inplace '/# loongsuite-pilot BEGIN claude-code-intercept/,/# loongsuite-pilot END claude-code-intercept/d' "$file"
        fi
        [ -s "$file" ] && [ "$(tail -c1 "$file" | wc -l)" -eq 0 ] && echo "" >> "$file"
        # Double-quoted heredoc so $DATA_DIR expands at install time, honoring
        # --data-dir overrides. Other refs (${BUN_OPTIONS}, $@) are escaped to
        # defer expansion until the wrapper actually runs in the user's shell.
        # The `if ! alias ... eval '...'` shape guards against clobbering a
        # user's own claude alias/function (e.g. a proxy+flags alias) AND avoids
        # a parse error: a bare claude() token would fail to parse under an
        # active alias (interactive shells expand aliases at parse time, before
        # the guard runs), so the definition is deferred behind eval. Keep
        # byte-identical to the watchdog's blockFn (src/core/hook-watchdog.ts).
        cat >> "$file" << INTERCEPTBLOCK

# loongsuite-pilot BEGIN claude-code-intercept
if ! alias claude >/dev/null 2>&1 && ! typeset -f claude >/dev/null 2>&1; then
  eval 'claude() { BUN_OPTIONS="--preload=$DATA_DIR/hooks/claude-code-fetch-intercept.mjs \${BUN_OPTIONS}" command claude "\$@"; }'
fi
# loongsuite-pilot END claude-code-intercept
INTERCEPTBLOCK
        msg "    ✅ 已写入 $file (请执行 source $file 或打开新终端)" \
            "    ✅ Written to $file (run: source $file or open a new terminal)"
    }

    case "${SHELL:-/bin/bash}" in
        */zsh)  _inject_to_rc "$HOME/.zshrc" ;;
        */bash) _inject_to_rc "$HOME/.bashrc" ;;
        *)      _inject_to_rc "$HOME/.bashrc" ;;
    esac

    # If the user already defines their own `claude`, our guard skipped the
    # wrapper (to avoid clobbering it), so collection won't run. Tell them how
    # to opt in, since there is otherwise no signal explaining the silence.
    if _rc_user_override_present claude \
        'loongsuite-pilot BEGIN claude-code-intercept' \
        'loongsuite-pilot END claude-code-intercept'; then
        msg "    ⚠️  检测到你已自定义 claude(alias/function)，为避免覆盖，采集未启用。" \
            "    ⚠️  Detected your own 'claude' (alias/function); collection is disabled to avoid clobbering it."
        msg "        如需启用采集，请在你的 claude 定义中加入： BUN_OPTIONS=\"--preload=$DATA_DIR/hooks/claude-code-fetch-intercept.mjs \${BUN_OPTIONS}\"" \
            "        To enable collection, add to your claude definition: BUN_OPTIONS=\"--preload=$DATA_DIR/hooks/claude-code-fetch-intercept.mjs \${BUN_OPTIONS}\""
    fi
    echo ""
}

# Remove only the Pilot-owned Copilot startup block. Native telemetry files are data.
remove_copilot_plugin() {
    local copilot_home="$HOME/.copilot"
    [ -d "$copilot_home" ] || return 0
    local node_bin="${NODE_BIN:-}" helper="" version="" cache="$HOME/.loongsuite-pilot"
    if [ ! -x "$node_bin" ] && [ -f "$cache/node-bin" ]; then
        node_bin=$(tr -d '\r\n' < "$cache/node-bin")
    fi
    if [ ! -x "$node_bin" ]; then node_bin=$(command -v node) || node_bin=""; fi
    if [ -f "$cache/current" ]; then version=$(tr -d '\r\n' < "$cache/current"); fi
    local candidate
    for candidate in "$cache/versions/$version/dist/copilot-cleanup.cjs" "${PERMANENT_DIR:-$cache/package}/dist/copilot-cleanup.cjs"; do
        if [ -f "$candidate" ]; then helper="$candidate"; break; fi
    done
    if [ -z "$node_bin" ] || [ -z "$helper" ]; then
        echo "Copilot cleanup skipped: safe Node JSONC helper unavailable; config and plugin assets preserved" >&2
        return 0
    fi
    if ! "$node_bin" "$helper" "$copilot_home"; then
        echo "Copilot cleanup incomplete; config and plugin assets preserved for retry" >&2
    fi
}

remove_copilot_otel_environment() {
    local file
    for file in "$HOME/.bashrc" "$HOME/.zshrc"; do
        [ -f "$file" ] || continue
        local tmp="${file}.pilot-copilot-$$.tmp"
        if sed '/^# >>> loongsuite-pilot copilot otel >>>$/,/^# <<< loongsuite-pilot copilot otel <<<$/{d;}' "$file" > "$tmp"; then
            cat "$tmp" > "$file"
        fi
        rm -f "$tmp"
    done
    rm -f "$DATA_DIR/state/copilot/otel-enabled"
}

remove_claude_code_fetch_intercept() {
    for file in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        if [ -f "$file" ] && grep -q 'loongsuite-pilot BEGIN claude-code-intercept' "$file" 2>/dev/null; then
            _sed_inplace '/# loongsuite-pilot BEGIN claude-code-intercept/,/# loongsuite-pilot END claude-code-intercept/d' "$file"
            msg "    已清理 claude-code fetch intercept ($file)" \
                "    Cleaned up claude-code fetch intercept ($file)"
        fi
    done
}

# ============================================================
# Common: read VERSION file fields
# ============================================================
get_installed_version() {
    local cache_dir="$HOME/.loongsuite-pilot"
    local current_file="$cache_dir/current"
    local versions_dir="$cache_dir/versions"

    if [ -f "$current_file" ]; then
        local dir
        dir=$(cat "$current_file" 2>/dev/null | tr -d '[:space:]')
        if [ -n "$dir" ] && [ -f "$versions_dir/$dir/VERSION" ]; then
            grep '^version=' "$versions_dir/$dir/VERSION" | cut -d= -f2
            return 0
        fi
    fi

    local vf="$PERMANENT_DIR/VERSION"
    if [ -f "$vf" ]; then
        grep '^version=' "$vf" | cut -d= -f2
    else
        echo ""
    fi
}

get_version_from_dir() {
    local vf="$1/VERSION"
    if [ -f "$vf" ]; then
        grep '^version=' "$vf" | cut -d= -f2
    else
        echo ""
    fi
}

get_commit_from_dir() {
    local vf="$1/VERSION"
    if [ -f "$vf" ]; then
        grep '^git_commit=' "$vf" | cut -d= -f2
    else
        echo ""
    fi
}

show_version_info() {
    local dir="$1"
    local vf="$dir/VERSION"
    if [ -f "$vf" ]; then
        local v; v=$(grep '^version=' "$vf" | cut -d= -f2)
        local c; c=$(grep '^git_commit=' "$vf" | cut -d= -f2)
        local t; t=$(grep '^build_time=' "$vf" | cut -d= -f2)
        echo "v${v} (${c}, ${t})"
    else
        echo "unknown"
    fi
}

# ============================================================
# Common: print summary
# ============================================================
# ============================================================
# Remove legacy Claude OTel plugin
# ============================================================
remove_otel_plugin() {
    local OTEL_CLAUDE_DIR="$HOME/.cache/opentelemetry.instrumentation.claude"

    # Prevent NODE_OPTIONS --require intercept.js from breaking node commands
    # after the Claude plugin directory (and intercept.js) is deleted
    unset NODE_OPTIONS 2>/dev/null || true

    if [ -f "$OTEL_CLAUDE_DIR/package/scripts/uninstall.sh" ]; then
        bash "$OTEL_CLAUDE_DIR/package/scripts/uninstall.sh" 2>/dev/null || true
        msg "    ✅ Claude Code 插件 hooks 和 alias 已清理" \
            "    ✅ Claude Code plugin hooks and alias cleaned"
    else
        for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.bash_profile"; do
            [ -f "$rc" ] || continue
            if grep -q "# BEGIN otel-claude-hook" "$rc" 2>/dev/null; then
                sed -i.bak '/# BEGIN otel-claude-hook/,/# END otel-claude-hook/d' "$rc"
                rm -f "${rc}.bak"
            fi
            if grep -q "# BEGIN otel-claude-hook-env" "$rc" 2>/dev/null; then
                sed -i.bak '/# BEGIN otel-claude-hook-env/,/# END otel-claude-hook-env/d' "$rc"
                rm -f "${rc}.bak"
            fi
        done
        msg "    ✅ claude alias 已清理" "    ✅ claude alias cleaned"

        # Clean settings.json hooks (fallback when uninstall.sh is unavailable)
        local claude_settings="$HOME/.claude/settings.json"
        if [ -f "$claude_settings" ] && grep -qE "otel-claude-hook|hook-entry\.sh" "$claude_settings" 2>/dev/null && command -v node &>/dev/null; then
            node -e "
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
" "$claude_settings" 2>/dev/null || true
            msg "    ✅ settings.json hooks 已清理" "    ✅ settings.json hooks cleaned"
        fi
    fi

    local otel_config="$HOME/.claude/otel-config.json"
    if [ -f "$otel_config" ] && command -v node &>/dev/null; then
        node -e "
const fs = require('fs');
try {
  const cfg = JSON.parse(fs.readFileSync(process.argv[1], 'utf-8'));
  delete cfg.log_enabled;
  delete cfg.log_dir;
  delete cfg.log_filename_format;
  fs.writeFileSync(process.argv[1], JSON.stringify(cfg, null, 2) + '\n');
} catch {}
" "$otel_config" 2>/dev/null || true
    fi

    if [ -d "$OTEL_CLAUDE_DIR" ]; then
        if [ "$PURGE" -eq 1 ]; then
            rm -rf "$OTEL_CLAUDE_DIR"
            msg "    ✅ 插件目录已完全删除 (--purge): $OTEL_CLAUDE_DIR" \
                "    ✅ Plugin directory fully removed (--purge): $OTEL_CLAUDE_DIR"
        else
            find "$OTEL_CLAUDE_DIR" -maxdepth 1 \
              ! -name sessions \
              ! -name "$(basename "$OTEL_CLAUDE_DIR")" \
              -exec rm -rf {} + 2>/dev/null || true
            msg "    ✅ 插件文件已删除（sessions/ 已保留）" \
                "    ✅ Plugin files removed (sessions/ preserved)"
        fi
    fi


}

print_summary() {
    local action="$1"  # install / upgrade
    local config_file="$DATA_DIR/config.json"
    echo "============================================================"
    local ver; ver=$(show_version_info "$PERMANENT_DIR")
    case "$action" in
        install)
            msg "✅ 安装完成！版本: $ver" "✅ Installation complete! Version: $ver" ;;
        upgrade)
            msg "✅ 升级完成！版本: $ver" "✅ Upgrade complete! Version: $ver" ;;
    esac
    echo ""
    msg "配置文件: $config_file" "Config file: $config_file"
    msg "数据目录: $DATA_DIR" "Data directory: $DATA_DIR"
    msg "Hook 目录: $DATA_DIR/hooks" "Hooks directory: $DATA_DIR/hooks"
    echo ""

    if [ -n "$SLS_ENDPOINT" ]; then
        msg "SLS 后端: $SLS_ENDPOINT" "SLS backend: $SLS_ENDPOINT"
        [ -n "$SLS_PROJECT" ]  && msg "   项目: $SLS_PROJECT" "   Project: $SLS_PROJECT"
        [ -n "$SLS_LOGSTORE" ] && msg "   日志库: $SLS_LOGSTORE" "   Logstore: $SLS_LOGSTORE"
        echo ""
    fi

    msg "命令:" "Commands:"
    echo "   loongsuite-pilot status   # 查看状态 / Status"
    echo "   loongsuite-pilot info     # 版本与配置 / Version & config"
    echo "============================================================"
}

# >>> pilot-stop-for-deploy >>>
# Overlay `install` used to SIGTERM only the collector pid file. The updater
# stayed up, and gcOldVersions() deletes any versions/<dir> that is not
# current/previous -- including the directory this deploy just copied, before
# current is published. installer-opensource.sh writes current after
# node_modules + postinstall, so that window is minutes. `loongsuite-pilot stop`
# unloads LaunchAgent / disables systemd (autostart_remove) so neither process
# comes back mid-deploy. That is the Unix counterpart of Disable-ScheduledTask.
#
# stop deletes the unit files. restore_pilot_after_deploy (EXIT trap) is the
# counterpart of Enable-ScheduledTask in finally: it re-registers autostart
# via start. Container installs must not start a daemon in the build layer.
#
# Fresh install has no CLI yet. Fall back to both pid files so a leftover
# collector or updater still goes down.
# All CLI after stop must go through run_pilot_cli so --data-dir matches.
PILOT_HELD_FOR_DEPLOY=0
PILOT_INSTALLATION_MARKER=""

start_pilot_installation_guard() {
    local directory="$HOME/.loongsuite-pilot/installation-in-progress"
    mkdir -p "$directory" || return 1
    PILOT_INSTALLATION_MARKER="$directory/$$"
    : > "$PILOT_INSTALLATION_MARKER" || return 1
    local marker owner
    for marker in "$directory/"*; do
        [ "$marker" = "$PILOT_INSTALLATION_MARKER" ] && continue
        owner="${marker##*/}"
        if [[ "$owner" =~ ^[1-9][0-9]*$ ]] && ps -p "$owner" -o pid= >/dev/null 2>&1; then
            echo "Another Pilot installer is running. Wait for it to finish." >&2
            return 1
        fi
    done
}

stop_pilot_installation_guard() {
    if [ -n "$PILOT_INSTALLATION_MARKER" ]; then
        rm -f "$PILOT_INSTALLATION_MARKER"
    fi
}

resolve_pilot_cli() {
    if command -v loongsuite-pilot &>/dev/null; then
        command -v loongsuite-pilot
    elif [ -f "$HOME/.local/bin/loongsuite-pilot" ]; then
        printf '%s\n' "$HOME/.local/bin/loongsuite-pilot"
    fi
}

run_pilot_cli() {
    local cli
    cli="$(resolve_pilot_cli)"
    [ -n "$cli" ] || return 1
    # deploy_package writes versions/current under $HOME/.loongsuite-pilot
    # (the CLI cache default). Do not point CACHE_DIR at DATA_DIR.
    LOONGSUITE_PILOT_DATA_DIR="$DATA_DIR" \
        "$cli" "$@"
}

stop_one_pilot_pid_file() {
    local pid_file="$1"
    [ -f "$pid_file" ] || return 0
    local old_pid
    old_pid=$(cat "$pid_file") || return 1
    if [[ ! "$old_pid" =~ ^[1-9][0-9]*$ ]]; then
        echo "Invalid Pilot PID file: $pid_file" >&2
        return 1
    fi
    if kill -0 "$old_pid" 2>/dev/null; then
        local process_uid command_line entry executable
        process_uid=$(ps -p "$old_pid" -o uid= | tr -d '[:space:]')
        command_line=$(ps -ww -p "$old_pid" -o command=)
        if [ "$process_uid" != "$(id -u)" ]; then return 1; fi
        entry="$HOME/.loongsuite-pilot/bin/$2-daemon.js"
        if [[ "$command_line" != *" $entry" ]]; then
            echo "Cannot verify Pilot process $old_pid from $pid_file" >&2
            return 1
        fi
        executable="${command_line% "$entry"}"
        case "${executable##*/}" in
            node|nodejs) ;;
            *) echo "Cannot verify the Node executable for Pilot process $old_pid" >&2; return 1 ;;
        esac
        kill "$old_pid" 2>/dev/null || true
        local count=0
        while kill -0 "$old_pid" 2>/dev/null && [ $count -lt 10 ]; do
            sleep 1
            count=$((count + 1))
        done
        if kill -0 "$old_pid" 2>/dev/null && [ "$(ps -ww -p "$old_pid" -o command=)" = "$command_line" ]; then
            kill -9 "$old_pid" || return 1
            count=0
            while kill -0 "$old_pid" 2>/dev/null && [ "$count" -lt 10 ]; do
                sleep 1
                count=$((count + 1))
            done
        fi
        if kill -0 "$old_pid" 2>/dev/null; then
            echo "Pilot process $old_pid did not stop" >&2
            return 1
        fi
        rm -f "$pid_file"
    else
        if [ -n "$(ps -p "$old_pid" -o pid= 2>/dev/null || true)" ]; then
            echo "Cannot stop process $old_pid from $pid_file" >&2
            return 1
        fi
        rm -f "$pid_file"
    fi
}

remove_pilot_launchagent() {
    local plist="$1" label="$2" query_status
    if launchctl list "$label" >/dev/null 2>&1; then
        if [ -f "$plist" ]; then
            launchctl unload -w "$plist" || return 1
        else
            echo "Refusing to remove $label without its local plist" >&2
            return 1
        fi
        if launchctl list "$label" >/dev/null 2>&1; then
            echo "LaunchAgent $label is still loaded" >&2
            return 1
        else
            query_status=$?
        fi
    else
        query_status=$?
    fi
    if [ "$query_status" -ne 113 ]; then
        echo "Cannot check LaunchAgent $label (exit $query_status)" >&2
        return 1
    fi
    if [ "${3:-}" != keep ]; then rm -f "$plist"; fi
}

stop_pilot_launchagents() {
    local dir="$HOME/Library/LaunchAgents" label plist updater_loaded=0
    local updater="$dir/com.loongsuite-pilot.updater.plist"
    local collector="$dir/com.loongsuite-pilot.plist"
    # A launchd label belongs to the login session, not necessarily this HOME.
    for label in com.loongsuite-pilot.updater com.loongsuite-pilot; do
        plist="$dir/$label.plist"
        if launchctl list "$label" >/dev/null 2>&1; then
            if [ ! -f "$plist" ]; then
                echo "Cannot verify ownership of loaded LaunchAgent $label without $plist" >&2
                return 1
            fi
            if [ "$plist" = "$updater" ]; then updater_loaded=1; fi
        elif [ "$?" -ne 113 ]; then
            echo "Cannot check LaunchAgent $label" >&2
            return 1
        fi
    done
    remove_pilot_launchagent "$updater" com.loongsuite-pilot.updater keep || return 1
    if ! remove_pilot_launchagent "$collector" com.loongsuite-pilot keep; then
        if [ "$updater_loaded" -eq 1 ]; then
            launchctl load -w "$updater" && launchctl list com.loongsuite-pilot.updater >/dev/null ||
                echo "Could not restore the updater LaunchAgent" >&2
        fi
        return 1
    fi
    rm -f "$updater" "$collector"
}

run_pilot_privileged() {
    if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}

disable_pilot_systemd_pair() {
    local dir="$1" updater="$2" collector="$3" unit enabled="" active=""
    shift 3
    for unit in "$updater" "$collector"; do
        [ -f "$dir/$unit" ] || continue
        if "$@" is-enabled --quiet "$unit"; then enabled="$unit $enabled"; fi
        if "$@" is-active --quiet "$unit"; then active="$unit $active"; fi
        if ! "$@" disable --now "$unit"; then
            # disable --now may remove the enablement link before stop fails.
            for unit in $enabled; do
                "$@" enable "$unit" && "$@" is-enabled --quiet "$unit" || echo "Cannot re-enable $unit" >&2
            done
            for unit in $active; do
                "$@" start "$unit" && "$@" is-active --quiet "$unit" || echo "Cannot restart $unit" >&2
            done
            return 1
        fi
    done
}

stop_pilot_initd_pair() {
    local updater="$1" collector="$2" active=0
    shift 2
    if [ -f "$updater" ]; then
        if "$@" "$updater" status >/dev/null 2>&1; then active=1; fi
        "$@" "$updater" stop || return 1
    fi
    if [ -f "$collector" ] && ! "$@" "$collector" stop; then
        if [ "$active" -eq 1 ]; then
            "$@" "$updater" start && "$@" "$updater" status || echo "Cannot restore $updater" >&2
        fi
        return 1
    fi
}

stop_pilot_autostart() {
    local target_user unit unit_dir changed
    case "$(uname -s)" in
        Darwin)
            stop_pilot_launchagents || return 1
            ;;
        Linux)
            target_user="$(whoami)"
            unit_dir="$HOME/.config/systemd/user"; changed=0
            disable_pilot_systemd_pair "$unit_dir" loongsuite-pilot-updater.service loongsuite-pilot.service systemctl --user || return 1
            for unit in loongsuite-pilot-updater.service loongsuite-pilot.service; do
                if [ -f "$unit_dir/$unit" ]; then
                    rm -f "$unit_dir/$unit" || return 1
                    changed=1
                fi
            done
            if [ "$changed" -eq 1 ]; then systemctl --user daemon-reload || return 1; fi
            unit_dir=/etc/systemd/system; changed=0
            disable_pilot_systemd_pair "$unit_dir" "loongsuite-pilot-updater-${target_user}.service" "loongsuite-pilot-${target_user}.service" run_pilot_privileged systemctl || return 1
            for unit in "loongsuite-pilot-updater-${target_user}.service" "loongsuite-pilot-${target_user}.service"; do
                if [ -f "$unit_dir/$unit" ]; then
                    run_pilot_privileged rm -f "$unit_dir/$unit" || return 1
                    changed=1
                fi
            done
            if [ "$changed" -eq 1 ]; then run_pilot_privileged systemctl daemon-reload || return 1; fi
            stop_pilot_initd_pair "/etc/init.d/loongsuite-pilot-updater-$target_user" "/etc/init.d/loongsuite-pilot-$target_user" run_pilot_privileged || return 1
            for unit in "loongsuite-pilot-updater-${target_user}" "loongsuite-pilot-${target_user}"; do
                [ -f "/etc/init.d/$unit" ] || continue
                if command -v chkconfig &>/dev/null; then
                    run_pilot_privileged chkconfig --del "$unit" || return 1
                elif command -v update-rc.d &>/dev/null; then
                    run_pilot_privileged update-rc.d -f "$unit" remove || return 1
                fi
                run_pilot_privileged rm -f "/etc/init.d/$unit" || return 1
            done
            ;;
    esac
}

# The CLI normally folds the journal. A missing launcher or a forced kill
# can leave one behind. Never replace its reader before export succeeds.
export_pilot_checkpoint() {
    [ -e "$DATA_DIR/logs/input-state.json.changes" ] || return 0
    local cache="$HOME/.loongsuite-pilot" outgoing
    outgoing=$(cat "$cache/current") || return 1
    "$NODE_BIN" "$cache/versions/$outgoing/dist/checkpoint-export.cjs" "$DATA_DIR"
}

stop_pilot_for_deploy() {
    PILOT_HELD_FOR_DEPLOY=0
    local cli
    cli="$(resolve_pilot_cli)"

    msg "==> 停止服务..." "==> Stopping service..."
    if ! stop_pilot_autostart; then
        msg "❌ 停止 Pilot 自启失败，已保留安装文件" "❌ Could not stop Pilot autostart; installation files retained" >&2
        return 1
    fi
    if [ -n "$cli" ]; then
        PILOT_HELD_FOR_DEPLOY=1
        if ! run_pilot_cli stop; then
            msg "❌ 无法停止服务，已保留安装文件" "❌ Could not stop the service; installation files retained" >&2
            return 1
        fi
    fi
    # Leftovers: no CLI on PATH, or an updater the CLI did not track.
    stop_one_pilot_pid_file "$DATA_DIR/loongsuite-pilot.pid" collector || return 1
    stop_one_pilot_pid_file "$DATA_DIR/loongsuite-pilot-updater.pid" updater || return 1
    local processes process_uid process_pid process_name command_line
    if ! processes=$(ps -axww -o uid=,pid=,ucomm=,command= 2>/dev/null); then
        if [ -z "$cli" ] && [ ! -d "$HOME/.loongsuite-pilot/bin" ] &&
            [ ! -d "$HOME/.loongsuite-pilot/versions" ] && [ ! -d "$HOME/.loongsuite-pilot/package" ]; then
            return 0
        fi
        echo "Cannot verify that old Pilot processes stopped; installation files retained" >&2
        return 1
    fi
    local current_uid
    current_uid=$(id -u) || return 1
    while read -r process_uid process_pid process_name command_line; do
        [ "$process_uid" = "$current_uid" ] || continue
        case "${process_name##*/}" in
            node|nodejs|MainThread)
                case "$command_line" in
                    *" $HOME/.loongsuite-pilot/bin/collector-daemon.js"|\
                    *" $HOME/.loongsuite-pilot/bin/updater-daemon.js"|\
                    *" $HOME/.loongsuite-pilot/"*"/dist/updater/index.js") ;;
                    *) continue ;;
                esac
                ;;
            bash|sh|zsh)
                case "$command_line" in
                    *'bash -c sleep 10 && "$0" restart-updater '"$HOME/.local/bin/loongsuite-pilot")
                        # The legacy detached shell can register a task after stop.
                        # Cancel only this user's exact handoff, never a generic sleep.
                        if [ "$(ps -ww -p "$process_pid" -o command= 2>/dev/null)" = "$command_line" ]; then
                            kill "$process_pid" || return 1
                        fi
                        continue
                        ;;
                    *"$HOME/.local/bin/loongsuite-pilot restart-updater") ;;
                    *"$HOME/.local/bin/loongsuite-pilot run-updater"|*"$HOME/.local/bin/loongsuite-pilot run") ;;
                    *) continue ;;
                esac
                ;;
            *) continue ;;
        esac
        echo "Pilot process $process_pid is still running; installation files retained" >&2
        return 1
    done <<< "$processes"
    echo ""
}

restore_pilot_after_deploy() {
    [ "${PILOT_HELD_FOR_DEPLOY:-0}" -eq 1 ] || return 0
    [ "${INSTALL_MODE:-host}" = "container" ] && return 0
    PILOT_HELD_FOR_DEPLOY=0
    if ! run_pilot_cli start; then
        msg "    ⚠️  无法恢复自启，请手动运行: loongsuite-pilot start" \
            "    ⚠️  Could not restore autostart, run manually: loongsuite-pilot start"
    fi
}
# <<< pilot-stop-for-deploy <<<

# ============================================================
# CMD: install
# ============================================================
reject_multi_sls_config() {
    local config_file="$DATA_DIR/config.json"
    [ -f "$config_file" ] || return 0

    local status
    if "$NODE_BIN" -e '
const fs = require("fs");
try {
  const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""));
  process.exit(Array.isArray(config?.sls) ? 12 : 0);
} catch { process.exit(13); }
' "$config_file"; then
        return 0
    else
        status=$?
    fi
    if [ "$status" -eq 12 ]; then
        msg "❌ 配置包含多个 SLS flusher；安装器不支持修改，请手动编辑 config.json" \
            "❌ Multiple SLS flushers found; the installer cannot modify them. Edit config.json manually." >&2
    else
        msg "❌ 无法检查现有 config.json，请检查文件后重试" \
            "❌ Cannot inspect existing config.json; check the file and retry." >&2
    fi
    return 1
}

apply_installation_scope() {
    [ -n "$HOOK_INSTALL_SCOPE" ] || return 0
    local scope_args=(hook install --scope "$HOOK_INSTALL_SCOPE" --json)
    if [ -n "$SELECTED_AGENTS" ]; then scope_args+=(--agents "$SELECTED_AGENTS"); fi
    if ! run_pilot_cli "${scope_args[@]}"; then
        # A partial registration can require recovery. Keep its runtime and
        # leave the collector stopped instead of the EXIT trap starting it.
        PILOT_HELD_FOR_DEPLOY=0
        msg "❌ Hook 安装未完成；已保留运行文件，请修复后重试 hook install" \
            "❌ Hook installation incomplete; runtime retained. Resolve the error and retry hook install." >&2
        return 1
    fi
}

cmd_install() {
    msg "==> 开始安装 $PACKAGE_NAME ..." \
        "==> Installing $PACKAGE_NAME ..."
    echo ""

    validate_install_user
    TMP_DIR=""
    trap 'restore_pilot_after_deploy; stop_pilot_installation_guard; if [ -n "$TMP_DIR" ]; then rm -rf -- "$TMP_DIR"; fi' EXIT
    start_pilot_installation_guard
    check_deps
    reject_multi_sls_config

    # Check if already installed
    local cur_ver; cur_ver=$(get_installed_version)
    if [ -n "$cur_ver" ]; then
        msg "⚠️  检测到已安装版本 v${cur_ver}，将执行重新安装" \
            "⚠️  Existing installation v${cur_ver} detected, re-installing"
        echo ""
    fi

    # Finish downloads in the staging directory while the current version is running.
    download_and_extract
    validate_repository_package
    # Stop collector and updater before publishing to the live versions directory.
    stop_pilot_for_deploy
    export_pilot_checkpoint
    migrate_legacy_layout
    probe_agents
    select_agents
    prompt_user_id
    confirm_config_overwrite
    # set -e would end the install here anyway; saying why beats an exit code on its own.
    if ! deploy_package "$INSTALL_SRC"; then
        local deploy_label deploy_reason_zh deploy_reason_en
        deploy_label="$(deploy_failure_label)"
        deploy_reason_zh="${deploy_label%%$'\t'*}"
        deploy_reason_en="${deploy_label#*$'\t'}"
        echo ""
        msg "❌ 安装中止：${deploy_reason_zh}，请检查上方输出后重试" \
            "❌ Install aborted: ${deploy_reason_en}; check the output above and retry"
        exit 1
    fi
    write_config
    install_loongsuite_pilot_command
    retire_qoderwork_runtime_overrides
    inject_qodercli_token_intercept
    inject_qoderclicn_token_intercept
    inject_claude_code_fetch_intercept
    apply_installation_scope

    if [ "$START_SERVICE" = "0" ]; then
        PILOT_HELD_FOR_DEPLOY=0
        print_summary "install"
        return 0
    fi

    msg "==> 启动服务..." "==> Starting service..."
    if run_pilot_cli start; then
        sleep 2
        local _status_out
        _status_out="$(run_pilot_cli status 2>/dev/null || true)"
        if echo "$_status_out" | grep -q "is running"; then
            PILOT_HELD_FOR_DEPLOY=0
            msg "    ✅ 服务已启动" "    ✅ Service started"
        else
            msg "    ⚠️  服务可能尚未就绪，请检查: loongsuite-pilot status" \
                "    ⚠️  Service may not be ready. Check: loongsuite-pilot status"
        fi
    else
        msg "    ⚠️  服务启动失败，请手动运行: loongsuite-pilot start" \
            "    ⚠️  Service failed to start, run manually: loongsuite-pilot start"
    fi
    echo ""

    print_summary "install"
}

# ============================================================
# CMD: upgrade
# ============================================================
cmd_upgrade() {
    msg "==> 开始升级 $PACKAGE_NAME ..." \
        "==> Upgrading $PACKAGE_NAME ..."
    echo ""

    validate_install_user

    # Must have an existing installation
    local old_ver; old_ver=$(get_installed_version)
    if [ -z "$old_ver" ]; then
        msg "❌ 未检测到已安装的 loongsuite-pilot，请先执行 install" \
            "❌ No existing installation found. Please run install first."
        exit 1
    fi

    msg "   当前版本: ${old_ver:-unknown}" "   Current version: ${old_ver:-unknown}"
    echo ""

    TMP_DIR=""
    trap 'restore_pilot_after_deploy; stop_pilot_installation_guard; if [ -n "$TMP_DIR" ]; then rm -rf -- "$TMP_DIR"; fi' EXIT
    start_pilot_installation_guard
    check_deps

    download_and_extract
    validate_repository_package

    local new_ver; new_ver=$(get_version_from_dir "$INSTALL_SRC")
    local new_commit; new_commit=$(get_commit_from_dir "$INSTALL_SRC")
    local old_commit; old_commit=$(get_commit_from_dir "$PERMANENT_DIR")

    if [ -n "$new_ver" ] && [ "$new_ver" = "$old_ver" ] && [ "$new_commit" = "$old_commit" ]; then
        msg "✅ 已是最新版本 v${new_ver} (${new_commit})，无需升级" \
            "✅ Already at latest version v${new_ver} (${new_commit}), nothing to do"
        exit 0
    fi

    msg "   新版本: ${new_ver:-unknown} (${new_commit:-unknown})" \
        "   New version: ${new_ver:-unknown} (${new_commit:-unknown})"
    echo ""

    stop_pilot_for_deploy
    export_pilot_checkpoint
    migrate_legacy_layout

    # Deploy new version to versions/<ver>_<commit>/
    # Old version stays untouched; deploy_package writes current/previous pointers
    if ! deploy_package "$INSTALL_SRC"; then
        local deploy_label deploy_reason_zh deploy_reason_en
        deploy_label="$(deploy_failure_label)"
        deploy_reason_zh="${deploy_label%%$'\t'*}"
        deploy_reason_en="${deploy_label#*$'\t'}"
        echo ""
        msg "⚠️  ${deploy_reason_zh}，正在回滚到旧版本..." \
            "⚠️  Deployment failed (${deploy_reason_en}), rolling back to the old version..."
        local _rollback_ok=1
        run_pilot_cli rollback 2>/dev/null || _rollback_ok=0
        if [ "$_rollback_ok" -eq 1 ]; then
            if run_pilot_cli start; then
                PILOT_HELD_FOR_DEPLOY=0
            else
                _rollback_ok=0
            fi
        fi
        if [ "$_rollback_ok" -eq 1 ]; then
            msg "❌ 升级失败（${deploy_reason_zh}），已回滚到 v${old_ver:-unknown} 并重启服务" \
                "❌ Upgrade failed (${deploy_reason_en}), rolled back to v${old_ver:-unknown} and restarted"
        else
            msg "❌ 升级失败且自动回滚未成功，请手动恢复:" \
                "❌ Upgrade failed and auto-rollback did not succeed. Manual recovery:"
            msg "   loongsuite-pilot rollback && loongsuite-pilot start" \
                "   loongsuite-pilot rollback && loongsuite-pilot start"
        fi
        exit 1
    fi
    install_loongsuite_pilot_command
    retire_qoderwork_runtime_overrides

    # Start the new version
    msg "==> 启动新版本..." "==> Starting new version..."
    if run_pilot_cli start; then
        sleep 2
        local _status_out
        _status_out="$(run_pilot_cli status 2>/dev/null || true)"
        if echo "$_status_out" | grep -q "is running"; then
            PILOT_HELD_FOR_DEPLOY=0
            msg "    ✅ 新版本启动成功" "    ✅ New version started successfully"
            echo ""

            # GC: remove old versions beyond current + previous
            gc_old_versions

            print_summary "upgrade"
            return 0
        fi
    fi

    # --- Rollback via version pointer ---
    echo ""
    msg "⚠️  新版本启动失败，正在回滚..." \
        "⚠️  New version failed to start, rolling back..."

    run_pilot_cli stop 2>/dev/null || true

    local _rb_ok=1
    run_pilot_cli rollback 2>/dev/null || _rb_ok=0

    if [ "$_rb_ok" -eq 1 ]; then
        if run_pilot_cli start; then
            PILOT_HELD_FOR_DEPLOY=0
            msg "❌ 升级失败，已回滚到 v${old_ver:-unknown}" \
                "❌ Upgrade failed, rolled back to v${old_ver:-unknown}"
            msg "   请检查日志: loongsuite-pilot log" "   Check logs: loongsuite-pilot log"
        else
            msg "❌ 升级失败，已回滚但未能重启服务" \
                "❌ Upgrade failed, rolled back but could not restart"
            msg "   请手动运行: loongsuite-pilot start" \
                "   Run manually: loongsuite-pilot start"
        fi
    else
        msg "❌ 升级失败且回滚未成功，请手动恢复:" \
            "❌ Upgrade failed and rollback did not succeed. Manual recovery:"
        msg "   loongsuite-pilot rollback && loongsuite-pilot start" \
            "   loongsuite-pilot rollback && loongsuite-pilot start"
    fi
    exit 1
}

# ============================================================
# GC: remove old version directories beyond current + previous
# ============================================================
gc_old_versions() {
    local cache_dir="$HOME/.loongsuite-pilot"
    local versions_dir="$cache_dir/versions"
    local current_file="$cache_dir/current"
    local previous_file="$cache_dir/previous"

    [ -d "$versions_dir" ] || return 0

    local keep_current="" keep_previous=""
    if [ -f "$current_file" ]; then
        keep_current=$(cat "$current_file" 2>/dev/null | tr -d '[:space:]')
    fi
    if [ -f "$previous_file" ]; then
        keep_previous=$(cat "$previous_file" 2>/dev/null | tr -d '[:space:]')
    fi

    for d in "$versions_dir"/*/; do
        [ -d "$d" ] || continue
        local name
        name=$(basename "$d")
        if [ "$name" = "$keep_current" ] || [ "$name" = "$keep_previous" ]; then
            continue
        fi
        rm -rf "$d"
    done
}

# ============================================================
# Remove hook entries injected into tool config files
# ============================================================
remove_hook_configs() {
    local HOOK_MARKER=".loongsuite-pilot"
    local configs=(
        "$HOME/.cursor/hooks.json"
        "$HOME/.qoder/settings.json"
        "$HOME/.qoder-cn/settings.json"
        "$HOME/.qoderwork/settings.json"
        "$HOME/.qoderworkcn/settings.json"
        "$HOME/.qwenworkcn/settings.json"
        "$HOME/.claude/settings.json"
        "$HOME/.codex/hooks.json"
        "$HOME/.kiro/agents/pilot-kiro.json"
        "$HOME/.qwen/settings.json"
        "$HOME/.trae-cn/hooks.json"
        "$HOME/.workbuddy/settings.json"
    )

    local _has_node=0
    if command -v node &>/dev/null; then
        _has_node=1
    else
        msg "    ⚠️  未找到 Node.js，含 hook 的配置文件将跳过自动清理" \
            "    ⚠️  Node.js not found, config files with hooks will skip auto-cleanup"
    fi

    for cfg in "${configs[@]}"; do
        [ -f "$cfg" ] || continue
        local short="${cfg/#$HOME/\~}"

        local ok=0
        if [ "$_has_node" -eq 1 ]; then
            node - "$cfg" "${DATA_DIR:-$HOME/.loongsuite-pilot}" <<'HOOK_CLEANUP' && ok=1
const fs = require('fs');
const [cfg, dataDir] = process.argv.slice(2);
try {
  const raw = fs.readFileSync(cfg, 'utf-8');
  const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  // Match the command generated by HookStrategy, including quoted paths with spaces.
  const roots = [dataDir, process.env.HOME + '/.loongsuite-pilot', '~/.loongsuite-pilot']
    .map(dir => dir.replace(/\/+$/, '') + '/hooks/');
  const wrapper = /^(?:(?:claude-code|cursor|kiro-cli|qoder|qodercn|qoderwork|qoderworkcn|qwen-code-cli|qwenworkcn|trae-cn|workbuddy)-loongsuite-pilot-hook|interceptor(?:-qwenworkcn)?-hook)[.](?:ps1|sh)(?=["'\s]|$)/;
  const owned = (command, name = wrapper) => {
    if (typeof command !== 'string') return false;
    const script = command.trimStart().replace(/^(?:bash|sh|node)\s+/, '')
      .replace(/^["']/, '').replaceAll(`'"'"'`, "'");
    return roots.some(root => script.startsWith(root) && name.test(script.slice(root.length)));
  };
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== 'object') process.exit(0);
  let changed = false;
  const isCodex = cfg.endsWith('/.codex/hooks.json');
  const isPilotCodex = c => owned(c, /^codex-loongsuite-pilot-hook[.](sh|mjs|ps1)(?=["'\s]|$)/i);
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const candidates = isCodex ? entries.flatMap(e => {
      if (!e || typeof e !== 'object') return [e];
      if (isPilotCodex(e.command)) { changed = true; return []; }
      if (!Array.isArray(e.hooks)) return [e];
      const nested = e.hooks.filter(h => !isPilotCodex(h && h.command));
      if (nested.length === e.hooks.length) return [e];
      changed = true;
      return nested.length ? [{ ...e, hooks: nested }] : [];
    }) : entries;
    const filtered = isCodex ? candidates : candidates.filter(e => {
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
  if (changed) {
    fs.writeFileSync(cfg, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    process.stdout.write('cleaned');
  } else {
    process.stdout.write('skip');
  }
} catch(e) { process.stderr.write(e.message); process.exit(1); }
HOOK_CLEANUP
        else
            # Node unavailable: skip auto-cleanup to avoid over-deletion
            if grep -q "$HOOK_MARKER" "$cfg" 2>/dev/null; then
                msg "    ⚠️  跳过: $short (无 Node.js，请手动删除含 $HOOK_MARKER 的 hook 条目)" \
                    "    ⚠️  Skipped: $short (no Node.js, manually remove hook entries containing $HOOK_MARKER)"
            else
                ok=1
            fi
        fi

        if [ "$ok" -eq 1 ]; then
            msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short"
        else
            msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)"
        fi
    done
}

remove_workbuddy_ai_hook_config() {
    local cfg="$HOME/.workbuddy-ai/settings.json"
    [ -f "$cfg" ] || return 0
    grep -Fq 'workbuddy-loongsuite-pilot-hook.sh' "$cfg" || return 0
    local node_bin="${NODE_BIN:-}"
    if [ ! -x "$node_bin" ] && [ -f "$DATA_DIR/node-bin" ]; then
        node_bin=$(tr -d '\r\n' < "$DATA_DIR/node-bin")
    fi
    if [ ! -x "$node_bin" ]; then node_bin=$(command -v node) || node_bin=""; fi
    if [ -z "$node_bin" ]; then
        echo "WorkBuddy AI hook cleanup requires Node.js" >&2
        return 1
    fi
    # The standalone installer can uninstall versions that predate WorkBuddy AI.
    # The wrapper name above is only a fast path; ownership is checked below.
    "$node_bin" - "$cfg" "$DATA_DIR/hooks/workbuddy-loongsuite-pilot-hook.sh" posix <<'WORKBUDDY_AI_CLEANUP'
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
WORKBUDDY_AI_CLEANUP
}

# CodeBuddy IDE and CLI share a user settings file. Remove only this install's
# commands, including when the data dir is outside ~/.loongsuite-pilot.
remove_codebuddy_ide_hook_config() {
    local cfg="$HOME/.codebuddy/settings.json"
    local script="$DATA_DIR/hooks/codebuddy-ide-loongsuite-pilot-hook.sh"
    [ -f "$cfg" ] || return 0
    if ! grep -Fq 'codebuddy-ide-loongsuite-pilot-hook.sh' "$cfg"; then return 0; fi
    local node_bin="${NODE_BIN:-}"
    if [ ! -x "$node_bin" ] && [ -f "$DATA_DIR/node-bin" ]; then
        node_bin=$(tr -d '\r\n' < "$DATA_DIR/node-bin")
    fi
    if [ ! -x "$node_bin" ]; then node_bin=$(command -v node) || node_bin=""; fi
    if [ -z "$node_bin" ]; then
        echo "CodeBuddy IDE hook cleanup requires Node.js; Pilot assets retained for retry" >&2
        return 1
    fi
    "$node_bin" - "$cfg" "$script" <<'NODE'
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const cfg = fs.realpathSync(process.argv[2]);
const script = process.argv[3];
// Keep in sync with quoteClaudeHookPath and legacyClaudeHookPaths.
const commands = new Set([script, `"${script}"`, `'${script}'`, `'${script.replace(/'/g, `'"'"'`)}'`]);
const data = JSON.parse(fs.readFileSync(cfg, 'utf8'));
if (!data?.hooks || typeof data.hooks !== 'object') process.exit(0);
let removed = false;
for (const event of ['UserPromptSubmit', 'Stop']) {
  const previous = data.hooks[event];
  if (!Array.isArray(previous)) continue;
  const groups = previous.flatMap(group => {
    if (!Array.isArray(group?.hooks)) return [group];
    const hooks = group.hooks.filter(hook => !commands.has(hook?.command));
    if (hooks.length === group.hooks.length) return [group];
    removed = true;
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  if (groups.length) data.hooks[event] = groups;
  else if (previous.length) delete data.hooks[event];
}
if (!removed) process.exit(0);
if (!Object.keys(data.hooks).length) delete data.hooks;
const temporary = `${cfg}.pilot-cleanup-${randomUUID()}`;
try {
  const mode = fs.statSync(cfg).mode & 0o777;
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode, flag: 'wx' });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, cfg);
} finally {
  try { fs.unlinkSync(temporary); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}
NODE
}

# Grok Build uses a dedicated Pilot-owned hook file. Match the stable entry
# script name instead of the data-dir path so custom LOONGSUITE_PILOT_DATA_DIR
# installations uninstall correctly, while unrelated hooks in the file remain.
remove_native_system_hooks() {
    [ -f "$DATA_DIR/deployed-agents.json" ] || return 0
    local cache="${PILOT_CACHE_DIR:-$HOME/.loongsuite-pilot}"
    local version="$(cat "$cache/current" 2>/dev/null || true)"
    local node_bin="${NODE_BIN:-}"
    if [ ! -x "$node_bin" ] && [ -f "$DATA_DIR/node-bin" ]; then
        node_bin=$(tr -d '\r\n' < "$DATA_DIR/node-bin")
    fi
    if [ ! -x "$node_bin" ]; then node_bin=$(command -v node) || node_bin=""; fi
    if [ -z "$node_bin" ]; then
        echo "System hook cleanup requires Node.js; Pilot assets retained for retry" >&2
        return 1
    fi
    local candidate
    for candidate in "$DATA_DIR/dist/scope-cleanup.cjs" "$cache/versions/$version/dist/scope-cleanup.cjs" "${PERMANENT_DIR:-$cache/package}/dist/scope-cleanup.cjs"; do
        if [ -f "$candidate" ]; then
            if ! "$node_bin" "$candidate" "$DATA_DIR"; then
                echo "System hook cleanup failed; uninstall stopped and Pilot assets retained for retry" >&2
                return 1
            fi
            return 0
        fi
    done
    # Refuse to delete assets while recorded system hooks still reference them.
    "$node_bin" - "$DATA_DIR/deployed-agents.json" <<'NODE'
const fs = require('fs');
try {
  const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (Object.values(state).some(r => r?.hookScope === 'system' || r?.hookPendingMigration)) {
    throw new Error('System hook cleanup helper missing; retain Pilot assets and retry with the installed package');
  }
} catch (error) {
  if (error.code !== 'ENOENT') { console.error(error.message); process.exitCode = 1; }
}
NODE
}

remove_grok_build_hook_config() {
    local grok_home="${GROK_HOME:-$HOME/.grok}"
    local cfg="$grok_home/hooks/loongsuite-pilot.json"
    local state_file="$DATA_DIR/deployed-agents.json"
    if command -v node &>/dev/null && [ -f "$state_file" ]; then
        local persisted
        persisted=$(node -e '
const fs = require("fs");
const path = require("path");
try {
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const value = state?.["grok-build"]?.hookSettingsPath;
  if (typeof value === "string" && path.isAbsolute(value)) process.stdout.write(value);
} catch {}
' "$state_file")
        if [ -n "$persisted" ]; then cfg="$persisted"; fi
    fi
    [ -f "$cfg" ] || return 0
    if ! command -v node &>/dev/null; then
        msg "    ⚠️  跳过: ~/.grok/hooks/loongsuite-pilot.json (无 Node.js，请手动清理 Grok Build Pilot hook)" \
            "    ⚠️  Skipped: ~/.grok/hooks/loongsuite-pilot.json (Node.js unavailable; remove the Grok Build Pilot hook manually)"
        return 0
    fi

    local result
    result="$(node -e '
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
' "$cfg" 2>/dev/null || true)"

    if [ "$result" = "cleaned" ] || [ "$result" = "nochange" ]; then
        msg "    ✅ 已清理: ~/.grok/hooks/loongsuite-pilot.json" \
            "    ✅ Cleaned: ~/.grok/hooks/loongsuite-pilot.json"
    else
        msg "    ⚠️  跳过: ~/.grok/hooks/loongsuite-pilot.json (需手动清理)" \
            "    ⚠️  Skipped: ~/.grok/hooks/loongsuite-pilot.json (manual cleanup needed)"
    fi
}

# ============================================================
# Remove the Pilot-owned DeepSeek Harness YAML patch before plugin assets.
# The same helper is invoked by the PowerShell installer.
# ============================================================
remove_dsh_yaml_patch() {
    local plugin_dir="$DATA_DIR/plugins/dsh"
    local cleanup_script="$plugin_dir/cleanup.mjs"
    local node_bin=""
    for pin_file in "$DATA_DIR/node-bin" "$HOME/.loongsuite-pilot/node-bin"; do
        if [ -f "$pin_file" ]; then
            local pinned
            pinned=$(tr -d '\r\n' < "$pin_file")
            if _node_is_suitable "$pinned"; then node_bin="$pinned"; break; fi
        fi
    done
    if [ -z "$node_bin" ]; then node_bin=$(resolve_node) || node_bin=""; fi
    if [ -z "$node_bin" ]; then
        msg "    ❌ 无可用 Node.js，无法安全清理 DSH YAML patch" \
            "    ❌ No usable Node.js; cannot safely remove the DSH YAML patch"
        return 1
    fi

    # DSH_HOME may differ between install and uninstall. Prefer the exact path
    # recorded when Pilot deployed the block, then fall back for legacy state.
    local dsh_home="${DSH_HOME:-$HOME/.dsh}"
    local patch_path="$dsh_home/cordis.patch.yml"
    local state_file="$DATA_DIR/deployed-agents.json"
    if [ -f "$state_file" ]; then
        local persisted_patch
        persisted_patch=$("$node_bin" -e '
const fs = require("fs");
const path = require("path");
try {
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const value = state?.dsh?.dshPatchPath;
  if (typeof value === "string" && path.isAbsolute(value)) process.stdout.write(value);
} catch {}
' "$state_file")
        if [ -n "$persisted_patch" ]; then patch_path="$persisted_patch"; fi
    fi

    if [ ! -f "$cleanup_script" ]; then
        if [ -f "$patch_path" ] && grep -Fq '# BEGIN PILOT-OBSERVABILITY-MANAGED' "$patch_path"; then
            msg "    ❌ DSH 清理脚本缺失，拒绝删除仍被 YAML 引用的插件资产" \
                "    ❌ DSH cleanup helper is missing; refusing to remove plugin assets still referenced by YAML"
            return 1
        fi
        return 0
    fi

    if ! "$node_bin" "$cleanup_script" --patch "$patch_path" --plugin-dir "$plugin_dir"; then
        msg "    ❌ DSH YAML patch 清理失败；卸载已停止，Pilot 资产保持不变" \
            "    ❌ DSH YAML patch cleanup failed; uninstall stopped and Pilot assets were preserved"
        return 1
    fi
    msg "    ✅ 已清理 DSH YAML patch" "    ✅ Cleaned DSH YAML patch"
}

# ============================================================
# Remove plugin-inject specs (OpenCode)
# ============================================================
# OpenCode uses deployMode "plugin-inject": a spec is written into its own
# config file's plugin array, not a shared settings.json. remove_hook_configs
# does not cover it, so clean it here to avoid a dangling spec that points at
# the (possibly purged) data dir.
remove_opencode_plugin() {
    local configs=(
        "$HOME/.config/opencode/opencode.jsonc"
        "$HOME/.config/opencode/opencode.json"
        "$HOME/.config/opencode/config.json"
    )

    for cfg in "${configs[@]}"; do
        [ -f "$cfg" ] || continue
        local short="${cfg/#$HOME/\~}"

        if ! command -v node &>/dev/null; then
            msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        fi

        local result
        result=$(node -e "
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
// JSONC fallback: strip block comments, whole-line // comments, and trailing
// // comments preceded by whitespace. URL values like file:/// are never
// touched because their slashes are not preceded by whitespace.
const stripJsonc = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*\$/gm, '')
  .replace(/[ \t]+\/\/.*\$/gm, '');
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
" "$cfg" "$DATA_DIR" 2>/dev/null) || result="error"

        case "$result" in
            cleaned)
                msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" ;;
            cleaned-bak)
                msg "    ✅ 已清理: $short (含注释,原文件备份为 $short.bak)" \
                    "    ✅ Cleaned: $short (had comments, original backed up to $short.bak)" ;;
            nochange)
                : ;;
            *)
                msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" ;;
        esac
    done
}

# Remove only the Hermes directory plugin owned by this Pilot installation.
remove_hermes_plugin() {
    local cache="${LOONGSUITE_PILOT_CACHE_DIR:-$HOME/.loongsuite-pilot}" version="" node_bin="${NODE_BIN:-}"
    if [ -f "$cache/current" ]; then version=$(tr -d '\r\n' < "$cache/current"); fi
    if [ ! -x "$node_bin" ] && [ -f "$cache/node-bin" ]; then node_bin=$(tr -d '\r\n' < "$cache/node-bin"); fi
    if [ ! -x "$node_bin" ]; then node_bin=$(command -v node) || node_bin=""; fi
    local helper
    for helper in "$cache/versions/$version/dist/hermes-cleanup.cjs" "$PERMANENT_DIR/dist/hermes-cleanup.cjs"; do
        if [ -f "$helper" ]; then
            if [ -z "$node_bin" ]; then
                echo 'Hermes profile cleanup skipped: no usable Node.js; check for leftover managed Hermes plugins' >&2
            elif ! "$node_bin" "$helper" "$DATA_DIR" uninstall; then
                echo 'Hermes profile cleanup incomplete; check for leftover managed Hermes plugins' >&2
            fi
            # Hermes loads copies in its own homes, not a reference into the
            # Pilot install. A cleanup failure must not block uninstall/purge.
            return 0
        fi
    done

    # Legacy releases have no multi-profile cleanup helper.
    local hermes_home="${HERMES_HOME:-$HOME/.hermes}"
    local default_plugin_dir="$hermes_home/plugins/loongsuite-pilot"
    local state_file="$DATA_DIR/deployed-agents.json"
    local plugin_dir="$default_plugin_dir"

    if ! command -v node &>/dev/null; then
        msg "    ⚠️  跳过: $plugin_dir (无 node,需手动清理)" \
            "    ⚠️  Skipped: $plugin_dir (node unavailable, manual cleanup needed)"
        return 0
    fi

    plugin_dir=$(node -e "
const fs = require('fs');
const path = require('path');
const stateFile = process.argv[1];
let target = process.argv[2];
try {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const recorded = state?.['hermes-agent']?.targetDir;
  if (typeof recorded === 'string' && path.isAbsolute(recorded)) target = recorded;
} catch {}
process.stdout.write(target);
" "$state_file" "$default_plugin_dir" 2>/dev/null) || plugin_dir="$default_plugin_dir"

    local marker="$plugin_dir/.loongsuite-pilot-managed.json"
    [ -f "$marker" ] || return 0

    local ownership
    ownership=$(node -e "
const fs = require('fs');
const path = require('path');
const dir = process.argv[1];
const marker = path.join(dir, '.loongsuite-pilot-managed.json');
try {
  const meta = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (meta.owner !== 'loongsuite-pilot' || meta.agentId !== 'hermes-agent') {
    process.stdout.write('unmanaged');
    process.exit(0);
  }
  process.stdout.write('owned');
} catch (e) { process.stderr.write(e.message); process.exit(1); }
" "$plugin_dir" 2>/dev/null) || ownership="error"

    if [ "$ownership" = "owned" ]; then
        local hermes_cli="${HERMES_CLI:-$hermes_home/hermes-agent/venv/bin/hermes}"
        if [ ! -x "$hermes_cli" ] && command -v hermes &>/dev/null; then
            hermes_cli=$(command -v hermes)
        fi
        if [ -x "$hermes_cli" ]; then
            "$hermes_cli" plugins disable loongsuite-pilot >/dev/null 2>&1 || true
        fi
    fi

    local result="$ownership"
    if [ "$ownership" = "owned" ]; then
        result=$(node -e "
const fs = require('fs');
const path = require('path');
const dir = process.argv[1];
const marker = path.join(dir, '.loongsuite-pilot-managed.json');
try {
  const meta = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (meta.owner !== 'loongsuite-pilot' || meta.agentId !== 'hermes-agent') {
    process.stdout.write('unmanaged');
    process.exit(0);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write('cleaned');
} catch (e) { process.stderr.write(e.message); process.exit(1); }
" "$plugin_dir" 2>/dev/null) || result="error"
    fi

    case "$result" in
        cleaned)
            msg "    ✅ 已清理: $plugin_dir" "    ✅ Cleaned: $plugin_dir" ;;
        unmanaged)
            msg "    ⚠️  保留未受 Pilot 管理的 Hermes 插件: $plugin_dir" \
                "    ⚠️  Preserved unmanaged Hermes plugin: $plugin_dir" ;;
        *)
            msg "    ⚠️  跳过: $plugin_dir (需手动清理)" \
                "    ⚠️  Skipped: $plugin_dir (manual cleanup needed)" ;;
    esac
}

# ============================================================
# Remove Pi Coding Agent extension injection
# ============================================================
remove_pi_coding_agent_extension() {
    local cfg="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/settings.json"
    local state_file="$DATA_DIR/deployed-agents.json"
    local node_bin=""
    local pin_file
    for pin_file in "$DATA_DIR/node-bin" "$HOME/.loongsuite-pilot/node-bin"; do
        if [ -f "$pin_file" ]; then
            local pinned
            pinned=$(tr -d '\r\n' < "$pin_file")
            if _node_is_suitable "$pinned"; then node_bin="$pinned"; break; fi
        fi
    done
    if [ -z "$node_bin" ]; then node_bin=$(resolve_node) || node_bin=""; fi
    if [ -z "$node_bin" ]; then
        # No parser remains. Do not mistake an unrelated settings file or an
        # empty local-definition directory for an owned registration. A recorded
        # Pi target is uncertain without Node, so retain its assets for retry.
        local pending=0
        if [ -f "$cfg" ] && grep -Eq 'loongsuite-pilot-pi-(coding-agent|sdk-)|plugins[\\/]+pi-coding-agent[\\/]+index[.]mjs' "$cfg"; then pending=1; fi
        if [ -f "$state_file" ] && grep -Fq '"pi-coding-agent"' "$state_file"; then pending=1; fi
        local definition
        for definition in "$DATA_DIR/agents.d.local/"*.json; do
            if [ -f "$definition" ] && grep -Fq 'loongsuite-pilot-pi-sdk-' "$definition"; then pending=1; break; fi
        done
        [ "$pending" -eq 1 ] || return 0
        msg "    ❌ 无可用 Node.js，无法确认或清理 Pi 注册；卸载已停止，资产保留供重试" \
            "    ❌ No usable Node.js; cannot verify or remove Pi registrations. Uninstall stopped; assets retained for retry."
        return 1
    fi
    if [ -f "$state_file" ]; then
        local persisted
        if ! persisted=$("$node_bin" -e '
const fs = require("fs");
const path = require("path");
try {
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const value = state?.["pi-coding-agent"]?.pluginInjectConfigPath;
  if (typeof value === "string" && path.isAbsolute(value)) process.stdout.write(value);
} catch (error) { if (error.code !== "ENOENT") process.exit(1); }
' "$state_file"); then
            msg "    ❌ 无法读取 Pi 注册目标；卸载已停止，资产保留" \
                "    ❌ Cannot read the recorded Pi target; uninstall stopped and assets retained."
            return 1
        fi
        if [ -n "$persisted" ]; then cfg="$persisted"; fi
    fi
    local short="${cfg/#$HOME/\~}"

    local result
    result=$("$node_bin" -e "
const fs = require('fs');
const path = require('path');
const defaultConfig = process.argv[1];
const dataDir = process.argv[2];
const targets = [{ configPath: defaultConfig, markers: ['loongsuite-pilot-pi-coding-agent', 'plugins/pi-coding-agent/index.mjs'] }];
const resolveValue = value => typeof value === 'string'
  ? value.replace(/^~(?=[\\/])/, process.env.HOME || '').replaceAll('\$PILOT_DATA', dataDir)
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
      else if (ch === '\"') inString = false;
      index++;
      continue;
    }
    if (ch === '\"') {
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
      const stat = fs.lstatSync(target.configPath);
      if (stat.isSymbolicLink() || !(stat.mode & 0o222)) throw new Error('Pi settings are read-only or externally managed');
      const staged = target.configPath + '.' + process.pid + '.tmp';
      try {
        fs.writeFileSync(staged, JSON.stringify(data, null, 2) + '\n', { mode: stat.mode & 0o777, flag: 'wx' });
        if (fs.readFileSync(target.configPath, 'utf8') !== raw) throw new Error('Pi settings changed during cleanup');
        fs.renameSync(staged, target.configPath);
      } finally { try { fs.unlinkSync(staged); } catch {} }
      cleaned++;
    } catch {
      skipped++;
    }
  }
  process.stdout.write(cleaned > 0 ? (skipped > 0 ? 'partial' : 'cleaned') : (skipped > 0 ? 'skipped' : 'nochange'));
} catch (e) { process.stderr.write(e.message); process.exit(1); }
" "$cfg" "$DATA_DIR" 2>/dev/null) || result="error"

    case "$result" in
        cleaned)
            msg "    ✅ 已清理 Pi / PI SDK Agent 扩展配置" "    ✅ Cleaned Pi / PI SDK Agent extension configs" ;;
        partial)
            msg "    ⚠️  已清理可读取的 Pi 配置，部分损坏配置需手动清理" \
                "    ⚠️  Cleaned readable Pi configs; some invalid configs need manual cleanup" ;;
        skipped)
            msg "    ⚠️  Pi 配置损坏，需手动清理" "    ⚠️  Invalid Pi configs skipped (manual cleanup needed)" ;;
        nochange)
            : ;;
        *)
            msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" ;;
    esac
    case "$result" in cleaned|nochange) return 0 ;; *) return 1 ;; esac
}

# ============================================================
# MiMo Code also uses deployMode "plugin-inject": a spec is written into its
# own config file's plugin array. Same shape as remove_opencode_plugin but for
# ~/.config/mimocode/mimocode.json[c]. Without this, the spec survives
# uninstall and points at a (possibly purged) plugin.mjs, so the next MiMo
# Code launch loads a non-existent module.
# ============================================================
remove_mimocode_plugin() {
    local configs=(
        "$HOME/.config/mimocode/mimocode.jsonc"
        "$HOME/.config/mimocode/mimocode.json"
    )

    for cfg in "${configs[@]}"; do
        [ -f "$cfg" ] || continue
        local short="${cfg/#$HOME/\~}"

        if ! command -v node &>/dev/null; then
            msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        fi

        local result
        result=$(node -e "
const fs = require('fs');
const f = process.argv[1];
const isOurs = s => typeof s === 'string' && (s.includes('loongsuite-pilot-mimo-code') || s.includes('plugins/mimo-code/plugin.mjs'));
const entryStr = e => typeof e === 'string' ? e : (Array.isArray(e) ? String(e[0]) : '');
const stripJsonc = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*\$/gm, '')
  .replace(/[ \t]+\/\/.*\$/gm, '');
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
" "$cfg" 2>/dev/null) || result="error"

        case "$result" in
            cleaned)
                msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" ;;
            cleaned-bak)
                msg "    ✅ 已清理: $short (含注释,原文件备份为 $short.bak)" \
                    "    ✅ Cleaned: $short (had comments, original backed up to $short.bak)" ;;
            nochange)
                : ;;
            *)
                msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" ;;
        esac
    done
}

# ============================================================
# Remove OpenClaw's nested plugin entry and load path.
# ============================================================
# OpenClaw stores injected plugins under plugins.load.paths plus
# plugins.entries. The generic hook cleanup does not cover this shape, and
# leaving either value behind makes OpenClaw load a path that uninstall is
# about to remove. Only Pilot-owned values are removed; unrelated plugins and
# their configuration remain semantically unchanged.
remove_openclaw_plugin() {
    local state_dir="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
    local managed_path="$DATA_DIR/plugins/openclaw"
    local configs=()
    [ -n "${OPENCLAW_CONFIG_PATH:-}" ] && configs+=("$OPENCLAW_CONFIG_PATH")
    configs+=(
        "$state_dir/openclaw.json"
        "$state_dir/config.json"
        "$HOME/.openclaw/openclaw.json"
        "$HOME/.openclaw/config.json"
    )

    local seen="|"
    for cfg in "${configs[@]}"; do
        [ -f "$cfg" ] || continue
        case "$seen" in *"|$cfg|"*) continue ;; esac
        seen="${seen}${cfg}|"
        local short="${cfg/#$HOME/\~}"

        if ! command -v node &>/dev/null; then
            msg "    ⚠️  跳过: $short (无 node,需手动清理)" "    ⚠️  Skipped: $short (node unavailable, manual cleanup needed)"
            continue
        fi

        local result
        result=$(PILOT_OC_CONFIG="$cfg" PILOT_OC_MANAGED="$managed_path" node 2>/dev/null <<'NODE'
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
NODE
) || result="error"

        case "$result" in
            cleaned)
                msg "    ✅ 已清理: $short" "    ✅ Cleaned: $short" ;;
            nochange)
                : ;;
            *)
                msg "    ⚠️  跳过: $short (需手动清理)" "    ⚠️  Skipped: $short (manual cleanup needed)" ;;
        esac
    done
}

# ============================================================
# CMD: uninstall
# ============================================================
cmd_uninstall() {
    msg "🗑️  开始卸载 $PACKAGE_NAME ..." \
        "🗑️  Uninstalling $PACKAGE_NAME ..."
    echo ""

    trap 'stop_pilot_installation_guard' EXIT
    start_pilot_installation_guard
    if ! stop_pilot_for_deploy; then
        msg "❌ 卸载未完成，已保留安装文件与配置" "❌ Uninstallation incomplete; installation files and configuration were retained" >&2
        return 1
    fi
    msg "    ✅ 服务已停止" "    ✅ Service stopped"
    echo ""

    msg "==> 清理 DSH YAML patch..." "==> Cleaning up DSH YAML patch..."
    if ! remove_dsh_yaml_patch; then
        return 1
    fi
    echo ""

    # Read the persisted target before the data/install directory is removed.
    msg "==> 清理 Hermes 插件..." "==> Cleaning up Hermes plugin..."
    remove_hermes_plugin
    echo ""

    msg "==> 清理 OpenClaw 插件配置..." "==> Cleaning up OpenClaw plugin config..."
    remove_openclaw_plugin
    echo ""

    # Remove hook entries from tool configs BEFORE removing install dir
    msg "==> 清理 hook 配置..." "==> Cleaning up hook configs..."
    if ! remove_native_system_hooks; then
        return 1
    fi
    if ! remove_workbuddy_ai_hook_config; then
        return 1
    fi
    if ! remove_codebuddy_ide_hook_config; then
        return 1
    fi
    remove_hook_configs
    if ! remove_grok_build_hook_config; then
        return 1
    fi
    remove_qodercli_token_intercept
    remove_qoderclicn_token_intercept
    retire_qoderwork_runtime_overrides
    remove_claude_code_fetch_intercept
    remove_copilot_otel_environment
    remove_copilot_plugin
    echo ""

    # Remove OTel Claude plugin
    msg "==> 清理 Claude 旧插件..." "==> Cleaning up legacy Claude plugin..."
    remove_otel_plugin
    echo ""

    # Remove plugin-inject specs (OpenCode)
    msg "==> 清理 OpenCode 插件配置..." "==> Cleaning up OpenCode plugin config..."
    remove_opencode_plugin
    echo ""

    msg "==> 清理 Pi Coding Agent Extension 配置..." "==> Cleaning up Pi Coding Agent extension config..."
    if ! remove_pi_coding_agent_extension; then
        return 1
    fi
    echo ""

    # Remove plugin-inject specs (MiMo Code)
    msg "==> 清理 MiMo Code 插件配置..." "==> Cleaning up MiMo Code plugin config..."
    remove_mimocode_plugin
    echo ""

    # Remove installation artifacts
    msg "==> 删除安装目录..." "==> Removing installation..."
    local _cache_dir="$HOME/.loongsuite-pilot"
    rm -rf "${_cache_dir:?}/versions"
    rm -rf "${_cache_dir:?}/bin"
    rm -rf "${_cache_dir:?}/package"
    rm -f "${_cache_dir:?}/current"
    rm -f "${_cache_dir:?}/previous"
    rm -f "${_cache_dir:?}/node-bin"
    msg "    ✅ 已删除安装文件" "    ✅ Installation files removed"

    # Remove loongsuite-pilot command
    msg "==> 删除 loongsuite-pilot 命令..." "==> Removing loongsuite-pilot command..."
    rm -f "$HOME/.local/bin/loongsuite-pilot"
    rm -f /usr/local/bin/loongsuite-pilot 2>/dev/null || true
    msg "    ✅ loongsuite-pilot 命令已删除" "    ✅ loongsuite-pilot command removed"
    echo ""

    # Data directory
    if [ "$PURGE" -eq 1 ]; then
        msg "==> 删除数据目录 (--purge)..." "==> Removing data directory (--purge)..."
        rm -rf "$DATA_DIR"
        msg "    ✅ 已删除 $DATA_DIR" "    ✅ Removed $DATA_DIR"
    else
        msg "📁 数据目录已保留: $DATA_DIR" \
            "📁 Data directory preserved: $DATA_DIR"
        msg "   (包含配置和日志，如需彻底删除请加 --purge)" \
            "   (contains config and logs, add --purge to remove)"
    fi
    echo ""

    echo "============================================================"
    msg "✅ 卸载完成！" "✅ Uninstallation complete!"
    echo "============================================================"
}

# ============================================================
# Main dispatcher
# ============================================================
case "$COMMAND" in
    install)   cmd_install ;;
    upgrade)   cmd_upgrade ;;
    uninstall) cmd_uninstall ;;
    *)
        echo "Usage: $0 {install|upgrade|uninstall} [options]"
        exit 1 ;;
esac
