use std::io::Write;
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

pub(crate) fn state_file_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data folder: {error}"))?;

    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("Could not create app data folder: {error}"))?;

    Ok(dir.join("buildbook-state.json"))
}

/// Shortest gap between automatic snapshots. Saves arrive in bursts while
/// someone types; a snapshot per save would make the three "recent" ones a few
/// keystrokes apart and cost two file copies each time.
const STATE_BACKUP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

static LAST_STATE_BACKUP: Mutex<Option<std::time::Instant>> = Mutex::new(None);

fn backup_existing_state(path: &std::path::Path) {
    if !path.is_file() {
        return;
    }
    if let Ok(mut last) = LAST_STATE_BACKUP.lock() {
        if last.is_some_and(|at| at.elapsed() < STATE_BACKUP_INTERVAL) {
            return;
        }
        *last = Some(std::time::Instant::now());
    }
    let Some(dir) = path.parent() else { return };
    let backup_dir = dir.join("state-backups");
    if std::fs::create_dir_all(&backup_dir).is_err() {
        return;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let recent_path = backup_dir.join(format!("buildbook-state-recent-{stamp}.json"));
    let _ = std::fs::copy(path, recent_path);

    let week = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() / 604_800)
        .unwrap_or(0);
    let weekly_path = backup_dir.join(format!("buildbook-state-week-{week}.json"));
    let _ = std::fs::copy(path, weekly_path);

    prune_state_backups(&backup_dir, "buildbook-state-recent-", 3);
    prune_state_backups(&backup_dir, "buildbook-state-week-", 52);
}

fn prune_state_backups(backup_dir: &std::path::Path, prefix: &str, keep: usize) {
    let mut backups = std::fs::read_dir(backup_dir)
        .ok()
        .into_iter()
        .flat_map(|entries| entries.flatten())
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_string_lossy();
            if !name.starts_with(prefix) || !name.ends_with(".json") {
                return None;
            }
            let modified = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .ok()?;
            Some((modified, path))
        })
        .collect::<Vec<_>>();
    backups.sort_by_key(|(modified, _)| *modified);
    let excess = backups.len().saturating_sub(keep);
    for (_, old_path) in backups.into_iter().take(excess) {
        let _ = std::fs::remove_file(old_path);
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StateBackupInfo {
    file_name: String,
    kind: String,
    modified_ms: u128,
    size: u64,
}

#[tauri::command]
pub(crate) fn list_state_backups(app: tauri::AppHandle) -> Result<Vec<StateBackupInfo>, String> {
    let path = state_file_path(&app)?;
    let Some(dir) = path.parent() else {
        return Ok(vec![]);
    };
    let backup_dir = dir.join("state-backups");
    if !backup_dir.is_dir() {
        return Ok(vec![]);
    }
    let mut backups = std::fs::read_dir(&backup_dir)
        .map_err(|error| format!("Could not read state backups: {error}"))?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let file_name = path.file_name()?.to_string_lossy().to_string();
            if !file_name.ends_with(".json") {
                return None;
            }
            let kind = if file_name.starts_with("buildbook-state-recent-") {
                "recent"
            } else if file_name.starts_with("buildbook-state-week-") {
                "weekly"
            } else {
                return None;
            };
            let metadata = entry.metadata().ok()?;
            let modified_ms = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            Some(StateBackupInfo {
                file_name,
                kind: kind.to_string(),
                modified_ms,
                size: metadata.len(),
            })
        })
        .collect::<Vec<_>>();
    backups.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    Ok(backups)
}

#[tauri::command]
pub(crate) fn restore_state_backup(app: tauri::AppHandle, file_name: String) -> Result<(), String> {
    if file_name.contains('/') || file_name.contains('\\') || !file_name.ends_with(".json") {
        return Err("Invalid state backup name.".to_string());
    }
    if !file_name.starts_with("buildbook-state-recent-")
        && !file_name.starts_with("buildbook-state-week-")
    {
        return Err("Invalid state backup name.".to_string());
    }
    let path = state_file_path(&app)?;
    let Some(dir) = path.parent() else {
        return Err("Could not resolve app data folder.".to_string());
    };
    let backup_path = dir.join("state-backups").join(file_name);
    if !backup_path.is_file() {
        return Err("State backup was not found.".to_string());
    }
    let contents = std::fs::read_to_string(&backup_path)
        .map_err(|error| format!("Could not read state backup: {error}"))?;
    serde_json::from_str::<serde_json::Value>(&contents)
        .map_err(|error| format!("State backup is not valid JSON: {error}"))?;
    backup_existing_state(&path);
    write_app_state(app, contents, None, None).map(|_| ())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppStateEnvelope {
    contents: Option<String>,
    revision: String,
    /// The host-only secrets for this computer's own window to merge back in.
    /// Absent on a sync client, whose document is a mirror of its host's.
    host_secrets: Option<crate::host_secrets::HostSecrets>,
}

/// A sync client's saved document mirrors its host and is left as received.
fn keeps_host_secrets(app: &tauri::AppHandle) -> bool {
    !crate::load_sync_config(app).is_ok_and(|config| config.mode == "client")
}

const WINDOW_STATE_CHANGED_MESSAGE: &str = "BuildBook data was changed by another device or browser. The latest data is being loaded; make the change again.";

type RevisionStamp = (std::path::PathBuf, std::time::SystemTime, u64);

/// Revision of a state file as last seen, with the file's modified time and
/// size, so the revision is not recomputed (a full parse and hash) while the
/// file is unchanged.
static STATE_REVISION_CACHE: Mutex<Option<(RevisionStamp, String)>> = Mutex::new(None);

fn state_file_stamp(path: &std::path::Path) -> Option<RevisionStamp> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((
        path.to_path_buf(),
        metadata.modified().ok()?,
        metadata.len(),
    ))
}

/// The files one workspace save touches. Holding them as plain paths lets the
/// save rules run, and be tested, without a running app. Callers that change
/// anything hold `state_write_lock`.
pub(crate) struct StateFiles {
    state: std::path::PathBuf,
    secrets: std::path::PathBuf,
    remote_paths: std::path::PathBuf,
    /// False on a sync client, whose document is stored as its host sent it.
    keeps_host_secrets: bool,
}

impl StateFiles {
    pub(crate) fn for_app(app: &tauri::AppHandle) -> Result<Self, String> {
        Ok(Self {
            state: state_file_path(app)?,
            secrets: crate::host_secrets::file(app)?,
            remote_paths: crate::remote_paths::remote_paths_file(app)?,
            keeps_host_secrets: keeps_host_secrets(app),
        })
    }

    fn read(&self) -> Result<Option<String>, String> {
        if !self.state.exists() {
            return Ok(None);
        }
        std::fs::read_to_string(&self.state)
            .map(Some)
            .map_err(|error| format!("Could not read app state: {error}"))
    }

    /// Revision of the saved state, or an empty string when nothing is saved.
    fn revision(&self) -> Result<String, String> {
        let Some(stamp) = state_file_stamp(&self.state) else {
            return Ok(String::new());
        };
        if let Ok(cache) = STATE_REVISION_CACHE.lock() {
            if let Some((cached_stamp, revision)) = cache.as_ref() {
                if *cached_stamp == stamp {
                    return Ok(revision.clone());
                }
            }
        }
        let contents = std::fs::read_to_string(&self.state)
            .map_err(|error| format!("Could not read app state: {error}"))?;
        let revision = crate::state_revision(&contents)?;
        if let Ok(mut cache) = STATE_REVISION_CACHE.lock() {
            *cache = Some((stamp, revision.clone()));
        }
        Ok(revision)
    }

    fn host_secrets(&self) -> Option<crate::host_secrets::HostSecrets> {
        self.keeps_host_secrets
            .then(|| crate::host_secrets::load(&self.secrets))
    }

    /// Moves any secrets still inside the saved document (written by an older
    /// version) into the host-only file.
    fn migrate(&self) -> Result<(), String> {
        if !self.keeps_host_secrets {
            return Ok(());
        }
        let Some(contents) = self.read()? else {
            return Ok(());
        };
        if crate::host_secrets::strip_for_disk(&self.secrets, &contents)?.is_some() {
            // Writing goes through the same cleaning step.
            self.write(&contents)?;
        }
        Ok(())
    }

    /// Snapshots taken by an older version still hold the secrets as they were
    /// then. They are removed once; later snapshots are copies of a document
    /// that never has them.
    fn clean_snapshots(&self) {
        if !self.keeps_host_secrets {
            return;
        }
        let Some(dir) = self.state.parent().map(|dir| dir.join("state-backups")) else {
            return;
        };
        let marker = dir.join("secrets-removed");
        if marker.exists() || std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let snapshots = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        name.starts_with("buildbook-state-") && name.ends_with(".json")
                    })
            });
        let mut complete = true;
        for path in snapshots {
            let Ok(contents) = std::fs::read_to_string(&path) else {
                complete = false;
                continue;
            };
            let Some(cleaned) = crate::host_secrets::remove_from_text(&contents) else {
                continue;
            };
            let temp = path.with_extension("json.tmp");
            if std::fs::write(&temp, cleaned).is_err() || std::fs::rename(&temp, &path).is_err() {
                let _ = std::fs::remove_file(&temp);
                complete = false;
            }
        }
        if complete {
            let _ = std::fs::write(&marker, b"");
        }
    }

    /// Replaces the saved document. Every save passes through here, so this is
    /// where a host guarantees that the file never holds its login secrets.
    pub(crate) fn write(&self, contents: &str) -> Result<(), String> {
        let cleaned = if self.keeps_host_secrets {
            crate::host_secrets::strip_for_disk(&self.secrets, contents)?
        } else {
            validate_state_contents(contents)?;
            None
        };
        let contents = cleaned.as_deref().unwrap_or(contents);
        let path = &self.state;
        backup_existing_state(path);
        let temp_path = path.with_extension("json.tmp");
        {
            let mut file = std::fs::File::create(&temp_path)
                .map_err(|error| format!("Could not create temporary app state: {error}"))?;
            file.write_all(contents.as_bytes())
                .map_err(|error| format!("Could not write temporary app state: {error}"))?;
            file.sync_all()
                .map_err(|error| format!("Could not flush temporary app state: {error}"))?;
        }
        // The rename replaces the old file in one step. Another program
        // (antivirus, a backup tool) can hold the old file open for a moment,
        // so retry rather than delete it: deleting first would leave no state
        // file if we stopped in between.
        let mut last_error = None;
        for attempt in 0..5 {
            match std::fs::rename(&temp_path, path) {
                Ok(()) => return Ok(()),
                Err(error) => last_error = Some(error),
            }
            std::thread::sleep(std::time::Duration::from_millis(40 * (attempt + 1)));
        }
        let _ = std::fs::remove_file(&temp_path);
        Err(format!(
            "Could not replace app state: {}",
            last_error
                .map(|error| error.to_string())
                .unwrap_or_default()
        ))
    }

    /// A save from this computer's own window. Returns the new revision.
    fn save_from_window(
        &self,
        contents: &str,
        base_revision: Option<&str>,
        host_secrets: Option<&crate::host_secrets::HostSecrets>,
    ) -> Result<String, String> {
        if let Some(base) = base_revision.filter(|base| !base.is_empty()) {
            // Saving on top of data this window has not seen (a browser or
            // paired device changed it meanwhile) would silently erase that
            // change.
            let current = self.revision()?;
            if !current.is_empty() && current != base {
                return Err(WINDOW_STATE_CHANGED_MESSAGE.to_string());
            }
        }
        // The previous contents are only needed when remote-added paths exist.
        if self.remote_paths.is_file() {
            let previous = self.read()?.unwrap_or_else(|| "{}".to_string());
            crate::remote_paths::record_local_write_in(&self.remote_paths, &previous, contents);
        }
        // This computer's own window is the one place secrets may be changed.
        if let Some(secrets) = host_secrets.filter(|_| self.keeps_host_secrets) {
            crate::host_secrets::store(&self.secrets, secrets, true)?;
        }
        self.write(contents)?;
        // The revision is that of the file as saved, which never holds secrets.
        self.revision()
    }

    /// A save from a browser. `Ok(Err(..))` means it was refused as stale.
    pub(crate) fn save_from_network(
        &self,
        contents: String,
        base_revision: &str,
        managed_roots: &[std::path::PathBuf],
    ) -> Result<Result<String, String>, String> {
        let current = self.read()?.unwrap_or_else(|| "{}".to_string());
        // A browser saving on top of data it has not seen would silently erase
        // someone else's edits, so it must name what it started from.
        if !base_revision.is_empty()
            && base_revision != crate::state_revision(&current).unwrap_or_default()
        {
            return Ok(Err(crate::STATE_CHANGED_MESSAGE.to_string()));
        }
        // A browser edits the workspace, never who may reach the host.
        let contents = crate::host_secrets::keep_host_settings_text(&current, contents)?;
        crate::remote_paths::record_network_write_in(
            &self.remote_paths,
            &current,
            &contents,
            managed_roots,
        );
        self.write(&contents)?;
        self.revision().map(Ok)
    }
}

/// Moves any secrets still inside the saved document into the host-only file.
pub(crate) fn migrate_host_secrets(app: &tauri::AppHandle) -> Result<(), String> {
    let _guard = state_write_lock()
        .lock()
        .map_err(|_| "Could not lock BuildBook state.".to_string())?;
    StateFiles::for_app(app)?.migrate()
}

/// The saved state together with the revision a later save must build on.
/// Runs off the main thread so loading does not freeze the window.
#[tauri::command(async)]
pub(crate) fn read_app_state_envelope(app: tauri::AppHandle) -> Result<AppStateEnvelope, String> {
    static MIGRATED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !MIGRATED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        migrate_host_secrets(&app)?;
        StateFiles::for_app(&app)?.clean_snapshots();
    }
    let files = StateFiles::for_app(&app)?;
    let contents = files.read()?;
    let revision = match contents {
        Some(_) => files.revision().unwrap_or_default(),
        None => String::new(),
    };
    Ok(AppStateEnvelope {
        contents,
        revision,
        host_secrets: files.host_secrets(),
    })
}

#[tauri::command]
pub(crate) fn read_app_state(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = state_file_path(&app)?;

    if !path.exists() {
        return Ok(None);
    }

    std::fs::read_to_string(path)
        .map(Some)
        .map_err(|error| format!("Could not read app state: {error}"))
}

pub(crate) fn validate_state_contents(contents: &str) -> Result<(), String> {
    let value = serde_json::from_str::<serde_json::Value>(contents)
        .map_err(|error| format!("App state is not valid JSON: {error}"))?;
    if !value.is_object() {
        return Err("App state must be a JSON object.".to_string());
    }
    Ok(())
}

static STATE_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) fn state_write_lock() -> &'static Mutex<()> {
    STATE_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

pub(crate) fn write_app_state_inner(app: &tauri::AppHandle, contents: &str) -> Result<(), String> {
    StateFiles::for_app(app)?.write(contents)
}

/// Saves run off the main thread: a save on the main thread freezes the window
/// for as long as it takes, which is felt as stutter while typing.
#[tauri::command(async)]
pub(crate) fn write_app_state(
    app: tauri::AppHandle,
    contents: String,
    base_revision: Option<String>,
    host_secrets: Option<crate::host_secrets::HostSecrets>,
) -> Result<String, String> {
    let _guard = state_write_lock()
        .lock()
        .map_err(|_| "Could not lock BuildBook state.".to_string())?;
    StateFiles::for_app(&app)?.save_from_window(
        &contents,
        base_revision.as_deref(),
        host_secrets.as_ref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_secrets::HostSecrets;
    use serde_json::{json, Value};

    fn files(name: &str, keeps_host_secrets: bool) -> StateFiles {
        let dir =
            std::env::temp_dir().join(format!("buildbook-state-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        StateFiles {
            state: dir.join("buildbook-state.json"),
            secrets: dir.join("buildbook-host-secrets.json"),
            remote_paths: dir.join("buildbook-remote-paths.json"),
            keeps_host_secrets,
        }
    }

    fn old_document() -> String {
        json!({
            "projects": [{ "id": "p1", "name": "Lamp" }],
            "webAuth": { "enabled": true, "passwordSalt": "salt", "passwordHash": "hash", "sessionSecret": "secret" },
            "lanServer": { "enabled": true, "requireToken": true, "token": "code" }
        })
        .to_string()
    }

    fn saved(files: &StateFiles) -> Value {
        serde_json::from_str(&files.read().unwrap().unwrap()).unwrap()
    }

    #[test]
    fn a_document_from_an_older_version_is_migrated() {
        let files = files("migrate", true);
        std::fs::write(&files.state, old_document()).unwrap();
        files.migrate().unwrap();
        let state = saved(&files);
        assert_eq!(state["webAuth"]["passwordHash"], json!(""));
        assert_eq!(state["webAuth"]["sessionSecret"], json!(""));
        assert_eq!(state["lanServer"]["token"], json!(""));
        assert_eq!(state["webAuth"]["passwordSet"], json!(true));
        assert_eq!(state["projects"][0]["name"], json!("Lamp"));
        let secrets = files.host_secrets().unwrap();
        assert_eq!(secrets.password_hash, "hash");
        assert_eq!(secrets.lan_token, "code");
        // Running it again changes nothing.
        let before = files.read().unwrap();
        files.migrate().unwrap();
        assert_eq!(files.read().unwrap(), before);
    }

    #[test]
    fn old_snapshots_lose_their_secrets_once() {
        let files = files("snapshots", true);
        let dir = files.state.parent().unwrap().join("state-backups");
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("buildbook-state-week-100.json");
        let other = dir.join("notes.json");
        std::fs::write(&old, old_document()).unwrap();
        std::fs::write(&other, old_document()).unwrap();
        files.clean_snapshots();
        let snapshot: Value =
            serde_json::from_str(&std::fs::read_to_string(&old).unwrap()).unwrap();
        assert_eq!(snapshot["webAuth"]["passwordHash"], json!(""));
        assert_eq!(snapshot["lanServer"]["token"], json!(""));
        assert_eq!(snapshot["projects"][0]["name"], json!("Lamp"));
        // The old values are not adopted, and unrelated files are left alone.
        assert!(!files.secrets.exists());
        assert_eq!(std::fs::read_to_string(&other).unwrap(), old_document());
        // It runs once.
        std::fs::write(&old, old_document()).unwrap();
        files.clean_snapshots();
        assert_eq!(std::fs::read_to_string(&old).unwrap(), old_document());
    }

    #[test]
    fn a_sync_client_keeps_its_document_as_received() {
        let files = files("client", false);
        files.write(&old_document()).unwrap();
        assert_eq!(saved(&files)["webAuth"]["passwordHash"], json!("hash"));
        assert!(!files.secrets.exists());
        assert!(files.host_secrets().is_none());
    }

    #[test]
    fn the_window_saves_secrets_beside_the_document() {
        let files = files("window", true);
        let document =
            json!({ "parts": [], "webAuth": { "passwordHash": "" }, "lanServer": { "token": "" } })
                .to_string();
        let secrets = HostSecrets {
            password_hash: "hash".into(),
            lan_token: "code".into(),
            ..HostSecrets::default()
        };
        let revision = files
            .save_from_window(&document, None, Some(&secrets))
            .unwrap();
        assert_eq!(files.read().unwrap().unwrap(), document);
        assert_eq!(revision, crate::state_revision(&document).unwrap());
        assert_eq!(files.host_secrets().unwrap().password_hash, "hash");
    }

    #[test]
    fn a_stale_window_save_changes_nothing() {
        let files = files("stale-window", true);
        let first = json!({ "parts": [{ "id": "a" }] }).to_string();
        let revision = files.save_from_window(&first, None, None).unwrap();
        // Someone else saves in between.
        let other = json!({ "parts": [{ "id": "a" }, { "id": "b" }] }).to_string();
        files
            .save_from_network(other.clone(), &revision, &[])
            .unwrap()
            .unwrap();

        let secrets = HostSecrets {
            lan_token: "should-not-be-stored".into(),
            ..HostSecrets::default()
        };
        let mine = json!({ "parts": [] }).to_string();
        let refused = files.save_from_window(&mine, Some(&revision), Some(&secrets));
        assert_eq!(refused, Err(WINDOW_STATE_CHANGED_MESSAGE.to_string()));
        assert_eq!(files.read().unwrap().unwrap(), other);
        assert_eq!(files.host_secrets().unwrap().lan_token, "");
        // Building on the current revision is accepted.
        let current = files.revision().unwrap();
        assert!(files.save_from_window(&mine, Some(&current), None).is_ok());
    }

    #[test]
    fn a_stale_browser_save_is_refused() {
        let files = files("stale-browser", true);
        let first = json!({ "parts": [{ "id": "a" }] }).to_string();
        let revision = files.save_from_window(&first, None, None).unwrap();
        let second = json!({ "parts": [{ "id": "a" }, { "id": "b" }] }).to_string();
        let next = files
            .save_from_window(&second, Some(&revision), None)
            .unwrap();
        assert_ne!(next, revision);

        let stale = json!({ "parts": [] }).to_string();
        let refused = files
            .save_from_network(stale.clone(), &revision, &[])
            .unwrap();
        assert!(refused.is_err());
        assert_eq!(files.read().unwrap().unwrap(), second);
        let accepted = files.save_from_network(stale.clone(), &next, &[]).unwrap();
        assert_eq!(accepted, Ok(crate::state_revision(&stale).unwrap()));
    }

    #[test]
    fn a_browser_save_cannot_touch_access_settings_or_secrets() {
        let files = files("browser-settings", true);
        std::fs::write(&files.state, old_document()).unwrap();
        files.migrate().unwrap();
        let revision = files.revision().unwrap();

        let hostile = json!({
            "projects": [],
            "webAuth": { "enabled": false, "passwordHash": "attacker", "passwordSalt": "x", "sessionSecret": "y" },
            "lanServer": { "enabled": true, "requireToken": false, "token": "attacker" }
        })
        .to_string();
        files
            .save_from_network(hostile, &revision, &[])
            .unwrap()
            .unwrap();

        let state = saved(&files);
        assert_eq!(state["projects"], json!([]));
        assert_eq!(state["webAuth"]["enabled"], json!(true));
        assert_eq!(state["webAuth"]["passwordHash"], json!(""));
        assert_eq!(state["lanServer"]["requireToken"], json!(true));
        assert_eq!(state["lanServer"]["token"], json!(""));
        let secrets = files.host_secrets().unwrap();
        assert_eq!(secrets.password_hash, "hash");
        assert_eq!(secrets.session_secret, "secret");
        assert_eq!(secrets.lan_token, "code");
    }

    #[test]
    fn a_path_named_by_a_browser_is_marked_untrusted() {
        let files = files("browser-path", true);
        let managed = files.state.parent().unwrap().join("storage");
        let document =
            |path: &str| json!({ "projects": [{ "files": [{ "path": path }] }] }).to_string();
        let inside = managed.join("a.txt").to_string_lossy().to_string();
        files
            .save_from_network(document(&inside), "", std::slice::from_ref(&managed))
            .unwrap()
            .unwrap();
        assert!(!crate::remote_paths::is_remote_in(
            &files.remote_paths,
            &inside
        ));

        let outside = "C:\\Windows\\win.ini";
        files
            .save_from_network(document(outside), "", std::slice::from_ref(&managed))
            .unwrap()
            .unwrap();
        assert!(crate::remote_paths::is_remote_in(
            &files.remote_paths,
            outside
        ));
    }
}
