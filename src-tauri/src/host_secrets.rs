//! Login and access secrets, kept in a host-only file.
//!
//! The workspace document is what browsers and paired computers download and
//! save. The web login password hash, its salt, the session signing secret and
//! the LAN access code must not travel with it, so they live in their own file
//! in the app data folder. No network route returns or accepts that file, and
//! the saved workspace document never contains these values on a host.
//!
//! A computer in sync-client mode is left alone: its saved document is a mirror
//! of whatever its host sends.

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const HOST_SECRETS_FILE: &str = "buildbook-host-secrets.json";

/// The workspace settings a network writer may never change: they decide who
/// can reach the host at all.
const HOST_SETTINGS_KEYS: [&str; 2] = ["webAuth", "lanServer"];

static FILE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct HostSecrets {
    pub(crate) password_salt: String,
    pub(crate) password_hash: String,
    pub(crate) session_secret: String,
    pub(crate) lan_token: String,
}

impl HostSecrets {
    fn fields(&self) -> [&String; 4] {
        [
            &self.password_salt,
            &self.password_hash,
            &self.session_secret,
            &self.lan_token,
        ]
    }

    fn fields_mut(&mut self) -> [&mut String; 4] {
        [
            &mut self.password_salt,
            &mut self.password_hash,
            &mut self.session_secret,
            &mut self.lan_token,
        ]
    }

    fn is_empty(&self) -> bool {
        self.fields().iter().all(|value| value.is_empty())
    }
}

/// Where each secret sits in the workspace document: (object, field).
const LOCATIONS: [(&str, &str); 4] = [
    ("webAuth", "passwordSalt"),
    ("webAuth", "passwordHash"),
    ("webAuth", "sessionSecret"),
    ("lanServer", "token"),
];

/// Removes the secrets from a workspace document and returns them.
fn take(state: &mut Value) -> HostSecrets {
    let mut secrets = HostSecrets::default();
    for ((object, field), slot) in LOCATIONS.iter().zip(secrets.fields_mut()) {
        let Some(value) = state
            .get_mut(*object)
            .and_then(|value| value.get_mut(*field))
        else {
            continue;
        };
        if let Some(text) = value.as_str() {
            *slot = text.to_string();
        }
        *value = Value::String(String::new());
    }
    secrets
}

pub(crate) fn file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::state_file_path(app)?.with_file_name(HOST_SECRETS_FILE))
}

pub(crate) fn load(file: &Path) -> HostSecrets {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|contents| serde_json::from_str(&contents).ok())
        .unwrap_or_default()
}

fn save(file: &Path, secrets: &HostSecrets) -> Result<(), String> {
    let contents = serde_json::to_string_pretty(secrets)
        .map_err(|error| format!("Could not encode host secrets: {error}"))?;
    let temp = file.with_extension("json.tmp");
    std::fs::write(&temp, contents)
        .map_err(|error| format!("Could not write host secrets: {error}"))?;
    std::fs::rename(&temp, file).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        format!("Could not save host secrets: {error}")
    })
}

/// Stores secrets and returns what is now stored. An empty incoming value never
/// erases a stored one. With `replace`, a non-empty incoming value wins (the
/// host's own window changed it); without, it only fills a gap (values found
/// in a document, which must not override what the host already has).
pub(crate) fn store(
    file: &Path,
    incoming: &HostSecrets,
    replace: bool,
) -> Result<HostSecrets, String> {
    let _guard = FILE_LOCK
        .lock()
        .map_err(|_| "Could not lock host secrets.".to_string())?;
    let mut stored = load(file);
    let before = stored.clone();
    for (slot, value) in stored.fields_mut().into_iter().zip(incoming.fields()) {
        if !value.is_empty() && (replace || slot.is_empty()) {
            *slot = value.clone();
        }
    }
    if stored != before {
        save(file, &stored)?;
    }
    Ok(stored)
}

/// Removes the secrets from a document without keeping them, for old copies
/// whose values must not be reused. Returns `None` when there is nothing to
/// remove or the text is not a workspace document.
pub(crate) fn remove_from_text(contents: &str) -> Option<String> {
    let mut state = serde_json::from_str::<Value>(contents).ok()?;
    if take(&mut state).is_empty() {
        return None;
    }
    serde_json::to_string_pretty(&state).ok()
}

/// Prepares a workspace document for saving on a host. Returns `None` when it
/// holds no secrets and can be written as it is. Otherwise the secrets are
/// moved to the secrets file (filling gaps only) and the cleaned document is
/// returned. This is also what migrates a document from an older version.
pub(crate) fn strip_for_disk(file: &Path, contents: &str) -> Result<Option<String>, String> {
    let mut state = serde_json::from_str::<Value>(contents)
        .map_err(|error| format!("App state is not valid JSON: {error}"))?;
    if !state.is_object() {
        return Err("App state must be a JSON object.".to_string());
    }
    let found = take(&mut state);
    if found.is_empty() {
        return Ok(None);
    }
    let stored = store(file, &found, false)?;
    if let Some(web_auth) = state
        .get_mut("webAuth")
        .and_then(|value| value.as_object_mut())
    {
        web_auth.insert(
            "passwordSet".to_string(),
            Value::Bool(!stored.password_hash.is_empty()),
        );
    }
    serde_json::to_string_pretty(&state)
        .map(Some)
        .map_err(|error| format!("Could not encode app state: {error}"))
}

/// Makes a document arriving over the network keep the host's own login and
/// LAN settings, whatever it carried. Returns whether anything was changed.
pub(crate) fn keep_host_settings(current: &Value, incoming: &mut Value) -> bool {
    let Some(incoming) = incoming.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    for key in HOST_SETTINGS_KEYS {
        let host_value = current.get(key);
        if incoming.get(key) == host_value {
            continue;
        }
        changed = true;
        match host_value {
            Some(value) => incoming.insert(key.to_string(), value.clone()),
            None => incoming.remove(key),
        };
    }
    changed
}

/// Text form of `keep_host_settings`: the incoming text is returned untouched
/// when it already agrees with the host.
pub(crate) fn keep_host_settings_text(current: &str, incoming: String) -> Result<String, String> {
    let current = serde_json::from_str::<Value>(current).unwrap_or(Value::Null);
    let mut state = serde_json::from_str::<Value>(&incoming)
        .map_err(|error| format!("App state is not valid JSON: {error}"))?;
    if !keep_host_settings(&current, &mut state) {
        return Ok(incoming);
    }
    serde_json::to_string_pretty(&state)
        .map_err(|error| format!("Could not encode app state: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "buildbook-host-secrets-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(HOST_SECRETS_FILE)
    }

    fn old_document() -> String {
        json!({
            "projects": [{ "id": "p1" }],
            "webAuth": {
                "enabled": true,
                "username": "admin",
                "passwordSalt": "salt",
                "passwordHash": "hash",
                "sessionSecret": "secret"
            },
            "lanServer": { "enabled": true, "port": 8787, "token": "code" }
        })
        .to_string()
    }

    #[test]
    fn old_document_is_migrated_and_cleaned() {
        let file = temp_file("migrate");
        let cleaned = strip_for_disk(&file, &old_document()).unwrap().unwrap();
        for secret in ["salt", "hash", "secret", "code"] {
            assert!(
                !cleaned.contains(&format!("\"{secret}\"")),
                "{secret} left in document"
            );
        }
        let state: Value = serde_json::from_str(&cleaned).unwrap();
        assert_eq!(state["webAuth"]["passwordSet"], json!(true));
        assert_eq!(state["webAuth"]["enabled"], json!(true));
        assert_eq!(state["lanServer"]["port"], json!(8787));
        assert_eq!(state["projects"][0]["id"], json!("p1"));
        assert_eq!(
            load(&file),
            HostSecrets {
                password_salt: "salt".into(),
                password_hash: "hash".into(),
                session_secret: "secret".into(),
                lan_token: "code".into(),
            }
        );
        // A cleaned document needs no further work.
        assert_eq!(strip_for_disk(&file, &cleaned).unwrap(), None);
    }

    #[test]
    fn secrets_in_a_document_never_override_stored_ones() {
        let file = temp_file("no-override");
        strip_for_disk(&file, &old_document()).unwrap();
        let hostile = old_document().replace("\"hash\"", "\"attacker\"");
        strip_for_disk(&file, &hostile).unwrap();
        assert_eq!(load(&file).password_hash, "hash");
    }

    #[test]
    fn host_window_replaces_but_never_erases() {
        let file = temp_file("replace");
        strip_for_disk(&file, &old_document()).unwrap();
        let change = HostSecrets {
            lan_token: "new-code".into(),
            ..HostSecrets::default()
        };
        let stored = store(&file, &change, true).unwrap();
        assert_eq!(stored.lan_token, "new-code");
        assert_eq!(stored.password_hash, "hash");
        assert_eq!(load(&file), stored);
    }

    #[test]
    fn network_writers_cannot_change_host_settings() {
        let current = json!({
            "webAuth": { "enabled": true, "passwordHash": "", "passwordSet": true },
            "lanServer": { "enabled": true, "requireToken": true, "token": "" },
            "projects": []
        });
        let mut incoming = json!({
            "webAuth": { "enabled": false, "passwordHash": "attacker" },
            "lanServer": { "enabled": true, "requireToken": false, "token": "attacker" },
            "projects": [{ "id": "new" }]
        });
        assert!(keep_host_settings(&current, &mut incoming));
        assert_eq!(incoming["webAuth"], current["webAuth"]);
        assert_eq!(incoming["lanServer"], current["lanServer"]);
        assert_eq!(incoming["projects"][0]["id"], json!("new"));

        // A host without these settings does not gain them from the network.
        let mut incoming = json!({ "webAuth": { "enabled": true }, "parts": [] });
        assert!(keep_host_settings(&json!({}), &mut incoming));
        assert!(incoming.get("webAuth").is_none());
    }

    #[test]
    fn agreeing_document_is_passed_through_untouched() {
        let text = "{\"lanServer\":{\"token\":\"\"},   \"parts\":[]}".to_string();
        assert_eq!(keep_host_settings_text(&text, text.clone()).unwrap(), text);
    }
}
