//! The account running the embedded Agent is given only its own new paths.
//! Existing files/directories are not recursively changed and journal IDs are
//! never an authority to change ownership.
use super::policy::Init;
use crate::utils::{file_ownership::set_owner, source_access::private_path};
use anyhow::{ensure, Context, Result};
use std::{fs, path::Path};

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
