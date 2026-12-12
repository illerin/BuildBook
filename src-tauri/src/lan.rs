use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

const LAN_REQUEST_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;

fn decode_url_value(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Ok(hex) = u8::from_str_radix(&value[index + 1..index + 3], 16) {
                output.push(hex);
                index += 3;
                continue;
            }
        }
        output.push(if bytes[index] == b'+' {
            b' '
        } else {
            bytes[index]
        });
        index += 1;
    }
    String::from_utf8_lossy(&output).to_string()
}

pub(crate) fn query_value(path: &str, key: &str) -> String {
    path.split_once('?')
        .map(|(_, query)| query)
        .unwrap_or("")
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(name, _)| *name == key)
        .map(|(_, value)| decode_url_value(value))
        .unwrap_or_default()
}

pub(crate) fn header_value(headers: &str, key: &str) -> String {
    let prefix = format!("{}:", key.to_lowercase());
    headers
        .lines()
        .find_map(|line| {
            let lower = line.to_lowercase();
            if lower.starts_with(&prefix) {
                line.split_once(':')
                    .map(|(_, value)| value.trim().to_string())
            } else {
                None
            }
        })
        .unwrap_or_default()
}

pub(crate) fn cookie_value(headers: &str, key: &str) -> String {
    header_value(headers, "cookie")
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value.trim().to_string())
        .unwrap_or_default()
}

pub(crate) fn content_type(path: &str) -> &'static str {
    if path.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if path.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if path.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".ico") {
        "image/x-icon"
    } else if path.ends_with(".pdf") {
        "application/pdf"
    } else {
        "application/octet-stream"
    }
}

/// A response produced by a route handler.
pub(crate) struct LanResponse {
    status: String,
    content_type: String,
    body: Vec<u8>,
    headers: Vec<String>,
}

/// One request as a route handler sees it: where it came from, its body (read
/// only if the handler asks, so access can be checked first), and the slot the
/// handler puts its response in.
pub(crate) struct LanStream {
    peer: SocketAddr,
    body: Option<Incoming>,
    runtime: tokio::runtime::Handle,
    body_limit: usize,
    body_timeout: Duration,
    response: Option<LanResponse>,
}

impl LanStream {
    pub(crate) fn peer_ip(&self) -> IpAddr {
        self.peer.ip()
    }

    /// Tightens how large a body this request may send and how long it may
    /// take. Use before reading a body from a caller that has not proved
    /// access yet (login, pairing).
    pub(crate) fn limit_body(&mut self, max_bytes: usize, timeout: Duration) {
        self.body_limit = max_bytes;
        self.body_timeout = timeout;
    }
}

pub(crate) fn send_response(stream: &mut LanStream, status: &str, content_type: &str, body: &[u8]) {
    send_response_with_headers(stream, status, content_type, body, &[]);
}

pub(crate) fn send_response_with_headers(
    stream: &mut LanStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    headers: &[String],
) {
    stream.response = Some(LanResponse {
        status: status.to_string(),
        content_type: content_type.to_string(),
        body: body.to_vec(),
        headers: headers.to_vec(),
    });
}

/// Reads the request body, within the request's size and time limits.
pub(crate) fn request_body(stream: &mut LanStream) -> Result<Vec<u8>, String> {
    let Some(body) = stream.body.take() else {
        return Ok(Vec::new());
    };
    let (limit, timeout) = (stream.body_limit, stream.body_timeout);
    stream.runtime.block_on(async move {
        match tokio::time::timeout(timeout, Limited::new(body, limit).collect()).await {
            Err(_) => Err("Request body took too long to arrive.".to_string()),
            Ok(Err(error)) if error.downcast_ref::<LengthLimitError>().is_some() => {
                Err("Request body is too large.".to_string())
            }
            Ok(Err(error)) => Err(format!("Could not read request body: {error}")),
            Ok(Ok(collected)) => Ok(collected.to_bytes().to_vec()),
        }
    })
}

const SECURITY_HEADERS: &[(&str, &str)] = &[
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' data: blob:; frame-src 'self' blob: data:; connect-src 'self' http: https:"),
    ("Permissions-Policy", "camera=(), microphone=(), geolocation=()"),
];

fn plain_response(status: &str, message: &str) -> LanResponse {
    LanResponse {
        status: status.to_string(),
        content_type: "text/plain; charset=utf-8".to_string(),
        body: message.as_bytes().to_vec(),
        headers: Vec::new(),
    }
}

fn into_http_response(response: LanResponse) -> Response<Full<Bytes>> {
    let status = response
        .status
        .split_whitespace()
        .next()
        .and_then(|code| code.parse::<u16>().ok())
        .and_then(|code| StatusCode::from_u16(code).ok())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut http_response = Response::new(Full::new(Bytes::from(response.body)));
    *http_response.status_mut() = status;
    let headers = http_response.headers_mut();
    let mut add = |name: &str, value: &str| {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.trim().as_bytes()),
            HeaderValue::from_str(value.trim()),
        ) {
            headers.append(name, value);
        }
    };
    add("Content-Type", &response.content_type);
    for (name, value) in SECURITY_HEADERS {
        add(name, value);
    }
    for header in &response.headers {
        if let Some((name, value)) = header.split_once(':') {
            add(name, value);
        }
    }
    http_response
}

/// Limits that keep slow or numerous clients from tying the server up.
#[derive(Clone, Copy)]
pub(crate) struct ServerLimits {
    /// Longest a client may take to send its request line and headers, and
    /// longest an idle keep-alive connection is kept.
    pub(crate) header_read_timeout: Duration,
    /// Longest a full-size request body may take to arrive.
    pub(crate) body_timeout: Duration,
    pub(crate) max_connections: usize,
    /// Route handlers running at once; further requests wait their turn.
    pub(crate) max_handlers: usize,
}

impl Default for ServerLimits {
    fn default() -> Self {
        Self {
            header_read_timeout: Duration::from_secs(15),
            body_timeout: Duration::from_secs(5 * 60),
            max_connections: 256,
            max_handlers: 32,
        }
    }
}

/// Called for each request with the method, the path including its query, and
/// the request line plus headers as text. It answers through the stream.
pub(crate) type LanHandler = Arc<dyn Fn(&str, &str, &str, &mut LanStream) + Send + Sync>;

async fn serve_request(
    request: Request<Incoming>,
    peer: SocketAddr,
    limits: ServerLimits,
    handler: LanHandler,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let method = request.method().as_str().to_string();
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let mut headers = format!("{method} {path} HTTP/1.1");
    for (name, value) in request.headers() {
        headers.push_str("\r\n");
        headers.push_str(name.as_str());
        headers.push_str(": ");
        headers.push_str(&String::from_utf8_lossy(value.as_bytes()));
    }
    let body = request.into_body();
    let runtime = tokio::runtime::Handle::current();
    // Handlers do blocking file work, so they run off the async threads.
    let handled = tokio::task::spawn_blocking(move || {
        let mut stream = LanStream {
            peer,
            body: Some(body),
            runtime,
            body_limit: LAN_REQUEST_BODY_LIMIT_BYTES,
            body_timeout: limits.body_timeout,
            response: None,
        };
        handler(&method, &path, &headers, &mut stream);
        stream.response
    })
    .await;
    let response = match handled {
        Ok(Some(response)) => response,
        Ok(None) => plain_response("405 Method Not Allowed", "Method not allowed."),
        // A handler that panicked fails this request only.
        Err(_) => plain_response(
            "500 Internal Server Error",
            "BuildBook could not handle the request.",
        ),
    };
    Ok(into_http_response(response))
}

/// Serves HTTP on the listener until `stop` is set. Blocks the calling thread.
pub(crate) fn run_server(
    listener: std::net::TcpListener,
    stop: Arc<AtomicBool>,
    limits: ServerLimits,
    handler: LanHandler,
) {
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(limits.max_handlers.max(1))
        .enable_all()
        .build()
    else {
        return;
    };
    runtime.block_on(async {
        let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
            return;
        };
        let connections = Arc::new(Semaphore::new(limits.max_connections));
        while !stop.load(Ordering::Relaxed) {
            let accepted =
                tokio::time::timeout(Duration::from_millis(250), listener.accept()).await;
            let (socket, peer) = match accepted {
                Ok(Ok(connection)) => connection,
                Ok(Err(_)) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                Err(_) => continue,
            };
            // At capacity the connection is closed rather than queued.
            let Ok(permit) = connections.clone().try_acquire_owned() else {
                continue;
            };
            let handler = handler.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let service = service_fn(move |request| {
                    serve_request(request, peer, limits, handler.clone())
                });
                let _ = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(limits.header_read_timeout)
                    .max_buf_size(64 * 1024)
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    runtime.shutdown_timeout(Duration::from_secs(3));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    struct TestServer {
        address: SocketAddr,
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    /// Answers with what it received, so tests can see the request as a
    /// handler would. `/small` applies the limits used for callers without
    /// access; `/silent` sends no response; `/panic` panics.
    fn start(limits: ServerLimits) -> TestServer {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let handler: LanHandler = Arc::new(|method, path, headers, stream| {
            if path == "/silent" {
                return;
            }
            if path == "/panic" {
                panic!("handler failure");
            }
            if path == "/small" {
                stream.limit_body(8, Duration::from_millis(300));
            }
            if path == "/big" {
                let body = vec![b'x'; 64 * 1024 * 1024];
                send_response(stream, "200 OK", "application/octet-stream", &body);
                return;
            }
            match request_body(stream) {
                Ok(body) => {
                    let text = format!(
                        "{method} {path} peer={} custom={} body={}",
                        stream.peer_ip(),
                        header_value(headers, "x-custom"),
                        String::from_utf8_lossy(&body)
                    );
                    send_response_with_headers(
                        stream,
                        "200 OK",
                        "text/plain; charset=utf-8",
                        text.as_bytes(),
                        &["X-Extra: yes".to_string()],
                    );
                }
                Err(error) => {
                    send_response(stream, "400 Bad Request", "text/plain", error.as_bytes())
                }
            }
        });
        let thread_stop = stop.clone();
        let thread = std::thread::spawn(move || run_server(listener, thread_stop, limits, handler));
        TestServer {
            address,
            stop,
            thread: Some(thread),
        }
    }

    fn connect(server: &TestServer) -> TcpStream {
        let stream = TcpStream::connect(server.address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream
    }

    /// Reads one response (headers plus Content-Length bytes of body).
    fn read_response(stream: &mut TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let text = String::from_utf8_lossy(&bytes).to_string();
            if let Some(end) = text.find("\r\n\r\n") {
                let length = header_value(&text[..end], "content-length")
                    .parse::<usize>()
                    .unwrap_or(0);
                if bytes.len() >= end + 4 + length {
                    return text;
                }
            }
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => return String::from_utf8_lossy(&bytes).to_string(),
                Ok(count) => bytes.extend_from_slice(&chunk[..count]),
            }
        }
    }

    fn exchange(server: &TestServer, request: &str) -> String {
        let mut stream = connect(server);
        stream.write_all(request.as_bytes()).unwrap();
        read_response(&mut stream)
    }

    #[test]
    fn serves_requests_with_security_headers_and_peer_address() {
        let server = start(ServerLimits::default());
        let response = exchange(
            &server,
            "GET /api/thing?x=1 HTTP/1.1\r\nHost: localhost\r\nX-Custom: hello\r\n\r\n",
        );
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.contains("GET /api/thing?x=1 peer=127.0.0.1 custom=hello body="));
        let lower = response.to_lowercase();
        assert!(lower.contains("x-content-type-options: nosniff"));
        assert!(lower.contains("content-security-policy: default-src 'self'"));
        assert!(lower.contains("x-extra: yes"));
    }

    #[test]
    fn accepts_headers_and_body_split_across_packets() {
        let server = start(ServerLimits::default());
        let mut stream = connect(&server);
        for piece in [
            "POST /upload HT",
            "TP/1.1\r\nHost: local",
            "host\r\nContent-Length: 11\r\n",
            "\r\nhello",
            " world",
        ] {
            stream.write_all(piece.as_bytes()).unwrap();
            stream.flush().unwrap();
            std::thread::sleep(Duration::from_millis(60));
        }
        let response = read_response(&mut stream);
        assert!(response.contains("POST /upload"), "{response}");
        assert!(response.ends_with("body=hello world"), "{response}");
    }

    #[test]
    fn decodes_chunked_bodies() {
        let server = start(ServerLimits::default());
        let response = exchange(
            &server,
            "POST /chunked HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
        );
        assert!(response.ends_with("body=hello world"), "{response}");
    }

    #[test]
    fn keeps_a_connection_open_for_several_requests() {
        let server = start(ServerLimits::default());
        let mut stream = connect(&server);
        for index in 0..3 {
            stream
                .write_all(format!("GET /n{index} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
                .unwrap();
            let response = read_response(&mut stream);
            assert!(response.contains(&format!("GET /n{index} ")), "{response}");
        }
    }

    #[test]
    fn rejects_bodies_over_the_limit() {
        let server = start(ServerLimits::default());
        let response = exchange(
            &server,
            "POST /small HTTP/1.1\r\nHost: localhost\r\nContent-Length: 20\r\n\r\n01234567890123456789",
        );
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
        assert!(response.contains("too large"), "{response}");
        let within = exchange(
            &server,
            "POST /small HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\nabcd",
        );
        assert!(within.ends_with("body=abcd"), "{within}");
    }

    #[test]
    fn gives_up_on_a_body_that_does_not_arrive() {
        let server = start(ServerLimits::default());
        let started = std::time::Instant::now();
        let response = exchange(
            &server,
            "POST /small HTTP/1.1\r\nHost: localhost\r\nContent-Length: 6\r\n\r\nab",
        );
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
        assert!(response.contains("too long"), "{response}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn drops_a_client_that_never_finishes_its_headers() {
        let server = start(ServerLimits {
            header_read_timeout: Duration::from_millis(400),
            ..ServerLimits::default()
        });
        let mut stalled = connect(&server);
        stalled
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nX-Slow: ")
            .unwrap();
        let started = std::time::Instant::now();
        let response = read_response(&mut stalled);
        assert!(!response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(started.elapsed() < Duration::from_secs(5));
        // Other clients are served while and after that one stalls.
        let healthy = exchange(&server, "GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(healthy.starts_with("HTTP/1.1 200"), "{healthy}");
    }

    #[test]
    fn stalled_clients_do_not_block_others() {
        let server = start(ServerLimits {
            max_handlers: 2,
            ..ServerLimits::default()
        });
        let stalled = (0..20)
            .map(|_| {
                let mut stream = connect(&server);
                stream.write_all(b"GET / HTTP/1.1\r\nHost: loc").unwrap();
                stream
            })
            .collect::<Vec<_>>();
        let response = exchange(&server, "GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        drop(stalled);
    }

    /// On Windows the system accepts a whole response at once, so a client
    /// that never reads cannot hold a write open. Its connection then counts
    /// as idle and is closed after the header timeout like any other.
    #[test]
    fn a_client_that_stops_reading_is_dropped() {
        let server = start(ServerLimits {
            max_connections: 1,
            header_read_timeout: Duration::from_millis(400),
            ..ServerLimits::default()
        });
        // Asks for a large response and never reads it.
        let mut stalled = connect(&server);
        stalled
            .write_all(b"GET /big HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        std::thread::sleep(Duration::from_millis(150));
        // While it holds the only connection, nobody else gets in.
        let blocked = exchange(&server, "GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(blocked.is_empty(), "{blocked}");
        // Once it has been idle for the limit, its place is freed.
        std::thread::sleep(Duration::from_millis(1500));
        let after = exchange(&server, "GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(after.starts_with("HTTP/1.1 200"), "{after}");
        drop(stalled);
    }

    #[test]
    fn refuses_connections_beyond_the_limit() {
        let server = start(ServerLimits {
            max_connections: 2,
            ..ServerLimits::default()
        });
        let mut held = Vec::new();
        for _ in 0..2 {
            let mut stream = connect(&server);
            stream
                .write_all(b"GET /held HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .unwrap();
            assert!(read_response(&mut stream).starts_with("HTTP/1.1 200"));
            held.push(stream);
        }
        let extra = exchange(&server, "GET /extra HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(extra.is_empty(), "{extra}");
        drop(held);
        std::thread::sleep(Duration::from_millis(200));
        let after = exchange(&server, "GET /after HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(after.starts_with("HTTP/1.1 200"), "{after}");
    }

    #[test]
    fn answers_when_a_handler_is_silent_or_panics() {
        let server = start(ServerLimits::default());
        let silent = exchange(&server, "PATCH /silent HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(silent.starts_with("HTTP/1.1 405"), "{silent}");
        let panicked = exchange(&server, "GET /panic HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(panicked.starts_with("HTTP/1.1 500"), "{panicked}");
        let after = exchange(&server, "GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(after.starts_with("HTTP/1.1 200"), "{after}");
    }

    #[test]
    fn rejects_malformed_requests_without_reaching_a_handler() {
        let server = start(ServerLimits::default());
        let response = exchange(&server, "NOT A REQUEST\r\n\r\n");
        assert!(!response.contains("peer="), "{response}");
        assert!(!response.starts_with("HTTP/1.1 200"), "{response}");
    }

    #[test]
    fn stops_when_asked() {
        let mut server = start(ServerLimits::default());
        let address = server.address;
        assert!(
            exchange(&server, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .starts_with("HTTP/1.1 200")
        );
        server.stop.store(true, Ordering::Relaxed);
        server.thread.take().unwrap().join().unwrap();
        assert!(TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_err());
    }
}
