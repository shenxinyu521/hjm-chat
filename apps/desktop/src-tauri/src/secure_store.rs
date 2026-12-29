use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, BufReader, ErrorKind, Write},
    path::Path,
};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;

const STORE_FILE: &str = "secrets.json";
type Secrets = BTreeMap<String, String>;

enum Operation {
    Get,
    Set(String),
    Delete,
}

fn valid_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && !matches!(key, "." | "..")
        && key.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'.' | b'-')
        })
}

// Lock a stable handle across the entire read/modify/rename, even when two
// app instances are running. The JSON file itself changes inode on each write.
#[cfg(unix)]
fn lock_store(dir: &Path) -> io::Result<File> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let directory = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)?;
    directory.lock()?;
    if directory.metadata()?.mode() & 0o7777 != 0o700 {
        directory.set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    Ok(directory)
}

#[cfg(not(unix))]
fn lock_store(dir: &Path) -> io::Result<File> {
    fs::create_dir_all(dir)?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("secrets.lock"))?;
    lock.lock()?;
    Ok(lock)
}

fn load(path: &Path) -> io::Result<Secrets> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Secrets::new()),
        Err(error) => return Err(error),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::from(ErrorKind::InvalidData));
    }
    #[cfg(unix)]
    {
        if metadata.nlink() != 1 {
            return Err(io::Error::from(ErrorKind::InvalidData));
        }
        if metadata.mode() & 0o7777 != 0o600 {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
    }
    // A corrupt store must never be treated as empty and overwritten.
    serde_json::from_reader(BufReader::new(file)).map_err(io::Error::from)
}

fn access(dir: &Path, key: &str, operation: Operation) -> io::Result<Option<String>> {
    if !valid_key(key) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Invalid credential key",
        ));
    }
    let _lock = lock_store(dir)?;
    let path = dir.join(STORE_FILE);
    let mut secrets = load(&path)?;
    match operation {
        Operation::Get => return Ok(secrets.remove(key)),
        Operation::Set(value) => {
            secrets.insert(key.to_owned(), value);
        }
        Operation::Delete => {
            if secrets.remove(key).is_none() {
                return Ok(None);
            }
        }
    }

    // persist() atomically renames a sibling file and cleans it up on failure.
    let mut temp = NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    temp.write_all(&serde_json::to_vec(&secrets)?)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    #[cfg(unix)]
    _lock.sync_all()?;
    Ok(None)
}

async fn run(app: AppHandle, key: String, operation: Operation) -> Result<Option<String>, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "App data directory unavailable")?;
    tauri::async_runtime::spawn_blocking(move || access(&dir, &key, operation))
        .await
        .map_err(|_| "Credential storage task failed")?
        // Do not send file paths, JSON contents or values across IPC on failure.
        .map_err(|error| format!("Credential storage failed: {}", error.kind()))
}

#[tauri::command]
pub(super) async fn secure_store_get(
    app: AppHandle,
    key: String,
) -> Result<Option<String>, String> {
    run(app, key, Operation::Get).await
}

#[tauri::command]
pub(super) async fn secure_store_set(
    app: AppHandle,
    key: String,
    value: String,
) -> Result<(), String> {
    run(app, key, Operation::Set(value)).await.map(|_| ())
}

#[tauri::command]
pub(super) async fn secure_store_delete(app: AppHandle, key: String) -> Result<(), String> {
    run(app, key, Operation::Delete).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_invalid_keys_before_touching_the_store() {
        assert!(valid_key("a"));
        assert!(valid_key("auth.refresh_token-2"));
        assert!(valid_key(&"x".repeat(64)));
        let root = tempdir().unwrap();
        let dir = root.path().join("app-data");
        for key in [
            "",
            ".",
            "..",
            "../",
            "../file",
            "x/y",
            "x\\y",
            "Upper",
            "a b",
            "中文",
            "a\n",
            &"x".repeat(65),
        ] {
            for op in [
                Operation::Get,
                Operation::Set("value".into()),
                Operation::Delete,
            ] {
                assert_eq!(
                    access(&dir, key, op).unwrap_err().kind(),
                    ErrorKind::InvalidInput
                );
            }
        }
        assert!(!dir.exists());
    }

    #[test]
    fn replaces_atomically_and_persists_updates_and_deletions() {
        let root = tempdir().unwrap();
        let dir = root.path().join("app-data");
        let path = dir.join(STORE_FILE);
        assert_eq!(access(&dir, "auth", Operation::Get).unwrap(), None);
        access(&dir, "auth", Operation::Set("first".into())).unwrap();
        let old_file = File::open(&path).unwrap();
        let value = "second\n\"中文\"";
        access(&dir, "auth", Operation::Set(value.into())).unwrap();
        // An open reader keeps a complete snapshot instead of seeing a truncated file.
        assert_eq!(
            serde_json::from_reader::<_, Secrets>(old_file).unwrap()["auth"],
            "first"
        );
        assert_eq!(
            access(&dir, "auth", Operation::Get).unwrap().as_deref(),
            Some(value)
        );
        access(&dir, "other", Operation::Set(String::new())).unwrap();
        access(&dir, "auth", Operation::Delete).unwrap();
        access(&dir, "auth", Operation::Delete).unwrap();
        assert_eq!(access(&dir, "auth", Operation::Get).unwrap(), None);
        assert_eq!(
            load(&path).unwrap(),
            Secrets::from([("other".into(), String::new())])
        );
        #[cfg(unix)]
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn enforces_private_permissions_on_creation_reopen_and_replacement() {
        let root = tempdir().unwrap();
        let dir = root.path().join("app-data");
        let path = dir.join(STORE_FILE);
        let check_modes = || {
            assert_eq!(dir.metadata().unwrap().mode() & 0o7777, 0o700);
            assert_eq!(path.metadata().unwrap().mode() & 0o7777, 0o600);
        };
        access(&dir, "auth", Operation::Set("test".into())).unwrap();
        check_modes();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        access(&dir, "auth", Operation::Get).unwrap();
        check_modes();
        access(&dir, "auth", Operation::Delete).unwrap();
        check_modes();
    }

    #[test]
    fn concurrent_updates_keep_every_key() {
        let root = tempdir().unwrap();
        let dir = root.path().join("app-data");
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for i in 0..8 {
                let key = format!("key-{i}");
                let (dir, start) = (&dir, &start);
                scope.spawn(move || {
                    start.wait();
                    access(dir, &key, Operation::Set(key.clone())).unwrap();
                });
            }
        });
        let secrets = load(&dir.join(STORE_FILE)).unwrap();
        assert_eq!(secrets.len(), 8);
        for (key, value) in secrets {
            assert_eq!(key, value);
        }
    }

    #[test]
    fn does_not_replace_unreadable_json() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(STORE_FILE);
        let damaged = r#"{"existing":"incomplete"#;
        fs::write(&path, damaged).unwrap();
        assert!(access(dir.path(), "auth", Operation::Set("new".into())).is_err());
        assert!(access(dir.path(), "auth", Operation::Delete).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), damaged);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_to_external_files_or_directories() {
        use std::os::unix::fs::symlink;

        let root = tempdir().unwrap();
        let external = tempdir().unwrap();
        let path = external.path().join(STORE_FILE);
        fs::write(&path, r#"{"auth":"unrelated"}"#).unwrap();
        let linked_dir = root.path().join("linked");
        symlink(external.path(), &linked_dir).unwrap();
        symlink(&path, root.path().join(STORE_FILE)).unwrap();
        for dir in [&linked_dir, root.path()] {
            assert!(access(dir, "auth", Operation::Get).is_err());
            assert!(access(dir, "auth", Operation::Delete).is_err());
        }
        assert_eq!(fs::read_to_string(path).unwrap(), r#"{"auth":"unrelated"}"#);
    }
}
