use super::*;
use std::fs;

const IDS: [&str; 4] = ["cursor", "opencode", "openclaw", "qwen-work-cn"];
const SETTINGS: [&str; 4] = [
    ".cursor/hooks.json",
    ".config/opencode/opencode.jsonc",
    ".openclaw/openclaw.json",
    ".qwenworkcn/settings.json",
];

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for row in fs::read_dir(from).unwrap() {
        let row = row.unwrap();
        let target = to.join(row.file_name());
        if row.file_type().unwrap().is_dir() {
            copy_dir(&row.path(), &target);
        } else {
            fs::copy(row.path(), target).unwrap();
        }
    }
}

fn package(root: &Path) -> PathBuf {
    if let Some(path) = std::env::var_os("PILOT_TEST_SDK_RESOURCE_DIR") {
        return path.into();
    }
    let directory = root.join("candidate");
    fs::create_dir_all(directory.join("bin")).unwrap();
    let hook = Path::new(env!("CARGO_BIN_EXE_loongsuite-pilot-sdk-hook"));
    fs::copy(hook, directory.join("bin").join(hook.file_name().unwrap())).unwrap();
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/plugins");
    for leaf in ["openclaw", "opencode", "shared"] {
        copy_dir(
            &assets.join(leaf),
            &directory.join("assets/plugins").join(leaf),
        );
    }
    directory
}

fn policy(home: &Path, data: &Path) -> Value {
    let mut policy: Value =
        serde_json::from_str(include_str!("../../examples/pilot_sdk_agent_policy.json")).unwrap();
    let configs = policy["hcd"]["agent_configs"].as_object_mut().unwrap();
    configs.get_mut("cursor").unwrap()["collection"]["capture_message_content"] = false.into();
    for (id, history) in [
        ("cursor", "logs/cursor/history"),
        ("opencode", "logs/opencode"),
        ("openclaw", "logs/openclaw"),
    ] {
        let collection = &mut configs.get_mut(id).unwrap()["collection"];
        collection["allowed_roots"] = json!([data, home.join(".cursor")]);
        collection["sources"][0]["path"] = json!(data.join(history));
        collection["limits"]["poll_interval_ms"] = 100.into();
    }
    policy["sdk_options"]["delivery"]["flush_interval_ms"] = 50.into();
    policy
}

fn settings(home: &Path) -> Vec<Vec<u8>> {
    SETTINGS
        .iter()
        .map(|path| fs::read(home.join(path)).unwrap())
        .collect()
}

fn control(host: &Host, agent: &str, operation: &str) -> (i32, Value) {
    host.apply(json!({"hook_management":{"agent":agent,"operation":operation}}))
}

fn wait_stop(host: &Host) {
    assert_eq!(unsafe { (host.api().stop)(host.handle, 1000) }, OK);
    until(|| {
        host.pump();
        host.ctx.stopped.load(Ordering::SeqCst) == 1
    });
}

fn destroy_stopped(host: &mut Host) {
    until(|| unsafe { (host.api().destroy)(host.handle) } == OK);
    host.handle = std::ptr::null_mut();
}

#[test]
fn managed_four_agent_lifecycle_is_atomic_and_instance_scoped() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("agent home 测试");
    let data = root.join("sdk one 测试");
    let resources = package(&root);
    for (relative, text) in SETTINGS.iter().zip([
        r#"{"hooks":{"stop":[{"command":"foreign-cursor"}]},"trust":"cursor-user"}"#,
        "{\n  // user comment\n  \"plugin\": [[\"foreign-opencode\", {\"keep\":true}]],\n  \"theme\": \"user\"\n}\n",
        r#"{"plugins":{"allow":["foreign-openclaw"],"load":{"paths":["/user/foreign-openclaw"]},"entries":{"foreign-openclaw":{"enabled":true}}},"gateway":{"mode":"local"}}"#,
        r#"{"hooks":{"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"foreign-qwen"}]}]},"trust":"qwen-user"}"#,
    ]) {
        fs::create_dir_all(home.join(relative).parent().unwrap()).unwrap();
        fs::write(home.join(relative), text).unwrap();
    }
    let initial = json!({"data_dir":data,"resource_dir":resources,"home_dir":home});
    let all = policy(&home, &data);
    let mut host = Host::start_with_init(initial, all.clone(), Box::default());
    host.ready();
    assert_ne!(host.api().capabilities & CAP_EMBEDDED_AGENT_DEPLOYMENT, 0);
    let deployed = settings(&home);
    assert_eq!(
        serde_json::from_slice::<Value>(&deployed[0]).unwrap()["version"],
        1
    );
    for (id, expected) in IDS.iter().zip([12, 1, 1, 4]) {
        let (code, report) = control(&host, id, "list");
        assert_eq!(code, OK, "{report}");
        assert_eq!(report["state"], "deployed", "{report}");
        assert_eq!(report["registrations"].as_array().unwrap().len(), expected);
        assert_eq!(control(&host, id, "clear").0, BUSY);
    }
    assert_eq!(host.apply(all.clone()).0, OK);
    assert_eq!(settings(&home), deployed);
    let mut bad = all.clone();
    bad["version"] = json!("invalid-transaction");
    bad["agents"] = json!(["opencode", "openclaw", "qwen-work-cn"]);
    bad["hcd"]["agent_configs"]["openclaw"]["hook_deployment"]["allow_conversation_access"] =
        false.into();
    let openclaw = home.join(SETTINGS[2]);
    let original_mode = fs::metadata(&openclaw).unwrap().permissions();
    let mut readonly = original_mode.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&openclaw, readonly).unwrap();
    let (code, error) = host.apply(bad);
    fs::set_permissions(&openclaw, original_mode).unwrap();
    assert_eq!(code, FAILURE, "{error}");
    assert_eq!(
        settings(&home),
        deployed,
        "failed write must roll back earlier Agent writes"
    );
    assert_eq!(host.snapshot()["effective_version"], all["version"]);
    assert_eq!(
        serde_json::from_slice::<Value>(
            &fs::read(data.join("sdk-managed/cursor-instance.json")).unwrap()
        )
        .unwrap()["enabled"],
        true,
        "the activity producer must also roll back"
    );

    for (index, id) in IDS.iter().enumerate() {
        let mut failed = all.clone();
        failed["version"] = json!("write-rejected");
        failed["agents"] = json!(IDS.iter().filter(|agent| *agent != id).collect::<Vec<_>>());
        let file = home.join(SETTINGS[index]);
        let mode = fs::metadata(&file).unwrap().permissions();
        let mut ro = mode.clone();
        ro.set_readonly(true);
        fs::set_permissions(&file, ro).unwrap();
        let (code, report) = host.apply(failed);
        fs::set_permissions(file, mode).unwrap();
        assert_eq!(code, FAILURE, "{report}");
        assert_eq!(
            settings(&home),
            deployed,
            "must retain all settings when {id} cannot be written"
        );
        assert_eq!(host.snapshot()["effective_version"], all["version"]);
        assert_eq!(control(&host, id, "list").1["state"], "deployed");
    }
    for id in &IDS {
        let mut reduced = all.clone();
        reduced["agents"] = json!(IDS.iter().filter(|a| *a != id).collect::<Vec<_>>());
        let (code, report) = host.apply(reduced);
        assert_eq!(code, OK, "{report}");
        assert_eq!(control(&host, id, "list").1["state"], "disabled");
        for other in IDS.iter().filter(|a| *a != id) {
            assert_eq!(control(&host, other, "list").1["state"], "deployed");
        }
        assert_eq!(host.apply(all.clone()).0, OK);
        assert_eq!(control(&host, id, "list").1["state"], "deployed");
    }
    let other_data = root.join("sdk two");
    let init2 = json!({"data_dir":other_data,"resource_dir":resources,"home_dir":home});
    let mut second = policy(&home, &other_data);
    second["agents"] = json!(["cursor", "qwen-work-cn"]);
    let mut other = Host::start_with_init(init2, second.clone(), Box::default());
    other.ready();
    for id in ["openclaw", "opencode"] {
        let mut conflict = second.clone();
        conflict["agents"].as_array_mut().unwrap().push(json!(id));
        let before = settings(&home);
        assert_eq!(other.apply(conflict).0, FAILURE);
        assert_eq!(settings(&home), before);
    }
    wait_stop(&host);
    for id in IDS {
        assert_eq!(control(&host, id, "list").1["state"], "deployed");
        let (code, report) = control(&host, id, "clear");
        assert_eq!(code, OK, "{report}");
        assert_eq!(report["state"], "disabled");
        assert_eq!(control(&host, id, "clear").0, OK);
    }
    for id in ["cursor", "qwen-work-cn"] {
        assert_eq!(control(&other, id, "list").1["state"], "deployed");
    }
    let after = settings(&home);
    for (raw, expected) in after.iter().zip([
        "foreign-cursor",
        "foreign-opencode",
        "foreign-openclaw",
        "foreign-qwen",
    ]) {
        assert!(std::str::from_utf8(raw).unwrap().contains(expected));
    }
    assert!(std::str::from_utf8(&after[1])
        .unwrap()
        .contains("// user comment"));
    let openclaw: Value = serde_json::from_slice(&after[2]).unwrap();
    assert_eq!(openclaw["plugins"]["allow"], json!(["foreign-openclaw"]));
    assert_eq!(
        openclaw["plugins"]["entries"]["foreign-openclaw"]["enabled"],
        true
    );
    destroy_stopped(&mut host);
    wait_stop(&other);
    for id in ["cursor", "qwen-work-cn"] {
        assert_eq!(control(&other, id, "clear").0, OK);
    }
    destroy_stopped(&mut other);
}

fn invoke(
    resources: &Path,
    data: &Path,
    channel: &str,
    agent: &str,
    event: &str,
    body: &Value,
) -> std::process::Output {
    let bin = resources.join("bin").join(if cfg!(windows) {
        "loongsuite-pilot-sdk-hook.exe"
    } else {
        "loongsuite-pilot-sdk-hook"
    });
    let mut child = Command::new(bin)
        .args([
            "sdk-hook",
            "--agent",
            agent,
            "--channel",
            channel,
            "--event",
            event,
            "--data-dir",
        ])
        .arg(data)
        .arg("--pilot-sdk-embedded")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(body.to_string().as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn managed_cursor_hook_delivers_redacted_activity_and_resumes_without_replay() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("home");
    let data = root.join("sdk");
    let resources = package(&root);
    let initial = json!({"data_dir":data,"resource_dir":resources,"home_dir":home});
    let mut plan = policy(&home, &data);
    plan["agents"] = json!(["cursor"]);
    let mut host = Host::start_with_init(initial.clone(), plan.clone(), Box::default());
    host.ready();
    let body = |turn: &str| {
        json!({"conversation_id":"same-session","generation_id":turn,
        "cursor_version":"3.30.14","cwd":home,"model":"cursor-test","prompt":"do-not-persist",
        "status":"completed","text":"do-not-persist-response"})
    };
    let turn = |id| {
        for event in ["beforeSubmitPrompt", "afterAgentResponse", "stop"] {
            let r = invoke(&resources, &data, "observe", "cursor", event, &body(id));
            assert!(r.status.success(), "{r:?}");
            assert!(r.stderr.is_empty(), "{r:?}");
        }
    };
    let ids = |host: &Host| {
        host.ctx
            .rows
            .lock()
            .unwrap()
            .iter()
            .map(|bytes| {
                assert!(!String::from_utf8_lossy(bytes).contains("do-not-persist"));
                let row: Value = serde_json::from_slice(bytes).unwrap();
                row["event.id"].as_str().expect("stable id").to_owned()
            })
            .collect::<Vec<_>>()
    };
    turn("one");
    until(|| ids(&host).len() >= 2);
    until(|| host.snapshot()["delivery"]["pending_events"] == 0);
    let first = ids(&host);
    host.stop();
    turn("two");
    let mut resumed = Host::start_with_init(initial, plan, Box::default());
    resumed.ready();
    until(|| ids(&resumed).len() >= first.len());
    wait_stop(&resumed);
    let next = ids(&resumed);
    assert_eq!(first.len(), next.len());
    assert!(next.iter().all(|id| !first.contains(id)));
    assert_eq!(
        next.iter().collect::<std::collections::HashSet<_>>().len(),
        next.len()
    );
    destroy_stopped(&mut resumed);
}
