use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};

const PROFILES: [(&str, &str, &str); 5] = [
    ("qoder-cn", "qoder_cn_trace_v1", "hook_jsonl"),
    ("claude-code", "claude_code_hook_v1", "hook_jsonl"),
    ("pi-coding-agent", "pi_coding_agent_plugin_v1", "hook_jsonl"),
    ("dsh", "dsh_plugin_v1", "session_jsonl"),
    ("hermes-agent", "hermes_plugin_v1", "session_jsonl"),
];

fn status(host: &Host, state: &str) -> bool {
    let snapshot = host.snapshot();
    let sources = snapshot["agents"].as_array().unwrap();
    sources.len() == PROFILES.len() && sources.iter().all(|row| row["status"]["state"] == state)
}

fn captured(host: &Host) -> Vec<Value> {
    host.ctx
        .rows
        .lock()
        .unwrap()
        .iter()
        .map(|row| serde_json::from_slice(row).unwrap())
        .collect()
}

#[test]
fn wave2_profiles_share_real_abi_retry_and_resume_without_replaying_acked_events() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let data = root.join("sdk");
    let day = chrono::Local::now().format("%Y-%m-%d");
    let history = |agent: &str| root.join(agent);
    let file = |agent: &str| {
        let name = match agent {
            "dsh" | "hermes-agent" => format!("{agent}-probe.jsonl"),
            _ => format!("{agent}-{day}.jsonl"),
        };
        history(agent).join(name)
    };
    let configs: BTreeMap<_, _> = PROFILES
        .iter()
        .map(|(agent, profile, type_)| {
            fs::create_dir(history(agent)).unwrap();
            fs::File::create(file(agent)).unwrap();
            (
                *agent,
                json!({"collection": {
                    "enabled": true, "profile": profile, "allowed_roots": [history(agent)],
                    "sources": [{"id":"history","type":type_,"path":history(agent)}],
                    "limits": {"poll_interval_ms":100},
                }}),
            )
        })
        .collect();
    let mut policy = json!({"agents": PROFILES.map(|(a,_,_)| a), "hcd": {"agent_configs": configs},
        "sdk_options": {"delivery": {"flush_interval_ms":10,"retry_initial_ms":60_000,"retry_max_ms":60_000}}});
    policy["hcd"]["agent_configs"]["pi-coding-agent"]["collection"]["capture_message_content"] =
        false.into();
    // Only the DSH aggregator reads its native protocol. The other fixtures
    // are already in their producers' history contract, not hand-written Spans.
    let append = |phase: usize| {
        let now = chrono::Utc::now().timestamp_millis();
        let mut append_dsh = OpenOptions::new().append(true).open(file("dsh")).unwrap();
        let sid = "dsh-test-session";
        for row in [
            json!({"type":"turn/start","sid":sid,"time":now,"data":{"turn":phase}}),
            json!({"type":"step/start","sid":sid,"time":now+1,"data":{"turn":phase,"step":1}}),
            json!({"type":"user/message","sid":sid,"time":now+2,"data":{"source":{"kind":"user"},"content":[{"type":"text","text":"hello"}]}}),
            json!({"type":"request/header","sid":sid,"time":now+3,"data":{"header":{"config":{"provider":"deepseek","model":"deepseek-test"}}}}),
            json!({"type":"request/context","sid":sid,"time":now+4,"data":{}}),
            json!({"type":"assistant/chunk","sid":sid,"time":now+5,"data":{"turn":phase,"step":1,"chunk":{"type":"text-delta","text":"done"}}}),
            json!({"type":"assistant/chunk","sid":sid,"time":now+6,"data":{"turn":phase,"step":1,"chunk":{"type":"finish","reason":{"kind":"stop"}}}}),
            json!({"type":"assistant/message","sid":sid,"time":now+7,"data":{"turn":phase,"step":1,
                "message":{"id":format!("dsh-response-{phase}"),"content":[{"type":"text","text":"done"}],"source":{"provider":"deepseek","model":"deepseek-test"}},
                "usage":{"inputTokens":3,"outputTokens":5,"cacheReadTokens":7,"cacheWriteTokens":11,"reasoningTokens":2}}}),
            json!({"type":"turn/end","sid":sid,"time":now+8,"data":{"turn":phase}}),
        ] {
            writeln!(append_dsh, "{row}").unwrap();
        }
        for (agent, _, _) in PROFILES.into_iter().filter(|(agent, _, _)| *agent != "dsh") {
            let row = json!({
                "event.name":"llm.response", "event.id":format!("{agent}-{phase}"),
                "gen_ai.agent.type":agent, "gen_ai.session.id":format!("{agent}-session"),
                "gen_ai.turn.id":format!("{agent}-turn-{phase}"), "gen_ai.step.id":format!("{agent}-turn-{phase}:s1"),
                "gen_ai.request.model":"fixture-model", "gen_ai.response.model":"fixture-model",
                "gen_ai.usage.output_tokens":17, "time_unix_nano":((now+7)*1_000_000).to_string(),
                "gen_ai.output.messages": [{"role":"assistant","parts":[{"type":"text","content":"PRIVATE_WAVE2"}]}],
            });
            writeln!(
                OpenOptions::new().append(true).open(file(agent)).unwrap(),
                "{row}"
            )
            .unwrap();
        }
    };
    let all_responses = |host: &Host| {
        let rows = captured(host);
        PROFILES.iter().all(|(agent, _, _)| {
            rows.iter().any(|row| {
                row["event.name"] == "llm.response"
                    && row["gen_ai.agent.type"]
                        == if *agent == "hermes-agent" {
                            "hermes"
                        } else {
                            *agent
                        }
                    && row["gen_ai.usage.output_tokens"] == if *agent == "dsh" { 5 } else { 17 }
            })
        })
    };

    let reject = Box::<Context>::default();
    reject.retry.store(true, Ordering::SeqCst);
    let mut host = Host::start(&data, policy.clone(), reject);
    host.ready();
    until(|| status(&host, "running"));
    append(1);
    // A long retry interval blocks later queued batches while the head is
    // unacknowledged; wait for persisted events from all five workers.
    until(|| {
        host.snapshot()["delivery"]["pending_events"]
            .as_u64()
            .unwrap_or_default()
            >= 5
    });
    until(|| !host.ctx.rows.lock().unwrap().is_empty());
    let retried_head = host.ctx.rows.lock().unwrap()[0].clone();
    host.stop();

    let mut host = Host::start(&data, policy.clone(), Box::default());
    host.ready();
    until(|| all_responses(&host));
    until(|| host.snapshot()["delivery"]["pending_events"] == 0);
    assert_eq!(host.ctx.rows.lock().unwrap()[0], retried_head);
    let first_batch = captured(&host);
    host.stop();

    let seen: BTreeSet<_> = first_batch
        .iter()
        .map(|v| v["event.id"].as_str().unwrap())
        .collect();
    assert_eq!(seen.len(), first_batch.len());
    let pi = first_batch
        .iter()
        .find(|v| v["event.id"] == "pi-coding-agent-1")
        .unwrap();
    assert!(!pi.to_string().contains("PRIVATE_WAVE2"));

    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    until(|| status(&host, "running"));
    append(2);
    until(|| all_responses(&host));
    until(|| host.snapshot()["delivery"]["pending_events"] == 0);
    host.stop();
    let second_batch = captured(&host);
    let new: BTreeSet<_> = second_batch
        .iter()
        .map(|v| v["event.id"].as_str().unwrap())
        .collect();
    assert_eq!(new.len(), second_batch.len());
    assert!(seen.is_disjoint(&new));
}

#[test]
fn dsh_drains_an_amplified_single_file_across_sdk_memory_limited_cycles() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let input = root.join("dsh");
    fs::create_dir(&input).unwrap();
    let source = input.join("dsh-large.jsonl");
    let policy = json!({"agents":["dsh"],"hcd":{"agent_configs":{"dsh":{"collection":{
        "enabled":true,"profile":"dsh_plugin_v1","allowed_roots":[input],
        "sources":[{"id":"history","type":"session_jsonl","path":input}],
        "limits":{"poll_interval_ms":50}
    }}}},"sdk_options":{"delivery":{
        "queue_memory_bytes":2 * 1024 * 1024, "max_event_bytes":128 * 1024,
        "max_batch_bytes":256 * 1024, "flush_interval_ms":10
    }}});
    let data = root.join("sdk");
    let mut host = Host::start(&data, policy.clone(), Box::default());
    host.ready();
    until(|| host.snapshot()["agents"][0]["status"]["state"] == "running");
    let append = |path: &Path, start: u64, end: u64| {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let payload = "fixture prompt ".repeat(512);
        for turn in start..end {
            let t = now + (turn * 10) as i64;
            let sid = "dsh-large";
            for row in [
                json!({"type":"turn/start","sid":sid,"time":t,"data":{"turn":turn}}),
                json!({"type":"step/start","sid":sid,"time":t+1,"data":{"turn":turn,"step":1}}),
                json!({"type":"user/message","sid":sid,"time":t+2,"data":{"source":{"kind":"user"},"content":[{"type":"text","text":payload}]}}),
                json!({"type":"request/header","sid":sid,"time":t+3,"data":{"header":{"config":{"provider":"deepseek","model":"dsh-memory-fixture"}}}}),
                json!({"type":"request/context","sid":sid,"time":t+4,"data":{}}),
                json!({"type":"assistant/chunk","sid":sid,"time":t+5,"data":{"turn":turn,"step":1,"chunk":{"type":"block-start"}}}),
                json!({"type":"assistant/message","sid":sid,"time":t+6,"data":{"turn":turn,"step":1,
                    "message":{"id":format!("response-{turn}"),"content":[{"type":"text","text":"done"}]},
                    "usage":{"inputTokens":13,"outputTokens":5}}}),
                json!({"type":"turn/end","sid":sid,"time":t+7,"data":{"turn":turn}}),
            ] {
                writeln!(file, "{row}").unwrap();
            }
        }
    };
    let expect_turns = |host: &Host, start: u64, end: u64| {
        let deadline = Instant::now() + Duration::from_secs(25);
        loop {
            let rows = captured(host);
            let responses: Vec<_> = rows
                .iter()
                .filter(|r| r["event.name"] == "llm.response")
                .collect();
            if responses.len() >= (end - start) as usize {
                assert_eq!(responses.len(), (end - start) as usize);
                assert_eq!(
                    responses
                        .iter()
                        .map(|row| row["gen_ai.response.id"].as_str().unwrap().to_owned())
                        .collect::<BTreeSet<_>>(),
                    (start..end).map(|i| format!("response-{i}")).collect()
                );
                assert!(responses
                    .iter()
                    .all(|row| row["gen_ai.usage.output_tokens"] == 5));
                let steps = |name| {
                    rows.iter()
                        .filter(|row| row["event.name"] == name)
                        .map(|row| row["gen_ai.step.id"].as_str().unwrap())
                        .collect::<BTreeSet<_>>()
                };
                assert_eq!(steps("llm.request"), steps("llm.response"));
                assert_eq!(steps("llm.request").len(), (end - start) as usize);
                assert_eq!(
                    rows.iter()
                        .map(|r| r["event.id"].as_str().unwrap())
                        .collect::<BTreeSet<_>>()
                        .len(),
                    rows.len()
                );
                break;
            }
            assert!(
                Instant::now() < deadline,
                "only {} DSH responses reached the SDK host",
                responses.len()
            );
            std::thread::sleep(Duration::from_millis(40));
        }
        until(|| host.snapshot()["delivery"]["pending_events"] == 0);
    };
    // Expose the entire backlog in one rename; a running reader must not
    // happen to consume smaller prefixes while the fixture is being written.
    let staging = source.with_extension("pending");
    append(&staging, 1, 113);
    fs::rename(staging, &source).unwrap();
    expect_turns(&host, 1, 113);
    host.stop();
    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    append(&source, 113, 115);
    expect_turns(&host, 113, 115);
    host.stop();
}

#[test]
fn dsh_skips_only_the_record_above_the_total_cycle_budget() {
    oversized_session_record("dsh", "dsh_plugin_v1", OversizeCase::Heap);
}

#[test]
fn hermes_skips_only_the_record_above_the_total_cycle_budget() {
    oversized_session_record("hermes-agent", "hermes_plugin_v1", OversizeCase::Heap);
}

#[test]
fn dsh_skips_only_the_event_above_the_delivery_limit() {
    oversized_session_record("dsh", "dsh_plugin_v1", OversizeCase::Delivery);
}

#[test]
fn hermes_skips_only_the_event_above_the_delivery_limit() {
    oversized_session_record("hermes-agent", "hermes_plugin_v1", OversizeCase::Delivery);
}

#[test]
fn dsh_preserves_large_tool_metadata_when_capture_is_off() {
    oversized_session_record("dsh", "dsh_plugin_v1", OversizeCase::ContentOff);
}

#[test]
fn hermes_preserves_large_tool_metadata_when_capture_is_off() {
    oversized_session_record("hermes-agent", "hermes_plugin_v1", OversizeCase::ContentOff);
}

#[derive(Clone, Copy)]
enum OversizeCase {
    Heap,
    Delivery,
    ContentOff,
}

fn oversized_session_record(agent: &str, profile: &str, case: OversizeCase) {
    const BUDGET: usize = 1024 * 1024;
    const MAX_EVENT_BYTES: usize = 128 * 1024;
    let capture = !matches!(case, OversizeCase::ContentOff);
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let input = root.join(agent);
    fs::create_dir(&input).unwrap();
    let data = root.join("sdk");
    let policy = json!({"agents":[agent],"hcd":{"agent_configs":{(agent):{"collection":{
        "enabled":true,"profile":profile,"allowed_roots":[input],"capture_message_content":capture,
        "sources":[{"id":"history","type":"session_jsonl","path":input}],
        "limits":{"poll_interval_ms":50}
    }}}},"sdk_options":{"delivery":{
        "queue_memory_bytes":BUDGET, "max_event_bytes":MAX_EVENT_BYTES,
        "max_batch_bytes":256 * 1024, "flush_interval_ms":10
    }}});
    let source = input.join(format!("{agent}-a.jsonl"));
    let neighbor = input.join(format!("{agent}-z.jsonl"));
    let now = chrono::Utc::now().timestamp_millis();
    let row = |session: &str, id: &str, time: i64, payload: &str| {
        if agent == "dsh" {
            json!({"type":"tool/call","sid":session,"time":now+time,
                "data":{"turn":1,"step":1,"callId":id,"name":"read","arguments":{"data":payload}}})
        } else {
            json!({"event.id":id,"event.name":"tool.call","gen_ai.session.id":session,
                "gen_ai.turn.id":format!("{session}-1"),"gen_ai.step.id":format!("{session}-1:s1"),
                "gen_ai.tool.call.id":id, "gen_ai.tool.name":"read",
                "time_unix_nano":((now+time)*1_000_000).to_string(),
                "gen_ai.tool.call.arguments":{"data":payload}})
        }
    };
    let expect_calls = |host: &Host, expected: &[&str]| {
        until(|| captured(host).len() >= expected.len());
        until(|| host.snapshot()["delivery"]["pending_events"] == 0);
        let rows = captured(host);
        assert_eq!(rows.len(), expected.len());
        let ids: BTreeSet<_> = rows
            .iter()
            .map(|r| r["event.id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), rows.len());
        let calls: BTreeSet<_> = rows
            .iter()
            .map(|r| r["gen_ai.tool.call.id"].as_str().unwrap())
            .collect();
        assert_eq!(calls, expected.iter().copied().collect());
        assert!(rows.iter().all(|r| r["event.name"] == "tool.call"));
        for row in &rows {
            assert_eq!(row["gen_ai.tool.name"], "read");
            for id in ["gen_ai.session.id", "gen_ai.turn.id", "gen_ai.step.id"] {
                assert!(row[id].as_str().is_some_and(|id| !id.is_empty()), "{row}");
            }
            let args = row.get("gen_ai.tool.call.arguments");
            if capture {
                assert_eq!(args.unwrap()["data"], "small");
            } else {
                assert!(args.is_none(), "content policy was not applied");
            }
        }
        assert!(host
            .ctx
            .rows
            .lock()
            .unwrap()
            .iter()
            .all(|row| row.len() <= MAX_EVENT_BYTES));
    };
    let mut host = Host::start(&data, policy.clone(), Box::default());
    host.ready();
    until(|| host.snapshot()["agents"][0]["status"]["source_namespace"].is_string());
    // Publish complete files, not a prefix that a fast poll might consume
    // while the regression fixture is still being generated.
    let staging = source.with_extension("pending");
    let giant = "x".repeat(match case {
        OversizeCase::Delivery => 192 * 1024,
        OversizeCase::Heap | OversizeCase::ContentOff => BUDGET + 4096,
    });
    fs::write(
        &staging,
        format!(
            "{}\n{}\n{}\n",
            row("same", "before", 0, "small"),
            row("same", "too-large", 1, &giant),
            row("same", "after", 2, "small")
        ),
    )
    .unwrap();
    fs::write(
        &neighbor,
        format!("{}\n", row("other", "neighbor", 3, "small")),
    )
    .unwrap();
    fs::rename(staging, &source).unwrap();
    if capture {
        expect_calls(&host, &["before", "after", "neighbor"]);
    } else {
        expect_calls(&host, &["before", "too-large", "after", "neighbor"]);
    }
    let snapshot = host.snapshot();
    if matches!(case, OversizeCase::Delivery) {
        assert!(snapshot["delivery"]["last_error"]
            .as_str()
            .unwrap_or("")
            .contains("max_event_bytes"));
    }
    let namespace = snapshot["agents"][0]["status"]["source_namespace"]
        .as_str()
        .unwrap()
        .to_owned();
    host.stop();
    let assert_committed = || {
        let db = rusqlite::Connection::open_with_flags(
            data.join("outbox/delivery.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let raw: String = db
            .query_row(
                "SELECT json FROM checkpoint WHERE source=?1",
                [&namespace],
                |row| row.get(0),
            )
            .unwrap();
        let checkpoint: Value = serde_json::from_str(&raw).unwrap();
        let states = checkpoint.as_object().unwrap();
        for file in [&source, &neighbor] {
            let name = file.file_name().unwrap().to_string_lossy();
            let (_, state) = states
                .iter()
                .find(|(key, _)| key.ends_with(name.as_ref()))
                .unwrap();
            assert_eq!(
                state["lastOffset"].as_f64(),
                Some(fs::metadata(file).unwrap().len() as f64)
            );
        }
    };
    assert_committed();

    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    until(|| host.snapshot()["agents"][0]["status"]["source_namespace"].is_string());
    writeln!(
        OpenOptions::new().append(true).open(&source).unwrap(),
        "{}",
        row("same", "after-restart", 4, "small")
    )
    .unwrap();
    expect_calls(&host, &["after-restart"]);
    host.stop();
    assert_committed();
}

#[test]
fn qoder_cn_sdk_observation_accepts_only_authorized_transcripts() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let home = root.join("login");
    let source = home.join(".qoder-cn");
    fs::create_dir_all(&source).unwrap();
    let data = root.join("sdk");
    let safe = source.join("native.jsonl");
    let unauthorized = root.join("other.jsonl");
    let body = include_str!("../fixtures/qoder/transcript-both-stops.jsonl");
    let body = body.replace(
        r#""stop_reason":"tool_use","#,
        r#""stop_reason":"tool_use","usage":{"request_id":"native-cn-request","input_tokens":127,"output_tokens":14,"cache_read_input_tokens":96,"cache_creation_input_tokens":0},"#,
    );
    fs::write(&safe, &body).unwrap();
    fs::write(&unauthorized, &body).unwrap();
    let policy = json!({"agents":["qoder-cn"],"hcd":{"agent_configs":{"qoder-cn":{"collection":{
        "enabled":true,"profile":"qoder_cn_trace_v1","allowed_roots":[source],
        "sources":[{"id":"transcript","type":"transcript","path":source}],"limits":{"poll_interval_ms":100}
    }}}},"sdk_options":{"delivery":{"flush_interval_ms":10}}});
    let mut host = Host::start_with_home(&data, Some(&home), policy, Box::default());
    host.ready();
    // Lifecycle acceptance and the first source poll are independent. The
    // worker publishes its collecting namespace only after the reader starts.
    until(|| host.snapshot()["agents"][0]["status"]["source_namespace"].is_string());
    let stop = |path: &Path| {
        sdk_hook_command(&data, "observe", "qoderclicn", "Stop",
            &json!({"hook_event_name":"Stop","session_id":"both-stops-session","transcript_path":path,
                "cwd":root, "parent_business_info":{"product":"cli","version":"test"}}))
            .wait_with_output().unwrap()
    };
    assert!(stop(&unauthorized).status.success());
    assert!(stop(&safe).status.success());
    until(|| {
        captured(&host)
            .iter()
            .any(|row| row["event.name"] == "llm.response")
    });
    let entries = captured(&host);
    let response = entries
        .iter()
        .find(|row| row["event.name"] == "llm.response")
        .unwrap();
    assert_eq!(response["gen_ai.usage.input_tokens"], 127);
    assert_eq!(response["gen_ai.usage.output_tokens"], 14);
    assert_eq!(response["gen_ai.usage.total_tokens"], 141);
    assert_eq!(response["gen_ai.usage.cache_read.input_tokens"], 96);
    assert_eq!(response["gen_ai.usage.cache_creation.input_tokens"], 0);
    let snapshot = host.snapshot();
    let namespace = snapshot["agents"][0]["status"]["source_namespace"]
        .as_str()
        .unwrap();
    let markers = data
        .join("sources")
        .join(namespace)
        .join("state/qoder-transcripts/qoder-cn/sources");
    let sources = fs::read_dir(markers)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.path().join("source.json").is_file())
        .count();
    assert_eq!(sources, 1);
    assert!(captured(&host)
        .iter()
        .all(|row| row["gen_ai.agent.type"] == "qoder-cn"
            || row["gen_ai.agent.type"] == "qoderclicn"));
    host.stop();
}

fn session_delivery_policy(source: &Path, agent: &str, event_kib: usize, disk_kib: usize) -> Value {
    let (_, profile, source_kind) = match PROFILES.iter().find(|(id, _, _)| *id == agent) {
        Some(definition) => definition,
        None => panic!("unknown test Agent {agent}"),
    };
    json!({"agents":[agent],"hcd":{"agent_configs":{(agent):{"collection":{
        "enabled":true,"profile":profile,"allowed_roots":[source],
        "sources":[{"id":"history","type":source_kind,"path":source}],
        "limits":{"poll_interval_ms":50}
    }}}},"sdk_options":{"delivery":{
        "queue_memory_bytes":1024*1024, "queue_disk_bytes":disk_kib*1024,
        "max_event_bytes":event_kib*1024, "max_batch_bytes":disk_kib*1024,
        "flush_interval_ms":10,"retry_initial_ms":1000,"retry_max_ms":1000
    }}})
}

fn session_checkpoint(data: &Path) -> Value {
    let db = rusqlite::Connection::open_with_flags(
        data.join("outbox/delivery.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    db.busy_timeout(Duration::from_secs(2)).unwrap();
    // These isolated SDK instances each have exactly one source. Read the
    // authoritative SQLite row even if initial collection is backpressured
    // and the SDK has not yet published its running-source status.
    assert_eq!(
        db.query_row("SELECT count(*) FROM checkpoint", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let text: String = db
        .query_row("SELECT json FROM checkpoint", [], |row| row.get(0))
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn offset_for(checkpoint: &Value, file: &Path) -> u64 {
    let name = file.file_name().unwrap().to_string_lossy();
    if let Some(offset) =
        checkpoint["claude-code-log"]["extra"]["hookLogOffsets"][name.as_ref()].as_u64()
    {
        return offset;
    }
    checkpoint
        .as_object()
        .unwrap()
        .iter()
        .find(|(key, _)| key.ends_with(name.as_ref()))
        .and_then(|(_, state)| state["lastOffset"].as_f64())
        .map_or(0, |offset| offset as u64)
}

#[test]
fn dsh_splits_over_disk_quota_and_restarts_from_the_committed_record_prefix() {
    session_batch_disk_quota("dsh");
}

#[test]
fn hermes_splits_over_disk_quota_and_restarts_from_the_committed_record_prefix() {
    session_batch_disk_quota("hermes-agent");
}

#[test]
fn claude_code_splits_over_disk_quota_and_restarts_from_the_committed_record_prefix() {
    session_batch_disk_quota("claude-code");
}

fn session_batch_disk_quota(agent: &str) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("history");
    let data = root.join("sdk");
    fs::create_dir(&source).unwrap();
    let mut policy = session_delivery_policy(&source, agent, 128, 256);
    policy["sdk_options"]["delivery"]["retry_initial_ms"] = 60000.into();
    policy["sdk_options"]["delivery"]["retry_max_ms"] = 60000.into();
    let day = chrono::Local::now().format("%Y-%m-%d");
    let file = |suffix| {
        if agent != "claude-code" {
            source.join(format!("{agent}-{suffix}.jsonl"))
        } else {
            match suffix {
                "a" => source.join(format!(
                    "{agent}-{day}.segment-000000000001-{}.jsonl",
                    "a".repeat(32)
                )),
                "b" => source.join(format!(
                    "{agent}-{day}.segment-000000000002-{}.jsonl",
                    "b".repeat(32)
                )),
                _ => source.join(format!("{agent}-{day}.jsonl")),
            }
        }
    };
    let now = chrono::Utc::now().timestamp_millis();
    let record = |session: &str, id: &str, payload: &str, shift: i64| {
        let now = now + shift;
        let activity = if agent == "dsh" {
            json!({"type":"tool/call","sid":session,"time":now,
                "data":{"turn":1,"step":1,"callId":id,"name":"read","arguments":{"data":payload}}})
        } else {
            json!({"event.name":"tool.call","event.id":id,"gen_ai.session.id":session,
                "gen_ai.agent.type":agent,
                "gen_ai.turn.id":format!("{session}-1"),"gen_ai.step.id":format!("{session}-1:s1"),
                "gen_ai.tool.call.id":id,"gen_ai.tool.name":"read","time_unix_nano":(now*1_000_000).to_string(),
                "gen_ai.tool.call.arguments":{"data":payload}})
        };
        format!("{activity}\n")
    };
    let old = file("z");
    fs::write(&old, record("already-read", "previous", "small", 0)).unwrap();
    let mut first = Host::start(&data, policy.clone(), Box::default());
    first.ready();
    until(|| !captured(&first).is_empty() && first.snapshot()["delivery"]["pending_events"] == 0);
    first.stop();
    let old_offset = fs::metadata(&old).unwrap().len();

    let p = "x".repeat(72 * 1024);
    let a = file("a");
    let b = file("b");
    let lines: Vec<_> = (0..4)
        .map(|index| {
            record(
                if agent == "dsh" || index < 2 {
                    "session-a"
                } else {
                    "session-b"
                },
                &format!("wire-{index}"),
                &p,
                index + 1,
            )
        })
        .collect();
    let (split_file, expected_offset);
    if agent == "dsh" {
        fs::write(&a, lines.concat()).unwrap();
        split_file = &a;
        expected_offset = lines[..3].iter().map(|line| line.len() as u64).sum();
    } else {
        // Hermes reads at most 256 KiB of raw data per file per poll. Fill a
        // single SDK cycle through two files without depending on timing.
        fs::write(&a, lines[..2].concat()).unwrap();
        fs::write(&b, lines[2..].concat()).unwrap();
        split_file = &b;
        expected_offset = lines[2].len() as u64;
    }

    let ctx = Box::<Context>::default();
    ctx.retry.store(true, Ordering::SeqCst);
    let mut host = Host::start(&data, policy.clone(), ctx);
    host.ready();
    until(|| {
        host.snapshot()["delivery"]["pending_events"] == 3
            && host.ctx.rows.lock().unwrap().len() >= 3
    });
    let checkpoint = session_checkpoint(&data);
    assert_eq!(offset_for(&checkpoint, &old), old_offset);
    assert_eq!(offset_for(&checkpoint, split_file), expected_offset);
    if agent != "dsh" {
        assert_eq!(offset_for(&checkpoint, &a), fs::metadata(&a).unwrap().len());
    }
    let original = host.ctx.rows.lock().unwrap()[..3].to_vec();
    let original: BTreeMap<_, _> = original
        .into_iter()
        .map(|row| {
            let v: Value = serde_json::from_slice(&row).unwrap();
            (v["event.id"].as_str().unwrap().to_owned(), row)
        })
        .collect();
    assert_eq!(original.len(), 3);
    host.stop(); // Leave three unacknowledged byte-identical rows in SQLite.
    assert_eq!(
        offset_for(&session_checkpoint(&data), split_file),
        expected_offset
    );

    let mut resumed = Host::start(&data, policy, Box::default());
    resumed.ready();
    until(|| {
        captured(&resumed).len() >= 4 && resumed.snapshot()["delivery"]["pending_events"] == 0
    });
    let rows = resumed.ctx.rows.lock().unwrap().clone();
    let mut delivered = BTreeSet::new();
    for bytes in &rows {
        let row: Value = serde_json::from_slice(bytes).unwrap();
        assert!(delivered.insert(row["gen_ai.tool.call.id"].as_str().unwrap().to_owned()));
        assert_eq!(row["gen_ai.tool.call.arguments"]["data"], p);
        assert!(row.get("agent.pilot.sdk.session_record").is_none());
        if let Some(prior) = original.get(row["event.id"].as_str().unwrap()) {
            assert_eq!(prior, bytes, "durable RETRY changed an accepted row");
        } else {
            assert_eq!(row["gen_ai.tool.call.id"], "wire-3");
        }
    }
    assert_eq!(delivered, (0..4).map(|i| format!("wire-{i}")).collect());
    resumed.stop();
    let checkpoint = session_checkpoint(&data);
    assert_eq!(offset_for(&checkpoint, &old), old_offset);
    assert_eq!(offset_for(&checkpoint, &a), fs::metadata(&a).unwrap().len());
    if agent != "dsh" {
        assert_eq!(offset_for(&checkpoint, &b), fs::metadata(&b).unwrap().len());
    }
}

#[test]
fn dsh_keeps_paired_response_and_tokens_when_only_response_content_exceeds_event_limit() {
    dsh_oversized_model_record(128, 256, 192 * 1024, "small task".into());
}

#[test]
fn dsh_compacts_paired_model_content_before_exhausting_sdk_heap() {
    dsh_oversized_model_record(128, 256, 1024 * 1024 + 4096, "small task".into());
}

#[test]
fn dsh_keeps_a_pair_that_only_fits_the_queue_without_content() {
    dsh_oversized_model_record(96, 128, 72 * 1024, "s".repeat(72 * 1024));
}

#[test]
fn claude_code_compacts_only_permanently_oversized_content_and_keeps_usage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let history = root.join("history");
    fs::create_dir(&history).unwrap();
    let data = root.join("sdk");
    let mut policy = session_delivery_policy(&history, "claude-code", 128, 256);
    let excluded = root.join("excluded");
    fs::create_dir(&excluded).unwrap();
    policy["hcd"]["agent_configs"]["claude-code"]["collection"]["exclude_workspaces"] =
        json!([excluded]);
    let source = history.join(format!(
        "claude-code-{}.jsonl",
        chrono::Local::now().format("%Y-%m-%d")
    ));
    let at = chrono::Utc::now().timestamp_nanos_opt().unwrap();
    let row = |id: &str, name: &str, index: i64| {
        json!({
            "event.id":id, "event.name":name, "gen_ai.agent.type":"claude-code",
            "gen_ai.session.id":"claude-session", "gen_ai.turn.id":"turn-one",
            "gen_ai.step.id":format!("turn-one:s{}", if index <= 2 { 1 } else { 2 }),
            "gen_ai.request.model":"fixture-model", "time_unix_nano":(at + index*1_000_000).to_string(),
        })
    };
    let mut req = row("first-request", "llm.request", 0);
    req["gen_ai.input.messages"] =
        json!([{"role":"user","parts":[{"type":"text","content":"fitting prompt"}]}]);
    let tool = |id, name, index| {
        let mut v = row(id, name, index);
        v["gen_ai.tool.call.id"] = "tool-1".into();
        v["gen_ai.tool.name"] = "Read".into();
        v
    };
    let call = tool("call", "tool.call", 1);
    let mut result = tool("large-result", "tool.result", 2);
    result["gen_ai.tool.call.result"] = json!({"body":"x".repeat(192*1024)});
    let mut req2 = row("large-request", "llm.request", 3);
    // This one spans multiple source reads and exceeds the input heap limit.
    req2["gen_ai.input.messages"] =
        json!([{"role":"user","parts":[{"type":"text","content":"y".repeat(9*1024*1024)}]}]);
    let mut response = row("final-response", "llm.response", 4);
    response["gen_ai.usage.output_tokens"] = 17.into();
    response["gen_ai.response.model"] = "fixture-model".into();
    response["gen_ai.output.messages"] =
        json!([{"role":"assistant","parts":[{"type":"text","content":"fitting answer"}]}]);
    let mut irreducible = row("too-large-metadata", "tool.call", 2);
    irreducible["gen_ai.tool.call.id"] = "z".repeat(192 * 1024).into();
    let mut filtered = row("excluded", "tool.call", 2);
    filtered["gen_ai.session.id"] = "excluded-session".into();
    filtered["workspace.path"] = json!(excluded);
    let append = |rows: &[Value], file: &Path| {
        let mut out = OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .unwrap();
        for row in rows {
            writeln!(out, "{row}").unwrap();
        }
    };
    append(
        &[req, call, result, irreducible, filtered, req2, response],
        &source,
    );
    let mut host = Host::start(&data, policy.clone(), Box::default());
    host.ready();
    let expected = [
        "first-request",
        "call",
        "large-result",
        "large-request",
        "final-response",
    ];
    until(|| {
        let rows = captured(&host);
        expected
            .iter()
            .all(|id| rows.iter().any(|row| row["event.id"] == *id))
            && host.snapshot()["delivery"]["pending_events"] == 0
    });
    let rows = captured(&host);
    assert_eq!(rows.len(), expected.len());
    for (event, id) in rows.iter().zip(expected) {
        assert_eq!(event["event.id"], id);
    }
    assert_eq!(rows[2]["gen_ai.tool.call.id"], "tool-1");
    assert_eq!(rows[2]["gen_ai.tool.name"], "Read");
    assert!(rows[2].get("gen_ai.tool.call.result").is_none());
    assert!(rows[3].get("gen_ai.input.messages").is_none());
    assert!(rows[0].to_string().contains("fitting prompt"));
    assert!(rows[4].to_string().contains("fitting answer"));
    assert_eq!(rows[4]["gen_ai.usage.output_tokens"], 17);
    host.stop();
    assert_eq!(
        offset_for(&session_checkpoint(&data), &source),
        fs::metadata(&source).unwrap().len()
    );
    append(&[row("after-restart", "llm.response", 5)], &source);
    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    until(|| !captured(&host).is_empty() && host.snapshot()["delivery"]["pending_events"] == 0);
    assert_eq!(
        captured(&host)
            .iter()
            .map(|row| row["event.id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["after-restart"]
    );
    host.stop();
}

#[test]
fn hermes_partial_file_persists_zero_without_replaying_acked_sibling() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let history = root.join("history");
    fs::create_dir(&history).unwrap();
    let data = root.join("sdk");
    let policy = session_delivery_policy(&history, "hermes-agent", 128, 256);
    let half = history.join("hermes-agent-a.jsonl");
    let sibling = history.join("hermes-agent-b.jsonl");
    let row = |id| {
        json!({"event.id":id,"event.name":"tool.call","gen_ai.session.id":"session",
        "gen_ai.tool.name":"fixture","gen_ai.tool.call.id":id,
        "time_unix_nano":chrono::Utc::now().timestamp_nanos_opt().unwrap().to_string()})
    };
    let message = format!("{}\n", row("partial"));
    let mid = message.len() / 2;
    fs::write(&half, &message[..mid]).unwrap();
    fs::write(&sibling, format!("{}\n", row("before"))).unwrap();
    let mut host = Host::start(&data, policy.clone(), Box::default());
    host.ready();
    until(|| !captured(&host).is_empty() && host.snapshot()["delivery"]["pending_events"] == 0);
    assert_eq!(captured(&host)[0]["event.id"], "before");
    host.stop();
    let checkpoint = session_checkpoint(&data);
    let half_row = checkpoint
        .as_object()
        .unwrap()
        .iter()
        .find(|(key, _)| key.ends_with("hermes-agent-a.jsonl"))
        .unwrap()
        .1;
    assert_eq!(half_row["lastOffset"].as_f64(), Some(0.0));
    assert_eq!(
        offset_for(&checkpoint, &sibling),
        fs::metadata(&sibling).unwrap().len()
    );
    write!(
        OpenOptions::new().append(true).open(&half).unwrap(),
        "{}",
        &message[mid..]
    )
    .unwrap();
    writeln!(
        OpenOptions::new().append(true).open(&sibling).unwrap(),
        "{}",
        row("after")
    )
    .unwrap();
    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    until(|| captured(&host).len() >= 2 && host.snapshot()["delivery"]["pending_events"] == 0);
    assert_eq!(
        captured(&host)
            .iter()
            .map(|row| row["event.id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["partial", "after"]
    );
    host.stop();
}

fn dsh_native_line(sid: &str, time: i64, name: &str, data: Value) -> String {
    json!({"type":name,"sid":sid,"time":time,"data":data}).to_string() + "\n"
}

fn dsh_paired_model_lines(sid: &str, now: i64, system: &str, body_bytes: usize) -> String {
    let native =
        |name: &str, shift: i64, data: Value| dsh_native_line(sid, now + shift, name, data);
    [
        native("turn/start",0,json!({"turn":1})),
        native("step/start",1,json!({"turn":1,"step":1})),
        native("request/header",2,json!({"header":{"config":{"model":"deepseek-fixture","provider":"deepseek"},"system":system}})),
        // No separate assistant/chunk: the same native message yields both activities.
        native("assistant/message",4,json!({"turn":1,"step":1,"stream":[
            {"type":"chunk","time":now+3,"chunk":{"type":"text-delta"}},
            {"type":"chunk","time":now+4,"chunk":{"type":"finish","reason":{"kind":"stop"}}}
        ], "message":{"id":"paired-response","source":{"model":"deepseek-fixture"},"content":[{"type":"text","text":"x".repeat(body_bytes)}]},
        "usage":{"inputTokens":37,"outputTokens":5,"cacheReadTokens":11,"cacheWriteTokens":2}})),
        native("turn/end",5,json!({"turn":1})),
    ].concat()
}

#[test]
fn dsh_queue_split_keeps_both_rows_of_the_next_native_record_uncommitted() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("history");
    let data = root.join("sdk");
    fs::create_dir(&source).unwrap();
    let file = source.join("dsh-paired-queue.jsonl");
    let now = chrono::Utc::now().timestamp_millis();
    let sid = "paired-queue";
    let prefix = (0..2).map(|i| {
        dsh_native_line(sid, now+i, "tool/call", json!({
            "turn":1,"step":1,"callId":format!("prefix-{i}"),"name":"read","arguments":{"data":"x".repeat(72*1024)}
        }))
    }).collect::<String>();
    let system = "s".repeat(72 * 1024);
    let tail = dsh_paired_model_lines(sid, now + 3, &system, 72 * 1024);
    fs::write(&file, format!("{prefix}{tail}")).unwrap();
    let policy = session_delivery_policy(&source, "dsh", 128, 256);
    let ctx = Box::<Context>::default();
    ctx.retry.store(true, Ordering::SeqCst);
    let mut host = Host::start(&data, policy.clone(), ctx);
    host.ready();
    until(|| {
        host.snapshot()["delivery"]["pending_events"] == 2
            && host.ctx.rows.lock().unwrap().len() >= 2
    });
    assert_eq!(
        offset_for(&session_checkpoint(&data), &file),
        prefix.len() as u64
    );
    assert!(captured(&host)
        .iter()
        .all(|entry| entry["event.name"] == "tool.call"));
    host.stop();
    let mut resumed = Host::start(&data, policy, Box::default());
    resumed.ready();
    until(|| {
        captured(&resumed).len() >= 4 && resumed.snapshot()["delivery"]["pending_events"] == 0
    });
    let rows = captured(&resumed);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[2]["event.name"], "llm.request");
    assert_eq!(rows[2]["gen_ai.system_instructions"][0]["content"], system);
    assert_eq!(rows[3]["event.name"], "llm.response");
    assert_eq!(rows[3]["gen_ai.response.id"], "paired-response");
    assert_eq!(
        rows[3]["gen_ai.output.messages"][0]["parts"][0]["content"]
            .as_str()
            .unwrap()
            .len(),
        72 * 1024
    );
    assert_eq!(rows[3]["gen_ai.usage.input_tokens"], 50);
    resumed.stop();
    assert_eq!(
        offset_for(&session_checkpoint(&data), &file),
        fs::metadata(&file).unwrap().len()
    );
}

fn dsh_oversized_model_record(
    event_kib: usize,
    disk_kib: usize,
    body_bytes: usize,
    system: String,
) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("history");
    let data = root.join("sdk");
    fs::create_dir(&source).unwrap();
    let file = source.join("dsh-model.jsonl");
    let now = chrono::Utc::now().timestamp_millis();
    let logs = dsh_paired_model_lines("dsh-model", now, &system, body_bytes);
    fs::write(&file, logs).unwrap();
    let policy = session_delivery_policy(&source, "dsh", event_kib, disk_kib);
    let mut host = Host::start(&data, policy, Box::default());
    host.ready();
    until(|| captured(&host).len() >= 2 && host.snapshot()["delivery"]["pending_events"] == 0);
    let rows = captured(&host);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["event.name"], "llm.request");
    assert_eq!(rows[1]["event.name"], "llm.response");
    for key in ["gen_ai.session.id", "gen_ai.turn.id", "gen_ai.step.id"] {
        assert_eq!(rows[0][key], rows[1][key], "{key}");
        assert!(rows[0][key].as_str().is_some_and(|value| !value.is_empty()));
    }
    assert_eq!(rows[1]["gen_ai.response.id"], "paired-response");
    for (name, tokens) in [
        ("input_tokens", 50),
        ("output_tokens", 5),
        ("cache_read.input_tokens", 11),
        ("cache_creation.input_tokens", 2),
    ] {
        assert_eq!(rows[1][format!("gen_ai.usage.{name}")], tokens);
    }
    assert!(rows[1].get("gen_ai.output.messages").is_none());
    assert_eq!(rows[1]["gen_ai.response.finish_reasons"], json!(["stop"]));
    assert_eq!(rows[0]["gen_ai.system_instructions"][0]["content"], system);
    assert!(rows
        .iter()
        .all(|entry| entry.get("agent.pilot.sdk.session_record").is_none()));
    host.stop();
    assert_eq!(
        offset_for(&session_checkpoint(&data), &file),
        fs::metadata(&file).unwrap().len()
    );
    let db = rusqlite::Connection::open(data.join("outbox/delivery.sqlite")).unwrap();
    let usage = db.query_row(
        "SELECT responses,input,output,cache_read,cache_creation FROM token_usage WHERE agent='dsh'",
        [],
        |row| Ok((row.get::<_,i64>(0)?,row.get::<_,i64>(1)?,row.get::<_,i64>(2)?,row.get::<_,i64>(3)?,row.get::<_,i64>(4)?)),
    ).unwrap();
    assert_eq!(usage, (1, 50, 5, 11, 2));
}
