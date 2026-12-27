//! Обещания `docs/cli.md`, проверенные на собранной команде: сервер — слушатель в самом
//! тесте, который отвечает заготовками и помнит запросы.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::{env, fs, thread};

/// Ответы сервера по порядку: статус, заголовок целиком (или пусто) и тело.
struct Server {
    url: String,
    /// Запросы целиком: строка запроса, заголовки, тело.
    seen: Arc<Mutex<Vec<String>>>,
}

impl Server {
    fn start(answers: Vec<(&'static str, String, String)>) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        thread::spawn(move || {
            for (status, header, body) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let (mut request, mut length) = (String::new(), 0);
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    request.push_str(&line);
                }
                let mut sent = vec![0; length];
                reader.read_exact(&mut sent).unwrap();
                request.push_str(&String::from_utf8(sent).unwrap());
                log.lock().unwrap().push(request);
                let header = if header.is_empty() { header } else { format!("{header}\r\n") };
                let head = format!("HTTP/1.1 {status}\r\n{header}content-length: {}\r\nconnection: close\r\n\r\n", body.len());
                stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body.as_bytes())).ok();
            }
        });
        Server { url, seen }
    }

    fn seen(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

fn answer(status: &'static str, body: &str) -> (&'static str, String, String) {
    (status, String::new(), body.to_string())
}

/// Каталог настроек одного теста; уходит вместе с ним.
struct Home(PathBuf);

impl Home {
    fn new(test: &str) -> Home {
        let dir = env::temp_dir().join(format!("mycrm-cli-{test}-{}", std::process::id()));
        fs::create_dir_all(dir.join("mycrm")).unwrap();
        Home(dir)
    }

    fn signed_in(test: &str, server: &Server) -> Home {
        let home = Home::new(test);
        fs::write(home.session(), format!(r#"{{"url":"{}","token":"secret"}}"#, server.url)).unwrap();
        home
    }

    fn session(&self) -> PathBuf {
        self.0.join("mycrm/session.json")
    }

    fn run(&self, args: &[&str], vars: &[(&str, &str)], input: &str) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_mycrm"));
        for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] {
            command.env_remove(name);
        }
        let mut child = command
            .args(args)
            .env("XDG_CONFIG_HOME", &self.0)
            .envs(vars.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).ok();
        child.wait_with_output().unwrap()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn err(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn login_goes_past_the_proxy_and_closes_the_former_session() {
    let former = Server::start(vec![answer("204 No Content", "")]);
    let cookie = "set-cookie: mycrm_session=fresh; Path=/; HttpOnly".to_string();
    let server = Server::start(vec![("200 OK", cookie, r#"{"username":"root"}"#.into())]);
    let proxy = Server::start(vec![answer("200 OK", "{}")]);
    let home = Home::signed_in("login", &former);
    let vars = [("HTTPS_PROXY", proxy.url.as_str()), ("HTTP_PROXY", &proxy.url), ("ALL_PROXY", &proxy.url)];
    let output = home.run(&["login", "root", "--url", &server.url], &vars, "S3cret!\n");
    assert!(output.status.success(), "{}", err(&output));
    assert_eq!(proxy.seen(), Vec::<String>::new());
    assert!(server.seen()[0].ends_with(r#"{"username":"root","password":"S3cret!"}"#), "{:?}", server.seen());
    assert!(fs::read_to_string(home.session()).unwrap().contains("fresh"));
    let closed = former.seen();
    assert!(closed.len() == 1 && closed[0].starts_with("POST /api/auth/logout ") && closed[0].contains("mycrm_session=secret"), "{closed:?}");
}

#[test]
fn requests_carry_the_token_and_do_not_follow_redirects() {
    let other = Server::start(vec![answer("200 OK", "{}")]);
    let moved = format!("location: {}/api/me", other.url);
    // Ответ больше предела HTTP-клиента по умолчанию (10 МБ).
    let big = format!("\"{}\"", "x".repeat(11 << 20));
    let server = Server::start(vec![answer("200 OK", &big), ("307 Temporary Redirect", moved, String::new())]);
    let home = Home::signed_in("redirect", &server);
    let output = home.run(&["api", "get", "/api/me"], &[], "");
    assert!(output.status.success() && output.stdout.len() > 11 << 20, "{}", err(&output));
    assert!(server.seen()[0].starts_with("GET /api/me ") && server.seen()[0].contains("mycrm_session=secret"));
    assert_eq!(home.run(&["api", "GET", "/api/me"], &[], "").status.code(), Some(1));
    assert_eq!((server.seen().len(), other.seen().len()), (2, 0));
    // Путь мимо API до сервера не доходит: «@чужой.адрес» сменил бы и сам сервер.
    let output = home.run(&["api", "GET", "@evil.example/api/me"], &[], "");
    assert!(output.status.code() == Some(1) && err(&output).contains("must start with /api/"), "{}", err(&output));
}

#[test]
fn a_breakdown_of_the_server_shows_its_number() {
    let numbered = |body: &str| ("500 Internal Server Error", "x-request-id: 1a2b3c4d".to_string(), body.to_string());
    let server = Server::start(vec![numbered(r#"{"error":{"code":"internal_error","message":"internal server error","request_id":"1a2b3c4d"}}"#), numbered(""), numbered(r#"{"ok":false,"database":true}"#)]);
    let home = Home::signed_in("number", &server);
    for code in ["internal_error", "unexpected_answer", r#""database": true"#] {
        let said = err(&home.run(&["api", "GET", "/api/me"], &[], ""));
        assert!(said.contains(code) && said.contains(r#""request_id": "1a2b3c4d""#), "{said}");
    }
}

#[test]
fn logout_keeps_the_session_it_could_not_close() {
    let server = Server::start(vec![answer("500 Internal Server Error", "{}"), answer("204 No Content", "")]);
    let home = Home::signed_in("logout", &server);
    assert_eq!(home.run(&["logout"], &[], "").status.code(), Some(1));
    assert!(home.session().exists());
    assert!(home.run(&["logout"], &[], "").status.success());
    assert!(!home.session().exists());
}

#[test]
fn a_failed_row_shows_in_the_exit_code() {
    let good = r#"{"results":[{"result":"assigned"}]}"#;
    let bad = r#"{"results":[{"error":{"code":"invalid_reference"}}]}"#;
    let server = Server::start(vec![answer("200 OK", good), answer("200 OK", bad)]);
    let home = Home::signed_in("rows", &server);
    let args = ["role", "assign", "--file", "-", "--role", "Sales"];
    assert_eq!(home.run(&args, &[], "user\ndana\n").status.code(), Some(0));
    let output = home.run(&args, &[], "user\nnobody\n");
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stdout).contains(r#""line": 2"#));
}

#[test]
fn a_cut_history_says_so() {
    let page = |next: &str| format!(r#"{{"events":[{{"id":9,"event":"assigned"}}],"next":{next}}}"#);
    let server = Server::start(vec![answer("200 OK", &page("9")), answer("200 OK", &page("null"))]);
    let home = Home::signed_in("history", &server);
    let args = ["role", "history", "--limit", "1", "--csv"];
    let cut = home.run(&args, &[], "");
    assert!(cut.status.success() && err(&cut).contains("there are more"), "{}", err(&cut));
    assert!(server.seen()[0].contains("limit=1 "), "{:?}", server.seen());
    let whole = home.run(&args, &[], "");
    assert_eq!((whole.status.success(), err(&whole).as_str()), (true, ""));
}

#[test]
fn group_members_go_as_the_arguments_name_them() {
    let changed = r#"{"results":[{"result":"added"},{"result":"unchanged"},{"result":"added"}]}"#;
    let page = |next: &str| format!(r#"{{"users":[{{"username":"dana","user_name":"Dana","user_id":"005"}}],"next":{next}}}"#);
    let server = Server::start(vec![answer("200 OK", changed), answer("200 OK", &page("\"005\"")), answer("200 OK", &page("null"))]);
    let home = Home::signed_in("groups", &server);
    let output = home.run(&["group", "add", "--group", "Team", "--member-group", "Inner", "--user", "dana", "--role", "Sales"], &[], "");
    assert!(output.status.success(), "{}", err(&output));
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(text.contains(r#""added": 2"#) && text.contains(r#""unchanged": 1"#), "{text}");
    let sent = r#"{"action":"add","members":[{"group":"Team","user":"dana"},{"group":"Team","role":"Sales"},{"group":"Team","member_group":"Inner"}]}"#;
    let seen = server.seen();
    assert!(seen[0].starts_with("POST /api/group-members ") && seen[0].ends_with(sent), "{seen:?}");
    // Перечень людей — до последней страницы.
    let output = home.run(&["group", "users", "--group", "Team", "--csv"], &[], "");
    assert_eq!(String::from_utf8_lossy(&output.stdout), "user,user_name,user_id\ndana,Dana,005\ndana,Dana,005\n");
    let seen = server.seen();
    assert!(seen[1].starts_with("GET /api/group-members/users?group=Team&limit=1000 "), "{seen:?}");
    assert!(seen[2].contains("after=005"), "{seen:?}");
}
