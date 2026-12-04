//! Existing host plug-in history formats that can run under the SDK.
use super::outbox::{LegacyCheckpointHandoff, Outbox, ShellCheckpoint};
pub(crate) use super::policy::canonical_candidate as canonical_data_dir;
use super::policy::{Init, Policy};
use crate::checkpoints::{key_in_namespace, InputState, StateStore};
use crate::inputs::base::HostedInput;
use crate::inputs::rest_support::{has_usable_hook_log_cursor, HookInputOptions, SdkHookBody};
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Arc;

type HookBuilder = fn(HookInputOptions) -> Arc<HostedInput<SdkHookBody>>;

#[derive(Clone, Copy)]
pub(crate) enum Reader {
    Hook(HookBuilder),
    Dsh,
    Hermes,
    QoderCn,
}

pub(crate) struct HookHistoryProfile {
    pub agent: &'static str,
    pub listener: &'static str,
    pub profile: &'static str,
    pub history: &'static str,
    pub reader: Reader,
}

pub(crate) const PROFILES: &[HookHistoryProfile] = &[
    HookHistoryProfile {
        agent: "opencode",
        listener: "opencode-log",
        profile: "opencode_plugin_v1",
        history: "logs/opencode",
        reader: Reader::Hook(|options| {
            crate::inputs::opencode_log::OpenCodeLogInput::new(options).sdk_hosted()
        }),
    },
    HookHistoryProfile {
        agent: "openclaw",
        listener: "openclaw-plugin-log",
        profile: "openclaw_plugin_v1",
        history: "logs/openclaw",
        reader: Reader::Hook(|options| {
            crate::inputs::openclaw_plugin::OpenClawPluginInput::new(
                crate::inputs::openclaw_plugin::OpenClawPluginInputOptions {
                    state_store: options.state_store,
                    log_dir: options.log_dir,
                    log_prefix: options.log_prefix,
                    poll_interval_ms: options.poll_interval_ms,
                    data_dir: None,
                },
            )
            .sdk_hosted()
        }),
    },
    HookHistoryProfile {
        agent: "cursor",
        listener: "cursor-hook",
        profile: "cursor_hook_v1",
        history: "logs/cursor/history",
        reader: Reader::Hook(|options| {
            crate::inputs::cursor_hook::CursorHookInput::new(options).sdk_hosted()
        }),
    },
    HookHistoryProfile {
        agent: "claude-code",
        listener: "claude-code-log",
        profile: "claude_code_hook_v1",
        history: "logs/claude-code",
        reader: Reader::Hook(|options| {
            crate::inputs::claude_code_log::ClaudeCodeLogInput::new(options).sdk_hosted()
        }),
    },
    HookHistoryProfile {
        agent: "pi-coding-agent",
        listener: "pi-coding-agent-log",
        profile: "pi_coding_agent_plugin_v1",
        history: "logs/pi-coding-agent",
        reader: Reader::Hook(|options| {
            use crate::inputs::pi_coding_agent_log::{
                PiCodingAgentLogInput, PiCodingAgentLogInputOptions,
            };
            PiCodingAgentLogInput::new(PiCodingAgentLogInputOptions {
                state_store: options.state_store,
                log_dir: options.log_dir,
                log_prefix: options.log_prefix,
                poll_interval_ms: options.poll_interval_ms,
                data_dir: None,
                // This authorized source is scoped to Pi. Other clients can load
                // Pi's extension, but their records are not covered by this policy.
                agent_enabled: Some(Arc::new(|agent| agent == "pi-coding-agent")),
            })
            .sdk_hosted()
        }),
    },
    HookHistoryProfile {
        agent: "dsh",
        listener: "dsh-log",
        profile: "dsh_plugin_v1",
        history: "logs/dsh",
        reader: Reader::Dsh,
    },
    HookHistoryProfile {
        agent: "hermes-agent",
        listener: "hermes-agent-log",
        profile: "hermes_plugin_v1",
        history: "logs/hermes-agent",
        reader: Reader::Hermes,
    },
    HookHistoryProfile {
        agent: "qoder-cn",
        listener: "qoder-cn-trace",
        profile: "qoder_cn_trace_v1",
        history: "logs/qoder-cn/history",
        reader: Reader::QoderCn,
    },
];

pub(crate) fn find(agent: &str) -> Option<&'static HookHistoryProfile> {
    PROFILES.iter().find(|profile| profile.agent == agent)
}

pub(crate) const PRIVACY_POLICY_FIELD: &str = "agent.pilot.hook_history.privacy_policy";
pub(crate) const NATIVE_SESSION_FIELD: &str = "agent.pilot.hook_history.native_session";
pub(crate) const TRACE_CHECKED_FIELD: &str = "agent.pilot.hook_history.trace_checked";

impl HookHistoryProfile {
    pub(crate) fn source_kind(&self) -> &'static str {
        match self.reader {
            Reader::Dsh | Reader::Hermes => "session_jsonl",
            _ => "hook_jsonl",
        }
    }

    pub(crate) fn per_file_cursor(&self) -> bool {
        self.source_kind() == "session_jsonl"
    }

    pub(crate) fn record_scoped_delivery(&self) -> bool {
        self.per_file_cursor() || self.agent == "claude-code"
    }

    pub(crate) fn file_cursor_validator(&self) -> fn(&InputState) -> bool {
        if self.agent == "hermes-agent" {
            usable_hermes_file_cursor
        } else {
            usable_file_cursor
        }
    }

    pub(crate) fn normalize_exported_cursor(&self, state: InputState) -> InputState {
        if self.agent == "hermes-agent" && unread_hermes_file(&state) {
            state.with_last_offset(0.0)
        } else {
            state
        }
    }

    pub(crate) fn extend_policy_sources(&self, policy: &mut Value, home: &Path) {
        self.allow_cursor_transcripts(policy, home);
        if self.agent != "qoder-cn" {
            return;
        }
        use crate::inputs::qoder_trace::qoder_cn_db_candidates;
        let config = &mut policy["hcd"]["agent_configs"][self.agent]["collection"];
        let data = PathBuf::from(
            config["pilot_host"]["data_dir"]
                .as_str()
                .expect("Pilot data"),
        );
        let roots = [
            ("transcript", home.join(".qoder-cn")),
            ("segments", home.join(".qoder-cn/logs/sessions")),
            ("intercept", data.join("logs/qoderclicn-intercept.jsonl")),
        ];
        for (kind, path) in roots {
            config["allowed_roots"]
                .as_array_mut()
                .unwrap()
                .push(json!(path));
            config["sources"].as_array_mut().unwrap().push(json!({
                "id":kind,"type":kind,"path":path
            }));
        }
        for (i, path) in qoder_cn_db_candidates().into_iter().enumerate() {
            config["allowed_roots"]
                .as_array_mut()
                .unwrap()
                .push(json!(path));
            config["sources"].as_array_mut().unwrap().push(json!({
                "id":format!("ide-{i}"),"type":"sqlite","path":path
            }));
        }
    }

    pub(crate) fn sdk_data(&self, data: &Path) -> PathBuf {
        if self.agent == "qoder-cn" {
            // Keep the previously shipped local interception instance separate.
            return data.join("state/standalone-qoder-cn-trace-sdk");
        }
        data.join("state")
            .join(format!("standalone-{}-sdk", self.agent))
    }

    pub(crate) fn policy(
        &self,
        data: &Path,
        poll_ms: u64,
        capture: Option<bool>,
        exclude: &[String],
        mask: Option<&crate::types::MaskConfig>,
        upstream_link_ttl_ms: Option<u64>,
    ) -> Value {
        let mut policy = json!({
            "agents": [self.agent],
            "hcd": {"agent_configs": {(self.agent): {"collection": {
                "enabled": true, "profile": self.profile,
                "allowed_roots": [data],
                "sources": [{"id": "history", "type": self.source_kind(), "path": data.join(self.history)}],
                "limits": {"poll_interval_ms": poll_ms},
                "pilot_host": {
                    "data_dir": data,
                    "capture_message_content": capture,
                    "exclude_workspaces": exclude,
                    "upstream_link_ttl_ms": upstream_link_ttl_ms,
                },
            }}}},
        });
        if let Some(mask) = mask {
            policy["sdk_options"] = json!({"mask": mask});
        }
        policy
    }

    pub(crate) fn allow_cursor_transcripts(&self, policy: &mut Value, home: &Path) {
        if self.agent == "cursor" {
            policy["hcd"]["agent_configs"][self.agent]["collection"]["allowed_roots"]
                .as_array_mut()
                .expect("history policy has allowed roots")
                .push(json!(home.join(".cursor")));
        }
    }

    pub(crate) fn set_history_path(&self, policy: &mut Value, path: &Path) {
        let profile = &mut policy["hcd"]["agent_configs"][self.agent]["collection"];
        profile["allowed_roots"]
            .as_array_mut()
            .unwrap()
            .push(json!(path));
        profile["sources"][0]["path"] = json!(path);
    }

    pub(crate) fn has_outbox(&self, data: &Path) -> anyhow::Result<bool> {
        let database = self.sdk_data(data).join("outbox/delivery.sqlite");
        crate::utils::source_access::private_path(&database)?;
        match std::fs::symlink_metadata(database) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// Only the agents introduced by this migration use lazy discovery.
    pub(crate) fn requires_standalone_start_evidence(&self) -> bool {
        matches!(
            self.agent,
            "claude-code" | "pi-coding-agent" | "dsh" | "hermes-agent" | "qoder-cn"
        )
    }

    /// Read-only; a missing producer directory or an empty SDK database is
    /// not an installation. Check durable delivery before raw source cursors.
    pub(crate) fn has_standalone_work(
        &self,
        data: &Path,
        history: &Path,
        legacy: &StateStore,
    ) -> bool {
        let committed = match self.has_outbox(data) {
            Ok(false) => None,
            Ok(true) => {
                let handoff = LegacyCheckpointHandoff::HookHistory(self.agent);
                let root = self.sdk_data(data).join("outbox");
                match Outbox::drained_shell_checkpoint(&root, None, handoff) {
                    Ok(ShellCheckpoint::Pending) => return true,
                    Ok(ShellCheckpoint::Ready(Some(text))) => {
                        let checkpoint = StateStore::new(root.join("unused"));
                        if checkpoint.load_checkpoint_text(&text).is_err() {
                            return true; // Let normal startup diagnose invalid persisted state.
                        }
                        Some(checkpoint)
                    }
                    Ok(_) => None,
                    Err(_) => return true, // Do not hide a queue we cannot inspect.
                }
            }
            Err(_) => return true,
        };
        if self.agent == "qoder-cn"
            && self.has_qoder_notices(&data.join("state/qoder-transcripts/qoder-cn/sources"))
        {
            return true;
        }
        let Some(history) = canonical_data_dir(history)
            .ok()
            .filter(|path| path.is_dir())
        else {
            return false;
        };
        let store = committed.as_ref().unwrap_or(legacy);
        let saved = (!self.per_file_cursor()).then(|| store.get(self.listener));
        std::fs::read_dir(history)
            .into_iter()
            .flatten()
            .flatten()
            .any(|entry| {
                use crate::inputs::rest_support::{hook_file_cursor, is_hook_log_file};
                let file_name = entry.file_name();
                let Some(name) = file_name.to_str() else {
                    return false;
                };
                let base = crate::utils::raw_source::base_name(name);
                let matches = match self.reader {
                    Reader::Dsh => name.starts_with("dsh-") && name.ends_with(".jsonl"),
                    Reader::Hermes => base.starts_with("hermes-agent-") && base.ends_with(".jsonl"),
                    _ => is_hook_log_file(&base, self.agent),
                };
                if !matches || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                    return false;
                }
                let Ok(meta) = entry.metadata() else {
                    return false;
                };
                if meta.len() == 0 {
                    return false;
                }
                let path = entry.path();
                let (offset, identity) = if let Some(state) = &saved {
                    hook_file_cursor(state, name)
                } else {
                    let state = store.get(&format!("{}:{}", self.listener, path.display()));
                    (
                        state
                            .last_offset()
                            .filter(|n| n.is_finite() && *n >= 0.0)
                            .map(|n| n as u64),
                        state
                            .extra()
                            .and_then(|extra| extra["sourceIdentity"].as_str().map(str::to_owned)),
                    )
                };
                offset != Some(meta.len())
                    || identity.is_some_and(|identity| {
                        crate::utils::source_access::open_scanner_file(&path)
                            .and_then(|file| crate::utils::file_identity::identity_from_open(&file))
                            .is_ok_and(|file| {
                                !file.matches_checkpoint(&identity) || file.size != meta.len()
                            })
                    })
            })
    }

    fn has_qoder_notices(&self, sources: &Path) -> bool {
        if crate::utils::source_access::private_path(sources).is_err() {
            return false;
        }
        std::fs::read_dir(sources)
            .into_iter()
            .flatten()
            .flatten()
            .any(|entry| {
                let events = entry.path().join("events");
                entry.file_type().is_ok_and(|kind| kind.is_dir())
                    && crate::utils::source_access::private_path(&events).is_ok()
                    && std::fs::read_dir(events)
                        .into_iter()
                        .flatten()
                        .flatten()
                        .any(|notice| {
                            let name = notice.file_name();
                            name.to_str().is_some_and(|name| {
                                !name.starts_with('.') && name.ends_with(".json")
                            }) && notice.file_type().is_ok_and(|kind| kind.is_file())
                        })
            })
    }

    pub(crate) fn single_cursor_validator(&self) -> fn(&InputState) -> bool {
        match self.reader {
            Reader::QoderCn => usable_qoder_cn_cursor,
            _ => has_usable_hook_log_cursor,
        }
    }

    pub(crate) fn can_export_checkpoint(
        &self,
        checkpoint: &StateStore,
        has_progress: bool,
    ) -> anyhow::Result<bool> {
        let usable = if self.per_file_cursor() {
            let validate = self.file_cursor_validator();
            let keys = checkpoint.keys();
            let mut rows = keys
                .iter()
                .filter(|key| key_in_namespace(key, self.listener))
                .peekable();
            rows.peek().is_some()
                && rows.all(|key| key != self.listener && validate(&checkpoint.get(key)))
        } else {
            self.single_cursor_validator()(&checkpoint.get(self.listener))
        };
        anyhow::ensure!(
            usable || !has_progress,
            "SDK checkpoint for {} has no usable source cursor; previous Pilot checkpoint retained",
            self.listener
        );
        Ok(usable)
    }

    /// Before opening a legacy reader, transfer the SQLite cursor only once
    /// the queue has drained. Keep SDK ownership until the caller cuts over.
    pub(crate) async fn export_checkpoint(
        &self,
        data: &Path,
        legacy: &StateStore,
        home: &Path,
    ) -> anyhow::Result<LegacyHistoryOwnership> {
        let data = canonical_data_dir(data)?;
        if !self.has_outbox(&data)? {
            return Ok(LegacyHistoryOwnership::Ready(None));
        }
        let sdk_data = self.sdk_data(&data);
        let outbox = sdk_data.join("outbox");
        let lock_path = sdk_data.join("collector.lock");
        crate::utils::source_access::private_path(&lock_path)?;
        let lock = OpenOptions::new().read(true).write(true).open(lock_path)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        let init = Init {
            data_dir: sdk_data.clone(),
            resource_dir: data.clone(),
            home_dir: None,
            codex_home: None,
            user_id: String::new(),
        };
        // Privacy and polling affect the reader, but are excluded from its
        // namespace. Build the same source plan used at normal startup.
        let mut policy = self.policy(
            &data,
            crate::utils::DEFAULT_POLL_INTERVAL_MS,
            None,
            &[],
            None,
            None,
        );
        self.extend_policy_sources(&mut policy, home);
        if self.agent == "claude-code" {
            if let Some(path) = claude_history_path(home) {
                self.set_history_path(&mut policy, &path);
            }
        }
        let plan = Policy::parse(policy, &init)?;
        let namespace = plan.agents[self.agent].namespace();
        let handoff = LegacyCheckpointHandoff::HookHistory(self.agent);
        let checkpoint = if self.agent == "qoder-cn" {
            // The optional native input roots can differ from those used by
            // the running service. Under the collector lock the sole durable
            // cursor is authoritative regardless of its namespace.
            Outbox::drained_shell_checkpoint(&outbox, None, handoff)?
        } else {
            Outbox::checkpoint_for_shell(&outbox, &namespace, handoff)?
        };
        match checkpoint {
            ShellCheckpoint::Pending => return Ok(LegacyHistoryOwnership::Pending),
            ShellCheckpoint::Exported { has_progress } => {
                if has_progress && self.per_file_cursor() {
                    legacy
                        .check_for_file_handoff(self.listener, self.file_cursor_validator())
                        .await?;
                } else {
                    legacy
                        .check_for_handoff(
                            has_progress.then_some((self.listener, self.single_cursor_validator())),
                        )
                        .await?;
                }
                return Ok(LegacyHistoryOwnership::Ready(Some(lock)));
            }
            ShellCheckpoint::Ready(text) => {
                if let Some(text) = text {
                    legacy.check_for_handoff(None).await?;
                    let checkpoint = StateStore::new(
                        sdk_data
                            .join("sources")
                            .join(namespace)
                            .join("input-state.json"),
                    );
                    checkpoint.load_checkpoint_text(&text)?;
                    if self.can_export_checkpoint(&checkpoint, text != "{}")? {
                        for id in checkpoint.keys() {
                            if key_in_namespace(&id, self.listener) {
                                legacy
                                    .set(&id, self.normalize_exported_cursor(checkpoint.get(&id)));
                            }
                        }
                        legacy.save().await?;
                    }
                }
            }
        }
        Outbox::mark_shell_checkpoint_exported(&outbox, handoff)?;
        Ok(LegacyHistoryOwnership::Ready(Some(lock)))
    }
}

fn usable_qoder_cn_cursor(state: &InputState) -> bool {
    let extra = state.extra().unwrap_or(Value::Null);
    // Full and legacy Pilot can both run on only the native Qoder CN
    // transcript. In that case the compatibility Hook JSONL has no lastFile,
    // but the transcript cursor and its byte witness remain authoritative.
    let has_hook_cursor = state.last_file().is_some()
        || state.last_offset().is_some_and(|offset| offset != 0.0)
        || extra.get("hookLogOffsets").is_some();
    if has_hook_cursor && !has_usable_hook_log_cursor(state) {
        return false;
    }
    if let Some(native) = extra.get("qoderTranscripts") {
        let Some(native) = native.as_object() else {
            return false;
        };
        let digest = |text: &str| {
            text.len() == 64
                && text
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        if !native.is_empty() {
            return native.iter().all(|(key, item)| {
                digest(key)
                    && item["inode"].as_u64().is_some()
                    && item["offset"].as_u64().is_some_and(|offset| {
                        item["committedOffset"]
                            .as_u64()
                            .is_some_and(|n| n <= offset)
                    })
                    && item["fingerprint"].as_str().is_some_and(digest)
            });
        }
    }
    has_hook_cursor || extra["hookHistoryInitialized"] == Value::Bool(true)
}

pub(crate) fn usable_file_cursor(state: &crate::checkpoints::InputState) -> bool {
    state.last_offset().is_some_and(|offset| {
        offset.is_finite()
            && offset >= 0.0
            && offset.fract() == 0.0
            && offset <= 9_007_199_254_740_991.0
    })
}

fn usable_hermes_file_cursor(state: &InputState) -> bool {
    usable_file_cursor(state) || unread_hermes_file(state)
}

// Older readers persisted only the open file's identity when no complete
// line had been consumed. Tolerate exactly that shape, not malformed
// offsets or checkpoints with any other progress fields.
fn unread_hermes_file(state: &InputState) -> bool {
    if !state.contains_only_extra() {
        return false;
    }
    let Some(Value::Object(extra)) = state.extra() else {
        return false;
    };
    if extra.len() != 3 {
        return false;
    }
    let (Some(dev), Some(inode), Some(source)) = (
        extra.get("dev").and_then(Value::as_u64),
        extra.get("inode").and_then(Value::as_u64),
        extra.get("sourceIdentity").and_then(Value::as_str),
    ) else {
        return false;
    };
    let mut fields = source.split(':');
    let matches = |field: Option<&str>, value: u64| {
        field.is_some_and(|field| field == value.to_string() || field == (value as f64).to_string())
    };
    matches(fields.next(), dev)
        && matches(fields.next(), inode)
        && fields.next().is_none_or(|birth| {
            birth
                .parse::<f64>()
                .is_ok_and(|n| n.is_finite() && n >= 0.0)
        })
        && fields.next().is_none()
}

pub(crate) fn claude_history_path(home: &Path) -> Option<PathBuf> {
    let config: Value =
        serde_json::from_slice(&std::fs::read(home.join(".claude/otel-config.json")).ok()?).ok()?;
    let path = config.get("log_dir")?.as_str()?;
    let path = path
        .strip_prefix("~/")
        .map_or_else(|| PathBuf::from(path), |suffix| home.join(suffix));
    path.is_absolute().then_some(path)
}

pub(crate) enum LegacyHistoryOwnership {
    Pending,
    Ready(Option<File>),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sdk::policy::Delivery;

    #[test]
    fn standalone_start_evidence_ignores_empty_dirs_files_and_acked_history() {
        let fixture = tempfile::tempdir().unwrap();
        let root = canonical_data_dir(fixture.path()).unwrap();
        let legacy = StateStore::new(root.join("legacy.json"));
        for (agent, name) in [
            ("claude-code", "claude-code-2026-12-03.jsonl"),
            ("pi-coding-agent", "pi-coding-agent-2026-12-03.jsonl"),
            ("dsh", "dsh-session.jsonl"),
            ("hermes-agent", "hermes-agent-session.jsonl"),
            ("qoder-cn", "qoder-cn-2026-12-03.jsonl"),
        ] {
            let profile = find(agent).unwrap();
            let history = root.join(profile.history);
            assert!(profile.requires_standalone_start_evidence());
            assert!(!profile.has_standalone_work(&root, &history, &legacy));
            assert!(!profile.sdk_data(&root).exists());
            std::fs::create_dir_all(&history).unwrap();
            // Prior releases can leave empty directories and unrelated files.
            std::fs::write(history.join("other.jsonl"), "{}\n").unwrap();
            let source = history.join(name);
            File::create(&source).unwrap();
            assert!(!profile.has_standalone_work(&root, &history, &legacy));

            let outbox = profile.sdk_data(&root).join("outbox");
            let queue = Outbox::open(&outbox, Delivery::default()).unwrap();
            assert!(!profile.has_standalone_work(&root, &history, &legacy));
            queue.enqueue_hook(br#"{"event.id":"pending"}"#).unwrap();
            assert!(profile.has_standalone_work(&root, &history, &legacy));
            queue
                .ack(&queue.read_batch(&Delivery::default()).unwrap().0)
                .unwrap();
            assert!(!profile.has_standalone_work(&root, &history, &legacy));

            std::fs::write(&source, "{}\n").unwrap();
            assert!(profile.has_standalone_work(&root, &history, &legacy));
            let key = if profile.per_file_cursor() {
                format!("{}:{}", profile.listener, source.display())
            } else {
                profile.listener.to_owned()
            };
            let cursor = json!({(key):{"lastFile":name,"lastOffset":3}});
            queue
                .checkpoint(&"a".repeat(64), &cursor.to_string())
                .unwrap();
            assert!(!profile.has_standalone_work(&root, &history, &legacy));
            std::fs::write(&source, "{}\n{}\n").unwrap();
            assert!(profile.has_standalone_work(&root, &history, &legacy));
        }
    }

    #[test]
    fn standalone_qoder_cn_checks_pending_notices_even_without_an_install() {
        let fixture = tempfile::tempdir().unwrap();
        let root = canonical_data_dir(fixture.path()).unwrap();
        let history = root.join("logs/qoder-cn/history");
        let legacy = StateStore::new(root.join("legacy.json"));
        let profile = find("qoder-cn").unwrap();
        let source = root.join("state/qoder-transcripts/qoder-cn/sources/example");
        let events = source.join("events");
        std::fs::create_dir_all(&events).unwrap();
        std::fs::write(source.join("source.json"), "{}").unwrap();
        std::fs::write(events.join(".partial.json"), "{}").unwrap();
        assert!(!profile.has_standalone_work(&root, &history, &legacy));
        std::fs::write(events.join("12-Stop-event.json"), "{}").unwrap();
        assert!(profile.has_standalone_work(&root, &history, &legacy));
    }

    #[tokio::test]
    async fn qoder_cn_transcript_only_cursor_survives_rollback_and_reupgrade() {
        let fixture = tempfile::tempdir().unwrap();
        let root = canonical_data_dir(fixture.path()).unwrap();
        let profile = find("qoder-cn").unwrap();
        let sdk = profile.sdk_data(&root);
        let init = Init {
            data_dir: sdk.clone(),
            resource_dir: root.clone(),
            home_dir: None,
            codex_home: None,
            user_id: String::new(),
        };
        let mut policy = profile.policy(&root, 100, None, &[], None, None);
        profile.extend_policy_sources(&mut policy, &root);
        let ns = Policy::parse(policy, &init).unwrap().agents["qoder-cn"].namespace();
        let queue = Outbox::open(&sdk.join("outbox"), Delivery::default()).unwrap();
        File::create(sdk.join("collector.lock")).unwrap();
        let handoff = LegacyCheckpointHandoff::HookHistory(profile.agent);
        let source = "b".repeat(64);
        let cursor = |through| {
            json!({(profile.listener):{
                "lastOffset":0,"extra":{"hookHistoryInitialized":true,"qoderTranscripts":{
                    (&source):{"inode":42,"offset":through,"committedOffset":through-1,"fingerprint":"c".repeat(64)}
                }}
            }})
        };
        let a = cursor(100);
        let b = cursor(250);
        let c = cursor(350);
        let legacy = StateStore::new(root.join("logs/input-state.json"));
        legacy.load_checkpoint_text(&a.to_string()).unwrap();
        queue.checkpoint(&ns, &b.to_string()).unwrap();
        // An installer service and the next foreground collector can resolve
        // different optional DB roots. Both share this standalone activity queue.
        let service_ns = "a".repeat(64);
        assert_ne!(service_ns, ns);
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Ready(Some(_))
        ));
        assert_eq!(
            legacy.get(profile.listener).extra(),
            b[profile.listener].get("extra").cloned()
        );
        // Node owns the reader after rollback and appends another turn.
        // An older SDK could have left another namespace in the same queue
        // before the recorded handoff. The new cursor supersedes both.
        queue.checkpoint(&service_ns, &a.to_string()).unwrap();
        legacy.load_checkpoint_text(&c.to_string()).unwrap();
        let imported = queue
            .prepare_shell_checkpoint(&service_ns, handoff, || Ok(Some(c.to_string())))
            .unwrap();
        assert_eq!(imported.as_deref(), Some(c.to_string().as_str()));
        // The service consumed the marker. Do not fall back to the stale B
        // checkpoint from the foreground's earlier namespace or drop an
        // unacknowledged event while moving the durable cursor.
        queue
            .enqueue_hook(br#"{"event.id":"queued-at-switch"}"#)
            .unwrap();
        let delivery = Delivery::default();
        let queued = queue.read_batch(&delivery).unwrap().0;
        let foreground = queue
            .prepare_shell_checkpoint(&ns, handoff, || panic!("handoff already consumed"))
            .unwrap();
        assert_eq!(foreground, imported);
        assert_eq!(queue.checkpoint_text(&ns).unwrap(), imported);
        assert!(queue.checkpoint_text(&service_ns).unwrap().is_none());
        assert_eq!(queue.read_batch(&delivery).unwrap().0, queued);
        queue.ack(&queued).unwrap();

        let mut broken = c.clone();
        broken[profile.listener]["extra"]["qoderTranscripts"][&source]["committedOffset"] =
            json!(400);
        queue.checkpoint(&ns, &broken.to_string()).unwrap();
        assert!(profile
            .export_checkpoint(&root, &legacy, &root)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn hermes_handoff_accepts_previous_unread_cursor_and_keeps_acked_progress() {
        let fixture = tempfile::tempdir().unwrap();
        let root = canonical_data_dir(fixture.path()).unwrap();
        let profile = find("hermes-agent").unwrap();
        std::fs::create_dir_all(root.join(profile.history)).unwrap();
        let sdk_data = profile.sdk_data(&root);
        let init = Init {
            data_dir: sdk_data.clone(),
            resource_dir: root.clone(),
            home_dir: None,
            codex_home: None,
            user_id: String::new(),
        };
        let policy = profile.policy(&root, 1300, Some(true), &[], None, None);
        let namespace = Policy::parse(policy, &init).unwrap().agents["hermes-agent"].namespace();
        let queue = Outbox::open(&sdk_data.join("outbox"), Delivery::default()).unwrap();
        File::create(sdk_data.join("collector.lock")).unwrap();
        let partial = "hermes-agent-log:hermes-agent-a.jsonl";
        let sibling = "hermes-agent-log:hermes-agent-b.jsonl";
        let old = json!({(partial):{"extra":{"inode":17,"dev":3,"sourceIdentity":"3:17"}},
            (sibling):{"lastOffset":209}});
        let legacy = StateStore::new(root.join("logs/input-state.json"));
        for invalid in [
            json!({"lastOffset":null,"extra":old[partial]["extra"]}),
            json!({"lastOffset":-1,"extra":old[partial]["extra"]}),
            json!({"highWatermark":0,"extra":old[partial]["extra"]}),
            json!({"extra":{"dev":3,"sourceIdentity":"3:17","unknown":17}}),
        ] {
            let mut checkpoint = old.clone();
            checkpoint[partial] = invalid;
            queue
                .checkpoint(&namespace, &checkpoint.to_string())
                .unwrap();
            assert!(profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .is_err());
        }
        queue.checkpoint(&namespace, &old.to_string()).unwrap();
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Ready(Some(_))
        ));
        assert_eq!(legacy.get(partial).last_offset(), Some(0.0));
        assert_eq!(legacy.get(sibling).last_offset(), Some(209.0));
        legacy.set_offset(sibling, 917.0);
        legacy.save().await.unwrap();
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Ready(Some(_))
        ));
        let advanced = json!({(partial):{"lastOffset":0,"extra":old[partial]["extra"]},
            (sibling):{"lastOffset":917}});
        let handoff = LegacyCheckpointHandoff::HookHistory(profile.agent);
        let actual = queue
            .prepare_shell_checkpoint(&namespace, handoff, || Ok(Some(advanced.to_string())))
            .unwrap();
        assert_eq!(actual, Some(advanced.to_string()));
    }

    #[tokio::test]
    async fn openclaw_handoff_waits_for_ack_and_preserves_newer_legacy_progress() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let profile = find("openclaw").unwrap();
        std::fs::create_dir_all(root.join(profile.history)).unwrap();
        let sdk_data = profile.sdk_data(&root);
        let init = Init {
            data_dir: sdk_data.clone(),
            resource_dir: root.clone(),
            home_dir: None,
            codex_home: None,
            user_id: String::new(),
        };
        let policy = profile.policy(&root, 1234, Some(true), &[], None, None);
        let namespace = Policy::parse(policy, &init).unwrap().agents["openclaw"].namespace();
        let delivery = Delivery::default();
        let queue = Outbox::open(&sdk_data.join("outbox"), delivery.clone()).unwrap();
        File::create(sdk_data.join("collector.lock")).unwrap();
        let checkpoint =
            r#"{"openclaw-plugin-log":{"lastFile":"openclaw-2026-10-01.jsonl","lastOffset":97}}"#;
        let legacy_cursor = |offset| {
            InputState::new()
                .with_last_file("openclaw-2026-10-01.jsonl")
                .with_last_offset(offset)
        };
        queue.checkpoint(&namespace, checkpoint).unwrap();
        queue
            .enqueue_hook(br#"{"event.id":"pending-openclaw"}"#)
            .unwrap();

        let checkpoint_path = root.join("logs/input-state.json");
        let legacy = StateStore::new(&checkpoint_path);
        legacy.set(profile.listener, legacy_cursor(31.0));
        legacy.set("codex-transcript", InputState::new().with_last_offset(52.0));
        legacy.save().await.unwrap();
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Pending
        ));
        assert_eq!(legacy.get_offset(profile.listener), 31.0);

        queue.ack(&queue.read_batch(&delivery).unwrap().0).unwrap();
        queue
            .checkpoint(&namespace, r#"{"openclaw-plugin-log":{}}"#)
            .unwrap();
        assert!(profile
            .export_checkpoint(&root, &legacy, &root)
            .await
            .is_err());
        assert_eq!(legacy.get_offset(profile.listener), 31.0);
        queue.checkpoint(&namespace, checkpoint).unwrap();
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Ready(Some(_))
        ));
        assert_eq!(legacy.get_offset(profile.listener), 97.0);
        legacy.set(profile.listener, legacy_cursor(128.0));
        legacy.save().await.unwrap();
        assert!(matches!(
            profile
                .export_checkpoint(&root, &legacy, &root)
                .await
                .unwrap(),
            LegacyHistoryOwnership::Ready(Some(_))
        ));
        assert_eq!(legacy.get_offset(profile.listener), 128.0);
        assert_eq!(legacy.get_offset("codex-transcript"), 52.0);

        std::fs::remove_file(checkpoint_path).unwrap();
        assert!(profile
            .export_checkpoint(&root, &legacy, &root)
            .await
            .is_err());
    }
}
