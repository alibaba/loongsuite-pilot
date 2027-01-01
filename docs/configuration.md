# Configuration Guide

English | [简体中文](zh-CN/configuration.md)

LoongSuite Pilot can be configured through installer options, environment variables, and `config.json`. This page explains where configuration lives and points to task-specific setup guides.

## Configuration Loading Order

Pilot resolves configuration in this order:

1. Environment variables.
2. Config file, defaulting to `~/.loongsuite-pilot/config.json`.
3. Built-in defaults.

Set `AGENT_DATA_COLLECTION_CONFIG` to use a different config file path.

## Common Global Settings

```jsonc
{
  "enabled": true,
  "dataDir": "~/.loongsuite-pilot",
  "userId": "your-user-id",
  "collectLog": true,
  "collectTrace": true,
  "dashboard": { "enabled": false, "port": 8765 },
  "serviceName": "my-agent-service",
  "interceptor": { "mode": "none" }
}
```

| Setting | Description |
|---------|-------------|
| `enabled` | Master switch for the collector. |
| `dataDir` | Local runtime and data directory. |
| `userId` | User identity written to emitted events. Defaults to the machine hostname. |
| `hostSn` | Hardware serial written at install time. When set, SLS log groups include `__tag__:__sn__`. |
| `hostIdentityTags` | Set to `false` to omit `__mac__` and `__sn__` from both the main collector and Qoder SLS log groups. Defaults to `true`. |
| `collectLog` | Enables SLS log reporting. JSONL and HTTP remain controlled by their own `enabled` flags. |
| `jsonl.enabled` | Controls normalized local event output in `logs/output/`. Defaults to `false`; set to `true` to enable it. |
| `collectTrace` | Enables OTLP trace export when a trace destination is configured. |
| `otlpTrace.protocol` | [Trace export protocol](trace-output.md#generic-otlp-trace-output). Accepts `http/protobuf` (default) or `grpc`. |
| `dashboard.enabled` | Local dashboard switch. Only boolean `true` enables it; missing or other values disable it. |
| `dashboard.port` | Loopback dashboard port when enabled. Must be an integer from 1 through 65535; invalid values fall back to `8765`. |
| `serviceName` | Exact service name shared by every agent and reporting backend. It takes precedence over all service-name prefixes. |
| `serviceNamePrefix` | Legacy service-name base. When `serviceName` is unset, Pilot reports each agent as `<serviceNamePrefix>-<agentType>`. |
| `interceptor` | Local interception. Only `mode: "all"` enables configured local file rules, the Worker, HTTP listener, and intercept hooks, and ensures masking covers credential types. Without executable rules, requests are allowed. `none` or any other value disables all interception, including cached rules. See [Local Interception](interceptor.md). |

Equivalent environment variables:

| Variable | Description |
|----------|-------------|
| `AGENT_DATA_COLLECTION_CONFIG` | Custom config file path. |
| `LOONGSUITE_PILOT_ENABLED` | Set `false` or `0` to disable the collector. |
| `LOONGSUITE_PILOT_DATA_DIR` | Override the data directory. |
| `LOONGSUITE_PILOT_HOOK_SCOPE` | Installation scope (`user` or Linux-only `system`) for hook CLI and container eager injection. Explicit `--scope` wins; unset preserves existing behavior and recorded targets. |
| `LOONGSUITE_PILOT_USER_ID` | Override `userId`. |
| `LOONGSUITE_PILOT_HOST_IDENTITY_TAGS` | Set to `false` or `0` to omit `__mac__` and `__sn__`. When unset, `hostIdentityTags` is used. |
| `LOONGSUITE_PILOT_COLLECT_LOG` | Set `false` or `0` to disable SLS log reporting. |
| `JSONL_ENABLED` | Overrides `jsonl.enabled`; set to `true` to enable local JSONL output. |
| `LOONGSUITE_PILOT_COLLECT_TRACE` | Set `false` or `0` to disable trace reporting. |
| `LOONGSUITE_PILOT_SERVICE_NAME` | Override `serviceName` with one exact name for all agents and backends. |
| `LOONGSUITE_PILOT_SERVICE_NAME_PREFIX` | Override `serviceNamePrefix`. |
| `LOONGSUITE_PILOT_POLL_INTERVAL_MS` | Poll interval in milliseconds for every agent collector. Default is `10000`. Overrides `listeners.*.pollInterval` and `QODER_ANALYTICS_POLL_INTERVAL`. Only decimal integers from `1000` through `2147483647` are accepted; anything else is ignored. When this variable is unset, Wukong and Kiro CLI session keep their 60 second built-in interval. |
| `LOG_LEVEL` | Runtime log level: `debug`, `info`, `warn`, `error`, or `silent`. |
| `LOONGSUITE_PILOT_INTERCEPTOR_MODE` | Interceptor mode: `all` or `none`, read at collector startup. |

The former interceptor `custom` mode and `LOONGSUITE_PILOT_INTERCEPTOR_TYPES` are no longer supported. Existing `custom` configurations disable interception after upgrading. To enable configured local file rules, explicitly choose `all` before restarting the collector. Builtin credential interception rules have been removed. `mask` continues to support its own `custom` mode; when interception is enabled, installers and runtime loading merge `cloudAccessKey`, `apiKey`, `privateKey`, and `databaseUrl` into masking coverage while preserving existing custom types and replacement format. Mask mode `all` stays unchanged.

## SLS Secret Configuration

SLS destinations may use WebTracking, AK/SK, or API Key mode. API Key mode stores the key in local `config.json`, so prefer filesystem permissions and avoid sharing the file.

```json
{
  "sls": {
    "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
    "project": "my-project",
    "logstore": "my-logstore",
    "mode": "apiKey",
    "apiKey": "your-api-key"
  }
}
```

Do not put `apiKey` together with `accessKeyId` / `accessKeySecret` on the same SLS destination. Use [SLS Output](sls-output.md) for full mode examples.

## Automatic updates over PrivateLink

Set each product's release download base in its Pilot configuration.

```json
{
  "autoUpdate": {
    "ossEndpoint": "https://updates.example.com/product-bucket"
  }
}
```

Use a download endpoint the deployment can reach. SLS, CMS, and OSS endpoints default to HTTPS when the scheme is omitted and use HTTP when configured with `http://`. Path-style OSS endpoints can include the bucket in the base path. The manifest, package, managed Node.js, prebuilt `node_modules`, and remote hook repair all use this base URL. The mirror must serve the original release object paths. A failed download leaves the current installation active and does not fall back to the original host or npm. Pass `--package-oss-endpoint` (`-PackageOssEndpoint` in PowerShell) at installation to save this endpoint. The open-source installers also save the release’s `latest/latest.json` when no update source is configured. The mirror must serve that manifest even when you install a pinned version.

With an OSS endpoint, Pilot derives the download URLs from that endpoint and the installed release channel. It ignores `--package-url`, `autoUpdate.packageUrl`, `autoUpdate.manifestUrl` and the corresponding URL environment overrides in this mode. Commercial installers record the path selected by `--channel`. An OSS configuration with no recorded channel uses `loongsuite-pilot/latest/latest.json`. Without an OSS endpoint, the existing `packageUrl` and `manifestUrl` settings apply.

The independently published managed Node.js runtime uses `loongsuite-pilot/deps/node/`. Prebuilt `node_modules` use the selected release channel’s `deps/node-modules/` path. Both paths resolve through `ossEndpoint`. Dependency download errors include the actual request URL.

If SLS uses `isCname: true` or a PrivateLink service hostname, Pilot requires a valid OSS endpoint for automatic updates. For CMS-only installations, the CMS endpoint determines this requirement. To disable automatic updates, omit the OSS endpoint in these deployments or set `autoUpdate.enabled` to `false`.

When the updater cannot fetch a configured release manifest, it retries with exponential backoff capped at six hours. HTTP 403 and 404 start with a delay of at least 15 minutes. The updater continues its heartbeat and scheduled hook checks. Repeated alarms for the same manifest error are limited to one per hour until a valid manifest is read.

## Multimodal Object Storage

> **Experimental.** Multimodal config and event fields may change.

To store images from agent messages (inline base64, or local paths read then encoded) in object storage and keep only a `uri` on the event, Pilot needs object storage plus a non-`none` `agents.<id>.multimodal.uploadMode`. Local file reads are limited to `agents.<id>.multimodal.allowedRootPaths` plus that agent's defaults. See [Multimodal Collection](multimodal.md).

Set `multimodal.storage` explicitly (`sls` / `delegatedOss` / `oss`). For SLS-backed storage, `target` needs an endpoint, project, and logstore. A project-qualified endpoint can supply the project. Only `auth.apiKey` may be reused: omit `auth` when `config.sls` has one unambiguous API Key value for the same endpoint, project, and logstore. A different destination, conflicting keys, or AK/WebTracking credentials cannot supply it. Explicit `auth` remains unchanged. Incomplete or invalid storage disables upload; it does not fall back.

`type` is one of `sls`, `delegatedOss`, or `oss`. For `sls` and `delegatedOss` you do not set a storage prefix; Pilot uses `sls://{project}/{logstore}` from `project` and `logstore`.

Minimal API Key reuse (Codex). The storage target is explicit and matches the SLS flusher; `uploadMode` turns conversion on:

```json
{
  "sls": {
    "mode": "apiKey",
    "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
    "project": "your-project",
    "logstore": "your-logstore",
    "apiKey": "your-sls-project-api-key"
  },
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "your-logstore"
      }
    }
  },
  "agents": {
    "codex": {
      "enabled": true,
      "multimodal": { "uploadMode": "all" }
    }
  }
}
```

For a different logstore, set all three target fields and add a matching `config.sls` entry or provide explicit `auth`. When `auth` is present, it must contain one complete API Key or access-key set; Pilot infers the mode if omitted.

### `type: sls`

Writes with SLS PutObject. Event URI is `sls://{project}/{logstore}/{YYYYMMDD}/{sha256}.ext`.

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "ak",
        "accessKeyId": "your-access-key-id",
        "accessKeySecret": "your-access-key-secret"
      }
    }
  }
}
```

ApiKey:

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "apiKey",
        "apiKey": "your-sls-project-api-key"
      }
    }
  }
}
```

Anonymous PutObject (the target Logstore must have anonymous multimodal writes enabled):

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "anonymous"
      }
    }
  }
}
```

Anonymous mode must be explicit, accepts no credential fields, and is supported only by `type=sls`. Anyone who can reach the Project endpoint can write objects anonymously, so use a dedicated Logstore.

### `type: delegatedOss`

Asks SLS for a presigned URL, then writes to OSS. Event URI is `oss://{bucket}/{project}/{logstore}/{YYYYMMDD}/{sha256}.ext`.

```json
{
  "multimodal": {
    "storage": {
      "type": "delegatedOss",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "apiKey",
        "apiKey": "your-sls-project-api-key"
      }
    }
  }
}
```

### `type: oss`

Writes directly to OSS. AK only.

```json
{
  "multimodal": {
    "storage": {
      "type": "oss",
      "target": {
        "endpoint": "https://oss-cn-hangzhou.aliyuncs.com",
        "storageBasePath": "oss://your-bucket/pilot-mm"
      },
      "auth": {
        "mode": "ak",
        "accessKeyId": "your-access-key-id",
        "accessKeySecret": "your-access-key-secret"
      }
    }
  }
}
```

| Setting | Description |
|---------|-------------|
| `multimodal.storage.type` | `sls`, `delegatedOss`, or `oss`. |
| `multimodal.storage.target.endpoint` | SLS or OSS regional endpoint (OSS accelerate endpoints are not supported). |
| `multimodal.storage.target.project` | SLS project for `sls` / `delegatedOss`. Required unless the target endpoint is project-qualified. An explicit empty value disables upload. |
| `multimodal.storage.target.logstore` | Required for `sls` / `delegatedOss`. Must match an SLS entry when reusing its API Key. |
| `multimodal.storage.target.storageBasePath` | Required for `oss`. Must start with `oss://`, for example `oss://bucket/prefix`. |
| `multimodal.storage.auth.mode` | `ak`, `apiKey`, or explicit `anonymous`. If omitted, inferred from explicit credentials or a matching SLS API Key; it never infers anonymous. `anonymous` is supported only by `type=sls`; `type=oss` requires `ak`. |
| `multimodal.storage.auth.accessKeyId` / `accessKeySecret` | Required when `mode=ak`. Optional `securityToken` for STS. |
| `multimodal.storage.auth.apiKey` | Required for explicit `mode=apiKey`; may be omitted with the entire `auth` block when a matching `config.sls` API Key exists. Must not be set together with access keys. |

The reuse lookup reads `config.sls` only, not inner configuration or environment overrides. If storage is omitted or invalid, text collection continues and images are not converted to `uri`.

## Configuration Topics

| Task | Guide |
|------|-------|
| Choose which agents to collect and whether message content / multimodal capture runs | [Agent Configuration](agents.md), [Multimodal Collection](multimodal.md) |
| Write normalized events to local JSONL files | [Local JSONL Output](local-jsonl-output.md) |
| Report logs to Alibaba Cloud SLS | [SLS Output](sls-output.md) |
| Report GenAI activity as OTLP traces | [Trace Output](trace-output.md) |
| POST events to a custom HTTP endpoint | [HTTP Output](http-output.md) |
| Mask API keys, access keys, private keys, database URLs, and personal sensitive data | [Data Masking](masking.md) |
| Intercept secrets in prompts and tool calls | [Local Interception](zh-CN/interceptor.md) |

## Retention

Pilot can clean up local runtime logs on a schedule.

```json
{
  "retention": {
    "enabled": true,
    "hookHistoryDays": 7,
    "hookErrorDays": 7,
    "hookDebugDays": 7,
    "outputDays": 7,
    "slsFailedDays": 7,
    "otlpFailedDays": 7,
    "metricAlarmDays": 7
  }
}
```

| Variable | Description |
|----------|-------------|
| `LOONGSUITE_PILOT_LOG_RETENTION_ENABLED` | Enables or disables retention cleanup. |
| `LOONGSUITE_PILOT_LOG_RETENTION_DAYS` | Applies one retention period to all log categories. |
| `LOONGSUITE_PILOT_LOG_RETENTION_INTERVAL_MS` | Cleanup interval. |

`otlpFailedDays` controls managed files under `logs/otlp-failed`; `metricAlarmDays`
controls managed metrics, alarms, and updater-event files under `logs/metric_alarm`.
Both default to 7 days. These streams write one file per local calendar day; there
is no per-file size rotation. During scheduled cleanup, Pilot also tries to reduce
managed OTLP failure logs to 512 MiB and managed metric/alarm logs to 256 MiB by
deleting the oldest files while always retaining today and yesterday. These are
soft cleanup targets: current files can grow beyond them between cleanup runs.
Legacy undated files use their modification date for cleanup. When scheduled
retention is disabled, neither age nor size cleanup runs. `token-usage-state.json`
remains an overwrite state file and is excluded from this policy.

## Verify Changes

After editing configuration:

```bash
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
```

Use [Local JSONL Output](local-jsonl-output.md) as the quickest way to confirm that events are being collected.

## Workspace exclusions

From the source repository, run `bash deploy/installer-opensource.sh install --exclude-workspace "/absolute/project"`. For the downloaded installer:

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && \
bash /tmp/loongsuite-pilot-installer.sh install --exclude-workspace "/absolute/project"
```

Use repeatable `--exclude-workspace "/absolute/project"` arguments with the shell installer, or `-ExcludeWorkspace "C:\private", "D:\secret"` with the Windows installer. Explicit installation arguments replace the list; omitted arguments and upgrades preserve it. Alternatively edit `config.json` and restart Pilot:

```json
{ "privacy": { "excludeWorkspaces": ["/absolute/private-project"] } }
```

An empty array disables filtering after restart. Run `loongsuite-pilot restart` after every rule edit: hooks may read the new configuration on their next invocation, while the running collector keeps its startup rules. The new rules are not globally effective during this interval. Rules match the directory and descendants, including symlink aliases, without matching sibling prefixes. Windows local paths are matched case-insensitively. Only explicit Agent working-directory/workspace metadata is used; no Git repository is required. Any excluded root in a multi-root workspace blocks the session. Unknown workspaces are allowed. Once identified as excluded, subsequent session events are dropped even after switching directories or restarting Pilot. Each rule list has separate persisted decisions; restoring an earlier list reuses its decisions. Records without a session ID are evaluated individually. If the state directory is unwritable, exclusions remain in memory and public sessions continue normally. A rate-limited diagnostic omits directory names, and later events retry persistence. Cross-process and restart continuity is not guaranteed until persistence succeeds.

Filtering applies before JSONL/SLS/HTTP/OTLP output, Codex/Qoder attachment uploads, shared Hook history writers (`writeJsonlRecords` / `appendRowsToHistory`), and both Cursor stop/deferred-response history writers. Independent file/API pipelines inspect explicit workspace metadata; plain text and records without such metadata remain allowed. This is session output control, not a filesystem access restriction: adapters may read native transcripts or Hook files to identify a workspace, and the Cursor event journal and plugin-owned native/intermediate JSONL files may be written before filtering. Existing local/remote data is not removed; accessing excluded files from another workspace is outside this feature's scope.

## Git repository collection allowlist (PoC)

On macOS and Linux, append one repository list to the `install` command of a compatible installer and package:

```bash
bash /tmp/loongsuite-pilot-installer.sh install \
  --include-repositories '["git.example.org/engineering/*","github.com/alibaba/loongsuite-pilot"]'
```

In Windows PowerShell, pass one quoted comma-separated list or JSON array to `-IncludeRepositories`.

```powershell
.\installer-opensource.ps1 install -IncludeRepositories 'git.example.org/engineering/*,github.com/alibaba/loongsuite-pilot'
```

Use `-IncludeRepositories '[]'` to deny all session content. Omitting the option preserves existing rules. Combine it with `-ExcludeWorkspace 'C:\private'` to exclude a local directory. To replace a legacy list of bare names, run `install` with explicit rules.

Any matching rule allows collection. Use only host-qualified rules to restrict collection to company repositories. Bare names such as `robin` are invalid. Replace them before upgrading. Use `*/robin.git` only if you intend to include that name on every host.

| Rule | Matches |
|---|---|
| `*.example.org/*` | Subdomains at any depth, excluding `example.org` and `notexample.org` |
| `git.example.org/*` | All repositories on that host only |
| `git.example.org/engineering/*` | The group and its subgroups, excluding `engineering-test` |
| `git.example.org/engineering/api.git` | One repository, with optional trailing `.git` |
| `*/robin.git` | That name on any host and in any group, including forks. The `.git` suffix is optional |

Only the wildcard positions shown above are supported. Omit schemes, credentials and local paths. Use a dotted, case-insensitive hostname with an explicit port for non-default ports, e.g. `git.example.org:2222/engineering/*`. Path segments are case-sensitive and use ASCII letters, digits, `.`, `_` and `-`. Supply at most 256 rules of up to 512 characters each.

Quote the argument to prevent shell expansion. The Bash installer also accepts comma-separated lists and repeated `--include-repository` options. JSON escapes are unsupported. A supplied list replaces the stored rules and preserves workspace exclusions. Omitting it retains the list. The installer rejects incompatible packages before stopping the service. Alternatively, edit `config.json` and restart Pilot. Repository scope requires `interceptor.mode` to be `none`.

```json
{
  "privacy": { "includeRepositories": ["git.example.org/engineering/*", "github.com/alibaba/loongsuite-pilot"] },
  "interceptor": { "mode": "none" }
}
```

Omit `includeRepositories` to keep the existing behavior. An explicit `[]` denies all session content. Workspace exclusions still take precedence.
If an existing `config.json` is unreadable or is not a valid JSON object, the collector does not start rather than falling back to an unscoped policy.

**Open a project directly at one Git checkout root.** For agents scoped by working directory, Pilot checks for `.git` in the declared working directory itself, including the `.git` file at a linked worktree root. It does not search ancestors or child directories. A session launched from a repository subdirectory, a non-Git parent directory that contains checkouts, or a multi-root workspace is not collected.

Pilot reads the checkout's single Git `origin` locally. For example, `git@git.example.org:engineering/api.git` and `https://git.example.org/engineering/api` both resolve to `git.example.org/engineering/api` regardless of the local folder name. Non-Git directories, missing or ambiguous origins, unknown session attribution and unsupported sources are denied.

This PoC covers attributable turns from Codex, Claude Code, and Pi Coding Agent. Codex waits for turn completion; unproven child or delegated work is excluded. Qwen Work CN requires one native session-to-project binding with the Git checkout root explicitly selected. It cannot fall back to the current directory or project name. File pipelines, Qoder API pipelines and unverified Qwen inputs are excluded.

If you separately enable Multica, Pilot still collects platform metrics, daemon health and business snapshots, even with `includeRepositories: []`. Snapshots cover the configured or discovered Multica workspaces across repositories and can include entity names and issue titles. With a repository allowlist, Pilot skips Multica log files, file stats, pprof profiles and free-text task diagnostics. Agent conversations still require a matching Git repository.

Qoder and Qoder CN use the same native transcript checks. The Stop or StopFailure Hook must provide `cwd`, `workspace_dirs`, and a request ID matching the native prompt. All declared paths must resolve to one physical checkout root, even if multiple checkouts share one origin. Pilot skips turns missing this evidence, legacy Hook histories, subagents, and unscoped CLI intercepts. Disabling Qoder CN native traces also disables its IDE and SQLite fallback inputs while the allowlist is active. Qoder Work and Qoder Work CN are separate integrations and remain excluded.

For Qoder CLI's native `--worktree` mode, the original project directory can remain in the transcript as launch metadata. Pilot treats it as such only when the native worktree binding belongs to this session, the owning Stop and turn agree on one execution root, and Git confirms that the root is a registered worktree of the original repository. The path denylist still applies to both paths. This is not a multi-root exception; other agents need their own evidence before they can handle conflicting launch metadata the same way.

Use clean Pilot state and new native sessions. The PoC does not deploy enterprise policy, authenticate the identity of a checkout, prevent the agent itself from writing native session files, or delete existing data. Pilot may still keep content-free offsets and runtime diagnostics.
