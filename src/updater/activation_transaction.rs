//! 更新指针和服务入口的持久事务；取消时回滚，崩溃后在下次检查前恢复。

use super::activation_file_targets as binding;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;
// Thirty-one registered resource roles plus at most six activation targets.
// Includes the nine Codex Node Hook resources that can be restored on rollback.
const MAX_TARGETS: usize = 47;
// Agent settings also use the fixed byte budget below. Give recorded settings
// their own target slots so a full package does not crowd them out.
const MAX_NATIVE_HOOK_SETTINGS: usize = MAX_TARGETS;
const MAX_JOURNAL_BYTES: usize = MAX_TARGETS * MAX_SNAPSHOT_BYTES * 4 + 64 * 1024;

fn target_count_valid(targets: &BTreeMap<String, PathBuf>) -> bool {
    let settings = targets
        .keys()
        .filter(|key| key.starts_with(binding::NATIVE_HOOK_SETTINGS_PREFIX))
        .count();
    settings <= MAX_NATIVE_HOOK_SETTINGS && targets.len() - settings <= MAX_TARGETS
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct FileState {
    hex: String,
    mode: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<(u32, u32)>,
}

fn tracks_owner(key: &str) -> bool {
    key.starts_with("managed:") || key == "offline-deny"
}

fn same_snapshot(current: Option<&FileState>, expected: Option<&FileState>) -> bool {
    match (current, expected) {
        (Some(current), Some(expected)) => {
            current.hex == expected.hex
                && current.mode == expected.mode
                && expected
                    .owner
                    .is_none_or(|owner| current.owner == Some(owner))
        }
        (None, None) => true,
        _ => false,
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    original: Option<FileState>,
    intended: Option<FileState>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    schema: u32,
    committed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hook_ingress_armed: bool,
    targets: BTreeMap<String, PathBuf>,
    changes: BTreeMap<String, Change>,
}

pub(crate) struct ActivationTransaction {
    path: PathBuf,
    targets: BTreeMap<String, PathBuf>,
    journal: Journal,
    finished: bool,
}

impl ActivationTransaction {
    pub fn begin(cache: &Path, targets: BTreeMap<String, PathBuf>) -> Result<Self> {
        ensure!(target_count_valid(&targets), "更新目标数量无效");
        let targets = binding::bind_all(targets)?;
        let journal_path = binding::bind(&cache.join("update-recovery.json"))?;
        binding::validate(&targets, &journal_path)?;
        ensure!(!targets.is_empty(), "更新目标数量无效");
        ensure!(
            targets.values().all(|path| path.is_absolute()),
            "更新目标必须为绝对路径"
        );
        ensure!(
            targets
                .values()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                == targets.len(),
            "更新目标路径不能重复"
        );
        Self::recover(cache, targets.clone())?;
        let _resource_lock = binding::resource_lock(&targets)?;
        let changes = targets
            .iter()
            .map(|(key, path)| {
                Ok((
                    key.clone(),
                    Change {
                        original: snapshot_target(key, path)?,
                        intended: None,
                    },
                ))
            })
            .collect::<Result<_>>()?;
        let transaction = Self {
            path: journal_path,
            targets: targets.clone(),
            journal: Journal {
                schema: 2,
                committed: false,
                hook_ingress_armed: false,
                targets,
                changes,
            },
            finished: false,
        };
        transaction.persist()?;
        Ok(transaction)
    }

    /// Enroll discovered settings after the caller holds the Hook asset and file locks.
    pub(crate) fn enroll_native_hook_settings(
        &mut self,
        settings: BTreeMap<String, PathBuf>,
    ) -> Result<()> {
        if settings.is_empty() {
            return Ok(());
        }
        ensure!(!self.finished, "更新事务已结束");
        let mut targets = self.targets.clone();
        for (key, path) in &settings {
            ensure!(
                key.starts_with(binding::NATIVE_HOOK_SETTINGS_PREFIX) && !targets.contains_key(key),
                "Hook 恢复目标角色无效或重复"
            );
            // The corresponding lock authorizes this physical path only.
            binding::ensure_bound(path)?;
            targets.insert(key.clone(), path.clone());
        }
        ensure!(target_count_valid(&targets), "更新目标数量无效");
        binding::validate(&targets, &self.path)?;
        let changes = settings
            .iter()
            .map(|(key, path)| {
                Ok((
                    key.clone(),
                    Change {
                        original: snapshot_target(key, path)?,
                        intended: None,
                    },
                ))
            })
            .collect::<Result<BTreeMap<_, _>>>()?;
        self.targets = targets;
        self.journal.targets.extend(settings);
        self.journal.changes.extend(changes);
        self.persist()
    }

    pub(crate) fn has_target_prefix(cache: &Path, prefix: &str) -> Result<bool> {
        let path = binding::bind(&cache.join("update-recovery.json"))?;
        let Some(bytes) = read_bounded(&path, MAX_JOURNAL_BYTES)? else {
            return Ok(false);
        };
        let journal: Journal =
            serde_json::from_slice(&bytes).context("更新恢复记录损坏，保留当前版本和恢复材料")?;
        Ok(journal.targets.keys().any(|key| key.starts_with(prefix)))
    }

    pub fn recover(cache: &Path, targets: BTreeMap<String, PathBuf>) -> Result<()> {
        Self::recover_compatible(cache, targets.clone(), targets)
    }

    /// 仅允许调用方显式登记的旧完整目标集合，不能信任 journal 自带的任意路径。
    pub fn recover_compatible(
        cache: &Path,
        targets: BTreeMap<String, PathBuf>,
        legacy: BTreeMap<String, PathBuf>,
    ) -> Result<()> {
        Self::recover_registered(cache, &[targets, legacy], &BTreeMap::new())
    }

    /// Resource roles come from the fixed compiled registry; disk paths never authorize restoration.
    pub fn recover_registered(
        cache: &Path,
        required: &[BTreeMap<String, PathBuf>],
        registered: &BTreeMap<String, PathBuf>,
    ) -> Result<()> {
        ensure!(
            !required.is_empty() && required.len() <= 3,
            "恢复布局数量无效"
        );
        let path = binding::bind(&cache.join("update-recovery.json"))?;
        let Some(bytes) = read_bounded(&path, MAX_JOURNAL_BYTES)? else {
            return Ok(());
        };
        let journal: Journal =
            serde_json::from_slice(&bytes).context("更新恢复记录损坏，保留当前版本和恢复材料")?;
        ensure!(target_count_valid(&journal.targets), "更新目标数量无效");
        // Keep the original physical authority. Never canonicalize a recorded path
        // again and silently authorize the new destination of a replaced ancestor.
        for recorded in journal.targets.values() {
            binding::ensure_bound(recorded)?;
        }
        let base_keys: std::collections::BTreeSet<_> = journal
            .targets
            .keys()
            .filter(|key| !registered.contains_key(*key))
            .cloned()
            .collect();
        let base = required
            .iter()
            .find(|candidate| {
                candidate
                    .keys()
                    .cloned()
                    .collect::<std::collections::BTreeSet<_>>()
                    == base_keys
            })
            .context("更新恢复记录的目标集合无效")?;
        let mut targets = binding::bind_all(base.clone())?;
        for (key, recorded) in &journal.targets {
            if let Some(allowed) = registered.get(key) {
                let allowed = binding::bind(allowed)?;
                ensure!(
                    binding::same(recorded, &allowed),
                    "运行资源恢复目标不属于当前安装"
                );
                targets.insert(key.clone(), recorded.clone());
            } else {
                ensure!(
                    targets
                        .get(key)
                        .is_some_and(|allowed| binding::same(recorded, allowed)),
                    "更新恢复记录的目标路径无效"
                );
            }
        }
        binding::validate(&targets, &path)?;
        ensure!(
            journal.schema == 2
                && journal.targets.len() == targets.len()
                && !targets.is_empty()
                && targets.values().all(|path| path.is_absolute())
                && targets
                    .values()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    == targets.len()
                && journal.changes.len() == targets.len()
                && journal.changes.keys().eq(targets.keys()),
            "更新恢复记录的目标集合无效"
        );
        if let Some(marker) = journal.changes.get(binding::DSH_MARKER) {
            if let Some(intended) = &marker.intended {
                ensure!(
                    intended.hex == hex::encode(b"enabled\n")
                        && intended.mode == comparable_mode(0o600),
                    "DSH 运行标记意图无效"
                );
            }
        }
        for change in journal.changes.values() {
            for state in [&change.original, &change.intended].into_iter().flatten() {
                ensure!(
                    state.hex.len() <= MAX_SNAPSHOT_BYTES * 2 && state.mode & !0o777 == 0,
                    "更新恢复记录无效"
                );
                hex::decode(&state.hex)?;
            }
        }
        let targets = journal.targets.clone();
        let mut transaction = Self {
            path,
            targets,
            journal,
            finished: false,
        };
        if transaction.journal.committed
            || (transaction.journal.hook_ingress_armed
                && transaction.rollback_ingress_is_closed()?)
        {
            transaction.finished = true;
            fs::remove_file(&transaction.path)?;
            return Ok(());
        }
        transaction.rollback()
    }

    pub fn original_bytes(&self, key: &str) -> Result<Option<Vec<u8>>> {
        self.journal
            .changes
            .get(key)
            .context("未知更新目标")?
            .original
            .as_ref()
            .map(|state| hex::decode(&state.hex).map_err(Into::into))
            .transpose()
    }

    pub fn write_preserving_mode(
        &mut self,
        key: &str,
        bytes: &[u8],
        default_mode: u32,
    ) -> Result<()> {
        self.write_preserving_metadata(key, bytes, default_mode, None)
    }

    /// The caller derives the owner of a new SDK file from the authorized login
    /// home. Existing files always retain their live owner, group and mode.
    pub(crate) fn write_preserving_metadata(
        &mut self,
        key: &str,
        bytes: &[u8],
        default_mode: u32,
        new_owner: Option<(u32, u32)>,
    ) -> Result<()> {
        let mode = self
            .journal
            .changes
            .get(key)
            .context("未知更新目标")?
            .original
            .as_ref()
            .map_or(default_mode, |state| state.mode);
        self.write_with_owner(key, bytes, mode, new_owner)
    }

    pub fn write(&mut self, key: &str, bytes: &[u8], mode: u32) -> Result<()> {
        self.write_with_owner(key, bytes, mode, None)
    }

    pub(crate) fn write_with_owner(
        &mut self,
        key: &str,
        bytes: &[u8],
        mode: u32,
        new_owner: Option<(u32, u32)>,
    ) -> Result<()> {
        let _resource_lock = binding::resource_lock(&self.targets)?;
        let owner = self.record_intent(key, bytes, mode, new_owner)?;
        atomic_write_with_owner(
            self.targets.get(key).context("未知更新目标")?,
            bytes,
            mode,
            owner,
        )
    }

    /// An exact producer-owned child side effect is journaled without enabling the Agent early.
    pub fn expect_dsh_marker(&mut self) -> Result<()> {
        let _resource_lock = binding::resource_lock(&self.targets)?;
        self.record_intent(binding::DSH_MARKER, b"enabled\n", 0o600, None)
            .map(|_| ())
    }

    fn record_intent(
        &mut self,
        key: &str,
        bytes: &[u8],
        mode: u32,
        new_owner: Option<(u32, u32)>,
    ) -> Result<Option<(u32, u32)>> {
        ensure!(!self.finished, "更新事务已结束");
        ensure!(
            bytes.len() <= MAX_SNAPSHOT_BYTES && mode & !0o777 == 0,
            "更新文件超出快照限制"
        );
        ensure!(
            new_owner.is_none() || tracks_owner(key),
            "invalid owner target: {key}"
        );
        self.check_bound()?;
        let path = self.targets.get(key).context("未知更新目标")?;
        binding::writable_parent(path)?;
        let change = self.journal.changes.get_mut(key).context("未知更新目标")?;
        ensure!(
            change.intended.is_none(),
            "每个更新目标只允许写入一次：{key}"
        );
        let current = snapshot_target(key, path)?;
        ensure!(
            same_snapshot(current.as_ref(), change.original.as_ref()),
            "更新目标已由其他进程修改：{key}"
        );
        if current.is_some() {
            ensure!(
                !crate::utils::runtime_paths::runtime_metadata(path)?
                    .permissions()
                    .readonly(),
                "更新目标为只读，保留原文件：{key}"
            );
        }
        let owner = current.as_ref().map_or(new_owner, |state| state.owner);
        change.intended = Some(FileState {
            hex: hex::encode(bytes),
            mode: comparable_mode(mode),
            owner,
        });
        // 写入意图先持久化；崩溃发生在任一侧都能确定允许恢复的字节。
        self.persist()?;
        Ok(owner)
    }

    pub fn commit(&mut self) -> Result<()> {
        self.commit_with_mode(false)
    }

    pub(crate) fn commit_node_rollback(&mut self) -> Result<()> {
        self.commit_with_mode(true)
    }

    fn rollback_ingress(&self) -> Result<PathBuf> {
        let root = self.path.parent().context("更新恢复记录缺少安装根目录")?;
        let path = root
            .canonicalize()?
            .join(crate::sdk::hook_ingress::ROLLBACK_INBOX);
        crate::utils::source_access::private_path(&path)?;
        Ok(path)
    }

    fn rollback_ingress_is_closed(&self) -> Result<bool> {
        let path = self.rollback_ingress()?;
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                ensure!(meta.is_dir(), "Hook rollback ingress is not a directory");
                Ok(false)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(true),
            Err(err) => Err(err.into()),
        }
    }

    fn commit_with_mode(&mut self, node_rollback: bool) -> Result<()> {
        let _resource_lock = binding::resource_lock(&self.targets)?;
        self.check_bound()?;
        ensure!(!self.finished, "更新事务已结束");
        if let Some(marker) = self.journal.changes.get_mut(binding::DSH_MARKER) {
            if marker.intended.is_some()
                && snapshot_target(binding::DSH_MARKER, &self.targets[binding::DSH_MARKER])?
                    == marker.original
            {
                marker.intended = None;
                self.persist()?;
            }
        }
        for (key, change) in &self.journal.changes {
            let expected = change.intended.as_ref().or(change.original.as_ref());
            ensure!(
                same_snapshot(snapshot_target(key, &self.targets[key])?.as_ref(), expected),
                "更新目标在提交前被外部修改，保留恢复材料：{key}"
            );
        }
        if node_rollback {
            // All version/Hook changes are written and verified. Arm recovery
            // BEFORE the final decision: removing the directory only succeeds
            // if no publisher has inserted a durable late record. There is no
            // further fallible commit write after a successful remove.
            let ingress = self.rollback_ingress()?;
            self.journal.hook_ingress_armed = true;
            self.persist()?;
            fs::remove_dir(ingress).context("Hook notifications arrived during rollback or ingress could not be closed; current Rust version retained")?;
        } else {
            self.journal.committed = true;
            if let Err(err) = self.persist() {
                self.journal.committed = false;
                return Err(err);
            }
        }
        self.finished = true;
        // 提交记录已落盘，清理失败不会把成功更新误回滚。
        let _ = fs::remove_file(&self.path);
        Ok(())
    }

    pub fn rollback(&mut self) -> Result<()> {
        if self.finished {
            return Ok(());
        }
        let _resource_lock = binding::resource_lock(&self.targets)?;
        self.check_bound()?;
        // 先检查全部目标，避免发现用户改动时只恢复了一半。
        for (key, change) in &self.journal.changes {
            let current = snapshot_target(key, &self.targets[key])?;
            ensure!(
                same_snapshot(current.as_ref(), change.original.as_ref())
                    || (change.intended.is_some()
                        && same_snapshot(current.as_ref(), change.intended.as_ref())),
                "回滚目标已被外部修改，保留恢复材料：{key}"
            );
        }
        for (key, change) in &self.journal.changes {
            let path = &self.targets[key];
            let current = snapshot_target(key, path)?;
            if same_snapshot(current.as_ref(), change.original.as_ref()) {
                continue;
            }
            ensure!(
                change.intended.is_some()
                    && same_snapshot(current.as_ref(), change.intended.as_ref()),
                "回滚目标已被外部修改，保留恢复材料：{key}"
            );
            match &change.original {
                // Use verified live metadata; a journal cannot authorize chown.
                Some(state) => atomic_write_with_owner(
                    path,
                    &hex::decode(&state.hex)?,
                    state.mode,
                    current.and_then(|state| state.owner),
                )?,
                None => match fs::remove_file(path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => return Err(err.into()),
                },
            }
        }
        fs::remove_file(&self.path)?;
        self.finished = true;
        Ok(())
    }

    fn check_bound(&self) -> Result<()> {
        binding::ensure_bound(&self.path)?;
        for path in self.targets.values() {
            binding::ensure_bound(path)?;
        }
        binding::validate(&self.targets, &self.path)
    }

    fn persist(&self) -> Result<()> {
        self.check_bound()?;
        binding::writable_parent(&self.path)?;
        let bytes = serde_json::to_vec(&self.journal)?;
        ensure!(bytes.len() <= MAX_JOURNAL_BYTES, "更新恢复记录大小超限");
        atomic_write(&self.path, &bytes, 0o600)
    }
}

impl Drop for ActivationTransaction {
    fn drop(&mut self) {
        if let Err(err) = self.rollback() {
            eprintln!(
                "更新回滚失败，恢复材料保留在 {}：{err:#}",
                self.path.display()
            );
        }
    }
}

#[cfg(test)]
#[test]
fn node_rollback_recovery_respects_the_atomic_hook_cutover() {
    for gate_closed in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().canonicalize().unwrap();
        let current = cache.join("current");
        let gate = cache.join(crate::sdk::hook_ingress::ROLLBACK_INBOX);
        fs::write(&current, b"rust\n").unwrap();
        fs::create_dir(&gate).unwrap();
        let targets = BTreeMap::from([("current".to_owned(), current.clone())]);
        let mut txn = ActivationTransaction::begin(&cache, targets.clone()).unwrap();
        txn.write("current", b"node\n", 0o600).unwrap();
        txn.journal.hook_ingress_armed = true;
        txn.persist().unwrap();
        if gate_closed {
            fs::remove_dir(&gate).unwrap();
        } else {
            fs::write(gate.join("qwen-kept.json"), b"{}").unwrap();
        }
        // Simulate exit without the normal Drop rollback or clearing journal.
        txn.finished = true;
        drop(txn);
        ActivationTransaction::recover(&cache, targets).unwrap();
        assert_eq!(
            fs::read(&current).unwrap(),
            if gate_closed { b"node\n" } else { b"rust\n" }
        );
        assert_eq!(gate.join("qwen-kept.json").exists(), !gate_closed);
        assert!(!cache.join("update-recovery.json").exists());
    }
}

#[cfg(test)]
#[test]
fn node_rollback_cannot_commit_while_an_accepted_hook_is_paused_before_publish() {
    use crate::sdk::hook_ingress::{
        lock_for_rollback, lock_writer, publish_transition, WriterLease, ROLLBACK_INBOX,
    };

    let tmp = tempfile::tempdir().unwrap();
    let cache = tmp.path().canonicalize().unwrap();
    let current = cache.join("current");
    let sdk = cache.join("sdk");
    fs::create_dir(&sdk).unwrap();
    fs::write(&current, b"rust\n").unwrap();
    let installer = lock_for_rollback(&sdk, &cache).unwrap();
    let WriterLease::Switching(slot) = lock_writer(&sdk).unwrap() else {
        panic!("publisher must reserve during the cutover")
    };
    let targets = BTreeMap::from([("current".to_owned(), current.clone())]);
    let mut txn = ActivationTransaction::begin(&cache, targets.clone()).unwrap();
    txn.write("current", b"node\n", 0o600).unwrap();
    // The old Hook is deliberately paused before any bytes are written.
    assert!(txn.commit_node_rollback().is_err());
    txn.rollback().unwrap();
    drop(installer);
    assert_eq!(fs::read(&current).unwrap(), b"rust\n");
    let gate = cache.join(ROLLBACK_INBOX);
    let record = br#"{"session_id":"capture-once"}"#;
    publish_transition(slot, "qwen-restored.json", record).unwrap();
    assert_eq!(fs::read_dir(&gate).unwrap().count(), 1);
    assert_eq!(fs::read(gate.join("qwen-restored.json")).unwrap(), record);
}

#[cfg(test)]
#[test]
fn node_rollback_routes_hook_paused_before_reserving_to_the_committed_owner() {
    use crate::sdk::hook_ingress::{
        lock_for_rollback, lock_writer_before_reserve, publish_transition, WriterLease,
        ROLLBACK_INBOX,
    };

    for (commit, release_lease) in [(false, false), (false, true), (true, false), (true, true)] {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().canonicalize().unwrap();
        let root = cache.join("sdk");
        let rust = cache.join("versions/native");
        let node = cache.join("versions/legacy");
        for dir in [&root, &rust, &node] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(rust.join("runtime-manifest.json"), br#"{"runtime":"rust"}"#).unwrap();
        fs::write(
            node.join("package.json"),
            br#"{"name":"loongsuite-pilot","version":"1.20.0"}"#,
        )
        .unwrap();
        fs::write(node.join("VERSION"), b"version=1.20.0\n").unwrap();
        let current = cache.join("current");
        fs::write(&current, b"native\n").unwrap();
        let gate = cache.join(ROLLBACK_INBOX);
        let mut installer = Some(lock_for_rollback(&root, &cache).unwrap());
        let targets = BTreeMap::from([("current".to_owned(), current.clone())]);
        let mut txn = ActivationTransaction::begin(&cache, targets).unwrap();
        let owner = lock_writer_before_reserve(&root, || {
            // The Hook has observed contention, but it has not created any
            // file. Commit/abort the actual activation at that exact point.
            assert_eq!(fs::read_dir(&gate).unwrap().count(), 0);
            txn.write("current", b"legacy\n", 0o600).unwrap();
            if commit {
                txn.commit_node_rollback().unwrap();
            } else {
                let blocker = gate.join("cursor-existing.json");
                fs::write(&blocker, b"{}").unwrap();
                assert!(txn.commit_node_rollback().is_err());
                txn.rollback().unwrap();
                fs::remove_file(blocker).unwrap();
            }
            if release_lease {
                drop(installer.take());
            }
        })
        .unwrap();
        if commit {
            assert!(matches!(owner, WriterLease::Node(_)));
            assert_eq!(fs::read(&current).unwrap(), b"legacy\n");
            assert!(!gate.exists(), "do not recreate the retired Rust queue");
        } else {
            let WriterLease::Switching(slot) = owner else {
                panic!("the original Rust runtime must still own the callback");
            };
            let original = br#"{"session_id":"paused-before-reserve"}"#;
            publish_transition(slot, "qwen-late.json", original).unwrap();
            assert_eq!(fs::read(&current).unwrap(), b"native\n");
            assert_eq!(fs::read_dir(&gate).unwrap().count(), 1);
            assert_eq!(fs::read(gate.join("qwen-late.json")).unwrap(), original);
        }
    }
}

fn comparable_mode(mode: u32) -> u32 {
    if cfg!(unix) {
        mode
    } else {
        0o644
    }
}

fn read_bounded(path: &Path, limit: usize) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
        Ok(_) => {}
    }
    let meta = crate::utils::runtime_paths::runtime_metadata(path)?;
    ensure!(
        meta.is_file() && meta.len() <= limit as u64,
        "更新目标不是受支持的普通文件：{}",
        path.display()
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "更新文件读取超限");
    Ok(Some(bytes))
}

fn snapshot_target(key: &str, path: &Path) -> Result<Option<FileState>> {
    let Some(bytes) = read_bounded(path, MAX_SNAPSHOT_BYTES)? else {
        return Ok(None);
    };
    #[cfg(unix)]
    let (mode, owner) = {
        use std::os::unix::fs::MetadataExt;
        let meta = crate::utils::runtime_paths::runtime_metadata(path)?;
        (
            meta.mode() & 0o777,
            tracks_owner(key).then(|| (meta.uid(), meta.gid())),
        )
    };
    #[cfg(not(unix))]
    let (mode, owner) = {
        let _ = key;
        (0o644, None)
    };
    Ok(Some(FileState {
        hex: hex::encode(bytes),
        mode,
        owner,
    }))
}

fn atomic_write(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    atomic_write_with_owner(path, bytes, mode, None)
}

fn atomic_write_with_owner(
    path: &Path,
    bytes: &[u8],
    mode: u32,
    owner: Option<(u32, u32)>,
) -> Result<()> {
    let parent = path.parent().context("更新文件缺少父目录")?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    crate::utils::file_ownership::set_owner(temp.as_file(), owner)
        .context("Unable to preserve Agent file ownership")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|err| err.error)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn targets(root: &Path) -> BTreeMap<String, PathBuf> {
        [
            ("current".into(), root.join("current")),
            ("service".into(), root.join("bin/service")),
        ]
        .into()
    }

    #[test]
    fn registered_hook_settings_fit_when_the_existing_target_budget_is_full() {
        let root = tempfile::tempdir().unwrap();
        let base: BTreeMap<_, _> = (0..MAX_TARGETS)
            .map(|index| {
                (
                    format!("base-{index}"),
                    root.path().join(format!("base-{index}")),
                )
            })
            .collect();
        let key = format!("{}fixture", binding::NATIVE_HOOK_SETTINGS_PREFIX);
        let settings = root.path().join("agent-settings.json");
        let registered = BTreeMap::from([(key.clone(), settings.clone())]);
        let mut targets = base.clone();
        targets.extend(registered.clone());
        fs::write(&settings, b"original").unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets).unwrap();
        tx.write_preserving_mode(&key, b"retired", 0o600).unwrap();
        std::mem::forget(tx);

        ActivationTransaction::recover_registered(root.path(), &[base], &registered).unwrap();
        assert_eq!(fs::read(settings).unwrap(), b"original");
    }

    #[test]
    fn duplicate_target_paths_are_rejected_before_journal_creation() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.json");
        let targets = [("config".into(), path.clone()), ("layout".into(), path)].into();
        assert!(ActivationTransaction::begin(root.path(), targets).is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn cancellation_restores_bytes_permissions_and_missing_targets() {
        let root = tempfile::tempdir().unwrap();
        atomic_write(&root.path().join("current"), b"old\r\n", 0o640).unwrap();
        {
            let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
            tx.write("current", b"new\n", 0o600).unwrap();
            tx.write("service", b"new service", 0o755).unwrap();
        }
        let state = snapshot_target("current", &root.path().join("current"))
            .unwrap()
            .unwrap();
        assert_eq!(hex::decode(state.hex).unwrap(), b"old\r\n");
        #[cfg(unix)]
        assert_eq!(state.mode, 0o640);
        assert!(!root.path().join("bin/service").exists());
        assert!(!root.path().join("update-recovery.json").exists());
    }

    #[test]
    fn crash_recovery_and_commit_have_distinct_outcomes() {
        let root = tempfile::tempdir().unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        tx.finished = true; // 模拟进程退出，保留磁盘 journal，不运行 Drop 回滚。
        drop(tx);
        ActivationTransaction::recover(root.path(), targets(root.path())).unwrap();
        assert!(!root.path().join("current").exists());
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        tx.commit().unwrap();
        drop(tx);
        assert_eq!(fs::read(root.path().join("current")).unwrap(), b"new");
    }

    #[test]
    fn recovery_accepts_journals_larger_than_a_single_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let old = vec![b'a'; MAX_SNAPSHOT_BYTES];
        atomic_write(&root.path().join("current"), &old, 0o640).unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        assert!(
            snapshot_target("current", &root.path().join("current")).unwrap()
                == tx.journal.changes["current"].intended
        );
        assert!(tx.write("current", b"another", 0o600).is_err());
        tx.finished = true;
        drop(tx);
        assert!(
            fs::metadata(root.path().join("update-recovery.json"))
                .unwrap()
                .len()
                > MAX_SNAPSHOT_BYTES as u64
        );
        ActivationTransaction::recover(root.path(), targets(root.path())).unwrap();
        assert_eq!(fs::read(root.path().join("current")).unwrap(), old);
    }

    #[test]
    fn commit_rejects_changed_written_and_unwritten_targets_and_preserves_journal() {
        for key in ["current", "service"] {
            let root = tempfile::tempdir().unwrap();
            let targets = targets(root.path());
            atomic_write(&targets["service"], b"old service", 0o600).unwrap();
            let mut tx = ActivationTransaction::begin(root.path(), targets.clone()).unwrap();
            tx.write("current", b"new", 0o600).unwrap();
            fs::write(&targets[key], b"concurrent").unwrap();
            assert!(tx.commit().is_err());
            assert!(!tx.journal.committed);
            assert!(tx.path.exists());
            assert!(tx.rollback().is_err());
            tx.finished = true;
            drop(tx);
            assert!(ActivationTransaction::recover(root.path(), targets.clone()).is_err());
            assert_eq!(fs::read(&targets[key]).unwrap(), b"concurrent");
            assert!(root.path().join("update-recovery.json").exists());
        }
    }

    #[test]
    fn committed_transaction_rejects_more_writes_without_creating_a_journal() {
        let root = tempfile::tempdir().unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        tx.commit().unwrap();
        assert!(tx.write("service", b"late write", 0o600).is_err());
        assert!(tx.commit().is_err());
        assert!(!root.path().join("bin/service").exists());
        assert!(!root.path().join("update-recovery.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn readonly_target_is_rejected_before_recording_write_intent() {
        let root = tempfile::tempdir().unwrap();
        atomic_write(&root.path().join("current"), b"read only", 0o400).unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        assert!(tx.write("current", b"new", 0o600).is_err());
        assert!(tx.journal.changes["current"].intended.is_none());
        tx.rollback().unwrap();
        assert_eq!(fs::read(root.path().join("current")).unwrap(), b"read only");
        assert_eq!(
            snapshot_target("current", &root.path().join("current"))
                .unwrap()
                .unwrap()
                .mode,
            0o400
        );
    }

    #[test]
    fn recovery_is_bound_to_exact_paths_not_only_target_keys() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        tx.finished = true;
        drop(tx);
        atomic_write(&other.path().join("current"), b"new", 0o600).unwrap();
        assert!(ActivationTransaction::recover(root.path(), targets(other.path())).is_err());
        assert_eq!(fs::read(other.path().join("current")).unwrap(), b"new");
        assert!(root.path().join("update-recovery.json").exists());
        ActivationTransaction::recover(root.path(), targets(root.path())).unwrap();
        assert!(!root.path().join("current").exists());
    }

    #[test]
    fn external_changes_and_corrupt_journal_are_never_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let mut tx = ActivationTransaction::begin(root.path(), targets(root.path())).unwrap();
        tx.write("current", b"new", 0o600).unwrap();
        fs::write(root.path().join("current"), b"user").unwrap();
        assert!(tx.rollback().is_err());
        tx.finished = true;
        assert!(ActivationTransaction::recover(root.path(), targets(root.path())).is_err());
        assert_eq!(fs::read(root.path().join("current")).unwrap(), b"user");
        fs::write(root.path().join("update-recovery.json"), b"{").unwrap();
        assert!(ActivationTransaction::recover(root.path(), targets(root.path())).is_err());
    }
}

include!("activation_resource_history_tests.rs");

#[cfg(test)]
mod newly_created_parent_binding_contract {
    use super::*;
    #[test]
    fn native_begin_freezes_missing_data_parent_then_restores_both_report_targets() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("New DATA 用户 [report]🚀");
        let cache = data.join(".hook-report");
        let targets = BTreeMap::from([
            ("report".to_owned(), data.join("last-hook-install.json")),
            ("signal".to_owned(), data.join("hook-install.signal")),
        ]);
        assert!(!data.exists());
        let mut tx = ActivationTransaction::begin(&cache, targets.clone()).unwrap();
        for path in tx.journal.targets.values() {
            binding::ensure_bound(path).unwrap();
        }
        tx.write("report", b"pending report", 0o600).unwrap();
        tx.write("signal", b"pending signal", 0o600).unwrap();
        assert_eq!(
            fs::read(targets.get("report").unwrap()).unwrap(),
            b"pending report"
        );
        tx.finished = true;
        drop(tx);
        ActivationTransaction::recover(&cache, targets.clone()).unwrap();
        assert!(targets.values().all(|path| !path.exists()));
        assert!(!cache.join("update-recovery.json").exists());
    }
}
