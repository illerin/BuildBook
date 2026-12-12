//! The LAN web server: access rules and the routes it serves.

use super::*;

pub(crate) fn lan_mutex() -> &'static Mutex<Option<LanServerHandle>> {
    LAN_SERVER.get_or_init(|| Mutex::new(None))
}

/// How likely an address is to be the one other devices on the home or office
/// network can reach. VPNs commonly hand out 10.x or 100.64.x addresses and
/// virtual adapters (Hyper-V, WSL, Docker) 172.16-31.x, so those rank lower.
pub(crate) fn lan_address_rank(ip: std::net::Ipv4Addr) -> u8 {
    let [a, b, ..] = ip.octets();
    match (a, b) {
        (192, 168) => 4,
        (10, _) => 3,
        (172, 16..=31) => 2,
        _ if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() => 0,
        _ => 1,
    }
}

/// Picks the address to show for this computer. `routed` is the adapter the
/// system would use to reach the internet, which with a VPN connected is the
/// VPN; it wins only when nothing ranks higher.
pub(crate) fn choose_lan_ip(
    routed: Option<std::net::Ipv4Addr>,
    adapters: &[std::net::Ipv4Addr],
) -> std::net::Ipv4Addr {
    let mut best = routed.unwrap_or(std::net::Ipv4Addr::LOCALHOST);
    for candidate in adapters {
        if lan_address_rank(*candidate) > lan_address_rank(best) {
            best = *candidate;
        }
    }
    best
}

pub(crate) fn local_lan_ip() -> String {
    let routed = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|socket| {
            // Connecting a UDP socket sends nothing; it only selects a route.
            let _ = socket.connect("8.8.8.8:80");
            socket.local_addr()
        })
        .ok()
        .and_then(|address| match address.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        });
    // Looking up this computer's own name lists the addresses of its adapters.
    let adapters = std::env::var("COMPUTERNAME")
        .ok()
        .and_then(|name| (name.as_str(), 0).to_socket_addrs().ok())
        .into_iter()
        .flatten()
        .filter_map(|address| match address.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
        .collect::<Vec<_>>();
    choose_lan_ip(routed, &adapters).to_string()
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push_str(&format!("{byte:02x}"));
    }
    output
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex_encode(&hasher.finalize())
}

pub(crate) fn password_hash(password: &str, auth: &WebAuthConfig) -> String {
    if auth.password_algorithm.as_deref() == Some("pbkdf2-sha256") {
        let iterations = auth
            .password_iterations
            .unwrap_or(210_000)
            .clamp(100_000, 1_000_000);
        let mut output = [0u8; 32];
        pbkdf2_hmac::<Sha256>(
            password.as_bytes(),
            auth.password_salt.as_bytes(),
            iterations,
            &mut output,
        );
        return hex_encode(&output);
    }
    sha256_hex(&format!("{}\0{password}", auth.password_salt))
}

pub(crate) fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

pub(crate) fn host_without_port(headers: &str) -> String {
    let host = header_value(headers, "host").to_lowercase();
    if host.starts_with('[') {
        return host
            .trim_start_matches('[')
            .split(']')
            .next()
            .unwrap_or("")
            .to_string();
    }
    host.split(':').next().unwrap_or("").to_string()
}

thread_local! {
    /// TCP peer of the request this handler thread is serving.
    static REQUEST_PEER: std::cell::Cell<Option<IpAddr>> = const { std::cell::Cell::new(None) };
}

pub(crate) fn set_request_peer(peer: IpAddr) {
    REQUEST_PEER.with(|cell| cell.set(Some(peer)));
}

pub(crate) fn ip_is_local_or_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => {
            let octets = value.octets();
            value.is_loopback()
                || value.is_private()
                || value.is_link_local()
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        }
        IpAddr::V6(value) => match value.to_ipv4_mapped() {
            Some(mapped) => ip_is_local_or_private(IpAddr::V4(mapped)),
            None => value.is_loopback() || value.is_unique_local() || value.is_unicast_link_local(),
        },
    }
}

pub(crate) fn request_peer_is_local_or_private() -> bool {
    REQUEST_PEER
        .with(|cell| cell.get())
        .is_some_and(ip_is_local_or_private)
}

/// A reverse proxy connects from a local address on behalf of a remote visitor.
pub(crate) fn request_was_forwarded(headers: &str) -> bool {
    [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-real-ip",
        "forwarded",
        "via",
    ]
    .iter()
    .any(|name| !header_value(headers, name).is_empty())
}

/// Whether the request really comes from this computer or the local network.
/// The Host header is chosen by the client, so it can only narrow this down:
/// the connection itself must come from a local address and must not have
/// passed through a proxy.
pub(crate) fn request_is_local_or_private(headers: &str) -> bool {
    request_peer_is_local_or_private()
        && !request_was_forwarded(headers)
        && host_header_is_local_or_private(headers)
}

pub(crate) fn secure_eq(left: &str, right: &str) -> bool {
    let (left, right) = (left.as_bytes(), right.as_bytes());
    let mut difference = left.len() ^ right.len();
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        difference |= usize::from(a ^ b);
    }
    difference == 0
}

pub(crate) fn route_matches(path: &str, route: &str) -> bool {
    path.strip_prefix(route)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('?') || rest.starts_with('/'))
}

pub(crate) fn host_header_is_local_or_private(headers: &str) -> bool {
    let host = host_without_port(headers);
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    let parts = host
        .split('.')
        .filter_map(|part| part.parse::<u8>().ok())
        .collect::<Vec<_>>();
    if parts.len() == 4 {
        return parts[0] == 10
            || parts[0] == 127
            || (parts[0] == 192 && parts[1] == 168)
            || (parts[0] == 172 && (16..=31).contains(&parts[1]))
            || (parts[0] == 100 && (64..=127).contains(&parts[1]));
    }
    false
}

pub(crate) fn host_matches_allowed_entry(host: &str, entry: &str) -> bool {
    let clean = entry
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_lowercase();
    if clean.is_empty() {
        return false;
    }
    if let Some(suffix) = clean.strip_prefix("*.") {
        return host.ends_with(&format!(".{suffix}"));
    }
    host == clean
}

pub(crate) fn host_is_allowed(auth: &WebAuthConfig, headers: &str) -> bool {
    if !auth.enabled || request_is_local_or_private(headers) {
        return true;
    }
    let allowed = auth.allowed_hosts.as_deref().unwrap_or("").trim();
    if allowed.is_empty() {
        return true;
    }
    let host = host_without_port(headers);
    allowed
        .split([',', '\n', '\r', ';'])
        .any(|entry| host_matches_allowed_entry(&host, entry))
}

pub(crate) fn request_is_https(headers: &str) -> bool {
    // Only a proxy on this computer or network is believed about the scheme.
    if !request_peer_is_local_or_private() {
        return false;
    }
    header_value(headers, "x-forwarded-proto")
        .split(',')
        .any(|value| value.trim().eq_ignore_ascii_case("https"))
        || header_value(headers, "forwarded")
            .to_lowercase()
            .split(';')
            .any(|value| value.trim() == "proto=https")
}

pub(crate) fn request_has_app_header(headers: &str) -> bool {
    header_value(headers, "x-buildbook-request") == "1"
        || !header_value(headers, "x-buildbook-token").is_empty()
}

pub(crate) fn method_requires_csrf_header(method: &str) -> bool {
    !matches!(method, "GET" | "HEAD" | "OPTIONS")
}

pub(crate) fn session_signature(auth: &WebAuthConfig, expires: u64, session_id: &str) -> String {
    use hmac::{Hmac, Mac};
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(auth.session_secret.as_bytes()) else {
        return String::new();
    };
    mac.update(
        format!(
            "{}\0{}\0{}\0{}",
            auth.username, auth.password_hash, expires, session_id
        )
        .as_bytes(),
    );
    hex_encode(&mac.finalize().into_bytes())
}

pub(crate) fn web_auth_requires_login(auth: &WebAuthConfig, headers: &str) -> bool {
    if !auth.enabled {
        return false;
    }
    if auth.password_hash.is_empty()
        || auth.password_salt.is_empty()
        || auth.session_secret.is_empty()
    {
        return true;
    }
    auth.scope == "all" || !request_is_local_or_private(headers)
}

/// The session cookie is `expires.session_id.signature`. Returns the id and
/// expiry of a cookie that is correctly signed and not expired.
pub(crate) fn signed_web_session(auth: &WebAuthConfig, headers: &str) -> Option<(String, u64)> {
    let value = cookie_value(headers, "buildbook_session");
    let mut parts = value.splitn(3, '.');
    let expires = parts.next()?.parse::<u64>().ok()?;
    let session_id = parts.next()?;
    let signature = parts.next()?;
    let expected = session_signature(auth, expires, session_id);
    (expires > now_seconds()
        && !session_id.is_empty()
        && !expected.is_empty()
        && secure_eq(signature, &expected))
    .then(|| (session_id.to_string(), expires))
}

pub(crate) fn request_has_web_session(auth: &WebAuthConfig, headers: &str) -> bool {
    signed_web_session(auth, headers)
        .is_some_and(|(session_id, _)| !session_is_revoked(&session_id))
}

/// Sessions ended by logout, by id, until they would have expired anyway. Kept
/// on disk so a logged-out cookie stays dead after BuildBook restarts.
pub(crate) static REVOKED_SESSIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
pub(crate) static REVOKED_SESSIONS_FILE: OnceLock<std::path::PathBuf> = OnceLock::new();

pub(crate) fn revoked_sessions() -> &'static Mutex<HashMap<String, u64>> {
    REVOKED_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn load_revoked_sessions(app: &tauri::AppHandle) {
    let Ok(file) =
        sync_config_path(app).map(|path| path.with_file_name("buildbook-revoked-sessions.json"))
    else {
        return;
    };
    if REVOKED_SESSIONS_FILE.set(file.clone()).is_err() {
        return;
    }
    let saved = std::fs::read_to_string(file)
        .ok()
        .and_then(|contents| serde_json::from_str::<HashMap<String, u64>>(&contents).ok())
        .unwrap_or_default();
    if let Ok(mut sessions) = revoked_sessions().lock() {
        sessions.extend(saved);
    }
}

pub(crate) fn session_is_revoked(session_id: &str) -> bool {
    revoked_sessions()
        .lock()
        .map(|sessions| sessions.contains_key(session_id))
        .unwrap_or(true)
}

pub(crate) fn revoke_session(session_id: String, expires: u64) {
    let Ok(mut sessions) = revoked_sessions().lock() else {
        return;
    };
    let now = now_seconds();
    sessions.retain(|_, expires| *expires > now);
    sessions.insert(session_id, expires);
    if let Some(file) = REVOKED_SESSIONS_FILE.get() {
        if let Ok(contents) = serde_json::to_string(&*sessions) {
            let _ = std::fs::write(file, contents);
        }
    }
}

pub(crate) const ACCESS_COOKIE: &str = "buildbook_access";

pub(crate) fn request_token_matches(path: &str, headers: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    [
        header_value(headers, "X-BuildBook-Token"),
        cookie_value(headers, ACCESS_COOKIE),
        query_value(path, "access"),
    ]
    .iter()
    .any(|candidate| !candidate.is_empty() && secure_eq(candidate, expected))
}

/// Rule for a person using the browser app: access code, web login, and the
/// app header on any change.
pub(crate) fn browser_access_error(
    method: &str,
    path: &str,
    headers: &str,
) -> Option<&'static str> {
    let (expected, require_token, web_auth) = lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| {
            guard.as_ref().map(|server| {
                (
                    server.token.clone(),
                    server.require_token,
                    server.web_auth.clone(),
                )
            })
        })
        .unwrap_or_else(|| (String::new(), true, WebAuthConfig::default()));
    if !host_is_allowed(&web_auth, headers) {
        return Some("BuildBook host is not allowed.");
    }
    if require_token && !request_token_matches(path, headers, &expected) {
        return Some("BuildBook access code is required.");
    }
    if web_auth_requires_login(&web_auth, headers) && !request_has_web_session(&web_auth, headers) {
        return Some("BuildBook login is required.");
    }
    // Cookies and open access are sent by the browser on its own, so every
    // change must carry a header that another website cannot add.
    if method_requires_csrf_header(method) && !request_has_app_header(headers) {
        return Some("BuildBook request header is required.");
    }
    None
}

#[derive(Clone, Copy)]
pub(crate) struct WebLoginAttempt {
    pub(crate) failed_attempts: u32,
    pub(crate) locked_until: u64,
    pub(crate) last_attempt: u64,
}

pub(crate) static WEB_LOGIN_ATTEMPTS: OnceLock<Mutex<HashMap<String, WebLoginAttempt>>> =
    OnceLock::new();

pub(crate) fn web_login_attempts() -> &'static Mutex<HashMap<String, WebLoginAttempt>> {
    WEB_LOGIN_ATTEMPTS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn login_source(stream: &LanStream) -> String {
    stream.peer_ip().to_string()
}

pub(crate) fn web_login_locked(source: &str) -> bool {
    let now = now_seconds();
    let Ok(mut attempts) = web_login_attempts().lock() else {
        return true;
    };
    attempts.retain(|_, attempt| now.saturating_sub(attempt.last_attempt) <= 15 * 60);
    attempts
        .get(source)
        .is_some_and(|attempt| attempt.locked_until > now)
}

pub(crate) fn record_web_login_failure(source: &str) {
    let now = now_seconds();
    let Ok(mut attempts) = web_login_attempts().lock() else {
        return;
    };
    attempts.retain(|_, attempt| now.saturating_sub(attempt.last_attempt) <= 15 * 60);
    if attempts.len() >= 1024 && !attempts.contains_key(source) {
        return;
    }
    let attempt = attempts
        .entry(source.to_string())
        .or_insert(WebLoginAttempt {
            failed_attempts: 0,
            locked_until: 0,
            last_attempt: now,
        });
    attempt.failed_attempts = attempt.failed_attempts.saturating_add(1);
    attempt.last_attempt = now;
    if attempt.failed_attempts >= 5 {
        attempt.failed_attempts = 0;
        attempt.locked_until = now + 5 * 60;
    }
}

pub(crate) fn clear_web_login_failures(source: &str) {
    if let Ok(mut attempts) = web_login_attempts().lock() {
        attempts.remove(source);
    }
}

/// Rule for a paired device: its id and token must match an approved device.
pub(crate) fn paired_device_error(
    app: &tauri::AppHandle,
    path: &str,
    headers: &str,
) -> Option<&'static str> {
    let device_id = query_value(path, "device");
    let token = {
        let header = header_value(headers, "X-BuildBook-Device-Token");
        if header.is_empty() {
            query_value(path, "deviceToken")
        } else {
            header
        }
    };
    if device_id.trim().is_empty() || token.trim().is_empty() {
        return Some("BuildBook paired device credential is required.");
    }
    let expected_hash = sha256_hex(token.trim());
    let now = now_seconds();
    // Held across read-modify-write so a concurrent pairing is not lost.
    let _guard = sync_config_lock().lock().ok();
    let mut config = load_sync_config(app).unwrap_or_default();
    for device in &mut config.paired_devices {
        if device.device_id == device_id
            && !device.revoked
            && secure_eq(&device.token_hash, &expected_hash)
        {
            if now.saturating_sub(device.last_seen_at) > 60 {
                device.last_seen_at = now;
                let _ = save_sync_config(app, &config);
            }
            return None;
        }
    }
    Some("BuildBook paired device is not approved.")
}

/// Who a route is for. Every route names one of these and calls
/// `require_access`; the rules for each live in one place below.
#[derive(Clone, Copy)]
pub(crate) enum Access {
    /// Anyone holding the access code, when one is required. No login.
    AccessCode,
    /// A person using the browser app.
    Browser,
    /// A paired device. Until the first device is paired, the access code.
    SyncDevice,
    /// A paired device, or a person using the browser app.
    DeviceOrBrowser,
}

pub(crate) fn request_names_a_device(path: &str, headers: &str) -> bool {
    !query_value(path, "deviceToken").trim().is_empty()
        || !header_value(headers, "X-BuildBook-Device-Token")
            .trim()
            .is_empty()
}

pub(crate) fn access_error(
    app: &tauri::AppHandle,
    access: Access,
    method: &str,
    path: &str,
    headers: &str,
) -> Option<&'static str> {
    match access {
        Access::AccessCode => access_code_error(path, headers),
        Access::Browser => browser_access_error(method, path, headers),
        Access::SyncDevice => {
            paired_device_error(app, path, headers)?;
            let config = load_sync_config(app).unwrap_or_default();
            if config.paired_devices.iter().any(|device| !device.revoked) {
                return Some("BuildBook paired device is not approved.");
            }
            access_code_error(path, headers)
        }
        // A request that presents device credentials is judged on those alone.
        Access::DeviceOrBrowser if request_names_a_device(path, headers) => {
            paired_device_error(app, path, headers)
        }
        Access::DeviceOrBrowser => browser_access_error(method, path, headers),
    }
}

/// Checks the caller against the route's access class and answers 401 if it
/// fails. Returns whether the route may go on.
pub(crate) fn require_access(
    app: &tauri::AppHandle,
    access: Access,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    match access_error(app, access, method, path, headers) {
        None => true,
        Some(error) => {
            send_response(
                stream,
                "401 Unauthorized",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            );
            false
        }
    }
}

/// Rule for the access code alone.
pub(crate) fn access_code_error(path: &str, headers: &str) -> Option<&'static str> {
    let (expected, require_token) = lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .map(|server| (server.token.clone(), server.require_token))
        })
        .unwrap_or_else(|| (String::new(), true));
    if !require_token {
        return None;
    }
    if expected.is_empty() {
        return Some("BuildBook access code is required.");
    }
    if !request_token_matches(path, headers, &expected) {
        return Some("BuildBook access code is required.");
    }
    None
}

pub(crate) fn blocked_public_fetch_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => {
            let octets = value.octets();
            value.is_private()
                || value.is_loopback()
                || value.is_link_local()
                || value.is_broadcast()
                || value.is_multicast()
                || octets[0] == 0
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        }
        IpAddr::V6(value) => match value.to_ipv4_mapped() {
            Some(mapped) => blocked_public_fetch_ip(IpAddr::V4(mapped)),
            None => {
                value.is_loopback()
                    || value.is_multicast()
                    || value.is_unspecified()
                    || value.is_unique_local()
                    || value.is_unicast_link_local()
            }
        },
    }
}

pub(crate) struct ValidatedPublicWebUrl {
    pub(crate) url: String,
    pub(crate) hostname: Option<String>,
    pub(crate) addresses: Vec<SocketAddr>,
}

pub(crate) fn validate_public_web_url(url: &str) -> Result<ValidatedPublicWebUrl, String> {
    let trimmed = url.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "Paste a public http or https product link.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.cannot_be_a_base() {
        return Err("Paste a public http or https product link.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Product links with embedded credentials are not allowed.".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Paste a public http or https product link.".to_string())?;
    if host.eq_ignore_ascii_case("localhost") {
        return Err("Only public product web links can be read.".to_string());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if blocked_public_fetch_ip(ip) {
            return Err("Only public product web links can be read.".to_string());
        }
        return Ok(ValidatedPublicWebUrl {
            url: trimmed.to_string(),
            hostname: None,
            addresses: Vec::new(),
        });
    }

    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "Paste a public http or https product link.".to_string())?;
    let addresses = (host, port)
        .to_socket_addrs()
        .map_err(|_| "Could not resolve that product link.".to_string())?
        .collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| blocked_public_fetch_ip(address.ip()))
    {
        return Err("Only public product web links can be read.".to_string());
    }
    Ok(ValidatedPublicWebUrl {
        url: trimmed.to_string(),
        hostname: Some(host.to_string()),
        addresses,
    })
}

pub(crate) type StatePathCache = Option<(std::time::SystemTime, u64, Arc<HashSet<String>>)>;

pub(crate) static STATE_PATH_CACHE: OnceLock<Mutex<StatePathCache>> = OnceLock::new();

/// Normalized file paths referenced by the saved state, re-read only when the
/// state file changes.
pub(crate) fn state_referenced_paths(app: &tauri::AppHandle) -> Option<Arc<HashSet<String>>> {
    let state_path = state_file_path(app).ok()?;
    let metadata = std::fs::metadata(&state_path).ok()?;
    let stamp = (metadata.modified().ok()?, metadata.len());
    let mut cache = STATE_PATH_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()?;
    if let Some((modified, length, paths)) = cache.as_ref() {
        if (*modified, *length) == stamp {
            return Some(paths.clone());
        }
    }
    let contents = std::fs::read_to_string(&state_path).ok()?;
    let state = serde_json::from_str::<serde_json::Value>(&contents).ok()?;
    let paths = Arc::new(remote_paths::state_file_paths(&state));
    *cache = Some((stamp.0, stamp.1, paths.clone()));
    Some(paths)
}

/// Storage roots as written and as resolved, for text comparison.
pub(crate) fn root_spellings(roots: Vec<std::path::PathBuf>) -> Vec<std::path::PathBuf> {
    let resolved = roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .collect::<Vec<_>>();
    roots.into_iter().chain(resolved).collect()
}

pub(crate) fn managed_root_spellings(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    root_spellings(storage_roots(app).unwrap_or_default())
}

/// The rule for which files the file API serves. The request path is compared
/// as text first, so a path that is not allowed (including a network location)
/// is never looked up on the filesystem.
pub(crate) fn file_path_allowed(
    path: &str,
    managed_roots: &[std::path::PathBuf],
    referenced: impl FnOnce() -> Option<Arc<HashSet<String>>>,
    remote_paths_file: &std::path::Path,
) -> bool {
    let normalized = remote_paths::normalize_path_text(path);
    if normalized.is_empty() {
        return false;
    }
    if remote_paths::lexically_under(&normalized, &root_spellings(managed_roots.to_vec())) {
        return canonical_under_roots(path, managed_roots).is_some();
    }
    // A linked file outside managed storage is served only when the desktop
    // user of this computer linked it, not when a remote writer named it.
    referenced().is_some_and(|paths| paths.contains(&normalized))
        && !remote_paths::is_remote_in(remote_paths_file, path)
}

pub(crate) fn file_api_path_allowed(app: &tauri::AppHandle, path: &str) -> bool {
    let Ok(remote_paths_file) = remote_paths::remote_paths_file(app) else {
        return false;
    };
    file_path_allowed(
        path,
        &storage_roots(app).unwrap_or_default(),
        || state_referenced_paths(app),
        &remote_paths_file,
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebLoginRequest {
    pub(crate) username: String,
    pub(crate) password: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebAuthStatus {
    pub(crate) login_enabled: bool,
    pub(crate) login_required: bool,
    pub(crate) authenticated: bool,
    pub(crate) username: String,
}

pub(crate) fn find_index_html(root: &std::path::Path, depth: usize) -> Option<std::path::PathBuf> {
    let direct = root.join("index.html");
    if direct.is_file() {
        return Some(root.to_path_buf());
    }
    if depth == 0 {
        return None;
    }
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(found) = find_index_html(&path, depth - 1) {
            return Some(found);
        }
    }
    None
}

pub(crate) fn dist_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let resource_root = app.path().resource_dir().ok();
    let resource_dist = resource_root.as_ref().map(|path| path.join("dist"));
    let current_dist = std::env::current_dir().ok().map(|path| path.join("dist"));
    let parent_dist = std::env::current_dir()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.join("dist")));
    let executable_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()));
    let executable_dist = executable_dir.as_ref().map(|path| path.join("dist"));
    let recursive_resource = resource_root
        .as_ref()
        .and_then(|path| find_index_html(path, 4));
    [
        resource_root,
        resource_dist,
        current_dist,
        parent_dist,
        executable_dir,
        executable_dist,
        recursive_resource,
    ]
    .into_iter()
    .flatten()
    .find(|path| path.join("index.html").is_file())
}

pub(crate) fn current_web_auth() -> WebAuthConfig {
    lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|server| server.web_auth.clone()))
        .unwrap_or_default()
}

pub(crate) fn send_web_auth_status(stream: &mut LanStream, headers: &str) {
    let auth = current_web_auth();
    let status = WebAuthStatus {
        login_enabled: auth.enabled,
        login_required: web_auth_requires_login(&auth, headers),
        authenticated: request_has_web_session(&auth, headers),
        username: if auth.username.trim().is_empty() {
            "admin".to_string()
        } else {
            auth.username.clone()
        },
    };
    let body = serde_json::to_string(&status).unwrap_or_else(|_| "{}".to_string());
    // A browser that proved the access code in a header gets it back as an
    // HttpOnly cookie, so image and download URLs do not need to carry it.
    let token = lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|server| server.token.clone()))
        .unwrap_or_default();
    let mut extra = Vec::new();
    let presented = header_value(headers, "X-BuildBook-Token");
    if !token.is_empty()
        && secure_eq(&presented, &token)
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte))
    {
        let secure = if request_is_https(headers) {
            "; Secure"
        } else {
            ""
        };
        extra.push(format!(
            "Set-Cookie: {ACCESS_COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict{secure}"
        ));
    }
    send_response_with_headers(
        stream,
        "200 OK",
        "application/json; charset=utf-8",
        body.as_bytes(),
        &extra,
    );
}

pub(crate) const PASSWORD_ALGORITHM: &str = "pbkdf2-sha256";
pub(crate) const PASSWORD_ITERATIONS: u32 = 210_000;

/// The same settings with the password stored under the current algorithm.
pub(crate) fn rehashed_web_auth(auth: &WebAuthConfig, password: &str) -> WebAuthConfig {
    let mut upgraded = auth.clone();
    upgraded.password_salt = generated_secret("web-password-salt")[..32].to_string();
    upgraded.password_algorithm = Some(PASSWORD_ALGORITHM.to_string());
    upgraded.password_iterations = Some(PASSWORD_ITERATIONS);
    upgraded.password_hash = password_hash(password, &upgraded);
    upgraded
}

/// A password saved by an old version is stored as one unsalted-strength
/// SHA-256 pass. The first correct login is the only moment the password is
/// known, so it is re-stored then under the current algorithm. Returns the
/// settings now in force (unchanged if the upgrade could not be saved).
pub(crate) fn upgrade_legacy_password(
    app: &tauri::AppHandle,
    auth: WebAuthConfig,
    password: &str,
) -> WebAuthConfig {
    if auth.password_algorithm.as_deref() == Some(PASSWORD_ALGORITHM) {
        return auth;
    }
    let upgraded = rehashed_web_auth(&auth, password);
    let saved = (|| -> Result<(), String> {
        let _guard = state_write_lock()
            .lock()
            .map_err(|_| "Could not lock BuildBook state.".to_string())?;
        let secrets_file = host_secrets::file(app)?;
        let stored = host_secrets::load(&secrets_file);
        // Another change to the password since the server started wins.
        if stored.password_hash != auth.password_hash {
            return Err("Password changed meanwhile.".to_string());
        }
        let contents = read_app_state(app.clone())?.ok_or("No saved state.")?;
        let mut state = serde_json::from_str::<serde_json::Value>(&contents)
            .map_err(|error| error.to_string())?;
        let web_auth = state
            .get_mut("webAuth")
            .and_then(|value| value.as_object_mut())
            .ok_or("No web login settings.")?;
        // The hash and salt live in the host-only file; how they were made is
        // not secret and stays with the settings.
        web_auth.insert("passwordAlgorithm".into(), PASSWORD_ALGORITHM.into());
        web_auth.insert("passwordIterations".into(), PASSWORD_ITERATIONS.into());
        let next = serde_json::to_string_pretty(&state).map_err(|error| error.to_string())?;
        host_secrets::store(
            &secrets_file,
            &host_secrets::HostSecrets {
                password_salt: upgraded.password_salt.clone(),
                password_hash: upgraded.password_hash.clone(),
                ..Default::default()
            },
            true,
        )?;
        if let Err(error) = write_app_state_inner(app, &next) {
            // Keep the stored hash and its recorded algorithm in step.
            let _ = host_secrets::store(&secrets_file, &stored, true);
            return Err(error);
        }
        Ok(())
    })();
    if saved.is_err() {
        return auth;
    }
    if let Ok(mut guard) = lan_mutex().lock() {
        if let Some(server) = guard.as_mut() {
            server.web_auth = upgraded.clone();
        }
    }
    upgraded
}

pub(crate) fn handle_web_login(
    app: &tauri::AppHandle,
    stream: &mut LanStream,
    body: &[u8],
    headers: &str,
    source: &str,
) {
    let auth = current_web_auth();
    if !web_auth_requires_login(&auth, headers) {
        send_response(
            stream,
            "200 OK",
            "application/json; charset=utf-8",
            b"{\"ok\":true}",
        );
        return;
    }
    if auth.password_hash.is_empty()
        || auth.password_salt.is_empty()
        || auth.session_secret.is_empty()
    {
        send_response(
            stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            b"Web login is enabled but no admin password is configured.",
        );
        return;
    }
    if web_login_locked(source) {
        send_response(
            stream,
            "429 Too Many Requests",
            "text/plain; charset=utf-8",
            b"Too many failed login attempts. Try again in a few minutes.",
        );
        return;
    }
    let request = match serde_json::from_slice::<WebLoginRequest>(body) {
        Ok(request) => request,
        Err(error) => {
            let message = format!("Invalid login request: {error}");
            send_response(
                stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                message.as_bytes(),
            );
            return;
        }
    };
    let expected_user = if auth.username.trim().is_empty() {
        "admin"
    } else {
        auth.username.trim()
    };
    let expected_hash = password_hash(&request.password, &auth);
    let user_matches = secure_eq(request.username.trim(), expected_user);
    if !secure_eq(&expected_hash, &auth.password_hash) || !user_matches {
        record_web_login_failure(source);
        send_response(
            stream,
            "401 Unauthorized",
            "text/plain; charset=utf-8",
            b"Invalid BuildBook username or password.",
        );
        return;
    }
    clear_web_login_failures(source);
    let auth = upgrade_legacy_password(app, auth, &request.password);
    let remember_days = auth.remember_days.unwrap_or(30).clamp(1, 365) as u64;
    let max_age = remember_days * 24 * 60 * 60;
    let expires = now_seconds() + max_age;
    let session_id = generated_secret("web-session")[..32].to_string();
    let value = format!(
        "{expires}.{session_id}.{}",
        session_signature(&auth, expires, &session_id)
    );
    let secure = if request_is_https(headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!("Set-Cookie: buildbook_session={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}");
    send_response_with_headers(
        stream,
        "200 OK",
        "application/json; charset=utf-8",
        b"{\"ok\":true}",
        &[cookie],
    );
}

pub(crate) fn handle_web_logout(stream: &mut LanStream, headers: &str) {
    // Only a validly signed cookie is recorded, so the list cannot be filled
    // with made-up ids.
    if let Some((session_id, expires)) = signed_web_session(&current_web_auth(), headers) {
        revoke_session(session_id, expires);
    }
    send_response_with_headers(
        stream,
        "200 OK",
        "application/json; charset=utf-8",
        b"{\"ok\":true}",
        &["Set-Cookie: buildbook_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax".to_string()],
    );
}

pub(crate) fn current_lan_url() -> String {
    lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|server| server.url.clone()))
        .unwrap_or_default()
}

pub(crate) fn request_body_or_bad_request(stream: &mut LanStream) -> Option<Vec<u8>> {
    match request_body(stream) {
        Ok(body) => Some(body),
        Err(error) => {
            send_response(
                stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            );
            None
        }
    }
}

/// Body limits for callers that have not proved access yet.
pub(crate) const UNAUTHENTICATED_BODY_LIMIT_BYTES: usize = 64 * 1024;
pub(crate) const UNAUTHENTICATED_BODY_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(15);

pub(crate) fn handle_lan_info_routes(
    app: &tauri::AppHandle,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if route_matches(path, "/api/discovery") {
        let host_config = load_sync_config(app).unwrap_or_default();
        if host_config.mode != "host" {
            send_response(
                stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                b"BuildBook host mode is not enabled.",
            );
            return true;
        }
        let body = serde_json::to_vec(&host_info(app, current_lan_url()))
            .unwrap_or_else(|_| b"{}".to_vec());
        send_response(stream, "200 OK", "application/json; charset=utf-8", &body);
        return true;
    }

    if route_matches(path, "/api/host-info") {
        if !require_access(app, Access::AccessCode, "", path, headers, stream) {
            return true;
        }
        let body = serde_json::to_vec(&host_info(app, current_lan_url()))
            .unwrap_or_else(|_| b"{}".to_vec());
        send_response(stream, "200 OK", "application/json; charset=utf-8", &body);
        return true;
    }

    if route_matches(path, "/api/auth-status") {
        send_web_auth_status(stream, headers);
        return true;
    }

    false
}

pub(crate) fn handle_web_session_routes(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if route_matches(path, "/api/login") {
        if method == "POST" {
            if !request_has_app_header(headers) {
                send_response(
                    stream,
                    "401 Unauthorized",
                    "text/plain; charset=utf-8",
                    b"BuildBook request header is required.",
                );
                return true;
            }
            stream.limit_body(
                UNAUTHENTICATED_BODY_LIMIT_BYTES,
                UNAUTHENTICATED_BODY_TIMEOUT,
            );
            let Some(body) = request_body_or_bad_request(stream) else {
                return true;
            };
            let source = login_source(stream);
            handle_web_login(app, stream, &body, headers, &source);
            return true;
        }
        return false;
    }

    if route_matches(path, "/api/logout") {
        if method == "POST" {
            if !request_has_app_header(headers) {
                send_response(
                    stream,
                    "401 Unauthorized",
                    "text/plain; charset=utf-8",
                    b"BuildBook request header is required.",
                );
                return true;
            }
            handle_web_logout(stream, headers);
            return true;
        }
    }

    false
}

pub(crate) fn handle_lan_sync_pair_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/sync/pair") {
        return false;
    }
    if method != "POST" {
        send_method_not_allowed(stream);
        return true;
    }
    // Read the body before taking the lock so a slow sender cannot hold it.
    stream.limit_body(
        UNAUTHENTICATED_BODY_LIMIT_BYTES,
        UNAUTHENTICATED_BODY_TIMEOUT,
    );
    let Some(body) = request_body_or_bad_request(stream) else {
        return true;
    };
    let _guard = sync_config_lock().lock().ok();
    let mut host_config = load_sync_config(app).unwrap_or_default();
    if host_config.mode != "host" {
        send_response(
            stream,
            "409 Conflict",
            "text/plain; charset=utf-8",
            b"This BuildBook installation is not configured as the authoritative host.",
        );
        return true;
    }
    let now = now_seconds();
    // Wrong guesses lock out the computer that made them, so one device on the
    // network cannot cancel a pairing someone else is in the middle of. The
    // code itself is withdrawn only after many failures from several sources.
    let pairing_source = format!("pair:{}", login_source(stream));
    if host_config.pairing_locked_until > now || web_login_locked(&pairing_source) {
        send_response(stream, "429 Too Many Requests", "text/plain; charset=utf-8", b"Pairing is temporarily locked after too many failed attempts. Generate a new code or wait 5 minutes.");
        return true;
    }
    let request = match serde_json::from_slice::<PairDeviceRequest>(&body) {
        Ok(request) => request,
        Err(error) => {
            send_response(
                stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                format!("Invalid pairing request: {error}").as_bytes(),
            );
            return true;
        }
    };
    if host_config.pairing_code.trim().is_empty()
        || host_config.pairing_code_expires_at < now_seconds()
        || !secure_eq(request.pairing_code.trim(), &host_config.pairing_code)
    {
        record_web_login_failure(&pairing_source);
        host_config.pairing_failed_attempts = host_config.pairing_failed_attempts.saturating_add(1);
        if host_config.pairing_failed_attempts >= PAIRING_CODE_FAILURE_LIMIT {
            host_config.pairing_locked_until = now_seconds() + 5 * 60;
            host_config.pairing_code.clear();
            host_config.pairing_code_expires_at = 0;
            host_config.pairing_failed_attempts = 0;
        }
        let _ = save_sync_config(app, &host_config);
        send_response(
            stream,
            "401 Unauthorized",
            "text/plain; charset=utf-8",
            b"Pairing code is invalid or expired.",
        );
        return true;
    }
    if request.device_id.trim().is_empty() {
        send_response(
            stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            b"Pairing request is missing a device id.",
        );
        return true;
    }
    clear_web_login_failures(&pairing_source);
    let device_token = generated_secret("device-token");
    let now = now_seconds();
    host_config.pairing_code.clear();
    host_config.pairing_code_expires_at = 0;
    host_config.pairing_failed_attempts = 0;
    host_config.pairing_locked_until = 0;
    host_config
        .paired_devices
        .retain(|device| device.device_id != request.device_id);
    host_config.paired_devices.push(PairedDevice {
        device_id: request.device_id,
        device_name: if request.device_name.trim().is_empty() {
            "BuildBook Computer".to_string()
        } else {
            request.device_name
        },
        token_hash: sha256_hex(&device_token),
        paired_at: now,
        last_seen_at: now,
        revoked: false,
    });
    if let Err(error) = save_sync_config(app, &host_config) {
        send_response(
            stream,
            "500 Internal Server Error",
            "text/plain; charset=utf-8",
            error.as_bytes(),
        );
        return true;
    }
    let response = PairDeviceResponse {
        host: host_info(app, current_lan_url()),
        device_token,
    };
    send_response(
        stream,
        "200 OK",
        "application/json; charset=utf-8",
        serde_json::to_string(&response)
            .unwrap_or_default()
            .as_bytes(),
    );
    true
}

pub(crate) fn send_method_not_allowed(stream: &mut LanStream) {
    send_response(
        stream,
        "405 Method Not Allowed",
        "text/plain; charset=utf-8",
        b"Method not allowed.",
    );
}

pub(crate) fn handle_lan_sync_checkout_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/sync/checkout") {
        return false;
    }
    if !require_access(app, Access::SyncDevice, "", path, headers, stream) {
        return true;
    }
    let host_config = load_sync_config(app).unwrap_or_default();
    if host_config.mode != "host" {
        send_response(
            stream,
            "409 Conflict",
            "text/plain; charset=utf-8",
            b"This BuildBook installation is not configured as the authoritative host.",
        );
        return true;
    }
    if method != "POST" {
        send_method_not_allowed(stream);
        return true;
    }
    let Some(body) = request_body_or_bad_request(stream) else {
        return true;
    };
    match serde_json::from_slice::<FileCheckoutRequest>(&body)
        .map_err(|error| format!("Invalid checkout request: {error}"))
        .and_then(apply_file_checkout)
    {
        Ok(result) => send_response(
            stream,
            "200 OK",
            "application/json; charset=utf-8",
            serde_json::to_string(&result)
                .unwrap_or_default()
                .as_bytes(),
        ),
        Err(error) => send_response(
            stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            error.as_bytes(),
        ),
    }
    true
}

pub(crate) fn ensure_host_sync_route(
    app: &tauri::AppHandle,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !require_access(app, Access::SyncDevice, "", path, headers, stream) {
        return false;
    }
    let host_config = load_sync_config(app).unwrap_or_default();
    if host_config.mode != "host" {
        send_response(
            stream,
            "409 Conflict",
            "text/plain; charset=utf-8",
            b"This BuildBook installation is not configured as the authoritative host.",
        );
        return false;
    }
    true
}

pub(crate) fn handle_lan_sync_revision_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/sync/revision") {
        return false;
    }
    if !ensure_host_sync_route(app, path, headers, stream) {
        return true;
    }
    if method == "GET" {
        match read_app_state(app.clone()) {
            Ok(contents) => {
                let contents = contents.unwrap_or_else(|| "{}".to_string());
                match state_revision(&contents) {
                    Ok(revision) => send_response(
                        stream,
                        "200 OK",
                        "text/plain; charset=utf-8",
                        revision.as_bytes(),
                    ),
                    Err(error) => send_response(
                        stream,
                        "500 Internal Server Error",
                        "text/plain; charset=utf-8",
                        error.as_bytes(),
                    ),
                }
            }
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
    }
    true
}

pub(crate) fn handle_lan_sync_state_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/sync/state") {
        return false;
    }
    if !ensure_host_sync_route(app, path, headers, stream) {
        return true;
    }
    if method == "GET" {
        let contents = match read_app_state(app.clone()) {
            Ok(value) => value.unwrap_or_else(|| "{}".to_string()),
            Err(error) => {
                send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    error.as_bytes(),
                );
                return true;
            }
        };
        let state = match serde_json::from_str::<serde_json::Value>(&contents) {
            Ok(state) => state,
            Err(error) => {
                send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    format!("Host state is invalid: {error}").as_bytes(),
                );
                return true;
            }
        };
        let envelope = SyncStateEnvelope {
            revision: state_revision(&contents).unwrap_or_default(),
            contents: state,
        };
        let body = serde_json::to_vec(&envelope).unwrap_or_default();
        send_response(stream, "200 OK", "application/json; charset=utf-8", &body);
        return true;
    }
    if method == "POST" {
        let Some(body) = request_body_or_bad_request(stream) else {
            return true;
        };
        let request = match serde_json::from_slice::<SyncStateWriteRequest>(&body) {
            Ok(request) => request,
            Err(error) => {
                send_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    format!("Invalid sync request: {error}").as_bytes(),
                );
                return true;
            }
        };
        if request.device_id.trim().is_empty() {
            send_response(
                stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                b"Sync request is missing a device id.",
            );
            return true;
        }
        let _guard = match state_write_lock().lock() {
            Ok(guard) => guard,
            Err(_) => {
                send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    b"Could not lock BuildBook state.",
                );
                return true;
            }
        };
        let current_contents = match read_app_state(app.clone()) {
            Ok(value) => value.unwrap_or_else(|| "{}".to_string()),
            Err(error) => {
                send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    error.as_bytes(),
                );
                return true;
            }
        };
        let current_revision = state_revision(&current_contents).unwrap_or_default();
        if request.force != Some(true) && request.base_revision != current_revision {
            let current_state = serde_json::from_str::<serde_json::Value>(&current_contents)
                .unwrap_or_else(|_| serde_json::json!({}));
            let envelope = SyncStateEnvelope {
                revision: current_revision,
                contents: current_state,
            };
            let response = serde_json::to_vec(&envelope).unwrap_or_default();
            send_response(
                stream,
                "409 Conflict",
                "application/json; charset=utf-8",
                &response,
            );
            return true;
        }
        // A paired computer syncs the workspace, not the host's own login and
        // LAN settings.
        let mut next_state = request.contents;
        host_secrets::keep_host_settings(
            &serde_json::from_str(&current_contents).unwrap_or(serde_json::Value::Null),
            &mut next_state,
        );
        let next_contents = match serde_json::to_string_pretty(&next_state) {
            Ok(contents) => contents,
            Err(error) => {
                send_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    format!("Could not encode sync state: {error}").as_bytes(),
                );
                return true;
            }
        };
        remote_paths::record_network_write(
            app,
            &current_contents,
            &next_contents,
            &managed_root_spellings(app),
        );
        if let Err(error) = write_app_state_inner(app, &next_contents) {
            send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            );
            return true;
        }
        let envelope = SyncStateEnvelope {
            revision: state_revision(&next_contents).unwrap_or_default(),
            contents: next_state,
        };
        let response = serde_json::to_vec(&envelope).unwrap_or_default();
        send_response(
            stream,
            "200 OK",
            "application/json; charset=utf-8",
            &response,
        );
    }
    true
}

pub(crate) fn handle_lan_state_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/state") {
        return false;
    }
    if !require_access(app, Access::Browser, method, path, headers, stream) {
        return true;
    }
    if method == "GET" {
        match read_app_state(app.clone()).map(|value| value.unwrap_or_else(|| "{}".to_string())) {
            Ok(contents) => send_response_with_headers(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                contents.as_bytes(),
                &[format!(
                    "X-BuildBook-Revision: {}",
                    state_revision(&contents).unwrap_or_default()
                )],
            ),
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    if method == "POST" {
        let Some(body) = request_body_or_bad_request(stream) else {
            return true;
        };
        let contents = match String::from_utf8(body) {
            Ok(contents) => contents,
            Err(error) => {
                let message = format!("App state request was not valid UTF-8: {error}");
                send_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    message.as_bytes(),
                );
                return true;
            }
        };
        let base_revision = header_value(headers, "X-BuildBook-Base-Revision");
        let result = (|| -> Result<Result<String, String>, String> {
            let _guard = state_write_lock()
                .lock()
                .map_err(|_| "Could not lock BuildBook state.".to_string())?;
            StateFiles::for_app(app)?.save_from_network(
                contents,
                &base_revision,
                &managed_root_spellings(app),
            )
        })();
        match result {
            Ok(Ok(revision)) => send_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::json!({ "ok": true, "revision": revision })
                    .to_string()
                    .as_bytes(),
            ),
            Ok(Err(conflict)) => send_response(
                stream,
                "409 Conflict",
                "text/plain; charset=utf-8",
                conflict.as_bytes(),
            ),
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    false
}

pub(crate) fn handle_lan_file_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/files") {
        return false;
    }
    if !require_access(app, Access::DeviceOrBrowser, method, path, headers, stream) {
        return true;
    }
    if method == "GET" {
        let file_path = query_value(path, "path");
        if !file_api_path_allowed(app, &file_path) {
            send_response(
                stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                b"File access is not allowed for this path.",
            );
            return true;
        }
        match read_file_bytes(app.clone(), file_path.clone()) {
            Ok(bytes) => send_response(stream, "200 OK", content_type(&file_path), &bytes),
            Err(error) => send_response(
                stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    if method == "POST" {
        let Some(body) = request_body_or_bad_request(stream) else {
            return true;
        };
        let name = query_value(path, "name");
        let library = query_value(path, "library");
        match save_uploaded_file(app.clone(), name, library, body) {
            Ok(stored) => send_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&stored)
                    .unwrap_or_default()
                    .as_bytes(),
            ),
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    if method == "PUT" {
        let Some(body) = request_body_or_bad_request(stream) else {
            return true;
        };
        let file_path = query_value(path, "path");
        if !file_api_path_allowed(app, &file_path) {
            send_response(
                stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                b"File access is not allowed for this path.",
            );
            return true;
        }
        match overwrite_file_bytes(app.clone(), file_path, body) {
            Ok(stored) => send_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&stored)
                    .unwrap_or_default()
                    .as_bytes(),
            ),
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    if method == "DELETE" {
        let Some(body) = request_body_or_bad_request(stream) else {
            return true;
        };
        let paths = match serde_json::from_slice::<Vec<String>>(&body) {
            Ok(paths) => paths,
            Err(error) => {
                send_response(
                    stream,
                    "400 Bad Request",
                    "text/plain; charset=utf-8",
                    format!("Invalid file delete request: {error}").as_bytes(),
                );
                return true;
            }
        };
        match delete_managed_files(app.clone(), paths) {
            Ok(result) => send_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&result)
                    .unwrap_or_default()
                    .as_bytes(),
            ),
            Err(error) => send_response(
                stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    false
}

pub(crate) fn handle_lan_download_url_route(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if !route_matches(path, "/api/download-url") {
        return false;
    }
    if !require_access(app, Access::DeviceOrBrowser, method, path, headers, stream) {
        return true;
    }
    if method == "POST" {
        match download_url_to_file(
            app.clone(),
            query_value(path, "url"),
            query_value(path, "library"),
            query_value(path, "name"),
        ) {
            Ok(stored) => send_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&stored)
                    .unwrap_or_default()
                    .as_bytes(),
            ),
            Err(error) => send_response(
                stream,
                "502 Bad Gateway",
                "text/plain; charset=utf-8",
                error.as_bytes(),
            ),
        }
        return true;
    }
    false
}

pub(crate) fn handle_lan_storage_routes(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) -> bool {
    if route_matches(path, "/api/storage-scan") {
        if !require_access(app, Access::Browser, method, path, headers, stream) {
            return true;
        }
        if method == "POST" {
            let Some(body) = request_body_or_bad_request(stream) else {
                return true;
            };
            match serde_json::from_slice::<StorageScanRequest>(&body)
                .map_err(|error| format!("Invalid storage scan request: {error}"))
                .and_then(|request| {
                    scan_storage_inner(
                        app.clone(),
                        request.referenced_paths,
                        request.delete_paths.unwrap_or_default(),
                    )
                }) {
                Ok(scan) => send_response(
                    stream,
                    "200 OK",
                    "application/json; charset=utf-8",
                    serde_json::to_string(&scan).unwrap_or_default().as_bytes(),
                ),
                Err(error) => send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    error.as_bytes(),
                ),
            }
            return true;
        }
    }

    if route_matches(path, "/api/reset-storage") {
        if !require_access(app, Access::Browser, method, path, headers, stream) {
            return true;
        }
        if method == "POST" {
            match reset_managed_storage(app.clone()) {
                Ok(result) => send_response(
                    stream,
                    "200 OK",
                    "application/json; charset=utf-8",
                    serde_json::to_string(&result)
                        .unwrap_or_default()
                        .as_bytes(),
                ),
                Err(error) => send_response(
                    stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    error.as_bytes(),
                ),
            }
            return true;
        }
    }

    false
}

pub(crate) fn serve_lan_static_request(app: &tauri::AppHandle, path: &str, stream: &mut LanStream) {
    let browser_enabled = lan_mutex()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|server| server.browser_enabled))
        .unwrap_or(false);
    if !browser_enabled {
        send_response(
            stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            b"BuildBook browser access is disabled on this host.",
        );
        return;
    }

    let Some(dist) = dist_dir(app) else {
        send_response(
            stream,
            "503 Service Unavailable",
            "text/plain; charset=utf-8",
            b"BuildBook web files are not available. Run a production build first.",
        );
        return;
    };
    let relative = path
        .split('?')
        .next()
        .unwrap_or("/")
        .trim_start_matches('/');
    let safe_relative = if relative.is_empty() {
        "index.html"
    } else {
        relative
    };
    let target = dist.join(safe_library_path(safe_relative));
    let file_path = if target.is_file() {
        target
    } else {
        dist.join("index.html")
    };
    match std::fs::read(&file_path) {
        Ok(bytes) => send_response_with_headers(
            stream,
            "200 OK",
            content_type(file_path.to_string_lossy().as_ref()),
            &bytes,
            &[
                if file_path
                    .extension()
                    .is_some_and(|extension| extension != "html")
                {
                    "Cache-Control: public, max-age=31536000, immutable".to_string()
                } else {
                    "Cache-Control: no-cache".to_string()
                },
            ],
        ),
        Err(_) => send_response(
            stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"Not found",
        ),
    }
}

pub(crate) fn serve_lan_request(
    app: &tauri::AppHandle,
    method: &str,
    path: &str,
    headers: &str,
    stream: &mut LanStream,
) {
    set_request_peer(stream.peer_ip());

    if !host_is_allowed(&current_web_auth(), headers) {
        send_response(
            stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            b"BuildBook host is not allowed.",
        );
        return;
    }

    if handle_lan_info_routes(app, path, headers, stream) {
        return;
    }

    if handle_lan_sync_pair_route(app, method, path, stream) {
        return;
    }

    if handle_lan_sync_checkout_route(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_sync_revision_route(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_sync_state_route(app, method, path, headers, stream) {
        return;
    }

    if handle_web_session_routes(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_state_route(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_file_route(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_download_url_route(app, method, path, headers, stream) {
        return;
    }

    if handle_lan_storage_routes(app, method, path, headers, stream) {
        return;
    }

    serve_lan_static_request(app, path, stream);
}

/// Wrong pairing codes, from any mix of sources, before the code is withdrawn.
pub(crate) const PAIRING_CODE_FAILURE_LIMIT: u32 = 30;
pub(crate) const STATE_CHANGED_MESSAGE: &str = "BuildBook data was changed somewhere else since this page loaded it. Reload to get the latest data, then make the change again.";

#[tauri::command]
pub(crate) fn start_lan_server(
    app: tauri::AppHandle,
    port: u16,
    token: String,
    require_token: bool,
    web_auth: Option<WebAuthConfig>,
    browser_enabled: bool,
) -> Result<LanServerInfo, String> {
    if require_token && token.trim().is_empty() {
        return Err("LAN access code is missing.".to_string());
    }
    load_revoked_sessions(&app);
    // Nothing is served until the saved document is free of login secrets.
    state::migrate_host_secrets(&app)?;
    let web_auth = web_auth.unwrap_or_default();
    if web_auth.enabled
        && (web_auth.password_hash.is_empty()
            || web_auth.password_salt.is_empty()
            || web_auth.session_secret.is_empty())
    {
        return Err("Web login is enabled but no admin password is configured.".to_string());
    }
    let mut guard = lan_mutex()
        .lock()
        .map_err(|_| "Could not lock LAN server state.".to_string())?;
    if let Some(server) = guard.as_mut() {
        if server.port == port {
            // Access settings are read from here on every request, so a change
            // applies to the running server without dropping its connections.
            server.token = token;
            server.require_token = require_token;
            server.web_auth = web_auth;
            server.browser_enabled = browser_enabled;
            return Ok(LanServerInfo {
                running: true,
                url: server.url.clone(),
                port: server.port,
            });
        }
        drop(guard);
        let _ = stop_lan_server();
        guard = lan_mutex()
            .lock()
            .map_err(|_| "Could not lock LAN server state.".to_string())?;
    }
    if let Some(server) = guard.as_ref() {
        return Ok(LanServerInfo {
            running: true,
            url: server.url.clone(),
            port: server.port,
        });
    }

    let listener = TcpListener::bind(("0.0.0.0", port))
        .map_err(|error| format!("Could not start LAN server: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("Could not configure LAN server: {error}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let discovery_stop = stop.clone();
    let discovery_app = app.clone();
    let url = format!("http://{}:{}/", local_lan_ip(), port);
    let discovery_url = url.clone();
    let server_app = app.clone();
    let handler: lan::LanHandler = Arc::new(move |method, path, headers, stream| {
        serve_lan_request(&server_app, method, path, headers, stream)
    });
    let thread = std::thread::spawn(move || {
        lan::run_server(listener, stop_thread, lan::ServerLimits::default(), handler)
    });

    let discovery_thread = UdpSocket::bind(("0.0.0.0", port)).ok().map(|socket| {
        let _ = socket.set_read_timeout(Some(std::time::Duration::from_millis(250)));
        std::thread::spawn(move || {
            while !discovery_stop.load(Ordering::Relaxed) {
                let mut buffer = [0u8; 256];
                match socket.recv_from(&mut buffer) {
                    Ok((count, source)) if &buffer[..count] == DISCOVERY_REQUEST => {
                        if let Ok(bytes) =
                            serde_json::to_vec(&host_info(&discovery_app, discovery_url.clone()))
                        {
                            let _ = socket.send_to(&bytes, source);
                        }
                    }
                    Ok(_) => {}
                    Err(error)
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Err(_) => break,
                }
            }
        })
    });

    *guard = Some(LanServerHandle {
        port,
        url: url.clone(),
        token,
        require_token,
        web_auth,
        browser_enabled,
        stop,
        thread: Some(thread),
        discovery_thread,
    });
    Ok(LanServerInfo {
        running: true,
        url,
        port,
    })
}

#[tauri::command]
pub(crate) fn stop_lan_server() -> Result<LanServerInfo, String> {
    let mut guard = lan_mutex()
        .lock()
        .map_err(|_| "Could not lock LAN server state.".to_string())?;
    if let Some(mut server) = guard.take() {
        server.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = server.thread.take() {
            let _ = thread.join();
        }
        if let Some(thread) = server.discovery_thread.take() {
            let _ = thread.join();
        }
    }
    Ok(LanServerInfo {
        running: false,
        url: String::new(),
        port: 0,
    })
}

#[tauri::command]
pub(crate) fn lan_server_status() -> Result<LanServerInfo, String> {
    let guard = lan_mutex()
        .lock()
        .map_err(|_| "Could not lock LAN server state.".to_string())?;
    if let Some(server) = guard.as_ref() {
        return Ok(LanServerInfo {
            running: true,
            url: server.url.clone(),
            port: server.port,
        });
    }
    Ok(LanServerInfo {
        running: false,
        url: String::new(),
        port: 0,
    })
}

#[cfg(test)]
mod lan_server_tests {
    use super::*;

    #[test]
    fn web_login_locks_after_five_failures_and_clears() {
        let source = "test-login-source";
        clear_web_login_failures(source);
        for _ in 0..4 {
            record_web_login_failure(source);
            assert!(!web_login_locked(source));
        }
        record_web_login_failure(source);
        assert!(web_login_locked(source));
        clear_web_login_failures(source);
        assert!(!web_login_locked(source));
    }

    #[test]
    fn public_web_url_validation_blocks_private_addresses() {
        assert!(validate_public_web_url("http://127.0.0.1/file.png").is_err());
        assert!(validate_public_web_url("http://[::1]/file.png").is_err());
        assert!(validate_public_web_url("file:///tmp/file.png").is_err());
        assert!(validate_public_web_url("http://[::ffff:127.0.0.1]/file.png").is_err());
        assert!(validate_public_web_url("http://100.64.0.1/file.png").is_err());
        assert!(validate_public_web_url("http://0.1.2.3/file.png").is_err());
    }

    fn auth(scope: &str) -> WebAuthConfig {
        WebAuthConfig {
            enabled: true,
            scope: scope.to_string(),
            password_hash: "hash".to_string(),
            password_salt: "salt".to_string(),
            session_secret: "secret".to_string(),
            ..WebAuthConfig::default()
        }
    }

    fn with_peer(peer: &str, check: impl FnOnce()) {
        REQUEST_PEER.with(|cell| cell.set(Some(peer.parse().unwrap())));
        check();
        REQUEST_PEER.with(|cell| cell.set(None));
    }

    #[test]
    fn login_is_required_when_a_remote_peer_claims_a_local_host() {
        let headers = "GET / HTTP/1.1\r\nHost: 192.168.1.20:8787";
        with_peer("203.0.113.9", || {
            assert!(web_auth_requires_login(&auth("remote"), headers));
        });
        with_peer("192.168.1.50", || {
            assert!(!web_auth_requires_login(&auth("remote"), headers));
            assert!(web_auth_requires_login(&auth("all"), headers));
        });
    }

    #[test]
    fn login_is_required_for_requests_forwarded_by_a_local_proxy() {
        let headers = "GET / HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nX-Forwarded-For: 203.0.113.9";
        with_peer("127.0.0.1", || {
            assert!(web_auth_requires_login(&auth("remote"), headers));
        });
    }

    #[test]
    fn session_cookie_must_carry_a_valid_signature() {
        let config = auth("all");
        let expires = now_seconds() + 60;
        let good = format!(
            "GET / HTTP/1.1\r\nCookie: buildbook_session={expires}.id-a.{}",
            session_signature(&config, expires, "id-a")
        );
        let forged = format!("GET / HTTP/1.1\r\nCookie: buildbook_session={expires}.id-a.deadbeef");
        // A signature made for one session id does not validate another.
        let swapped = format!(
            "GET / HTTP/1.1\r\nCookie: buildbook_session={expires}.id-b.{}",
            session_signature(&config, expires, "id-a")
        );
        assert!(!request_has_web_session(&config, &swapped));
        assert!(request_has_web_session(&config, &good));
        assert!(!request_has_web_session(&config, &forged));
    }

    /// Installs a running-server configuration for one test. Tests that use
    /// it share the global server slot, so they run one at a time.
    fn with_server(require_token: bool, web_auth: WebAuthConfig, peer: &str, check: impl FnOnce()) {
        static SERIAL: Mutex<()> = Mutex::new(());
        let _serial = SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *lan_mutex().lock().unwrap() = Some(LanServerHandle {
            port: 8787,
            url: "http://192.168.1.20:8787/".to_string(),
            token: "correct-token".to_string(),
            require_token,
            web_auth,
            browser_enabled: true,
            stop: Arc::new(AtomicBool::new(false)),
            thread: None,
            discovery_thread: None,
        });
        with_peer(peer, check);
        *lan_mutex().lock().unwrap() = None;
    }

    fn request(lines: &[&str]) -> String {
        let mut headers = vec!["GET / HTTP/1.1", "Host: 192.168.1.20:8787"];
        headers.extend_from_slice(lines);
        headers.join("\r\n")
    }

    #[test]
    fn access_code_is_accepted_from_header_cookie_or_link_only_when_correct() {
        with_server(true, WebAuthConfig::default(), "192.168.1.50", || {
            let none = request(&[]);
            assert!(browser_access_error("GET", "/api/state", &none).is_some());
            assert!(access_code_error("/api/host-info", &none).is_some());

            let header = request(&["X-BuildBook-Token: correct-token"]);
            assert!(browser_access_error("GET", "/api/state", &header).is_none());
            assert!(access_code_error("/api/host-info", &header).is_none());

            let cookie = request(&["Cookie: other=1; buildbook_access=correct-token"]);
            assert!(browser_access_error("GET", "/api/files?path=x", &cookie).is_none());

            assert!(
                browser_access_error("GET", "/api/state?access=correct-token", &none).is_none()
            );

            let wrong = request(&["X-BuildBook-Token: correct-toke"]);
            assert!(browser_access_error("GET", "/api/state", &wrong).is_some());
            assert!(browser_access_error("GET", "/api/state?access=", &none).is_some());
        });
    }

    #[test]
    fn changes_need_the_app_header_even_when_access_is_open() {
        with_server(false, WebAuthConfig::default(), "192.168.1.50", || {
            // What another website could make the browser send on its own.
            let cross_site = request(&["Content-Type: text/plain"]);
            assert!(browser_access_error("GET", "/api/state", &cross_site).is_none());
            for method in ["POST", "PUT", "DELETE"] {
                assert!(browser_access_error(method, "/api/state", &cross_site).is_some());
            }
            let from_app = request(&["X-BuildBook-Request: 1"]);
            assert!(browser_access_error("POST", "/api/state", &from_app).is_none());
        });
    }

    #[test]
    fn access_cookie_alone_cannot_make_changes() {
        with_server(true, WebAuthConfig::default(), "192.168.1.50", || {
            let cookie_only = request(&["Cookie: buildbook_access=correct-token"]);
            assert!(browser_access_error("POST", "/api/state", &cookie_only).is_some());
            let with_header = request(&[
                "Cookie: buildbook_access=correct-token",
                "X-BuildBook-Request: 1",
            ]);
            assert!(browser_access_error("POST", "/api/state", &with_header).is_none());
        });
    }

    #[test]
    fn web_login_is_enforced_on_top_of_the_access_code() {
        let config = auth("all");
        let expires = now_seconds() + 60;
        let session = format!(
            "Cookie: buildbook_session={expires}.id-login.{}",
            session_signature(&config, expires, "id-login")
        );
        let expired = format!(
            "Cookie: buildbook_session=1.id-old.{}",
            session_signature(&config, 1, "id-old")
        );
        with_server(true, config, "192.168.1.50", || {
            let token_only = request(&["X-BuildBook-Token: correct-token"]);
            assert_eq!(
                browser_access_error("GET", "/api/state", &token_only),
                Some("BuildBook login is required.")
            );
            let logged_in = request(&["X-BuildBook-Token: correct-token", &session]);
            assert!(browser_access_error("GET", "/api/state", &logged_in).is_none());
            let stale = request(&["X-BuildBook-Token: correct-token", &expired]);
            assert!(browser_access_error("GET", "/api/state", &stale).is_some());
            // A session does not replace the access code.
            let session_only = request(&[&session]);
            assert!(browser_access_error("GET", "/api/state", &session_only).is_some());
        });
    }

    #[test]
    fn remote_visitors_must_log_in_whatever_host_they_claim() {
        with_server(false, auth("remote"), "203.0.113.9", || {
            let spoofed = request(&[]);
            assert_eq!(
                browser_access_error("GET", "/api/state", &spoofed),
                Some("BuildBook login is required.")
            );
        });
        with_server(false, auth("remote"), "192.168.1.50", || {
            assert!(browser_access_error("GET", "/api/state", &request(&[])).is_none());
        });
    }

    #[test]
    fn allowed_hosts_limit_remote_visitors_only() {
        let mut config = auth("remote");
        config.allowed_hosts = Some("buildbook.example.com, *.trusted.test".to_string());
        let named = |host: &str| format!("GET / HTTP/1.1\r\nHost: {host}");
        with_server(false, config.clone(), "203.0.113.9", || {
            assert!(host_is_allowed(&config, &named("buildbook.example.com")));
            assert!(host_is_allowed(&config, &named("app.trusted.test:443")));
            assert!(!host_is_allowed(&config, &named("evil.example.net")));
            assert!(!host_is_allowed(&config, &named("192.168.1.20:8787")));
        });
        with_server(false, config.clone(), "192.168.1.50", || {
            assert!(host_is_allowed(&config, &named("192.168.1.20:8787")));
        });
    }

    #[test]
    fn forwarded_scheme_is_believed_only_from_a_local_proxy() {
        let headers = request(&["X-Forwarded-Proto: https"]);
        with_peer("127.0.0.1", || assert!(request_is_https(&headers)));
        with_peer("203.0.113.9", || assert!(!request_is_https(&headers)));
    }

    #[test]
    fn logging_out_ends_that_session_only() {
        let config = auth("all");
        let expires = now_seconds() + 60;
        let cookie = |id: &str| {
            format!(
                "GET / HTTP/1.1\r\nCookie: buildbook_session={expires}.{id}.{}",
                session_signature(&config, expires, id)
            )
        };
        assert!(request_has_web_session(&config, &cookie("id-phone")));
        let (session_id, session_expires) =
            signed_web_session(&config, &cookie("id-phone")).unwrap();
        revoke_session(session_id, session_expires);
        assert!(!request_has_web_session(&config, &cookie("id-phone")));
        assert!(request_has_web_session(&config, &cookie("id-laptop")));
    }

    #[test]
    fn old_password_hash_is_restored_under_the_current_algorithm() {
        let mut legacy = auth("all");
        legacy.password_algorithm = Some("sha256".to_string());
        legacy.password_hash = password_hash("hunter2", &legacy);
        let upgraded = rehashed_web_auth(&legacy, "hunter2");
        assert_eq!(
            upgraded.password_algorithm.as_deref(),
            Some(PASSWORD_ALGORITHM)
        );
        assert_ne!(upgraded.password_hash, legacy.password_hash);
        assert_ne!(upgraded.password_salt, legacy.password_salt);
        // The same password still logs in, and a wrong one still does not.
        assert_eq!(password_hash("hunter2", &upgraded), upgraded.password_hash);
        assert_ne!(password_hash("hunter3", &upgraded), upgraded.password_hash);
    }

    #[test]
    fn wrong_pairing_codes_lock_out_only_the_source_that_sent_them() {
        let (noisy, quiet) = ("pair:test-noisy", "pair:test-quiet");
        clear_web_login_failures(noisy);
        clear_web_login_failures(quiet);
        for _ in 0..5 {
            record_web_login_failure(noisy);
        }
        assert!(web_login_locked(noisy));
        assert!(!web_login_locked(quiet));
        clear_web_login_failures(noisy);
    }

    #[test]
    fn routes_match_whole_segments_only() {
        assert!(route_matches("/api/files?path=x", "/api/files"));
        assert!(route_matches("/api/files", "/api/files"));
        assert!(!route_matches("/api/files-meta", "/api/files"));
    }

    #[test]
    fn secure_eq_compares_exactly() {
        assert!(secure_eq("abc", "abc"));
        assert!(!secure_eq("abc", "abd"));
        assert!(!secure_eq("abc", "abcd"));
        assert!(!secure_eq("", "a"));
    }

    #[test]
    fn file_api_serves_managed_and_host_linked_files_only() {
        let dir = std::env::temp_dir().join(format!("buildbook-file-api-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let managed = dir.join("storage");
        let elsewhere = dir.join("elsewhere");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let inside = managed.join("photo.png");
        let linked = elsewhere.join("linked.pdf");
        let unlisted = elsewhere.join("private.txt");
        let from_browser = elsewhere.join("from-browser.txt");
        for file in [&inside, &linked, &unlisted, &from_browser] {
            std::fs::write(file, b"x").unwrap();
        }
        let text = |path: &std::path::Path| path.to_string_lossy().to_string();
        let remote_file = dir.join("buildbook-remote-paths.json");
        let document = |paths: &[&std::path::Path]| {
            serde_json::json!({
                "projects": [{ "files": paths.iter().map(|path| serde_json::json!({ "path": text(path) })).collect::<Vec<_>>() }]
            })
            .to_string()
        };
        // The browser added one path; the host's own window linked the other.
        remote_paths::record_network_write_in(
            &remote_file,
            &document(&[&linked]),
            &document(&[&linked, &from_browser]),
            std::slice::from_ref(&managed),
        );
        let referenced = Arc::new(
            [&linked, &from_browser]
                .iter()
                .map(|path| remote_paths::normalize_path_text(&text(path)))
                .collect::<HashSet<_>>(),
        );
        let roots = [managed.clone()];
        let allowed =
            |path: &str| file_path_allowed(path, &roots, || Some(referenced.clone()), &remote_file);

        assert!(allowed(&text(&inside)));
        assert!(allowed(&text(&linked)));
        // In the workspace, but only because a browser put it there.
        assert!(!allowed(&text(&from_browser)));
        // On disk, but nothing in the workspace refers to it.
        assert!(!allowed(&text(&unlisted)));
        // Climbing out of managed storage does not count as inside it.
        let climbing = format!("{}\\..\\elsewhere\\private.txt", text(&managed));
        assert!(!allowed(&climbing));
        // Missing files, network locations and empty paths.
        assert!(!allowed(&text(&managed.join("missing.png"))));
        assert!(!allowed("\\\\server\\share\\file.txt"));
        assert!(!allowed(""));
        // Without a readable workspace nothing outside storage is served.
        assert!(!file_path_allowed(
            &text(&linked),
            &roots,
            || None,
            &remote_file
        ));
    }

    #[test]
    fn lan_address_prefers_the_home_network_over_a_vpn() {
        let ip = |text: &str| text.parse::<std::net::Ipv4Addr>().unwrap();
        // No VPN: the routed adapter is the LAN.
        assert_eq!(
            choose_lan_ip(Some(ip("192.168.1.70")), &[ip("192.168.1.70")]),
            ip("192.168.1.70")
        );
        // VPN or mesh network holds the default route.
        assert_eq!(
            choose_lan_ip(
                Some(ip("100.110.51.17")),
                &[ip("100.110.51.17"), ip("192.168.1.70")]
            ),
            ip("192.168.1.70")
        );
        assert_eq!(
            choose_lan_ip(Some(ip("10.8.0.2")), &[ip("10.8.0.2"), ip("192.168.1.70")]),
            ip("192.168.1.70")
        );
        // A virtual adapter does not displace a real 10.x network.
        assert_eq!(
            choose_lan_ip(Some(ip("10.0.0.5")), &[ip("172.20.48.1"), ip("10.0.0.5")]),
            ip("10.0.0.5")
        );
        // Equal rank keeps the routed one; nothing found falls back to it.
        assert_eq!(
            choose_lan_ip(Some(ip("192.168.1.70")), &[ip("192.168.56.1")]),
            ip("192.168.1.70")
        );
        assert_eq!(
            choose_lan_ip(Some(ip("192.168.1.70")), &[]),
            ip("192.168.1.70")
        );
        assert_eq!(
            choose_lan_ip(None, &[ip("169.254.3.4")]),
            std::net::Ipv4Addr::LOCALHOST
        );
    }
}
