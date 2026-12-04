//! Instance-scoped registration for the native SDK host. The complete Pilot
//! continues to own its own deployment; this module never adopts its entries.
use super::agent_hooks::{codex_command_executable, sdk_hook_command};
use super::agent_owner::{self, Owner};
use super::policy::{canonical_candidate, platform_path, AgentPlan, Init};
use crate::hooks::{HookDefinition, HookManager};
use crate::types::{AgentDefinition, HookFormat, HookInsert};
use crate::updater::ActivationTransaction;
use crate::utils::json_document::{parse_json_document, JsonSyntax};
use crate::utils::{runtime_paths, source_access::private_path};
use anyhow::{ensure, Context, Result};
use fs2::FileExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const FLAG: &str = "--pilot-sdk-embedded";
const OPENCLAW_ID: &str = "loongsuite-pilot-openclaw";
const MAX_FILE: u64 = 4 * 1024 * 1024;
const CURSOR_POLICY: &str = "cursor-instance.json";
const PLUGIN_POLICY: &str = "pilot-sdk-instance.json";
pub(super) const PI_CONTROL_TARGET: &str = "managed:control:pi-coding-agent";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum Agent {
    Cursor,
    Qwen,
    OpenCode,
    OpenClaw,
    Pi,
    QoderCn,
}

impl Agent {
    pub(super) const ALL: [Self; 6] = [
        Self::Cursor,
        Self::Qwen,
        Self::OpenCode,
        Self::OpenClaw,
        Self::Pi,
        Self::QoderCn,
    ];

    pub(super) fn find(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|a| a.id() == id)
    }

    pub(super) fn id(self) -> &'static str {
        match self {
            Self::Cursor => "cursor",
            Self::Qwen => "qwen-work-cn",
            Self::OpenCode => "opencode",
            Self::OpenClaw => "openclaw",
            Self::Pi => "pi-coding-agent",
            Self::QoderCn => "qoder-cn",
        }
    }

    fn files(self) -> &'static [&'static str] {
        match self {
            Self::Cursor => &[".cursor/hooks.json"],
            Self::Qwen => &[".qwenworkcn/settings.json"],
            Self::OpenCode => &[
                ".config/opencode/opencode.jsonc",
                ".config/opencode/opencode.json",
                ".config/opencode/config.json",
            ],
            Self::OpenClaw => &[".openclaw/openclaw.json", ".openclaw/config.json"],
            Self::Pi => &[".pi/agent/settings.json"],
            Self::QoderCn => &[".qoder-cn/settings.json"],
        }
    }

    fn native(self) -> bool {
        matches!(self, Self::Cursor | Self::Qwen | Self::QoderCn)
    }

    fn control(self, init: &Init) -> Option<PathBuf> {
        match self {
            Self::Qwen => Some(managed_root(init).join("qwen-work-cn-instance.json")),
            Self::Cursor => Some(managed_root(init).join(CURSOR_POLICY)),
            Self::QoderCn => Some(managed_root(init).join("qoder-cn-instance.json")),
            _ => Some(plugin_dir(init, self).join(PLUGIN_POLICY)),
        }
    }
}

#[derive(Clone)]
pub(super) struct Deployment {
    setting: &'static str,
    channel: &'static str,
    capture: bool,
    excluded: Vec<String>,
    qwen_wakeup_policy: Option<Value>,
    conversation_access: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    settings_path: Value,
    channel: Option<String>,
    allow_conversation_access: Option<bool>,
}

impl Deployment {
    pub(super) fn parse(agent: Agent, raw: &Value, init: &Init, plan: &AgentPlan) -> Result<Self> {
        let settings: Settings = serde_json::from_value(raw.clone())?;
        let home = init
            .home_dir
            .as_deref()
            .context("managed Agent requires home_dir")?;
        let requested = platform_path(&settings.settings_path, init)?;
        private_path(&requested)?;
        let requested = canonical_candidate(&requested)?;
        let setting = agent
            .files()
            .iter()
            .copied()
            .find(|name| home.join(name) == requested)
            .context("managed settings_path must be one of this Agent's paths under home_dir")?;
        let channel = match settings.channel.as_deref() {
            None | Some("observe") => "observe",
            Some("cloud") if matches!(agent, Agent::Qwen | Agent::OpenClaw) => "cloud",
            Some("local") if matches!(agent, Agent::Qwen | Agent::OpenClaw | Agent::QoderCn) => {
                "local"
            }
            _ => anyhow::bail!("unsupported managed hook channel for {}", agent.id()),
        };
        ensure!(
            plan.pilot_host.is_none(),
            "managed SDK deployment cannot use pilot_host"
        );
        ensure!(
            settings.allow_conversation_access.is_none() || agent == Agent::OpenClaw,
            "allow_conversation_access is only available for OpenClaw"
        );
        if agent == Agent::Qwen {
            ensure!(
                plan.profile == "qwen_work_cn_trace_v1"
                    && plan.sources.iter().any(|s| s.kind == "transcript"),
                "managed Qwen Work CN requires its personal transcript source"
            );
        } else if agent == Agent::QoderCn {
            let root = home.join(".qoder-cn/projects");
            private_path(&root)?;
            ensure!(
                plan.sources
                    .iter()
                    .any(|source| source.kind == "transcript" && source.path == root),
                "managed Qoder CN requires home_dir/.qoder-cn/projects as transcript source"
            );
            ensure!(
                plan.sources.iter().all(|source| {
                    source.kind != "hook_jsonl"
                        || source.path == init.data_dir.join("logs/qoder-cn/history")
                }),
                "managed Qoder CN history must belong to this SDK instance"
            );
        } else {
            let profile =
                super::hook_history::find(agent.id()).expect("registered history profile");
            let history = init.data_dir.join(profile.history);
            private_path(&history)?;
            ensure!(
                plan.sources
                    .iter()
                    .any(|s| s.kind == "hook_jsonl" && s.path == history),
                "managed {} history source must be its SDK data_dir/{}",
                agent.id(),
                profile.history
            );
        }
        Ok(Self {
            setting,
            channel,
            capture: plan.capture_message_content.unwrap_or(true),
            excluded: plan.exclude_workspaces.clone(),
            qwen_wakeup_policy: (agent == Agent::Qwen).then(|| {
                super::runtime::qwen_wakeup_policy(
                    &plan
                        .sources
                        .iter()
                        .filter(|source| source.kind == "transcript")
                        .map(|source| source.path.as_path())
                        .collect::<Vec<_>>(),
                )
            }),
            conversation_access: settings.allow_conversation_access.unwrap_or(true),
        })
    }
}

fn managed_root(init: &Init) -> PathBuf {
    init.data_dir.join("sdk-managed")
}

fn plugin_dir(init: &Init, agent: Agent) -> PathBuf {
    managed_root(init).join("plugins").join(agent.id())
}

fn hook_binary(init: &Init) -> Result<PathBuf> {
    let binary = runtime_paths::resource_file(
        &init.resource_dir,
        if cfg!(windows) {
            "bin/loongsuite-pilot-sdk-hook.exe"
        } else {
            "bin/loongsuite-pilot-sdk-hook"
        },
    )
    .context("managed SDK deployment requires the packaged native Hook")?;
    ensure!(
        executable(&binary, agent_owner::login_owner(init)?),
        "packaged SDK Hook is not executable by the Agent login user"
    );
    Ok(binary)
}

fn executable(path: &Path, owner: Owner) -> bool {
    let Ok(meta) = runtime_paths::runtime_metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Some((uid, gid)) = owner {
            let execute = |meta: &fs::Metadata| {
                let bit = if uid == meta.uid() {
                    0o100
                } else if gid == meta.gid() {
                    0o010
                } else {
                    0o001
                };
                meta.mode() & bit != 0
            };
            return execute(&meta)
                && path.ancestors().skip(1).all(|dir| {
                    fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir() && execute(&meta))
                });
        }
        use std::os::unix::ffi::OsStrExt;
        std::ffi::CString::new(path.as_os_str().as_bytes()).is_ok_and(|path| {
            // SAFETY: as_ptr is a live NUL-terminated path; access only checks permissions.
            unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
        })
    }
    #[cfg(not(unix))]
    {
        let _ = owner;
        true
    }
}

fn read_file(path: &Path) -> Result<Option<Vec<u8>>> {
    private_path(path)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            ensure!(
                metadata.is_file(),
                "expected a regular file: {}",
                path.display()
            );
            let mut bytes = Vec::new();
            source_access_file(path)?
                .take(MAX_FILE + 1)
                .read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() as u64 <= MAX_FILE,
                "managed file exceeds the limit"
            );
            Ok(Some(bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn source_access_file(path: &Path) -> Result<File> {
    let parent = path.parent().context("managed file missing parent")?;
    Ok(crate::utils::source_access::open_under(path, parent)?)
}

fn matches_command(agent: Agent, init: &Init, event: &str, command: &str) -> bool {
    let Some(executable) = codex_command_executable(command) else {
        return false;
    };
    if executable
        .file_name()
        .and_then(|p| p.to_str())
        .is_none_or(|p| {
            !matches!(
                p,
                "loongsuite-pilot-sdk-hook" | "loongsuite-pilot-sdk-hook.exe"
            )
        })
    {
        return false;
    }
    ["observe", "local", "cloud"].into_iter().any(|channel| {
        native_command(agent, init, event, channel, &executable).is_ok_and(|v| v == command)
    })
}

fn native_command(
    agent: Agent,
    init: &Init,
    event: &str,
    channel: &str,
    binary: &Path,
) -> Result<String> {
    let wire = if agent == Agent::QoderCn {
        "qoder-cn-auto"
    } else {
        agent.id()
    };
    let command = sdk_hook_command(binary, &init.data_dir, wire, event, channel)
        .context("cannot encode SDK Hook command")?;
    Ok(format!("{command} {FLAG}"))
}

fn native_definition(agent: Agent) -> Result<crate::types::AgentHookConfig> {
    let def: AgentDefinition = serde_json::from_str(match agent {
        Agent::Cursor => include_str!("../../agents.d/cursor.json"),
        Agent::Qwen => include_str!("../../agents.d/qwen-work-cn.json"),
        Agent::QoderCn => include_str!("../../agents.d/qoder-cn.json"),
        _ => unreachable!("native Agent only"),
    })?;
    def.hook
        .context("native Agent definition missing Hook rules")
}

fn native_rows<'a>(settings: &'a Value, event: &str) -> impl Iterator<Item = &'a Value> {
    settings["hooks"][event]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|entry| {
            entry
                .get("hooks")
                .and_then(Value::as_array)
                .map_or_else(|| std::slice::from_ref(entry).iter(), |rows| rows.iter())
        })
}

fn native_event_channels(
    agent: Agent,
    rules: &crate::types::AgentHookConfig,
    channel: &str,
) -> BTreeMap<String, &'static str> {
    let mut events = rules
        .events
        .iter()
        .cloned()
        .map(|event| (event, "observe"))
        .collect::<BTreeMap<_, _>>();
    if agent == Agent::QoderCn {
        events.retain(|event, _| event == "Stop");
    }
    if matches!(agent, Agent::Qwen | Agent::QoderCn) && channel != "observe" {
        let channel = if channel == "cloud" { "cloud" } else { "local" };
        if let Some(interceptor) = &rules.interceptor {
            events.extend(
                interceptor
                    .events
                    .iter()
                    .cloned()
                    .map(|event| (event, channel)),
            );
        }
    }
    events
}

fn edit_native(agent: Agent, init: &Init, raw: &str, plan: Option<&Deployment>) -> Result<String> {
    let rule = native_definition(agent)?;
    let known = native_event_channels(agent, &rule, "cloud");
    let desired = plan
        .map(|p| native_event_channels(agent, &rule, p.channel))
        .unwrap_or_default();
    let binary = plan.map(|_| hook_binary(init)).transpose()?;
    let initial =
        parse_json_document(raw, JsonSyntax::Json).map_err(|e| anyhow::anyhow!(e.message))?;
    let mut output = if agent == Agent::Cursor && plan.is_some() {
        crate::deployment::ensure_cursor_hook_version(raw).map_err(anyhow::Error::msg)?
    } else {
        raw.to_owned()
    };
    // Do not steal another installation's command or observe the same turn twice.
    if agent == Agent::QoderCn && plan.is_some() {
        ensure!(
            !known
                .keys()
                .flat_map(|event| native_rows(&initial, event).map(move |row| (event, row)))
                .filter_map(|(event, row)| Some((
                    event,
                    row["command"]
                        .as_str()
                        .or_else(|| row["command"].get(0)?.as_str())?
                )))
                .any(
                    |(event, command)| !matches_command(agent, init, event, command)
                        && (command.contains("qodercn-loongsuite-pilot-hook")
                            || command.contains("--agent qoder-cn-auto"))
                ),
            "Qoder CN already registers a different Pilot Hook"
        );
    }
    for event in known.keys() {
        let owned: Vec<_> = native_rows(&initial, event)
            .filter_map(|row| row["command"].as_str())
            .filter(|cmd| matches_command(agent, init, event, cmd))
            .collect();
        let want = desired
            .get(event)
            .zip(binary.as_deref())
            .map(|(channel, binary)| native_command(agent, init, event, channel, binary))
            .transpose()?;
        if want.is_none() && owned.is_empty() {
            continue;
        }
        let build = |command: String, replacements: Vec<String>| HookDefinition {
            agent_id: agent.id().into(),
            settings_path: String::new(),
            settings_syntax: rule.settings_syntax,
            hook_json_path: vec!["hooks".into(), event.clone()],
            hook_command: command,
            exec_args: None,
            matcher: rule.matcher.clone(),
            history_dir: None,
            replace_hook_commands: Some(replacements),
            use_nested_format: Some(rule.format == HookFormat::Nested),
            shell: None,
            timeout: Some(4.0),
            insert: desired
                .get(event)
                .filter(|c| **c != "observe")
                .map(|_| HookInsert::Head),
        };
        if let Some(want) = want {
            // Keep a matching handler and its position on an idempotent update.
            // Duplicated handlers are repaired by removing all exact copies.
            let mut replaced: Vec<_> = owned
                .iter()
                .copied()
                .filter(|old| *old != want)
                .map(str::to_owned)
                .collect();
            if owned.iter().filter(|old| **old == want).count() > 1 {
                replaced.push(want.clone());
            }
            output = HookManager::edit_hook(&output, &build(want, replaced), false)
                .map_err(anyhow::Error::msg)?;
        } else {
            output = HookManager::edit_hook(
                &output,
                &build(
                    owned[0].into(),
                    owned.iter().map(|v| (*v).to_owned()).collect(),
                ),
                true,
            )
            .map_err(anyhow::Error::msg)?;
        }
    }
    Ok(output)
}

fn spec(entry: &Value) -> Option<&str> {
    entry
        .as_str()
        .or_else(|| entry.as_array()?.first()?.as_str())
}

fn plugin_spec(init: &Init, agent: Agent) -> Result<String> {
    let mut directory = plugin_dir(init, agent);
    if agent == Agent::Pi {
        directory.push("index.mjs");
    }
    let path = super::agent_hooks::codex_shell_path(&directory).into_owned();
    if agent == Agent::OpenCode {
        return reqwest::Url::from_file_path(path)
            .map(|url| url.to_string())
            .map_err(|_| anyhow::anyhow!("invalid OpenCode SDK plug-in location"));
    }
    Ok(path
        .to_str()
        .context("SDK plug-in path is not UTF-8")?
        .into())
}

fn openclaw_entry(plan: &Deployment) -> Value {
    if plan.conversation_access {
        json!({"enabled":true,"hooks":{"allowConversationAccess":true}})
    } else {
        json!({"enabled":true})
    }
}

fn list_mut<'a>(object: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>> {
    ensure!(
        object.is_object(),
        "plug-in configuration parent must be an object"
    );
    let value = object
        .as_object_mut()
        .unwrap()
        .entry(key)
        .or_insert(json!([]));
    value
        .as_array_mut()
        .with_context(|| format!("{key} must be an array"))
}

fn object_mut<'a>(object: &'a mut Value, key: &str) -> Result<&'a mut Value> {
    ensure!(
        object.is_object(),
        "plug-in configuration parent must be an object"
    );
    let value = object
        .as_object_mut()
        .unwrap()
        .entry(key)
        .or_insert(json!({}));
    ensure!(value.is_object(), "{key} must be an object");
    Ok(value)
}

fn edit_opencode(settings: &mut Value, own: &str, active: bool) -> Result<()> {
    let keys = ["plugin", "plugins"];
    let primary = if settings.get("plugin").is_none() && settings["plugins"].is_array() {
        "plugins"
    } else {
        "plugin"
    };
    for key in keys {
        if settings.get(key).is_none() && !(active && key == primary) {
            continue;
        }
        let entries = list_mut(settings, key)?;
        if active {
            ensure!(
                !entries.iter().filter_map(spec).any(|s| {
                    let s = s.replace('\\', "/");
                    s != own
                        && (s.ends_with("/plugins/opencode")
                            || s.ends_with("/plugins/opencode/plugin.mjs")
                            || s == "loongsuite-pilot-opencode")
                }),
                "OpenCode already registers another Pilot plug-in"
            );
        }
        let mut found = false;
        entries.retain(|v| {
            if spec(v) != Some(own) {
                true
            } else if active && key == primary && !found {
                found = true;
                true
            } else {
                false
            }
        });
        if active && key == primary && !found {
            entries.push(json!(own));
        }
    }
    Ok(())
}

fn edit_pi(settings: &mut Value, own: &str, active: bool) -> Result<()> {
    if !active && settings.get("extensions").is_none() {
        return Ok(());
    }
    let entries = list_mut(settings, "extensions")?;
    if active {
        ensure!(
            !entries.iter().filter_map(spec).any(|value| {
                value != own
                    && value
                        .replace('\\', "/")
                        .ends_with("/plugins/pi-coding-agent/index.mjs")
            }),
            "Pi already registers another Pilot extension"
        );
    }
    let mut found = false;
    entries.retain(|entry| {
        let matches = spec(entry) == Some(own);
        let keep = !matches || (active && !found);
        found |= matches;
        keep
    });
    if active && !found {
        entries.push(json!(own));
    }
    Ok(())
}

fn openclaw_receipt(
    settings: &mut Value,
    own: &str,
    previous: Option<&Value>,
    plan: Option<&Deployment>,
) -> Result<Value> {
    let allow_added = previous.is_some_and(|v| v["allow_added"] == true);
    let original = previous.and_then(|v| v.get("entry"));
    let another_install = settings["plugins"]["installs"].get(OPENCLAW_ID).is_some()
        || settings
            .pointer("/plugins/load/paths")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|p| {
                let p = p.replace('\\', "/");
                p != own.replace('\\', "/")
                    && (p.ends_with("/plugins/openclaw")
                        || p.ends_with("/plugins/openclaw/plugin.mjs"))
            });
    let Some(plan) = plan else {
        if let Some(paths) = settings
            .pointer_mut("/plugins/load/paths")
            .and_then(Value::as_array_mut)
        {
            paths.retain(|p| p != own);
        }
        // Never create config sections during removal, or withdraw the fixed
        // ID's trust if the entry was edited or referenced by another install.
        if !another_install
            && original.is_some_and(|v| v == &settings["plugins"]["entries"][OPENCLAW_ID])
        {
            settings["plugins"]["entries"]
                .as_object_mut()
                .expect("owned entry")
                .remove(OPENCLAW_ID);
            if allow_added {
                if let Some(allow) = settings
                    .pointer_mut("/plugins/allow")
                    .and_then(Value::as_array_mut)
                {
                    if let Some(index) = allow.iter().position(|v| v == OPENCLAW_ID) {
                        allow.remove(index);
                    }
                }
            }
        }
        return Ok(Value::Null);
    };
    ensure!(
        !another_install,
        "OpenClaw already registers another Pilot plug-in"
    );
    let plugins = object_mut(settings, "plugins")?;
    ensure!(
        plugins["enabled"] != false,
        "OpenClaw plug-ins are disabled by the user"
    );
    ensure!(
        !plugins["deny"]
            .as_array()
            .is_some_and(|items| items.iter().any(|v| v == OPENCLAW_ID)),
        "OpenClaw denies this plug-in"
    );
    let paths = list_mut(object_mut(plugins, "load")?, "paths")?;
    let mut kept = false;
    paths.retain(|p| {
        if p != own {
            true
        } else if !kept {
            kept = true;
            true
        } else {
            false
        }
    });
    if !kept {
        paths.push(json!(own));
    }
    let entries = object_mut(plugins, "entries")?.as_object_mut().unwrap();
    let existing = entries.get(OPENCLAW_ID);
    ensure!(
        existing.is_none() || existing == original,
        "OpenClaw's fixed Pilot plug-in ID is already registered or was edited by its owner"
    );
    let entry = openclaw_entry(plan);
    entries.insert(OPENCLAW_ID.into(), entry.clone());
    let mut allow_added = allow_added;
    if let Some(allow) = plugins.get_mut("allow") {
        let allow = allow
            .as_array_mut()
            .context("OpenClaw plugins.allow must be an array")?;
        if !allow.is_empty() && !allow.iter().any(|item| item == OPENCLAW_ID) {
            allow.push(json!(OPENCLAW_ID));
            allow_added = true;
        }
    }
    Ok(json!({"entry":entry,"allow_added":allow_added}))
}

// Keys and paths are compiled/derived from init, not from the recovery journal.
pub(super) fn recovery_targets(init: &Init) -> Result<BTreeMap<String, PathBuf>> {
    let mut result = BTreeMap::new();
    if let Some(home) = &init.home_dir {
        for agent in Agent::ALL {
            for (index, name) in agent.files().iter().enumerate() {
                result.insert(setting_key(agent, index), home.join(name));
            }
            if let Some(path) = agent.control(init) {
                result.insert(control_key(agent), path);
            }
        }
        for agent in [Agent::OpenCode, Agent::OpenClaw, Agent::Pi] {
            for asset in crate::deployment::embedded_plugin_files(agent.id())? {
                result.insert(
                    asset_key(asset),
                    managed_root(init).join("plugins").join(asset),
                );
            }
        }
    }
    Ok(result)
}

fn asset_key(asset: &str) -> String {
    format!("managed:asset:{asset}")
}
fn control_key(agent: Agent) -> String {
    format!("managed:control:{}", agent.id())
}
fn setting_key(agent: Agent, index: usize) -> String {
    format!("managed:setting:{}:{index}", agent.id())
}

pub(super) type Deployments = BTreeMap<Agent, Deployment>;

pub(super) enum Update<'a> {
    All {
        desired: &'a Deployments,
        previous: &'a Deployments,
    },
    Clear(Agent),
}
impl<'a> Update<'a> {
    pub(super) fn selection(
        &self,
        empty: &'a Deployments,
    ) -> (&'a Deployments, &'a Deployments, Option<Agent>) {
        match self {
            Self::All { desired, previous } => (desired, previous, None),
            Self::Clear(agent) => (empty, empty, Some(*agent)),
        }
    }
}
pub(super) fn locks(
    init: &Init,
    desired: &Deployments,
    previous: &Deployments,
    only: Option<Agent>,
) -> Result<Vec<File>> {
    let Some(home) = &init.home_dir else {
        return Ok(Vec::new());
    };
    let owner = agent_owner::login_owner(init)?;
    let mut settings = BTreeSet::new();
    for agent in Agent::ALL
        .into_iter()
        .filter(|a| only.is_none_or(|one| one == *a))
    {
        let control = agent
            .control(init)
            .as_deref()
            .map(read_file)
            .transpose()?
            .flatten()
            .map(|bytes| parse_control(agent, &bytes))
            .transpose()?;
        for name in agent.files() {
            let path = home.join(name);
            let requested = desired.get(&agent).is_some_and(|p| p.setting == *name);
            let was_managed = (agent.native()
                && previous.get(&agent).is_some_and(|p| p.setting == *name))
                || control
                    .as_ref()
                    .is_some_and(|v| v["enabled"] == true && v["settings"] == *name);
            if !requested && !was_managed && only.is_none() {
                continue;
            }
            if !requested && !path.try_exists()? {
                continue;
            }
            private_path(&path)?;
            if requested {
                agent_owner::ensure_dir(
                    path.parent().context("SDK settings path lacks parent")?,
                    home,
                    owner,
                )?;
            }
            let mut lock = path.into_os_string();
            lock.push(".loongsuite-pilot.lock");
            settings.insert(PathBuf::from(lock));
        }
    }
    settings
        .into_iter()
        .map(|path| {
            private_path(&path)?;
            let mut options = OpenOptions::new();
            options.read(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let file = match options.create_new(true).open(&path) {
                Ok(file) => {
                    crate::utils::file_ownership::set_owner(&file, owner)?;
                    file
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    options.create_new(false).open(&path)?
                }
                Err(error) => return Err(error.into()),
            };
            ensure!(
                file.metadata()?.is_file(),
                "managed settings lock is not a regular file"
            );
            let until = Instant::now() + Duration::from_secs(2);
            loop {
                match file.try_lock_exclusive() {
                    Ok(()) => return Ok(file),
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < until =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => return Err(error).context("managed Agent settings are locked"),
                }
            }
        })
        .collect()
}

struct Edit {
    path: PathBuf,
    before: Option<Vec<u8>>,
    after: Vec<u8>,
}
#[derive(Default)]
pub(super) struct Edits {
    files: BTreeMap<String, Edit>,
    fence_pi: bool,
}

impl Edits {
    fn stage(&mut self, key: String, path: PathBuf, before: Option<Vec<u8>>, after: Vec<u8>) {
        if before.as_deref() != Some(after.as_slice()) {
            self.files.insert(
                key,
                Edit {
                    path,
                    before,
                    after,
                },
            );
        }
    }

    pub(super) fn targets(&self) -> impl Iterator<Item = (String, PathBuf)> + '_ {
        self.files
            .iter()
            .map(|(id, edit)| (id.clone(), edit.path.clone()))
    }

    pub(super) fn write(&self, tx: &mut ActivationTransaction, owner: Owner) -> Result<()> {
        for (id, edit) in &self.files {
            if id != PI_CONTROL_TARGET {
                write_edit(tx, owner, id, edit)?;
            }
        }
        Ok(())
    }

    pub(super) fn fence_pi_writes(
        &self,
        init: &Init,
        owner: Owner,
    ) -> Result<Option<rusqlite::Connection>> {
        (self.fence_pi || self.files.contains_key(PI_CONTROL_TARGET))
            .then(|| lock_pi_history(init, owner))
            .transpose()
    }

    pub(super) fn write_pi_control(
        &self,
        tx: &mut ActivationTransaction,
        owner: Owner,
    ) -> Result<()> {
        if let Some(edit) = self.files.get(PI_CONTROL_TARGET) {
            write_edit(tx, owner, PI_CONTROL_TARGET, edit)?;
        }
        Ok(())
    }
}

fn write_edit(tx: &mut ActivationTransaction, owner: Owner, id: &str, edit: &Edit) -> Result<()> {
    ensure!(
        tx.original_bytes(id)?.as_ref() == edit.before.as_ref(),
        "managed config was edited while preparing policy: {id}"
    );
    tx.write_preserving_metadata(id, &edit.after, 0o600, owner)
}

pub(super) fn lock_pi_history(init: &Init, owner: Owner) -> Result<rusqlite::Connection> {
    // The packaged extension holds this same SQLite transaction across its
    // final policy read and append, even if the OS pauses its process there.
    let profile = super::hook_history::find(Agent::Pi.id()).expect("Pi history profile");
    let dir = init.data_dir.join(profile.history);
    if owner.is_some() {
        agent_owner::ensure_dir(&dir, &init.data_dir, owner)?;
    } else {
        // If Pi has not started yet, provision the same private directory
        // its extension would create. Do not change existing permissions.
        private_path(&dir)?;
        let mut dirs = fs::DirBuilder::new();
        dirs.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.create(&dir)?;
    }
    crate::utils::raw_source::gate_with_owner(&dir, Duration::from_secs(2), owner)
        .context("cannot fence Pi raw history writes; retry the policy update")
}

fn parse_config(raw: &str, syntax: JsonSyntax) -> Result<Value> {
    let value = parse_json_document(raw, syntax).map_err(|e| anyhow::anyhow!(e.message))?;
    ensure!(value.is_object(), "Agent settings must be an object");
    Ok(value)
}

fn parse_control(agent: Agent, bytes: &[u8]) -> Result<Value> {
    match serde_json::from_slice(bytes) {
        Ok(value) => Ok(value),
        Err(_) if agent.native() => Ok(Value::Null),
        Err(error) => Err(error.into()),
    }
}

fn control_payload(agent: Agent, init: &Init, plan: &Deployment) -> Value {
    let mut control = json!({"schema":1,"enabled":true,"settings":plan.setting,
        "capture":plan.capture,"excluded":plan.excluded,"userId":init.user_id});
    if agent == Agent::Cursor {
        control["agents"] = json!({"cursor":{"captureMessageContent":plan.capture}});
        control["privacy"] = json!({"excludeWorkspaces":plan.excluded});
    }
    control
}

fn plugin_control_payload(agent: Agent, init: &Init, plan: &Deployment) -> Result<Value> {
    let mut control = control_payload(agent, init, plan);
    control["channel"] = json!(plan.channel);
    if plan.channel != "observe" {
        control["hook"] = json!(super::agent_hooks::codex_shell_path(&hook_binary(init)?));
    }
    Ok(control)
}

// Remember a capture blackout even if Pi sees only the policy on either
// side of it (or starts a new process after re-enable). This is a receipt,
// not a counter; repeated equivalent policies leave the file unchanged.
fn pi_capture_revocation(prior: &Value, allows_content: bool) -> Option<uuid::Uuid> {
    let previous = prior["captureRevocation"]
        .as_str()
        .and_then(|value| uuid::Uuid::parse_str(value).ok());
    let allowed_before = prior["enabled"] == true && prior["capture"] == true;
    if (allowed_before && !allows_content)
        || (previous.is_none() && (!prior.is_null() && !allowed_before || !allows_content))
    {
        Some(uuid::Uuid::new_v4())
    } else {
        previous
    }
}

pub(super) fn prepare(
    init: &Init,
    desired: &Deployments,
    previous: &Deployments,
    only: Option<Agent>,
) -> Result<Edits> {
    let mut edits = Edits::default();
    let Some(home) = &init.home_dir else {
        return Ok(edits);
    };
    for agent in Agent::ALL
        .into_iter()
        .filter(|agent| only.is_none_or(|one| *agent == one))
    {
        let plan = desired.get(&agent);
        let control_path = agent.control(init);
        let control_before = control_path
            .as_deref()
            .map(read_file)
            .transpose()?
            .flatten();
        if agent == Agent::Pi {
            // Even a byte-identical deny may be the first safe application
            // after upgrading a host that did not fence in-flight writes.
            edits.fence_pi = plan.map_or_else(
                || control_before.is_some() || previous.contains_key(&agent),
                |plan| !plan.capture,
            );
        }
        let prior_control: Value = control_before
            .as_deref()
            .map(|bytes| parse_control(agent, bytes))
            .transpose()?
            .unwrap_or(Value::Null);
        let known_native = previous.get(&agent).filter(|_| agent.native());
        if plan.is_none()
            && prior_control["enabled"] != true
            && known_native.is_none()
            && only.is_none()
        {
            continue;
        }
        let mut receipt = Value::Null;
        let is_plugin = !agent.native();
        let own_spec = is_plugin.then(|| plugin_spec(init, agent)).transpose()?;
        for (index, name) in agent.files().iter().enumerate() {
            let active = plan.filter(|p| p.setting == *name);
            let registered = (prior_control["enabled"] == true
                && prior_control["settings"] == *name)
                || known_native.is_some_and(|p| p.setting == *name);
            if active.is_none() && !registered && only.is_none() {
                continue;
            }
            let path = home.join(name);
            let before = read_file(&path)?;
            if before.is_none() && active.is_none() {
                continue;
            }
            let raw = before
                .as_deref()
                .map(std::str::from_utf8)
                .transpose()?
                .unwrap_or("{}\n");
            let raw = if raw.trim_start_matches('\u{feff}').trim().is_empty() {
                "{}\n"
            } else {
                raw
            };
            let ours_before =
                prior_control["enabled"] == true && prior_control["settings"] == *name;
            if active.is_none()
                && !ours_before
                && !(if is_plugin {
                    raw.contains("sdk-managed")
                } else {
                    raw.contains(FLAG)
                })
            {
                continue;
            }
            let next = if let Some(own) = &own_spec {
                let syntax = JsonSyntax::Jsonc;
                let initial = parse_config(raw, syntax)?;
                let mut next = initial.clone();
                if agent == Agent::OpenCode {
                    edit_opencode(&mut next, own, active.is_some())?;
                } else if agent == Agent::Pi {
                    edit_pi(&mut next, own, active.is_some())?;
                } else {
                    if active.is_some() {
                        ensure!(
                            !next
                                .pointer("/plugins/installs")
                                .is_some_and(|v| v.get(OPENCLAW_ID).is_some()),
                            "OpenClaw has an existing install for the fixed Pilot plug-in ID"
                        );
                    }
                    let result = openclaw_receipt(
                        &mut next,
                        own,
                        ours_before.then(|| &prior_control["registration"]),
                        active,
                    )?;
                    if active.is_some() {
                        receipt = result;
                    }
                }
                let mut output = raw.strip_prefix('\u{feff}').unwrap_or(raw).to_owned();
                crate::deployment::patch_plugin_json(&mut output, &mut Vec::new(), &initial, &next);
                if raw.starts_with('\u{feff}') {
                    output.insert(0, '\u{feff}');
                }
                ensure!(
                    parse_config(&output, syntax)? == next,
                    "plug-in config patch is not lossless"
                );
                output
            } else {
                edit_native(agent, init, raw, active)?
            };
            if active.is_some() || next != raw {
                edits.stage(setting_key(agent, index), path, before, next.into_bytes());
            }
        }
        if let Some(path) = control_path {
            if let Some(plan) = plan {
                let mut control = if is_plugin {
                    let mut control = plugin_control_payload(agent, init, plan)?;
                    control["registration"] = receipt;
                    for relative in crate::deployment::embedded_plugin_files(agent.id())? {
                        let source = runtime_paths::resource_file(
                            &init.resource_dir,
                            &format!("assets/plugins/{relative}"),
                        )
                        .with_context(|| {
                            format!("packaged {} plug-in asset {relative}", agent.id())
                        })?;
                        let target = managed_root(init).join("plugins").join(relative);
                        edits.stage(
                            asset_key(relative),
                            target.clone(),
                            read_file(&target)?,
                            read_file(&source)?.context("plug-in asset disappeared")?,
                        );
                    }
                    control
                } else {
                    control_payload(agent, init, plan)
                };
                if agent == Agent::Pi {
                    if let Some(epoch) = pi_capture_revocation(&prior_control, plan.capture) {
                        control["captureRevocation"] = json!(epoch.to_string());
                    }
                }
                edits.stage(
                    control_key(agent),
                    path,
                    control_before,
                    serde_json::to_vec(&control)?,
                );
            } else if control_before.is_some() {
                let mut control = json!({"schema":1,"enabled":false});
                if agent == Agent::Pi {
                    if let Some(epoch) = pi_capture_revocation(&prior_control, false) {
                        control["captureRevocation"] = json!(epoch.to_string());
                    }
                }
                edits.stage(
                    control_key(agent),
                    path,
                    control_before,
                    serde_json::to_vec(&control)?,
                );
            }
        }
    }
    Ok(edits)
}

// Create only SDK-owned resource directories, after all resources and settings
// have been validated. For a root host the Agent can read these 0600 files.
pub(super) fn prepare_resource_dirs(init: &Init, edits: &Edits, owner: Owner) -> Result<()> {
    if owner.is_none() {
        return Ok(());
    }
    let root = managed_root(init);
    for (_, path) in edits.targets().filter(|(_, path)| path.starts_with(&root)) {
        agent_owner::ensure_dir(
            path.parent().context("managed resource has no parent")?,
            &init.data_dir,
            owner,
        )?;
    }
    Ok(())
}

fn inspect_native(init: &Init, agent: Agent, desired: Option<&Deployment>) -> Result<Value> {
    let rule = native_definition(agent)?;
    let expected = desired
        .map(|plan| native_event_channels(agent, &rule, plan.channel))
        .unwrap_or_default();
    let binary = desired.and_then(|_| hook_binary(init).ok());
    let settings = init
        .home_dir
        .as_ref()
        .map(|home| home.join(agent.files()[0]));
    let raw = settings.as_deref().map(read_file).transpose()?.flatten();
    let config = raw
        .as_deref()
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .and_then(|text| parse_config(text, JsonSyntax::Json).ok());
    let settings_ok = config
        .as_ref()
        .is_some_and(|value| agent != Agent::Cursor || value["version"] == 1);
    let mut registrations = Vec::new();
    let mut missing_events = Vec::new();
    for event in native_event_channels(agent, &rule, "cloud").keys() {
        let mut matching = 0usize;
        let mut registered = 0usize;
        let want = expected
            .get(event)
            .zip(binary.as_deref())
            .map(|(channel, path)| native_command(agent, init, event, channel, path))
            .transpose()?;
        for row in config.iter().flat_map(|value| native_rows(value, event)) {
            let Some(command) = row["command"]
                .as_str()
                .filter(|cmd| matches_command(agent, init, event, cmd))
            else {
                continue;
            };
            registered += 1;
            let usable = settings_ok
                && want.as_deref() == Some(command)
                && (agent != Agent::Qwen || row["type"] == "command");
            matching += usize::from(usable);
            registrations.push(
                json!({"settings_path":settings,"event":event,"command":command,"usable":usable}),
            );
        }
        if expected.contains_key(event) && (matching != 1 || registered != 1) {
            missing_events.push(event.clone());
        }
    }
    let control_ok = if let Some(plan) = desired {
        let matches = |path: &Path, expected: &Value| -> Result<bool> {
            Ok(read_file(path)?
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
                .is_some_and(|config| config == *expected))
        };
        let path = agent
            .control(init)
            .context("native Hook missing control path")?;
        matches(&path, &control_payload(agent, init, plan))?
            && match &plan.qwen_wakeup_policy {
                Some(expected) => matches(
                    &init.data_dir.join("wakeups/qwen-work-cn-policy.json"),
                    expected,
                )?,
                None => true,
            }
    } else {
        false
    };
    let state = if desired.is_some()
        && control_ok
        && missing_events.is_empty()
        && registrations.iter().all(|value| value["usable"] == true)
    {
        "deployed"
    } else if desired.is_some() || !registrations.is_empty() {
        "partial"
    } else {
        "disabled"
    };
    Ok(
        json!({"agent":agent.id(),"state":state,"registrations":registrations,
        "control_ok":control_ok,"hook_executable":binary.is_some(),
        "missing_events":missing_events}),
    )
}

pub(super) fn inspect(init: &Init, agent: Agent, desired: Option<&Deployment>) -> Result<Value> {
    if agent.native() {
        return inspect_native(init, agent, desired);
    }
    let mut records = Vec::new();
    let own = plugin_spec(init, agent)?;
    let mut control_ok = false;
    let mut assets_ok = false;
    if let Some(plan) = desired {
        let path = agent
            .control(init)
            .context("managed plug-in missing control path")?;
        let actual = read_file(&path)?.and_then(|raw| serde_json::from_slice::<Value>(&raw).ok());
        if let (Some(mut actual @ Value::Object(_)), Ok(expected)) =
            (actual, plugin_control_payload(agent, init, plan))
        {
            // The OpenClaw cleanup receipt is not a runtime setting.
            actual.as_object_mut().unwrap().remove("registration");
            let capture_receipt_valid = if agent == Agent::Pi {
                actual
                    .as_object_mut()
                    .unwrap()
                    .remove("captureRevocation")
                    .is_none_or(|epoch| {
                        epoch.as_str().is_some_and(|text| {
                            uuid::Uuid::parse_str(text).is_ok_and(|id| id.to_string() == text)
                        })
                    })
            } else {
                true
            };
            control_ok = capture_receipt_valid && actual == expected;
        }
        assets_ok = crate::deployment::embedded_plugin_files(agent.id())?
            .iter()
            .all(|file| {
                runtime_paths::resource_file(&managed_root(init), &format!("plugins/{file}"))
                    .is_ok()
            });
    }
    if let Some(home) = &init.home_dir {
        for name in agent.files() {
            let path = home.join(name);
            let Some(raw) = read_file(&path)? else {
                continue;
            };
            let Some(settings) = std::str::from_utf8(&raw)
                .ok()
                .and_then(|raw| parse_config(raw, JsonSyntax::Jsonc).ok())
            else {
                continue;
            };
            let entries = if agent == Agent::OpenCode {
                ["plugin", "plugins"]
                    .iter()
                    .flat_map(|key| settings[key].as_array().into_iter().flatten())
                    .filter(|value| spec(value) == Some(own.as_str()))
                    .count()
            } else if agent == Agent::Pi {
                settings["extensions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|value| spec(value) == Some(own.as_str()))
                    .count()
            } else {
                settings
                    .pointer("/plugins/load/paths")
                    .and_then(Value::as_array)
                    .map_or(0, |paths| {
                        paths.iter().filter(|path| *path == own.as_str()).count()
                    })
            };
            if entries != 0 {
                let usable = entries == 1
                    && control_ok
                    && assets_ok
                    && desired.is_some_and(|plan| {
                        plan.setting == *name
                            && (agent != Agent::OpenClaw || openclaw_enabled(&settings, plan))
                    });
                records.push(
                    json!({"settings_path":path,"plugin":own,"entries":entries,"usable":usable}),
                );
            }
        }
    }
    let state = if records.len() == 1 && records[0]["usable"] == true {
        "deployed"
    } else if desired.is_some() || !records.is_empty() {
        "partial"
    } else {
        "disabled"
    };
    Ok(
        json!({"agent":agent.id(),"state":state,"registrations":records,
        "control_ok":control_ok,"assets_ok":assets_ok}),
    )
}

fn openclaw_enabled(settings: &Value, plan: &Deployment) -> bool {
    let plugins = &settings["plugins"];
    let entry = &plugins["entries"][OPENCLAW_ID];
    plugins.get("enabled").is_none_or(|value| value == true)
        && plugins["installs"].get(OPENCLAW_ID).is_none()
        && entry["enabled"] == true
        && entry["hooks"]
            .get("allowConversationAccess")
            .map_or(!plan.conversation_access, |value| {
                value == plan.conversation_access
            })
        && plugins.get("deny").is_none_or(|value| {
            value
                .as_array()
                .is_some_and(|list| !list.iter().any(|id| id == OPENCLAW_ID))
        })
        && plugins.get("allow").is_none_or(|value| {
            value
                .as_array()
                .is_some_and(|list| list.is_empty() || list.iter().any(|id| id == OPENCLAW_ID))
        })
}
