//! Bounded native streaming downloads. The IPC caller supplies IDs, never paths.
mod storage {
    use std::{
        collections::{HashMap, VecDeque},
        fs::{self, File, Metadata, OpenOptions},
        io::Write,
        path::{Path, PathBuf},
    };

    const MAX_BYTES: u64 = 1024 * 1024 * 1024;
    const MAX_CHUNK: usize = 256 * 1024;
    const MAX_ACTIVE: usize = 8;
    const MAX_RECEIPTS: usize = 1000;

    struct ActiveDownload {
        root: PathBuf,
        directory: PathBuf,
        part: PathBuf,
        destination: PathBuf,
        file: Option<File>,
        expected: u64,
        written: u64,
        failed: bool,
    }

    struct Receipt {
        root: PathBuf,
        directory: PathBuf,
        destination: PathBuf,
    }

    #[derive(Default)]
    pub(super) struct Store {
        active: HashMap<String, ActiveDownload>,
        completed: HashMap<String, Receipt>,
        order: VecDeque<String>,
    }

    fn download_id(id: &str) -> Result<String, String> {
        if id.len() != 36
            || !id.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
        {
            return Err("Invalid download ID".into());
        }
        Ok(id.to_ascii_lowercase())
    }

    fn safe_filename(name: &str) -> Result<&str, String> {
        let stem = name
            .split('.')
            .next()
            .unwrap_or("")
            .trim_end()
            .to_uppercase();
        let reserved = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .map(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
                .unwrap_or(false)
        });
        if name.is_empty()
            || name.len() > 180
            || matches!(name, "." | "..")
            || name.ends_with(['.', ' '])
            || name
                .chars()
                .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
            || reserved
        {
            return Err("Invalid download filename".into());
        }
        Ok(name)
    }

    fn is_link(metadata: &Metadata) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
        }
        #[cfg(not(windows))]
        {
            metadata.file_type().is_symlink()
        }
    }

    fn regular_directory(path: &Path) -> Result<(), String> {
        let metadata = fs::symlink_metadata(path).map_err(|_| "Download directory unavailable")?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err("Unsafe download directory".into());
        }
        Ok(())
    }

    fn create_private_directory(path: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            builder.create(path)
        }
        #[cfg(not(unix))]
        fs::create_dir(path)
    }

    fn trusted_directory(path: &Path) -> Result<(), String> {
        regular_directory(path)?;
        if fs::canonicalize(path).map_err(|_| "Download directory unavailable")? != path {
            return Err("Download directory changed".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::metadata(path)
                .map_err(|_| "Download directory unavailable")?
                .permissions()
                .mode()
                & 0o022
                != 0
            {
                return Err("Unsafe download directory permissions".into());
            }
        }
        Ok(())
    }

    fn owned_directory(root: &Path, directory: &Path) -> Result<(), String> {
        if directory.parent() != Some(root) {
            return Err("Invalid download directory".into());
        }
        trusted_directory(root)?;
        trusted_directory(directory)
    }

    fn regular_file(path: &Path) -> Result<Metadata, String> {
        let metadata = fs::symlink_metadata(path).map_err(|_| "Download file unavailable")?;
        if !metadata.is_file() || is_link(&metadata) {
            return Err("Unsafe download file".into());
        }
        Ok(metadata)
    }

    impl ActiveDownload {
        fn cleanup(mut self) {
            drop(self.file.take());
            // Never recurse, follow a replaced directory, or remove a completed destination.
            if owned_directory(&self.root, &self.directory).is_ok() {
                let _ = fs::remove_file(&self.part);
                let _ = fs::remove_dir(&self.directory);
            }
        }
    }

    impl Store {
        pub(super) fn begin(
            &mut self,
            downloads: &Path,
            id: &str,
            name: &str,
            expected: u64,
        ) -> Result<(), String> {
            let id = download_id(id)?;
            let name = safe_filename(name)?;
            if expected == 0 || expected > MAX_BYTES || self.active.len() >= MAX_ACTIVE {
                return Err("Download limit exceeded".into());
            }
            if self.active.contains_key(&id) || self.completed.contains_key(&id) {
                return Err("Download ID already exists".into());
            }
            regular_directory(downloads)?;
            let downloads = fs::canonicalize(downloads).map_err(|_| "Downloads unavailable")?;
            let root = downloads.join("Trlka");
            match create_private_directory(&root) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err("Cannot create download directory".into()),
            }
            regular_directory(&root)?;
            let root = fs::canonicalize(root).map_err(|_| "Downloads unavailable")?;
            trusted_directory(&root)?;
            let directory = root.join(&id);
            create_private_directory(&directory)
                .map_err(|_| "Download directory already exists or is unavailable")?;
            if let Err(error) = owned_directory(&root, &directory) {
                // The new directory is empty; do not recurse or remove anything at a replaced path.
                return Err(error);
            }
            let destination = directory.join(name);
            let part = directory.join(format!("{name}.part"));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let file = match options.open(&part) {
                Ok(file) => file,
                Err(_) => {
                    let _ = fs::remove_dir(&directory);
                    return Err("Cannot create download file".into());
                }
            };
            self.active.insert(
                id,
                ActiveDownload {
                    root,
                    directory,
                    part,
                    destination,
                    file: Some(file),
                    expected,
                    written: 0,
                    failed: false,
                },
            );
            Ok(())
        }

        pub(super) fn append(&mut self, id: &str, bytes: &[u8]) -> Result<(), String> {
            let id = download_id(id)?;
            if bytes.len() > MAX_CHUNK {
                return Err("Download chunk too large".into());
            }
            let download = self.active.get_mut(&id).ok_or("Download is not active")?;
            if download.failed || download.written + bytes.len() as u64 > download.expected {
                return Err("Download exceeds expected size or failed".into());
            }
            owned_directory(&download.root, &download.directory)?;
            if regular_file(&download.part)?.len() != download.written {
                download.failed = true;
                return Err("Download file changed".into());
            }
            let file = download.file.as_mut().ok_or("Download is not writable")?;
            if file.write_all(bytes).is_err() {
                download.failed = true;
                return Err("Cannot write download file".into());
            }
            download.written += bytes.len() as u64;
            Ok(())
        }

        pub(super) fn finish(&mut self, id: &str) -> Result<(), String> {
            let id = download_id(id)?;
            let download = self.active.get_mut(&id).ok_or("Download is not active")?;
            if download.failed || download.written != download.expected {
                return Err("Download is incomplete or failed".into());
            }
            owned_directory(&download.root, &download.directory)?;
            if regular_file(&download.part)?.len() != download.expected {
                return Err("Download file size changed".into());
            }
            let file = download.file.take().ok_or("Download is not writable")?;
            let synced = file.sync_all().is_ok();
            drop(file);
            if !synced {
                download.failed = true;
                return Err("Cannot sync download file".into());
            }
            // Same-directory hard-link publishes the complete file atomically and, unlike
            // rename on Unix, never replaces an existing destination. No file is executed.
            if fs::hard_link(&download.part, &download.destination).is_err() {
                download.failed = true;
                return Err("Cannot publish download without overwriting".into());
            }
            let _ = fs::remove_file(&download.part);
            let download = self.active.remove(&id).ok_or("Download is not active")?;
            self.completed.insert(
                id.clone(),
                Receipt {
                    root: download.root,
                    directory: download.directory,
                    destination: download.destination,
                },
            );
            self.order.push_back(id);
            while self.order.len() > MAX_RECEIPTS {
                if let Some(old) = self.order.pop_front() {
                    self.completed.remove(&old); // Evict receipts only, never user files.
                }
            }
            Ok(())
        }

        pub(super) fn abort(&mut self, id: &str) -> Result<(), String> {
            let id = download_id(id)?;
            if let Some(download) = self.active.remove(&id) {
                download.cleanup();
            }
            Ok(())
        }

        pub(super) fn reveal_path(&self, id: &str) -> Result<PathBuf, String> {
            let id = download_id(id)?;
            let receipt = self.completed.get(&id).ok_or("Download is not completed")?;
            owned_directory(&receipt.root, &receipt.directory)?;
            regular_file(&receipt.destination)?;
            Ok(receipt.destination.clone())
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            for (_, download) in self.active.drain() {
                download.cleanup();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicU64, Ordering};

        static NEXT: AtomicU64 = AtomicU64::new(1);
        const ID: &str = "12345678-1234-4234-8234-123456789abc";
        fn id(index: usize) -> String {
            format!("12345678-1234-4234-8234-{index:012x}")
        }
        struct Temp(PathBuf);
        impl Temp {
            fn new() -> Self {
                let root = fs::canonicalize(std::env::temp_dir())
                    .unwrap()
                    .join(format!(
                        "trlka-download-test-{}-{}",
                        std::process::id(),
                        NEXT.fetch_add(1, Ordering::Relaxed)
                    ));
                fs::create_dir(&root).unwrap();
                Self(root)
            }
        }
        impl Drop for Temp {
            fn drop(&mut self) {
                assert!(self.0.is_absolute());
                assert_eq!(
                    self.0.parent(),
                    Some(fs::canonicalize(std::env::temp_dir()).unwrap().as_path())
                );
                assert!(self
                    .0
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("trlka-download-test-"));
                fs::remove_dir_all(&self.0).unwrap();
            }
        }

        #[test]
        fn exact_chunks_finish_reveal_and_abort_never_deletes_completed_file() {
            let temp = Temp::new();
            let mut store = Store::default();
            store.begin(&temp.0, ID, "пример.txt", 5).unwrap();
            assert!(store.reveal_path(ID).is_err());
            store.append(ID, b"ab").unwrap();
            store.append(ID, b"cde").unwrap();
            store.finish(ID).unwrap();
            let file = store.reveal_path(ID).unwrap();
            assert_eq!(fs::read(&file).unwrap(), b"abcde");
            assert!(!file.with_file_name("пример.txt.part").exists());
            store.abort(ID).unwrap();
            assert_eq!(store.reveal_path(ID).unwrap(), file);
            assert!(store.append(ID, b"x").is_err());
        }

        #[test]
        fn partial_finish_refused_abort_removes_only_owned_partial() {
            let temp = Temp::new();
            let mut store = Store::default();
            store.begin(&temp.0, ID, "a.txt", 5).unwrap();
            store.append(ID, b"ab").unwrap();
            assert!(store.finish(ID).is_err());
            assert!(store.reveal_path(ID).is_err());
            let directory = temp.0.join("Trlka").join(ID);
            fs::write(directory.join("unrelated.txt"), b"keep").unwrap();
            store.abort(ID).unwrap();
            assert!(!directory.join("a.txt.part").exists());
            assert_eq!(fs::read(directory.join("unrelated.txt")).unwrap(), b"keep");
            store.abort(ID).unwrap();
        }

        #[test]
        fn expected_bytes_chunk_limit_and_active_limit_are_enforced_without_extra_writes() {
            let temp = Temp::new();
            let mut store = Store::default();
            assert!(store.begin(&temp.0, ID, "a", 0).is_err());
            assert!(store.begin(&temp.0, ID, "a", MAX_BYTES + 1).is_err());
            store.begin(&temp.0, ID, "a", 2).unwrap();
            assert!(store.append(ID, &[0; MAX_CHUNK + 1]).is_err());
            assert!(store.append(ID, b"abc").is_err());
            store.append(ID, b"ab").unwrap();
            assert!(store.append(ID, b"c").is_err());
            store.finish(ID).unwrap();
            assert_eq!(fs::read(store.reveal_path(ID).unwrap()).unwrap(), b"ab");
            for index in 0..MAX_ACTIVE {
                store.begin(&temp.0, &id(index), "a", 1).unwrap();
            }
            assert!(store.begin(&temp.0, &id(MAX_ACTIVE), "a", 1).is_err());
        }

        #[test]
        fn invalid_ids_traversal_windows_devices_and_ambiguous_names_are_refused() {
            let temp = Temp::new();
            let mut store = Store::default();
            for name in [
                "",
                ".",
                "..",
                "../other",
                "a/b",
                "a\\b",
                "C:other",
                "NUL.txt",
                "com1",
                "LPT³.log",
                "CONIN$",
                "a.",
                "a ",
                "a\0b",
                "a\nb",
            ] {
                assert!(store.begin(&temp.0, ID, name, 1).is_err(), "{name:?}");
            }
            for invalid in ["../other", "", "12345678-1234-4234-8234-123456789abz"] {
                assert!(store.begin(&temp.0, invalid, "a", 1).is_err());
                assert!(store.abort(invalid).is_err());
                assert!(store.reveal_path(invalid).is_err());
            }
            assert!(!temp.0.join("Trlka").exists());
        }

        #[test]
        fn existing_ids_directories_and_final_files_are_never_overwritten() {
            let temp = Temp::new();
            let mut store = Store::default();
            store.begin(&temp.0, ID, "a", 2).unwrap();
            assert!(store.begin(&temp.0, &ID.to_uppercase(), "b", 2).is_err());
            let final_path = temp.0.join("Trlka").join(ID).join("a");
            fs::write(&final_path, b"keep").unwrap();
            store.append(ID, b"ab").unwrap();
            assert!(store.finish(ID).is_err());
            assert!(store.reveal_path(ID).is_err());
            store.abort(ID).unwrap();
            assert_eq!(fs::read(&final_path).unwrap(), b"keep");
            assert!(store.begin(&temp.0, ID, "a", 1).is_err());
        }

        #[test]
        fn receipt_eviction_removes_records_only_and_missing_files_cannot_be_revealed() {
            let temp = Temp::new();
            let mut store = Store::default();
            for index in 0..=MAX_RECEIPTS {
                let id = id(index);
                store.begin(&temp.0, &id, "a", 1).unwrap();
                store.append(&id, b"x").unwrap();
                store.finish(&id).unwrap();
            }
            assert_eq!(store.completed.len(), MAX_RECEIPTS);
            assert!(store.reveal_path(&id(0)).is_err());
            assert!(temp.0.join("Trlka").join(id(0)).join("a").is_file());
            let last = store.reveal_path(&id(MAX_RECEIPTS)).unwrap();
            fs::remove_file(last).unwrap();
            assert!(store.reveal_path(&id(MAX_RECEIPTS)).is_err());
        }

        #[cfg(unix)]
        #[test]
        fn symlinked_root_partial_and_completed_files_are_refused_without_touching_targets() {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let temp = Temp::new();
            let outside = Temp::new();
            let mut store = Store::default();
            symlink(&outside.0, temp.0.join("Trlka")).unwrap();
            assert!(store.begin(&temp.0, ID, "a", 2).is_err());
            fs::remove_file(temp.0.join("Trlka")).unwrap();
            store.begin(&temp.0, ID, "a", 2).unwrap();
            let part = temp.0.join("Trlka").join(ID).join("a.part");
            assert_eq!(
                fs::metadata(&part).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(part.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            fs::write(outside.0.join("keep"), b"xx").unwrap();
            fs::remove_file(&part).unwrap();
            symlink(outside.0.join("keep"), &part).unwrap();
            assert!(store.append(ID, b"ab").is_err());
            assert!(store.finish(ID).is_err());
            store.abort(ID).unwrap();
            assert_eq!(fs::read(outside.0.join("keep")).unwrap(), b"xx");
            store.begin(&temp.0, ID, "a", 1).unwrap();
            store.append(ID, b"x").unwrap();
            store.finish(ID).unwrap();
            let completed = store.reveal_path(ID).unwrap();
            fs::remove_file(&completed).unwrap();
            symlink(outside.0.join("keep"), &completed).unwrap();
            assert!(store.reveal_path(ID).is_err());
        }

        #[cfg(windows)]
        #[test]
        fn windows_junctions_cannot_redirect_the_root_or_a_completed_receipt() {
            fn junction(link: &Path, target: &Path) {
                let status = std::process::Command::new("cmd.exe")
                    .args(["/D", "/C", "mklink", "/J"])
                    .arg(link)
                    .arg(target)
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .unwrap();
                assert!(status.success());
            }
            let temp = Temp::new();
            let outside = Temp::new();
            let mut store = Store::default();
            let root = temp.0.join("Trlka");
            junction(&root, &outside.0);
            assert!(store.begin(&temp.0, ID, "a", 1).is_err());
            fs::remove_dir(&root).unwrap();
            store.begin(&temp.0, ID, "a", 1).unwrap();
            store.append(ID, b"x").unwrap();
            store.finish(ID).unwrap();
            let directory = root.join(ID);
            let saved = root.join("owned-backup");
            fs::rename(&directory, &saved).unwrap();
            fs::write(outside.0.join("a"), b"keep").unwrap();
            junction(&directory, &outside.0);
            assert!(store.reveal_path(ID).is_err());
            store.abort(ID).unwrap();
            assert_eq!(fs::read(outside.0.join("a")).unwrap(), b"keep");
            fs::remove_dir(&directory).unwrap();
            fs::rename(&saved, &directory).unwrap();
        }
    }
}

// ---- Tauri IPC boundary ----
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
pub struct DownloadState(Mutex<storage::Store>);

#[tauri::command(async)]
pub fn chat_download_begin(
    app: tauri::AppHandle,
    state: tauri::State<'_, DownloadState>,
    download_id: String,
    filename: String,
    expected_bytes: u64,
) -> Result<(), String> {
    let downloads = app
        .path()
        .download_dir()
        .map_err(|_| "Downloads unavailable")?;
    state
        .0
        .lock()
        .map_err(|_| "Download state unavailable")?
        .begin(&downloads, &download_id, &filename, expected_bytes)
}

#[tauri::command(async)]
pub fn chat_download_append(
    state: tauri::State<'_, DownloadState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-trlka-download-id")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing download ID")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Raw download bytes required".into());
    };
    state
        .0
        .lock()
        .map_err(|_| "Download state unavailable")?
        .append(id, bytes)
}

#[tauri::command(async)]
pub fn chat_download_finish(
    state: tauri::State<'_, DownloadState>,
    download_id: String,
) -> Result<(), String> {
    state
        .0
        .lock()
        .map_err(|_| "Download state unavailable")?
        .finish(&download_id)
}

#[tauri::command(async)]
pub fn chat_download_abort(
    state: tauri::State<'_, DownloadState>,
    download_id: String,
) -> Result<(), String> {
    state
        .0
        .lock()
        .map_err(|_| "Download state unavailable")?
        .abort(&download_id)
}

#[tauri::command(async)]
pub fn chat_download_reveal(
    app: tauri::AppHandle,
    state: tauri::State<'_, DownloadState>,
    download_id: String,
) -> Result<(), String> {
    let path = state
        .0
        .lock()
        .map_err(|_| "Download state unavailable")?
        .reveal_path(&download_id)?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|_| "Cannot reveal download file".into())
}
