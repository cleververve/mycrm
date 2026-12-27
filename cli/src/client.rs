//! HTTP-клиент и сохранённый вход: адрес сервера и токен сессии в
//! `~/.config/mycrm/session.json`, доступном только владельцу.

use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{env, fs, io};

use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::Request;

const COOKIE: &str = "mycrm_session";

/// Почему команда не удалась.
#[derive(Debug)]
pub enum Failure {
    /// Отказ сервера: статус и тело `{"error": {...}}` как есть; у ошибки сервера в нём и номер запроса.
    Refused { status: u16, body: Value },
    /// Ошибка на стороне CLI: файл, сеть, аргументы.
    Local { message: String },
}

impl Failure {
    pub fn local(message: impl Into<String>) -> Self {
        Failure::Local { message: message.into() }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Failure::Refused { status, body } => json!({ "status": status, "error": body["error"] }),
            Failure::Local { message } => json!({ "error": { "code": "cli", "message": message } }),
        }
    }
}

impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        Failure::local(e.to_string())
    }
}

pub struct Client {
    agent: Agent,
    url: String,
    token: String,
}

fn agent(url: &str, timeout: Duration) -> Agent {
    // Перенаправления не выполняются: токен и пароль уходят только на указанный адрес.
    let config = Agent::config_builder().http_status_as_error(false).max_redirects(0).timeout_global(Some(timeout));
    // Открытый http — только на свою машину: прокси из окружения увидел бы пароль. Внутри
    // https прокси видит лишь зашифрованный поток.
    if url.starts_with("https:") { config.build().into() } else { config.proxy(None).build().into() }
}

const TIMEOUT: Duration = Duration::from_secs(120);

fn session_file() -> Result<PathBuf, Failure> {
    let base = match env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(env::var_os("HOME").ok_or_else(|| Failure::local("HOME is not set"))?).join(".config"),
    };
    Ok(base.join("mycrm/session.json"))
}

/// Файл с токеном создаётся сразу с правами 0600 и подменяет прежний целиком.
fn save_private(path: &Path, text: &str) -> io::Result<()> {
    use std::io::Write;
    fs::create_dir_all(path.parent().expect("the file has a folder"))?;
    let temporary = path.with_extension("new");
    match fs::remove_file(&temporary) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&temporary)?.write_all(text.as_bytes())?;
    fs::rename(&temporary, path)
}

/// Адрес сервера без пути. Пароль и токен по открытому HTTP — только на свою машину.
fn base_url(url: &str) -> Result<String, Failure> {
    let uri: ureq::http::Uri = url.parse().map_err(|e| Failure::local(format!("bad address {url}: {e}")))?;
    let host = uri.host().unwrap_or_default();
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    match uri.scheme_str() {
        Some("https") => {}
        Some("http") if local => {}
        Some("http") => return Err(Failure::local(format!("{url}: use https, plain http would send the password in the open"))),
        _ => return Err(Failure::local(format!("{url}: the address must start with https:// or http://"))),
    }
    if !matches!(uri.path(), "" | "/") || uri.query().is_some() || uri.authority().is_some_and(|a| a.as_str().contains('@')) {
        return Err(Failure::local(format!("{url}: give only the address of the server, without a path or a user")));
    }
    // Схема — строчными: по ней решается, можно ли идти через прокси.
    Ok(format!("{}://{}", uri.scheme_str().unwrap_or_default(), uri.authority().map_or("", |a| a.as_str())))
}

/// Токен из `Set-Cookie`.
fn token_of(set_cookie: &str) -> Option<&str> {
    let (name, value) = set_cookie.split(';').next()?.trim().split_once('=')?;
    (name == COOKIE && !value.is_empty()).then_some(value)
}

/// Значение параметра запроса.
pub fn encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

impl Client {
    pub fn login(url: &str, username: &str, password: &str) -> Result<(Client, Value), Failure> {
        let url = base_url(url)?;
        let mut client = Client { agent: agent(&url, TIMEOUT), url, token: String::new() };
        let body = json!({ "username": username, "password": password });
        let (user, cookies) = client.exchange("POST", "/api/auth/login", Some(&body))?;
        client.token = cookies
            .iter()
            .find_map(|c| token_of(c))
            .ok_or_else(|| Failure::local("the server opened no session"))?
            .to_string();
        let former = Client::saved_with(Duration::from_secs(5)).ok();
        save_private(&session_file()?, &json!({ "url": client.url, "token": client.token }).to_string())?;
        // Прежняя сессия больше никому не нужна. Её сервера может уже не быть — вход не ждёт его.
        if let Some(former) = former {
            former.send("POST", "/api/auth/logout", None).ok();
        }
        Ok((client, user))
    }

    /// Клиент сохранённого входа.
    pub fn saved() -> Result<Client, Failure> {
        Client::saved_with(TIMEOUT)
    }

    fn saved_with(timeout: Duration) -> Result<Client, Failure> {
        let not_signed_in = || Failure::local("not signed in: run `mycrm login <username>`");
        let text = match fs::read_to_string(session_file()?) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(not_signed_in()),
            other => other?,
        };
        let saved: Value = serde_json::from_str(&text).map_err(|_| not_signed_in())?;
        match (saved["url"].as_str(), saved["token"].as_str()) {
            (Some(url), Some(token)) => Ok(Client { agent: agent(url, timeout), url: url.to_string(), token: token.to_string() }),
            _ => Err(not_signed_in()),
        }
    }

    /// Закрывает сессию на сервере и забывает её. Не удалось закрыть — файл остаётся:
    /// иначе живая сессия осталась бы без способа её закрыть.
    pub fn logout() -> Result<(), Failure> {
        Client::saved()?.send("POST", "/api/auth/logout", None)?;
        Ok(fs::remove_file(session_file()?)?)
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value, Failure> {
        let query: Vec<String> = query.iter().map(|(k, v)| format!("{k}={}", encode(v))).collect();
        let mark = if query.is_empty() { "" } else { "?" };
        self.send("GET", &format!("{path}{mark}{}", query.join("&")), None)
    }

    /// Запрос к API; ответ без тела — `null`.
    pub fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, Failure> {
        self.exchange(method, path, body).map(|(answer, _)| answer)
    }

    /// Файл, который составил сервер.
    pub fn file(&self, path: &str) -> Result<String, Failure> {
        self.text("GET", path, None).map(|(text, _)| text)
    }

    fn exchange(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(Value, Vec<String>), Failure> {
        let (text, cookies) = self.text(method, path, body)?;
        let answer = if text.is_empty() { Ok(Value::Null) } else { serde_json::from_str(&text) };
        let answer = answer.map_err(|_| Failure::local(format!("{} answered with something other than JSON: is it mycrm?", self.url)))?;
        Ok((answer, cookies))
    }

    fn text(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(String, Vec<String>), Failure> {
        if !path.starts_with("/api/") {
            return Err(Failure::local(format!("the path must start with /api/, not \"{path}\"")));
        }
        let mut request = Request::builder().method(method).uri(format!("{}{path}", self.url));
        if !self.token.is_empty() {
            request = request.header("cookie", format!("{COOKIE}={}", self.token));
        }
        let sent = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(body.to_string())
                .map_err(|e| Failure::local(e.to_string()))
                .and_then(|r| self.agent.run(r).map_err(|e| self.unreachable(e))),
            None => request
                .body(())
                .map_err(|e| Failure::local(e.to_string()))
                .and_then(|r| self.agent.run(r).map_err(|e| self.unreachable(e))),
        };
        let mut response = sent?;
        let status = response.status();
        let cookies =
            response.headers().get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()).map(String::from).collect();
        // Выгрузки и обзоры бывают больше предела ureq по умолчанию (10 МБ).
        let text = response.body_mut().with_config().limit(1 << 30).read_to_string().map_err(|e| self.unreachable(e))?;
        if !status.is_success() {
            let mut body = serde_json::from_str(&text).unwrap_or(Value::Null);
            if body.get("error").is_none() {
                // Проверка работы (`/api/health`) отвечает 503 без ошибки: её ответ и нужен.
                let answer = body.take();
                body = json!({ "error": { "code": "unexpected_answer", "message": "the server answered without an error body" } });
                if !answer.is_null() {
                    body["error"]["answer"] = answer;
                }
                if let Some(id) = response.headers().get("x-request-id").and_then(|id| id.to_str().ok()) {
                    body["error"]["request_id"] = id.into();
                }
            }
            return Err(Failure::Refused { status: status.as_u16(), body });
        }
        Ok((text, cookies))
    }

    fn unreachable(&self, e: ureq::Error) -> Failure {
        Failure::local(format!("{}: {e}", self.url))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_password_goes_only_over_https_or_to_this_machine() {
        assert_eq!(base_url("http://127.0.0.1:8080/").unwrap(), "http://127.0.0.1:8080");
        assert_eq!(base_url("HTTPS://crm.example.com").unwrap(), "https://crm.example.com");
        for bad in
            ["http://crm.example.com", "crm.example.com", "ftp://localhost", "https://crm.example.com/app", "http://127.0.0.1@evil.example", "https://a:b@crm.example.com"]
        {
            assert!(base_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_token_comes_from_the_session_cookie() {
        assert_eq!(token_of("mycrm_session=abc; Path=/; HttpOnly"), Some("abc"));
        assert_eq!(token_of("mycrm_session=; Max-Age=0"), None);
        assert_eq!(token_of("other=abc"), None);
    }

    #[test]
    fn query_values_are_encoded() {
        assert_eq!(encode("Sales & Опт+1"), "Sales%20%26%20%D0%9E%D0%BF%D1%82%2B1");
    }

    #[cfg(unix)]
    #[test]
    fn the_session_file_is_private_even_over_an_open_one() {
        use std::os::unix::fs::PermissionsExt;
        let dir = env::temp_dir().join(format!("mycrm-cli-test-{}", std::process::id()));
        let file = dir.join("mycrm/session.json");
        save_private(&file, "old").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        save_private(&file, "new").unwrap();
        let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        let text = fs::read_to_string(&file).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((mode, text.as_str()), (0o600, "new"));
    }
}
