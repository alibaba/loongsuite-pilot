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
    for leaf in ["openclaw", "opencode", "pi-coding-agent", "shared"] {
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

#[test]
fn native_list_compares_disk_to_the_effective_settings_policy() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("home");
    let data = root.join("sdk");
    // Work on a private copy even when CI supplies an unpacked package.
    let upstream = package(&root);
    let resources = root.join("isolated-resources");
    fs::create_dir_all(resources.join("bin")).unwrap();
    let bin_name = if cfg!(windows) {
        "loongsuite-pilot-sdk-hook.exe"
    } else {
        "loongsuite-pilot-sdk-hook"
    };
    let binary = resources.join("bin").join(bin_name);
    fs::copy(upstream.join("bin").join(bin_name), &binary).unwrap();
    let initial = json!({"data_dir":data,"resource_dir":resources,"home_dir":home});
    let mut plan = policy(&home, &data);
    plan["agents"] = json!(["cursor", "qwen-work-cn"]);
    let mut host = Host::start_with_init(initial, plan.clone(), Box::default());
    host.ready();

    let list = |host: &Host, id| {
        let (code, report) = control(host, id, "list");
        assert_eq!(code, OK, "{report}");
        report
    };
    for (id, setting, control_file, keep, total) in [
        ("cursor", SETTINGS[0], "cursor-instance.json", "stop", 12),
        (
            "qwen-work-cn",
            SETTINGS[3],
            "qwen-work-cn-instance.json",
            "Stop",
            4,
        ),
    ] {
        let settings_path = home.join(setting);
        let saved = fs::read(&settings_path).unwrap();
        let ctrl = data.join("sdk-managed").join(control_file);
        let saved_control = fs::read(&ctrl).unwrap();
        assert_eq!(list(&host, id)["state"], "deployed");
        let mut settings: Value = serde_json::from_slice(&saved).unwrap();
        settings["hooks"]
            .as_object_mut()
            .unwrap()
            .retain(|key, _| key == keep);
        let incomplete = serde_json::to_vec(&settings).unwrap();
        fs::write(&settings_path, &incomplete).unwrap();
        let report = list(&host, id);
        assert_eq!(report["state"], "partial", "{report}");
        assert_eq!(report["registrations"].as_array().unwrap().len(), 1);
        assert_eq!(
            report["missing_events"].as_array().unwrap().len(),
            total - 1
        );
        assert_eq!(
            fs::read(&settings_path).unwrap(),
            incomplete,
            "list is read-only"
        );

        fs::remove_file(&settings_path).unwrap();
        let report = list(&host, id);
        assert_eq!(report["state"], "partial", "{report}");
        assert_eq!(report["missing_events"].as_array().unwrap().len(), total);
        assert!(report["registrations"].as_array().unwrap().is_empty());
        fs::write(&settings_path, saved).unwrap();

        fs::remove_file(&ctrl).unwrap();
        let report = list(&host, id);
        assert_eq!(report["state"], "partial", "{report}");
        assert_eq!(report["control_ok"], false);
        fs::write(&ctrl, b"malformed").unwrap();
        assert_eq!(list(&host, id)["state"], "partial");
        fs::write(&ctrl, saved_control).unwrap();
        assert_eq!(list(&host, id)["state"], "deployed");
    }

    let wakeup_policy = data.join("wakeups/qwen-work-cn-policy.json");
    let saved_wakeup_policy = fs::read(&wakeup_policy).unwrap();
    fs::remove_file(&wakeup_policy).unwrap();
    let report = list(&host, "qwen-work-cn");
    assert_eq!(report["state"], "partial", "{report}");
    assert_eq!(report["control_ok"], false);
    fs::write(&wakeup_policy, saved_wakeup_policy).unwrap();
    let qwen_config = home.join(SETTINGS[3]);
    let cloud = fs::read(&qwen_config).unwrap();
    plan["hcd"]["agent_configs"]["qwen-work-cn"]["hook_deployment"]["channel"] = json!("observe");
    assert_eq!(host.apply(plan.clone()).0, OK);
    let observe = fs::read(&qwen_config).unwrap();
    assert_eq!(
        list(&host, "qwen-work-cn")["registrations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    fs::write(&qwen_config, cloud).unwrap();
    let report = list(&host, "qwen-work-cn");
    assert_eq!(report["state"], "partial", "{report}");
    assert_eq!(report["missing_events"], json!(["UserPromptSubmit"]));
    fs::write(&qwen_config, observe).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&binary).unwrap().permissions();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o644)).unwrap();
        for id in ["cursor", "qwen-work-cn"] {
            let report = list(&host, id);
            assert_eq!(report["state"], "partial", "{report}");
            assert_eq!(report["hook_executable"], false);
        }
        fs::set_permissions(&binary, mode).unwrap();
    }
    fs::remove_file(data.join("sdk-managed/qwen-work-cn-instance.json")).unwrap();
    plan["agents"] = json!(["cursor"]);
    assert_eq!(host.apply(plan).0, OK);
    let report = list(&host, "qwen-work-cn");
    assert_eq!(report["state"], "disabled", "{report}");
    assert!(report["registrations"].as_array().unwrap().is_empty());
    assert_eq!(list(&host, "cursor")["state"], "deployed");
    host.stop();
}

#[test]
fn plugin_list_compares_disk_to_the_effective_settings_policy() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("home");
    let data = root.join("sdk");
    let resources = package(&root);
    let init = json!({"data_dir":data,"resource_dir":resources,"home_dir":home});
    let mut plan = policy(&home, &data);
    plan["agents"] = json!(["opencode", "openclaw"]);
    let mut host = Host::start_with_init(init, plan, Box::default());
    host.ready();
    let list = |id| {
        let (code, report) = control(&host, id, "list");
        assert_eq!(code, OK, "{report}");
        report
    };
    for (id, setting) in [("opencode", SETTINGS[1]), ("openclaw", SETTINGS[2])] {
        let path = home.join(setting);
        let saved = fs::read(&path).unwrap();
        let mut config: Value = serde_json::from_slice(&saved).unwrap();
        assert_eq!(list(id)["state"], "deployed");

        if id == "opencode" {
            config["plugin"] = json!(["a-third-party-plugin"]);
        } else {
            config["plugins"]["load"]["paths"] = json!(["/third-party/plugin"]);
        }
        let without_registration = serde_json::to_vec(&config).unwrap();
        fs::write(&path, &without_registration).unwrap();
        let report = list(id);
        assert_eq!(report["state"], "partial", "{report}");
        assert!(report["registrations"].as_array().unwrap().is_empty());
        assert_eq!(
            fs::read(&path).unwrap(),
            without_registration,
            "list rewrote the config"
        );
        fs::write(&path, b"invalid JSON").unwrap();
        assert_eq!(list(id)["state"], "partial");
        fs::write(&path, &saved).unwrap();

        let plugin = data.join("sdk-managed/plugins").join(id);
        let ctrl = plugin.join("pilot-sdk-instance.json");
        let original = fs::read(&ctrl).unwrap();
        for (key, value) in [("schema", json!(0)), ("channel", json!("different"))] {
            let mut invalid: Value = serde_json::from_slice(&original).unwrap();
            invalid[key] = value;
            fs::write(&ctrl, serde_json::to_vec(&invalid).unwrap()).unwrap();
            let report = list(id);
            assert_eq!(report["state"], "partial", "{report}");
            assert_eq!(report["control_ok"], false);
            assert_eq!(report["registrations"][0]["usable"], false);
        }
        fs::remove_file(&ctrl).unwrap();
        assert_eq!(list(id)["state"], "partial");
        fs::write(&ctrl, original).unwrap();

        let entry = plugin.join("plugin.mjs");
        let missing = entry.with_extension("disabled-test");
        fs::rename(&entry, &missing).unwrap();
        let report = list(id);
        assert_eq!(report["state"], "partial", "{report}");
        assert_eq!(report["assets_ok"], false);
        fs::rename(missing, entry).unwrap();
        assert_eq!(list(id)["state"], "deployed");
    }
    host.stop();
}

#[cfg(unix)]
#[test]
fn managed_root_host_preserves_login_uid_gid_and_mode() {
    use std::os::unix::fs::{chown, MetadataExt, PermissionsExt};
    use std::os::unix::process::CommandExt;

    // SAFETY: geteuid has no parameters; run the distinct-identity case only as root.
    if unsafe { libc::geteuid() } != 0 {
        assert!(
            std::env::var_os("PILOT_TEST_REQUIRE_ROOT").is_none(),
            "run this test as root"
        );
        return;
    }
    const UID: u32 = 65534;
    const GID: u32 = 65534;
    const PREEXISTING_GID: u32 = 65533;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
    // Stage the candidate into a directory reachable by the login identity;
    // a CI runner's temp directory may not be traversable by another user.
    let upstream = package(&root);
    let resources = if upstream == root.join("candidate") {
        upstream
    } else {
        let target = root.join("login-package");
        copy_dir(&upstream.join("bin"), &target.join("bin"));
        copy_dir(&upstream.join("assets"), &target.join("assets"));
        target
    };

    for preexisting in [true, false] {
        let home = root.join(if preexisting { "existing" } else { "fresh" });
        fs::create_dir(&home).unwrap();
        chown(&home, Some(UID), Some(GID)).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        let data = home.join("sdk");
        let as_login = |program: &str| {
            let mut cmd = Command::new(program);
            cmd.uid(UID).gid(GID).env("HOME", &home);
            cmd
        };
        let user_read = |path: &Path| {
            let result = as_login("/bin/cat").arg(path).output().unwrap();
            assert!(result.status.success(), "{}: {:?}", path.display(), result);
            result.stdout
        };
        if preexisting {
            // An older root host left its private request directory inside the
            // login account's data_dir. Keep the exact on-disk upgrade shape.
            fs::create_dir(&data).unwrap();
            chown(&data, Some(UID), Some(GID)).unwrap();
            for name in [
                "hook-requests-cloud",
                "hook-requests-local",
                "unrelated-private",
            ] {
                let path = data.join(name);
                fs::create_dir(&path).unwrap();
                fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
                assert_eq!(path.metadata().unwrap().uid(), 0);
            }
            for setting in SETTINGS {
                let target = home.join(setting);
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                fs::write(&target, br#"{"third_party":"keep-me"}"#).unwrap();
                fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
                chown(&target, Some(UID), Some(PREEXISTING_GID)).unwrap();
            }
        }

        let initial = json!({"data_dir":data,"resource_dir":resources,"home_dir":home});
        let mut all = policy(&home, &data);
        let wave: Value =
            serde_json::from_str(include_str!("../../examples/pilot_sdk_wave2_policy.json"))
                .unwrap();
        let mut pi = wave["hcd"]["agent_configs"]["pi-coding-agent"].clone();
        let pi_history = data.join("logs/pi-coding-agent");
        pi["collection"]["allowed_roots"] = json!([pi_history]);
        pi["collection"]["sources"][0]["path"] = json!(pi_history);
        all["agents"]
            .as_array_mut()
            .unwrap()
            .push("pi-coding-agent".into());
        all["hcd"]["agent_configs"]["pi-coding-agent"] = pi;
        let mut host = Host::start_with_init(initial, all.clone(), Box::default());
        host.ready();
        for channel in ["cloud", "local", "observe"] {
            let meta = data
                .join(format!("hook-requests-{channel}"))
                .metadata()
                .unwrap();
            assert_eq!(
                (meta.uid(), meta.gid(), meta.mode() & 0o7777),
                (UID, GID, 0o700)
            );
        }
        if preexisting {
            assert_eq!(data.join("unrelated-private").metadata().unwrap().uid(), 0);
        }
        let pi_gate = pi_history.join(".raw-source-gate.sqlite");
        for (path, mode) in [(&pi_history, 0o700), (&pi_gate, 0o600)] {
            let meta = path.metadata().unwrap();
            assert_eq!(
                (meta.uid(), meta.gid(), meta.mode() & 0o7777),
                (UID, GID, mode),
                "{}",
                path.display()
            );
        }
        let probe = as_login("/bin/sh")
            .args(["-c", "exec 9<> \"$1\"", "pi-gate"])
            .arg(pi_gate)
            .output()
            .unwrap();
        assert!(probe.status.success(), "{probe:?}");
        let gid = if preexisting { PREEXISTING_GID } else { GID };
        let mode = if preexisting { 0o640 } else { 0o600 };
        let assert_readable = || {
            for (id, setting) in IDS.iter().zip(SETTINGS) {
                let path = home.join(setting);
                let meta = path.metadata().unwrap();
                assert_eq!(
                    (meta.uid(), meta.gid(), meta.mode() & 0o777),
                    (UID, gid, mode),
                    "{id}"
                );
                assert_eq!(user_read(&path), fs::read(&path).unwrap(), "{id}");
            }
        };
        assert_readable();
        if !preexisting {
            for setting in SETTINGS {
                let parent = home.join(setting);
                let meta = parent.parent().unwrap().metadata().unwrap();
                assert_eq!((meta.uid(), meta.gid()), (UID, GID));
            }
        }
        for path in [
            "sdk-managed/cursor-instance.json",
            "sdk-managed/qwen-work-cn-instance.json",
            "sdk-managed/plugins/opencode/plugin.mjs",
            "sdk-managed/plugins/openclaw/plugin.mjs",
            "sdk-managed/plugins/shared/pilot-sdk-instance.mjs",
            "wakeups/qwen-work-cn-policy.json",
            "sdk-hooks-cloud.json",
        ] {
            let path = data.join(path);
            let meta = path.metadata().unwrap();
            assert_eq!(
                (meta.uid(), meta.gid(), meta.mode() & 0o777),
                (UID, GID, 0o600),
                "{}",
                path.display()
            );
            assert!(!user_read(&path).is_empty());
        }

        // Execute both configured native entrypoints as the login account, not as root.
        let hook_text = |path: &str, event: &str| {
            let config: Value = serde_json::from_slice(&user_read(&home.join(path))).unwrap();
            let hooks = config["hooks"][event].as_array().unwrap();
            let row = &hooks[0];
            row.get("command")
                .or_else(|| row["hooks"][0].get("command"))
                .unwrap()
                .as_str()
                .unwrap()
                .to_owned()
        };
        let hook_as_login = |command: &str, body: Value| {
            let mut child = as_login("/bin/sh")
                .args(["-c", command])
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
        };
        let input = json!({"conversation_id":"root-sdk-cursor","generation_id":"turn",
            "cursor_version":"3.32.10","cwd":home,"model":"fixture-model","prompt":"fixture",
            "status":"completed","text":"fixture reply"});
        for event in ["beforeSubmitPrompt", "afterAgentResponse", "stop"] {
            let output = hook_as_login(&hook_text(SETTINGS[0], event), input.clone());
            assert!(
                output.status.success() && output.stderr.is_empty(),
                "{output:?}"
            );
        }
        until(|| host.ctx.rows.lock().unwrap().len() >= 2);
        let verdict = hook_as_login(
            &hook_text(SETTINGS[3], "UserPromptSubmit"),
            json!({"hook_event_name":"UserPromptSubmit","session_id":"root-sdk-qwen",
                "prompt":"fixture check","cwd":home}),
        );
        assert_eq!(
            host.ctx.hook_entered.load(Ordering::SeqCst),
            1,
            "{verdict:?}"
        );
        assert!(verdict.status.success(), "{verdict:?}");
        let decision: Value = serde_json::from_slice(&verdict.stdout).unwrap();
        assert_eq!(decision["decision"], "block", "{decision}");
        assert!(
            decision["reason"]
                .as_str()
                .unwrap()
                .contains("SDK foreign host test"),
            "{decision}"
        );

        let before = settings(&home);
        let openclaw = home.join(SETTINGS[2]);
        // The cursor settings write happens before the read-only OpenClaw target fails.
        fs::set_permissions(&openclaw, fs::Permissions::from_mode(0o400)).unwrap();
        let mut reduced = all.clone();
        reduced["agents"] = json!(["opencode", "qwen-work-cn"]);
        let (code, error) = host.apply(reduced);
        fs::set_permissions(&openclaw, fs::Permissions::from_mode(mode)).unwrap();
        assert_eq!(code, FAILURE, "{error}");
        assert_eq!(settings(&home), before);
        assert_readable();
        assert_eq!(control(&host, "cursor", "list").1["state"], "deployed");

        wait_stop(&host);
        for id in IDS.into_iter().chain(["pi-coding-agent"]) {
            let (code, report) = control(&host, id, "clear");
            assert_eq!(code, OK, "{report}");
            assert_eq!(report["state"], "disabled", "{report}");
        }
        assert_readable();
        if preexisting {
            for bytes in settings(&home) {
                assert!(std::str::from_utf8(&bytes).unwrap().contains("keep-me"));
            }
        }
        destroy_stopped(&mut host);
    }
    // A host with an older root-private data directory can still run without
    // the four new managed deployments. Applying one rejects the incompatible
    // directory without changing its owner or the prior effective policy.
    let home = root.join("fresh");
    let legacy_data = root.join("root-private");
    fs::create_dir(&legacy_data).unwrap();
    fs::set_permissions(&legacy_data, fs::Permissions::from_mode(0o700)).unwrap();
    let initial = json!({"data_dir":legacy_data,"resource_dir":resources,"home_dir":home});
    let mut legacy = Host::start_with_init(
        initial,
        json!({"version":"legacy","agents":[],"hcd":{"agent_configs":{}}}),
        Box::default(),
    );
    legacy.ready();
    let (code, report) = legacy.apply(policy(&home, &legacy_data));
    assert_eq!(code, FAILURE, "{report}");
    assert!(report["reason"].as_str().unwrap().contains("data_dir"));
    assert_eq!(legacy.snapshot()["effective_version"], "legacy");
    assert_eq!(legacy_data.metadata().unwrap().uid(), 0);
    assert!(!legacy_data.join("sdk-managed").exists());
    legacy.stop();
}

#[test]
fn managed_pi_and_qoder_cn_use_instance_scoped_native_configurations() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("login");
    let data = home.join("pilot-sdk-state");
    let resources = package(&root);
    let pi = home.join(".pi/agent/settings.json");
    let cn = home.join(".qoder-cn/settings.json");
    fs::create_dir_all(pi.parent().unwrap()).unwrap();
    fs::create_dir_all(cn.parent().unwrap()).unwrap();
    fs::write(
        &pi,
        r#"{"extensions":["/other/extension.mjs"],"theme":"user"}"#,
    )
    .unwrap();
    fs::write(&cn, r#"{"hooks":{"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"foreign-stop"}]}]}}"#).unwrap();
    let mut policy: Value =
        serde_json::from_str(include_str!("../../examples/pilot_sdk_wave2_policy.json")).unwrap();
    policy["agents"] = json!(["pi-coding-agent", "qoder-cn"]);
    policy["hcd"]["agent_configs"]
        .as_object_mut()
        .unwrap()
        .retain(|agent, _| matches!(agent.as_str(), "pi-coding-agent" | "qoder-cn"));
    policy["hcd"]["agent_configs"]["pi-coding-agent"]["collection"]["capture_message_content"] =
        true.into();
    let mut host = Host::start_with_init(
        json!({"data_dir":data,"resource_dir":resources,"home_dir":home}),
        policy.clone(),
        Box::default(),
    );
    host.ready();
    for agent in ["pi-coding-agent", "qoder-cn"] {
        let (rc, report) = control(&host, agent, "list");
        assert_eq!(rc, OK, "{report}");
        assert_eq!(report["state"], "deployed", "{report}");
    }
    let expected = [fs::read(&pi).unwrap(), fs::read(&cn).unwrap()];
    let pi_policy = data.join("sdk-managed/plugins/pi-coding-agent/pilot-sdk-instance.json");
    fs::write(&pi_policy, br#"{"schema":99,"enabled":true}"#).unwrap();
    assert_eq!(
        control(&host, "pi-coding-agent", "list").1["state"],
        "partial"
    );
    assert_eq!(host.apply(policy.clone()).0, OK);
    assert_eq!(
        control(&host, "pi-coding-agent", "list").1["state"],
        "deployed"
    );
    assert_eq!(expected, [fs::read(&pi).unwrap(), fs::read(&cn).unwrap()]);
    let read_pi_control =
        || serde_json::from_slice::<Value>(&fs::read(&pi_policy).unwrap()).unwrap();
    let before = read_pi_control();
    let mut capture_off = policy.clone();
    capture_off["hcd"]["agent_configs"]["pi-coding-agent"]["collection"]
        ["capture_message_content"] = false.into();
    assert_eq!(host.apply(capture_off.clone()).0, OK);
    let off = read_pi_control();
    assert_eq!(off["capture"], false);
    assert!(off["captureRevocation"].is_string());
    assert_ne!(before["captureRevocation"], off["captureRevocation"]);
    let bytes = fs::read(&pi_policy).unwrap();
    assert_eq!(host.apply(capture_off).0, OK);
    assert_eq!(fs::read(&pi_policy).unwrap(), bytes);
    assert_eq!(host.apply(policy.clone()).0, OK);
    let reenabled = read_pi_control();
    assert_eq!(reenabled["capture"], true);
    assert_eq!(reenabled["captureRevocation"], off["captureRevocation"]);
    assert_eq!(
        control(&host, "pi-coding-agent", "list").1["state"],
        "deployed"
    );
    let mut without_pi = policy;
    without_pi["agents"] = json!(["qoder-cn"]);
    without_pi["hcd"]["agent_configs"]
        .as_object_mut()
        .unwrap()
        .remove("pi-coding-agent");
    assert_eq!(host.apply(without_pi).0, OK);
    let removed = read_pi_control();
    assert_eq!(removed["enabled"], false);
    assert!(removed["captureRevocation"].is_string());
    assert_ne!(removed["captureRevocation"], reenabled["captureRevocation"]);
    let disk: Value = serde_json::from_slice(&fs::read(&pi).unwrap()).unwrap();
    assert_eq!(disk["extensions"], json!(["/other/extension.mjs"]));
    assert_eq!(disk["theme"], "user");
    assert_eq!(
        control(&host, "pi-coding-agent", "list").1["state"],
        "disabled"
    );
    assert_eq!(control(&host, "qoder-cn", "list").1["state"], "deployed");
    wait_stop(&host);
    assert_eq!(control(&host, "qoder-cn", "clear").0, OK);
    assert_eq!(control(&host, "qoder-cn", "list").1["state"], "disabled");
    let disk: Value = serde_json::from_slice(&fs::read(&cn).unwrap()).unwrap();
    assert_eq!(
        disk["hooks"]["Stop"][0]["hooks"][0]["command"],
        "foreign-stop"
    );
    destroy_stopped(&mut host);
}

#[test]
fn managed_pi_packaged_extension_enforces_policy_at_raw_write_time() {
    use std::io::{BufRead, BufReader};

    // The bundled SDK job selects the Node host explicitly. No Node runtime
    // or dependencies are required to run the pure-Rust suite.
    let Some(node) = std::env::var_os("PILOT_TEST_PI_NODE").filter(|n| !n.is_empty()) else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("home");
    fs::create_dir(&home).unwrap();
    let data = home.join("pilot-sdk-state");
    let resources = package(&root);
    let controls: Value =
        serde_json::from_str(include_str!("../../examples/pilot_sdk_wave2_policy.json")).unwrap();
    let mut pi = controls["hcd"]["agent_configs"]["pi-coding-agent"].clone();
    pi["collection"]["capture_message_content"] = true.into();
    let on = json!({"version":"pi-on","agents":["pi-coding-agent"],"hcd":{"agent_configs":{"pi-coding-agent":pi}}});
    let mut off = on.clone();
    off["version"] = "pi-off".into();
    off["hcd"]["agent_configs"]["pi-coding-agent"]["collection"]["capture_message_content"] =
        false.into();
    let mut host = Host::start_with_init(
        json!({"data_dir":data,"resource_dir":resources,"home_dir":home}),
        on.clone(),
        Box::default(),
    );
    host.ready();
    let extension = data.join("sdk-managed/plugins/pi-coding-agent/index.mjs");
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pi-sdk-policy-probe.mjs");
    let launch_extension = || {
        Command::new(&node)
            .arg(&fixture)
            .arg(&extension)
            .arg(&home)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let mut worker = launch_extension();
    let mut stdin = worker.stdin.take().unwrap();
    let mut stdout = BufReader::new(worker.stdout.take().unwrap());
    let mut stage = |name: &str, in_flight: Option<&dyn Fn()>| {
        writeln!(stdin, "{name}").unwrap();
        stdin.flush().unwrap();
        let mut ack = String::new();
        if let Some(act) = in_flight {
            stdout.read_line(&mut ack).unwrap();
            assert_eq!(ack.trim_end(), "append-parked");
            act();
            ack.clear();
        }
        stdout.read_line(&mut ack).unwrap();
        assert_eq!(ack.trim_end(), name);
    };
    let read_raw = || {
        fs::read_dir(data.join("logs/pi-coding-agent"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
            .map(|path| fs::read_to_string(path).unwrap())
            .collect::<String>()
    };
    let control_path = extension.parent().unwrap().join("pilot-sdk-instance.json");
    stage("warm", None);
    stage(
        "busy",
        Some(&|| {
            let before = fs::read(&control_path).unwrap();
            let now = Instant::now();
            let (rc, report) = host.apply(off.clone());
            let elapsed = now.elapsed();
            // Always release the injected failure before asserting.
            fs::write(home.join("release-busy"), "").unwrap();
            assert_eq!(rc, FAILURE, "{report}");
            assert!(report["reason"]
                .as_str()
                .unwrap_or("")
                .contains("Pi raw history"));
            assert!(elapsed < Duration::from_secs(5), "apply must be bounded");
            assert_eq!(fs::read(&control_path).unwrap(), before);
            assert_eq!(host.snapshot()["effective_version"], "pi-on");
        }),
    );
    stage(
        "drain",
        Some(&|| {
            assert!(!read_raw().contains("before-fence-drain"));
            let release = home.join("release-drain");
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    std::thread::sleep(Duration::from_millis(100));
                    fs::write(release, "").unwrap();
                });
                assert_eq!(host.apply(off.clone()).0, OK);
                // A successful apply is a fence: the already-approved write
                // has finished, not one that can appear after this return.
                assert!(read_raw().contains("before-fence-drain"));
            });
        }),
    );
    stage("off", None);
    assert_eq!(host.apply(on.clone()).0, OK);
    stage("on", None);
    assert_eq!(host.apply(off).0, OK);
    assert_eq!(host.apply(on).0, OK);
    stage("unseen-blackout", None);
    stage("on", None);
    stage("fresh-new", None);
    // An independently loaded extension must reach the same decision without
    // in-memory session or policy state. CLI --session also emits startup.
    let mut fresh_worker = launch_extension();
    let mut fresh_stdin = fresh_worker.stdin.take().unwrap();
    let mut fresh_stdout = BufReader::new(fresh_worker.stdout.take().unwrap());
    for command in ["startup-resume", "fresh-startup"] {
        writeln!(fresh_stdin, "{command}").unwrap();
        fresh_stdin.flush().unwrap();
        let mut ack = String::new();
        fresh_stdout.read_line(&mut ack).unwrap();
        assert_eq!(ack.trim_end(), command);
    }
    drop(fresh_stdin);
    assert!(fresh_worker.wait().unwrap().success());
    wait_stop(&host);
    stage(
        "clear",
        Some(&|| {
            let (rc, report) = control(&host, "pi-coding-agent", "clear");
            fs::write(home.join("release-clear"), "").unwrap();
            assert_eq!(rc, FAILURE, "{report}");
            assert!(report["reason"]
                .as_str()
                .unwrap_or("")
                .contains("Pi raw history"));
            assert_eq!(
                control(&host, "pi-coding-agent", "list").1["state"],
                "deployed"
            );
        }),
    );
    assert_eq!(control(&host, "pi-coding-agent", "clear").0, OK);
    assert_eq!(
        control(&host, "pi-coding-agent", "list").1["state"],
        "disabled"
    );
    stage("after-clear", None);
    drop(stdin);
    assert!(worker.wait().unwrap().success());
    let raw = read_raw();
    assert!(
        !raw.contains("pi-private-"),
        "revoked content reached raw Pi history"
    );
    assert!(raw.contains("capture-before"));
    assert!(raw.contains("fresh-after-reenable"));
    assert!(raw.contains("after-unseen-blackout"));
    assert_eq!(raw.matches("before-fence-busy").count(), 1);
    assert_eq!(raw.matches("before-fence-drain").count(), 1);
    assert_eq!(raw.matches("before-fence-clear").count(), 1);
    assert!(!raw.contains("after-clear-call"));
    let rows: Vec<Value> = raw
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    for (session, full) in [
        ("fresh-new", true),
        ("fresh-startup", true),
        ("startup-resume", false),
    ] {
        let requests: Vec<_> = rows
            .iter()
            .filter(|row| row["event.name"] == "llm.request" && row["gen_ai.session.id"] == session)
            .collect();
        assert_eq!(requests.len(), 1, "{session}");
        let row = requests[0];
        assert_eq!(row["gen_ai.input.messages"].is_array(), full, "{session}");
        assert!(row["gen_ai.input.messages_delta"]
            .to_string()
            .contains(session));
    }
    let tools: Vec<_> = rows
        .iter()
        .filter(|row| row["gen_ai.tool.call.id"] == "after-revoke")
        .map(|row| row["event.name"].as_str().unwrap())
        .collect();
    assert_eq!(tools, ["tool.call", "tool.result"]);
    assert!(rows
        .iter()
        .any(|row| row["gen_ai.usage.total_tokens"] == 12));
    destroy_stopped(&mut host);
}
