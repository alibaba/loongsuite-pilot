//! Set owner/group on a verified open descriptor, before publishing the file.
use std::{fs::File, io};

pub(crate) fn set_owner(file: &File, owner: Option<(u32, u32)>) -> io::Result<()> {
    #[cfg(unix)]
    if let Some((uid, gid)) = owner {
        use std::os::unix::fs::MetadataExt;
        let current = file.metadata()?;
        let uid = (current.uid() != uid).then_some(uid);
        let gid = (current.gid() != gid).then_some(gid);
        if uid.is_some() || gid.is_some() {
            std::os::unix::fs::fchown(file, uid, gid)?;
        }
    }
    let _ = (file, owner);
    Ok(())
}
