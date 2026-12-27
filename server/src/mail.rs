//! Почтовый сервер компании (`docs/invoice-email.md`): настройка — из окружения, пароля в базе нет.

use std::fmt;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use lettre::message::{Attachment, Mailbox, MultiPart, SinglePart};
use lettre::message::header::ContentType;
use lettre::transport::smtp::Error;
use lettre::transport::smtp::authentication::{Credentials, DEFAULT_MECHANISMS};
use lettre::transport::smtp::client::{AsyncSmtpConnection, TlsParameters};
use lettre::transport::smtp::extension::ClientId;
use lettre::{Address, Message};
use serde_json::{Value, json};

use crate::AppState;
use crate::auth::{CurrentUser, random_token};
use crate::error::ApiError;

/// Порт, на котором шифруют сразу; на прочих — после STARTTLS.
const TLS_PORT: u16 = 465;
/// Соединение, шифрование и вход.
const CONNECTING: Duration = Duration::from_secs(40);
const SENDING: Duration = Duration::from_secs(200);

/// Настроена ли почта и как. Ошибка в настройке запуску CRM не мешает: её покажет страница биллинга.
#[derive(Clone, Default)]
pub struct Mail(Option<Result<Arc<Server>, String>>);

/// Без `Debug`: внутри пароль.
struct Server {
    host: String,
    port: u16,
    login: Option<(String, String)>,
    from: Mailbox,
}

pub struct Letter {
    pub to: Vec<Address>,
    pub subject: String,
    pub body: String,
    /// Имена файлов и PDF.
    pub files: Vec<(String, Vec<u8>)>,
}

/// Чем кончилась неудачная отправка; текст — слова почтового сервера.
pub enum Failure {
    NotSent(String),
    /// Письмо могло и уйти: связь оборвалась посреди отправки.
    Unknown(String),
}

impl Mail {
    /// `CRM_SMTP_HOST`, `CRM_SMTP_PORT`, `CRM_SMTP_USER`, `CRM_SMTP_PASSWORD`, `CRM_SMTP_FROM`.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Self {
        let get = |name: &str| get(&format!("CRM_SMTP_{name}")).map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        let named = ["HOST", "PORT", "USER", "PASSWORD", "FROM"].iter().any(|name| get(name).is_some());
        if !named {
            return Self(None);
        }
        let read = || {
            let host = get("HOST").ok_or("CRM_SMTP_HOST is not set")?;
            let port = get("PORT").map_or(Ok(TLS_PORT), |port| port.parse().map_err(|_| "CRM_SMTP_PORT is not a port number"))?;
            let login = match (get("USER"), get("PASSWORD")) {
                (Some(user), Some(password)) => Some((user, password)),
                (None, None) => None,
                (Some(_), None) => return Err("CRM_SMTP_USER is set, and CRM_SMTP_PASSWORD is not"),
                (None, Some(_)) => return Err("CRM_SMTP_PASSWORD is set, and CRM_SMTP_USER is not"),
            };
            let from = get("FROM").or_else(|| login.as_ref().map(|(user, _)| user.clone())).ok_or("CRM_SMTP_FROM is not set")?;
            let from = from.parse().map_err(|_| "CRM_SMTP_FROM is not an address like billing@example.com or Example <billing@example.com>")?;
            Ok(Server { host, port, login, from })
        };
        let read: Result<Server, &str> = read();
        if let Err(problem) = read {
            tracing::error!("mail is off: {problem}");
        }
        Self(Some(read.map(Arc::new).map_err(str::to_string)))
    }

    /// От чьего имени уходят письма; `None` — слать нечем.
    pub fn from(&self) -> Option<String> {
        self.server().ok().map(|server| server.from.to_string())
    }

    fn server(&self) -> Result<&Arc<Server>, ApiError> {
        match &self.0 {
            Some(Ok(server)) => Ok(server),
            _ => Err(ApiError::conflict("mail_not_configured", "email is not set up yet: ask an administrator to do it (Billing Settings say how)")),
        }
    }

    /// Готова ли почта: проверяют до долгой работы.
    pub fn require(&self) -> Result<(), ApiError> {
        self.server().map(|_| ())
    }

    pub async fn send(&self, letter: Letter) -> Result<(), Failure> {
        let not_sent = |error: &dyn fmt::Display| Failure::NotSent(error.to_string());
        let server = self.server().map_err(|error| not_sent(&error.message))?;
        let id = random_token().map_err(|error| not_sent(&error.message))?;
        let message = server.message(&id, letter).map_err(|error| not_sent(&error))?;
        let mut connection = server.connect().await.map_err(Failure::NotSent)?;
        let sent = tokio::time::timeout(SENDING, connection.send(message.envelope(), &message.formatted())).await;
        let answer = match sent {
            Ok(Ok(_)) => Ok(()),
            // Сервер ответил отказом либо письмо не стали и начинать.
            Ok(Err(error)) if error.status().is_some() || error.is_client() => Err(Failure::NotSent(said(&error))),
            Ok(Err(error)) => Err(Failure::Unknown(said(&error))),
            Err(_) => Err(Failure::Unknown("the mail server did not answer in time".to_string())),
        };
        hang_up(connection);
        answer
    }
}

impl Server {
    fn message(&self, id: &str, letter: Letter) -> Result<Message, lettre::error::Error> {
        let mut message = Message::builder().from(self.from.clone()).subject(letter.subject);
        for to in letter.to {
            message = message.to(Mailbox::new(None, to));
        }
        // Почтовые программы, которые рисуют PDF прямо в письме, ставят его вплотную к последней строке текста.
        let text = MultiPart::mixed().singlepart(SinglePart::plain(letter.body + "\n\n"));
        let parts = letter.files.into_iter().fold(text, |parts, (name, pdf)| {
            parts.singlepart(Attachment::new(name).body(pdf, ContentType::parse("application/pdf").expect("a known type")))
        });
        message.message_id(Some(format!("<{id}@{}>", self.from.email.domain()))).date_now().multipart(parts)
    }

    /// Соединение, по которому уже можно слать. До пароля дело доходит, только когда оно зашифровано; без шифрования — лишь на
    /// этом же компьютере.
    async fn connect(&self) -> Result<AsyncSmtpConnection, String> {
        let work = async {
            let hello = ClientId::default();
            let tls = if is_local(&self.host) { None } else { Some(TlsParameters::new(self.host.clone())?) };
            let (at_once, later) = if self.port == TLS_PORT { (tls, None) } else { (None, tls) };
            let mut connection = AsyncSmtpConnection::connect_tokio1((self.host.as_str(), self.port), Some(CONNECTING), &hello, at_once, None).await?;
            if let Some(tls) = later {
                connection.starttls(tls, &hello).await?;
            }
            if let Some((user, password)) = &self.login {
                connection.auth(DEFAULT_MECHANISMS, &Credentials::new(user.clone(), password.clone())).await?;
            }
            Ok(connection)
        };
        match tokio::time::timeout(CONNECTING, work).await {
            Ok(connected) => connected.map_err(|error: Error| said(&error)),
            Err(_) => {
                let address = format!("{}:{}", self.host, self.port);
                Err(format!("the mail server {address} did not answer in time"))
            }
        }
    }
}

/// Прощается с сервером, не задерживая ответ.
fn hang_up(mut connection: AsyncSmtpConnection) {
    tokio::spawn(async move { tokio::time::timeout(Duration::from_secs(5), connection.abort()).await });
}

fn is_local(host: &str) -> bool {
    host == "localhost" || host.parse::<IpAddr>().is_ok_and(|address| address.is_loopback())
}

/// Ошибка словами: у отказа — код и ответ сервера.
fn said(error: &Error) -> String {
    let reason = std::error::Error::source(error).map(ToString::to_string).filter(|text| !text.trim().is_empty());
    let text = match (error.status(), reason) {
        (Some(code), Some(reason)) => format!("{code} {reason}"),
        (None, Some(reason)) => reason,
        (_, None) => error.to_string(),
    };
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(500).collect()
}

/// Слова почтового сервера: их не переводят. Своё здесь — только «не ответил вовремя».
pub fn foreign(problem: &str) -> Option<String> {
    (!problem.ends_with("did not answer in time")).then(|| problem.to_string())
}

/// Адреса через запятую, точку с запятой, пробел или с новой строки; повторы лишние. Ошибка — то, что не адрес.
pub fn addresses(text: &str) -> Result<Vec<Address>, String> {
    let mut found: Vec<Address> = Vec::new();
    for part in text.split(|c: char| c == ',' || c == ';' || c.is_whitespace()).filter(|part| !part.is_empty()) {
        let address: Address = part.parse().map_err(|_| part.to_string())?;
        if !found.iter().any(|known| known.to_string().eq_ignore_ascii_case(&address.to_string())) {
            found.push(address);
        }
    }
    Ok(found)
}

/// `GET /api/mail` → `{"configured", "problem", "server", "user", "from"}`; только администратор. Пароля в ответе нет.
pub async fn settings(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let answer = match &state.mail.0 {
        None => json!({ "configured": false }),
        Some(Err(problem)) => json!({ "configured": false, "problem": crate::language::message(problem) }),
        Some(Ok(server)) => json!({
            "configured": true,
            "server": format!("{}:{}", server.host, server.port),
            "user": server.login.as_ref().map(|(user, _)| user),
            "from": server.from.to_string(),
        }),
    };
    Ok(Json(answer))
}

/// `POST /api/mail/check` — соединиться и войти, ничего не отправляя.
pub async fn check(State(state): State<AppState>, user: CurrentUser) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let connection = state.mail.server()?.connect().await.map_err(|problem| {
        let mut error = ApiError::bad_request("mail_failed", format!("the mail server cannot be used: {problem}"));
        error.foreign = foreign(&problem);
        error
    })?;
    hang_up(connection);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mail(settings: &[(&str, &str)]) -> Mail {
        Mail::from_env(|name| settings.iter().find(|(key, _)| name == format!("CRM_SMTP_{key}")).map(|(_, value)| value.to_string()))
    }

    #[test]
    fn mail_is_set_up_by_the_environment() {
        assert!(mail(&[]).0.is_none());
        let full = [("HOST", "smtp.example.com"), ("USER", "billing@example.com"), ("PASSWORD", " p w ")];
        let server = mail(&full).0.unwrap().ok().unwrap();
        assert_eq!((server.port, server.from.to_string()), (465, "billing@example.com".to_string()));
        for (settings, problem) in [
            (&full[1..], "CRM_SMTP_HOST is not set"),
            (&full[..2], "CRM_SMTP_USER is set, and CRM_SMTP_PASSWORD is not"),
            (&full[..1], "CRM_SMTP_FROM is not set"),
            (&[full[0], ("PORT", "smtp")], "CRM_SMTP_PORT is not a port number"),
        ] {
            assert_eq!(mail(settings).0.unwrap().err().unwrap(), problem);
        }
        assert!(mail(&[full[0], ("FROM", "Example, Billing")]).from().is_none());
    }

    #[test]
    fn an_attached_pdf_does_not_touch_the_text() {
        let server = mail(&[("HOST", "smtp.example.com"), ("FROM", "billing@example.com")]).0.unwrap().ok().unwrap();
        let letter = Letter { to: vec!["a@example.com".parse().unwrap()], subject: "s".into(), body: "Kind regards,".into(), files: vec![("a.pdf".into(), vec![1])] };
        let text = String::from_utf8(server.message("id", letter).unwrap().formatted()).unwrap();
        assert!(text.contains("Kind regards,\r\n\r\n\r\n--"), "{text}");
    }

    #[test]
    fn addresses_are_told_apart() {
        let read = |text: &str| addresses(text).map(|found| found.iter().map(ToString::to_string).collect::<Vec<_>>());
        assert_eq!(read(" a@x.com, b@x.com;A@x.com\nc@x.com "), Ok(vec!["a@x.com".to_string(), "b@x.com".to_string(), "c@x.com".to_string()]));
        assert_eq!(read("a@x.com, Ann"), Err("Ann".to_string()));
        assert_eq!(read(" "), Ok(vec![]));
    }

    #[test]
    fn a_password_is_sent_in_the_clear_only_to_this_computer() {
        for (host, local) in [("localhost", true), ("127.0.0.1", true), ("::1", true), ("localhost.example.com", false), ("10.0.0.5", false)] {
            assert_eq!(is_local(host), local, "{host}");
        }
    }
}
