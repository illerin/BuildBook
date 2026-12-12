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

/// Moves any secrets still inside the saved document (written by an older
/// version) into the host-only file.
pub(crate) fn migrate_host_secrets(app: &tauri::AppHandle) -> Result<(), String> {
    if !keeps_host_secrets(app) {
        return Ok(());
    }
    let _guard = state_write_lock()
        .lock()
        .map_err(|_| "Could not lock BuildBook state.".to_string())?;
    let Some(contents) = read_app_state(app.clone())? else {
        return Ok(());
    };
    if crate::host_secrets::strip_for_disk(&crate::host_secrets::file(app)?, &contents)?.is_some() {
        // Writing goes through the same cleaning step.
        write_app_state_inner(app, &contents)?;
    }
    Ok(())
}

type RevisionStamp = (std::time::SystemTime, u64);

/// Revision of the state file as last seen, with the file's modified time and
/// size, so the revision is not recomputed (a full parse and hash) while the
/// file is unchanged.
static STATE_REVISION_CACHE: Mutex<Option<(RevisionStamp, String)>> = Mutex::new(None);

fn state_file_stamp(path: &std::path::Path) -> Option<RevisionStamp> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

fn remember_state_revision(path: &std::path::Path, revision: &str) {
    if let (Some(stamp), Ok(mut cache)) = (state_file_stamp(path), STATE_REVISION_CACHE.lock()) {
        *cache = Some((stamp, revision.to_string()));
    }
}

/// Revision of the saved state, or an empty string when nothing is saved yet.
fn current_state_revision(app: &tauri::AppHandle) -> Result<String, String> {
    let path = state_file_path(app)?;
    let Some(stamp) = state_file_stamp(&path) else {
        return Ok(String::new());
    };
    if let Ok(cache) = STATE_REVISION_CACHE.lock() {
        if let Some((cached_stamp, revision)) = cache.as_ref() {
            if *cached_stamp == stamp {
                return Ok(revision.clone());
            }
        }
    }
    let contents = std::fs::read_to_string(&path)
        .map_err(|error| format!("Could not read app state: {error}"))?;
    let revision = crate::state_revision(&contents)?;
    if let Ok(mut cache) = STATE_REVISION_CACHE.lock() {
        *cache = Some((stamp, revision.clone()));
    }
    Ok(revision)
}

/// The saved state together with the revision a later save must build on.
/// Runs off the main thread so loading does not freeze the window.
#[tauri::command(async)]
pub(crate) fn read_app_state_envelope(app: tauri::AppHandle) -> Result<AppStateEnvelope, String> {
    static MIGRATED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !MIGRATED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        migrate_host_secrets(&app)?;
    }
    let contents = read_app_state(app.clone())?;
    let revision = match contents {
        Some(_) => current_state_revision(&app).unwrap_or_default(),
        None => String::new(),
    };
    let host_secrets = if keeps_host_secrets(&app) {
        Some(crate::host_secrets::load(&crate::host_secrets::file(&app)?))
    } else {
        None
    };
    Ok(AppStateEnvelope {
        contents,
        revision,
        host_secrets,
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
    // Every save of the document passes through here, so this is where a host
    // guarantees that the file never holds its login secrets.
    let cleaned = if keeps_host_secrets(app) {
        crate::host_secrets::strip_for_disk(&crate::host_secrets::file(app)?, contents)?
    } else {
        validate_state_contents(contents)?;
        None
    };
    let contents = cleaned.as_deref().unwrap_or(contents);
    let path = state_file_path(app)?;
    backup_existing_state(&path);
    let temp_path = path.with_extension("json.tmp");
    {
        let mut file = std::fs::File::create(&temp_path)
            .map_err(|error| format!("Could not create temporary app state: {error}"))?;
        file.write_all(contents.as_bytes())
            .map_err(|error| format!("Could not write temporary app state: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("Could not flush temporary app state: {error}"))?;
    }
    // The rename replaces the old file in one step. Another program (antivirus,
    // a backup tool) can hold the old file open for a moment, so retry rather
    // than delete it: deleting first would leave no state file if we stopped
    // in between.
    let mut last_error = None;
    for attempt in 0..5 {
        match std::fs::rename(&temp_path, &path) {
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
    if let Some(base) = base_revision.as_deref().filter(|base| !base.is_empty()) {
        // Saving on top of data this window has not seen (a browser or paired
        // device changed it meanwhile) would silently erase that change.
        let current = current_state_revision(&app)?;
        if !current.is_empty() && current != base {
            return Err("BuildBook data was changed by another device or browser. The latest data is being loaded; make the change again.".to_string());
        }
    }
    // The previous contents are only needed when remote-added paths exist.
    if crate::remote_paths::remote_paths_file(&app).is_ok_and(|file| file.is_file()) {
        let previous = read_app_state(app.clone())?.unwrap_or_else(|| "{}".to_string());
        crate::remote_paths::record_local_write(&app, &previous, &contents);
    }
    // This computer's own window is the one place secrets may be changed.
    if let Some(secrets) = host_secrets.as_ref().filter(|_| keeps_host_secrets(&app)) {
        crate::host_secrets::store(&crate::host_secrets::file(&app)?, secrets, true)?;
    }
    write_app_state_inner(&app, &contents)?;
    // The revision is that of the file as saved, which never holds secrets.
    let saved = read_app_state(app.clone())?.unwrap_or_default();
    let revision = crate::state_revision(&saved)?;
    remember_state_revision(&state_file_path(&app)?, &revision);
    Ok(revision)
}
