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
