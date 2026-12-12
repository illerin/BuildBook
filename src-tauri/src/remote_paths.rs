//! Provenance tracking for file paths that entered the state over the network.
//!
//! Browser clients and paired devices can write the shared state, and the state
//! holds filesystem paths. A path that only a remote writer put there must not
//! give that writer access to this computer's files, so paths introduced by a
//! network write are remembered here and treated as untrusted on this computer:
//! the LAN file API does not serve them, network locations are not touched, and
//! executables are not launched. A path the desktop user adds here themselves is
//! trusted again.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

const REMOTE_PATHS_FILE: &str = "buildbook-remote-paths.json";
const REMOTE_PATHS_LIMIT: usize = 50_000;

/// State keys whose values are file paths readable through file actions.
const FILE_PATH_KEYS: &[&str] = &[
    "baselinePath",
    "image",
    "imageThumbnail",
    "markupPath",
    "markupThumbnailPath",
    "path",
    "sourcePath",
    "thumbnailPath",
];

/// State keys whose values are programs launched on this computer.
const PROGRAM_PATH_KEYS: &[&str] = &["programPath"];

static REMOTE_PATHS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn remote_paths_lock() -> &'static Mutex<()> {
    REMOTE_PATHS_LOCK.get_or_init(|| Mutex::new(()))
}

/// Lowercased, backslash-separated form used to compare paths as text, without
/// touching the filesystem (so a network path is never contacted to compare it).
pub(crate) fn normalize_path_text(path: &str) -> String {
    let text = path
        .trim()
        .trim_matches('"')
        .replace('/', "\\")
        .to_lowercase();
    if let Some(rest) = text.strip_prefix("\\\\?\\unc\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        text
    }
}

pub(crate) fn is_network_path(normalized: &str) -> bool {
    normalized.starts_with("\\\\")
}

fn is_filesystem_path(normalized: &str) -> bool {
    !normalized.is_empty()
        && !["http:", "https:", "data:", "blob:", "asset:"]
            .iter()
            .any(|scheme| normalized.starts_with(scheme))
}

/// True when the path text sits under one of the roots, judged without
/// resolving it. Callers still canonicalize before using the file.
pub(crate) fn lexically_under(normalized: &str, roots: &[std::path::PathBuf]) -> bool {
    if normalized.split('\\').any(|segment| segment == "..") {
        return false;
    }
    roots.iter().any(|root| {
        let root = normalize_path_text(&root.to_string_lossy());
        !root.is_empty() && (normalized == root || normalized.starts_with(&format!("{root}\\")))
    })
}

fn collect_paths(value: &serde_json::Value, keys: &[&[&str]], paths: &mut HashSet<String>) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map {
                if keys.iter().any(|group| group.contains(&key.as_str())) {
                    if let Some(text) = child.as_str() {
                        let normalized = normalize_path_text(text);
                        if is_filesystem_path(&normalized) {
                            paths.insert(normalized);
                        }
                    }
                }
                collect_paths(child, keys, paths);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                collect_paths(child, keys, paths);
            }
        }
        _ => {}
    }
}

/// Normalized file paths referenced by the state (not program paths).
pub(crate) fn state_file_paths(value: &serde_json::Value) -> HashSet<String> {
    let mut paths = HashSet::new();
    collect_paths(value, &[FILE_PATH_KEYS], &mut paths);
    paths
}

fn state_tracked_paths(contents: &str) -> HashSet<String> {
    let mut paths = HashSet::new();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(contents) {
        collect_paths(&value, &[FILE_PATH_KEYS, PROGRAM_PATH_KEYS], &mut paths);
    }
    paths
}

pub(crate) fn remote_paths_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(crate::state_file_path(app)?.with_file_name(REMOTE_PATHS_FILE))
}

fn load(file: &std::path::Path) -> HashSet<String> {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|contents| serde_json::from_str::<Vec<String>>(&contents).ok())
        .map(|paths| paths.into_iter().collect())
        .unwrap_or_default()
}

fn save(file: &std::path::Path, paths: &HashSet<String>) {
    let mut sorted = paths.iter().cloned().collect::<Vec<_>>();
    sorted.sort();
    let Ok(contents) = serde_json::to_string(&sorted) else {
        return;
    };
    let temp = file.with_extension("json.tmp");
    if std::fs::write(&temp, contents).is_ok() {
        let _ = std::fs::rename(&temp, file);
    }
}

fn is_remote_in(file: &std::path::Path, path: &str) -> bool {
    let normalized = normalize_path_text(path);
    !normalized.is_empty() && load(file).contains(&normalized)
}

/// True when this path was put into the state by a browser or paired device.
pub(crate) fn is_remote(app: &tauri::AppHandle, path: &str) -> bool {
    remote_paths_file(app).is_ok_and(|file| is_remote_in(&file, path))
}

fn added_paths(old_contents: &str, new_contents: &str) -> HashSet<String> {
    let old = state_tracked_paths(old_contents);
    state_tracked_paths(new_contents)
        .into_iter()
        .filter(|path| !old.contains(path))
        .collect()
}

fn record_network_write_in(
    file: &std::path::Path,
    old_contents: &str,
    new_contents: &str,
    managed_roots: &[std::path::PathBuf],
) {
    let added = added_paths(old_contents, new_contents)
        .into_iter()
        .filter(|path| !lexically_under(path, managed_roots))
        .collect::<Vec<_>>();
    if added.is_empty() {
        return;
    }
    let Ok(_guard) = remote_paths_lock().lock() else {
        return;
    };
    let mut paths = load(file);
    if paths.len() + added.len() > REMOTE_PATHS_LIMIT {
        return;
    }
    paths.extend(added);
    save(file, &paths);
}

/// Call before a state received over the network replaces the current one.
pub(crate) fn record_network_write(
    app: &tauri::AppHandle,
    old_contents: &str,
    new_contents: &str,
    managed_roots: &[std::path::PathBuf],
) {
    if let Ok(file) = remote_paths_file(app) {
        record_network_write_in(&file, old_contents, new_contents, managed_roots);
    }
}

fn record_local_write_in(file: &std::path::Path, old_contents: &str, new_contents: &str) {
    if !file.is_file() {
        return;
    }
    let Ok(_guard) = remote_paths_lock().lock() else {
        return;
    };
    let mut paths = load(file);
    if paths.is_empty() {
        return;
    }
    let before = paths.len();
    for path in added_paths(old_contents, new_contents) {
        paths.remove(&path);
    }
    if paths.len() != before {
        save(file, &paths);
    }
}

/// Call before the desktop user's own save replaces the current state: a path
/// they add on this computer is trusted even if a remote writer once sent it.
pub(crate) fn record_local_write(app: &tauri::AppHandle, old_contents: &str, new_contents: &str) {
    if let Ok(file) = remote_paths_file(app) {
        record_local_write_in(&file, old_contents, new_contents);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_separators_case_and_verbatim_prefixes() {
        assert_eq!(
            normalize_path_text("\"C:/Users/Me/File.TXT\""),
            "c:\\users\\me\\file.txt"
        );
        assert_eq!(
            normalize_path_text("\\\\?\\C:\\Data\\a.bin"),
            "c:\\data\\a.bin"
        );
        assert_eq!(
            normalize_path_text("\\\\?\\UNC\\nas\\share\\a"),
            "\\\\nas\\share\\a"
        );
        assert!(is_network_path(&normalize_path_text("//nas/share/a")));
        assert!(!is_network_path(&normalize_path_text("C:\\a")));
    }

    #[test]
    fn lexical_root_check_rejects_traversal_and_siblings() {
        let roots = vec![std::path::PathBuf::from("C:\\App\\uploads")];
        assert!(lexically_under("c:\\app\\uploads\\a\\b.png", &roots));
        assert!(!lexically_under(
            "c:\\app\\uploads\\..\\secret.json",
            &roots
        ));
        assert!(!lexically_under("c:\\app\\uploads-other\\b.png", &roots));
    }

    #[test]
    fn added_paths_reports_only_new_file_and_program_paths() {
        let old = r#"{"projects":[{"files":[{"path":"C:\\a.txt"}]}]}"#;
        let new = r#"{"projects":[{"files":[{"path":"C:\\a.txt"},{"path":"C:\\Users\\me\\.ssh\\id"},{"image":"https://example.com/x.png"}]}],"template":{"fileTrackers":[{"programPath":"\\\\evil\\share\\run.exe"}]}}"#;
        let added = added_paths(old, new);
        assert_eq!(added.len(), 2);
        assert!(added.contains("c:\\users\\me\\.ssh\\id"));
        assert!(added.contains("\\\\evil\\share\\run.exe"));
    }

    fn temp_store(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "buildbook-remote-paths-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("remote-paths.json")
    }

    fn state_with_file(path: &str) -> String {
        serde_json::json!({ "projects": [{ "files": [{ "path": path }] }] }).to_string()
    }

    #[test]
    fn network_write_marks_new_outside_paths_as_remote() {
        let store = temp_store("network");
        let roots = vec![std::path::PathBuf::from("C:\\App\\uploads")];
        let old = state_with_file("C:\\Linked\\by-host.step");
        let new = serde_json::json!({ "projects": [{ "files": [
            { "path": "C:\\Linked\\by-host.step" },
            { "path": "C:\\Users\\me\\.ssh\\id_ed25519" },
            { "path": "C:\\App\\uploads\\project-files\\a.png" },
        ] }] })
        .to_string();
        record_network_write_in(&store, &old, &new, &roots);

        // The path only the remote writer named is untrusted, however it is spelled.
        assert!(is_remote_in(&store, "C:\\Users\\me\\.ssh\\id_ed25519"));
        assert!(is_remote_in(&store, "c:/users/ME/.ssh/id_ed25519"));
        // Paths the host already had, and managed uploads, stay trusted.
        assert!(!is_remote_in(&store, "C:\\Linked\\by-host.step"));
        assert!(!is_remote_in(
            &store,
            "C:\\App\\uploads\\project-files\\a.png"
        ));
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }

    #[test]
    fn traversal_out_of_managed_storage_is_still_remote() {
        let store = temp_store("traversal");
        let roots = vec![std::path::PathBuf::from("C:\\App\\uploads")];
        let sneaky = "C:\\App\\uploads\\..\\buildbook-device.json";
        record_network_write_in(&store, "{}", &state_with_file(sneaky), &roots);
        assert!(is_remote_in(&store, sneaky));
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }

    #[test]
    fn linking_the_path_on_this_computer_makes_it_trusted_again() {
        let store = temp_store("local");
        let path = "\\\\nas\\share\\drawing.dwg";
        record_network_write_in(&store, "{}", &state_with_file(path), &[]);
        assert!(is_remote_in(&store, path));

        // A desktop save that merely keeps the path does not trust it.
        let kept = state_with_file(path);
        record_local_write_in(&store, &kept, &kept);
        assert!(is_remote_in(&store, path));

        // The desktop user removing it and linking it again does.
        record_local_write_in(&store, "{}", &kept);
        assert!(!is_remote_in(&store, path));
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }
}
