//! The account running the embedded Agent is given only its own new paths.
//! The fixed legacy Hook spools may also transfer to that account. Existing
//! paths are not recursively changed and journal IDs cannot authorize a transfer.
use super::policy::Init;
use crate::utils::{file_ownership::set_owner, source_access::private_path};
use anyhow::{ensure, Context, Result};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) type Owner = Option<(u32, u32)>;

pub(super) fn login_owner(init: &Init) -> Result<Owner> {
    #[cfg(unix)]
    if let Some(home) = &init.home_dir {
        // SAFETY: geteuid takes no parameters.
        if unsafe { libc::geteuid() } == 0 {
            use std::os::unix::fs::MetadataExt;
            private_path(home)?;
            match fs::symlink_metadata(home) {
                Ok(md) => {
                    ensure!(md.is_dir(), "Agent home_dir is not a directory");
                    return Ok((md.uid() != 0).then(|| (md.uid(), md.gid())));
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err.into()),
            }
        }
    }
    let _ = init;
    Ok(None)
}

/// Do not take over an existing SDK state directory. Older Qoder/Codex-only
/// hosts can keep a private root directory; enabling these four deployments
/// requires the Agent and the SDK to share the instance directory.
pub(super) fn data_owner(init: &Init, require_login_access: bool) -> Result<Owner> {
    let owner = login_owner(init)?;
    #[cfg(unix)]
    if let Some((uid, _)) = owner {
        use std::os::unix::fs::MetadataExt;
        private_path(&init.data_dir)?;
        match fs::symlink_metadata(&init.data_dir) {
            Ok(md) if md.uid() != uid => {
                ensure!(
                    !require_login_access,
                    "root SDK host requires data_dir owned by the Agent login user (or a new directory)"
                );
                return Ok(None);
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    let _ = require_login_access;
    Ok(owner)
}

// Only create below an explicit boundary. The parent of data_dir is supplied
// by the host; it is never handed to another user.
pub(super) fn ensure_dir(path: &Path, boundary: &Path, owner: Owner) -> Result<()> {
    private_path(path)?;
    ensure!(
        path.starts_with(boundary),
        "Agent directory outside authorized root"
    );
    if owner.is_none() {
        fs::create_dir_all(path)?;
        return Ok(());
    }
    match fs::symlink_metadata(path) {
        Ok(md) => ensure!(md.is_dir(), "Agent directory is not a directory"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if path != boundary {
                ensure_dir(
                    path.parent().context("Agent directory has no parent")?,
                    boundary,
                    owner,
                )?;
            }
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(path) {
                Ok(()) => {
                    let mut options = fs::OpenOptions::new();
                    options.read(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
                    }
                    set_owner(&options.open(path)?, owner)?;
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    ensure!(
                        fs::symlink_metadata(path)?.is_dir(),
                        "Agent directory is not a directory"
                    );
                }
                Err(err) => return Err(err.into()),
            }
        }
        Err(err) => return Err(err.into()),
    }
    Ok(())
}

/// Called under the instance state lease, before publishing its Hook endpoint.
pub(super) fn prepare_hook_spool(root: &Path, channel: &str, owner: Owner) -> Result<PathBuf> {
    let name = match channel {
        "cloud" => "hook-requests-cloud",
        "local" => "hook-requests-local",
        "observe" => "hook-requests-observe",
        _ => anyhow::bail!("invalid SDK Hook channel"),
    };
    let spool = root.join(name);
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

        private_path(root)?;
        let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW;
        let root = fs::OpenOptions::new()
            .read(true)
            .custom_flags(flags)
            .open(root)?;
        if let Some((uid, _)) = owner {
            ensure!(
                root.metadata()?.uid() == uid,
                "SDK Hook spool parent is not owned by the Agent login user"
            );
        }
        let name = CString::new(name)?;
        // SAFETY: the directory descriptor and NUL-terminated component live for each call.
        let created = unsafe { libc::mkdirat(root.as_raw_fd(), name.as_ptr(), 0o700) } == 0;
        if !created {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(error).context("create SDK Hook spool");
            }
        }
        // SAFETY: same directory and component; the flags reject links and non-directories.
        let fd = unsafe {
            libc::openat(
                root.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_RDONLY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error()).context("open SDK Hook spool");
        }
        // SAFETY: openat returned a newly owned descriptor.
        let dir = unsafe { fs::File::from_raw_fd(fd) };
        let meta = dir.metadata()?;
        if let Some((uid, _)) = owner {
            if meta.uid() != uid {
                // Old root hosts left these fixed private directories in the login
                // user's data_dir. Never take over a different user's directory.
                ensure!(
                    meta.uid() == 0
                        && (meta.mode() & 0o7777 == 0o700
                            || (created && meta.mode() & 0o7077 == 0)),
                    "SDK Hook spool has an unexpected owner or permissions"
                );
                set_owner(&dir, owner).context("set SDK Hook spool owner")?;
            }
        }
        if meta.mode() & 0o7777 != 0o700 {
            dir.set_permissions(fs::Permissions::from_mode(0o700))?;
        }
    }
    #[cfg(not(unix))]
    ensure_dir(&spool, root, owner)?;
    Ok(spool)
}

pub(super) fn prepare_data_dir(init: &Init, owner: Owner) -> Result<()> {
    if owner.is_some() {
        let parent = init
            .data_dir
            .parent()
            .context("SDK data_dir has no parent")?;
        private_path(parent)?;
        fs::create_dir_all(parent)?;
    }
    ensure_dir(&init.data_dir, &init.data_dir, owner)?;
    #[cfg(unix)]
    if let Some((uid, _)) = owner {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            fs::symlink_metadata(&init.data_dir)?.uid() == uid,
            "root SDK host requires data_dir owned by the Agent login user (or a new directory)"
        );
    }
    Ok(())
}
