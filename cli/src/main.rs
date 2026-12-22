//! CLI mycrm (`docs/cli.md`): тонкая обёртка над HTTP API для скриптов и агента.
//! Ответы — JSON в stdout, ошибки — JSON в stderr и код выхода 1.

mod client;
mod roles;

use std::fs;
use std::io::{self, BufRead, IsTerminal, Read};
use std::process::ExitCode;

use clap::{Args, Parser, Subcommand};
use serde_json::{Value, json};

use client::{Client, Failure};

#[derive(Parser)]
#[command(name = "mycrm", version, about = "Command line client of mycrm. Answers are JSON on stdout, errors are JSON on stderr with exit code 1.")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Sign in and keep the session for the next commands. The password is asked on the
    /// terminal, or read from the first line of stdin
    Login {
        username: String,
        #[arg(long, default_value = "http://127.0.0.1:8080")]
        url: String,
    },
    /// Close the session and forget it
    Logout,
    /// Show who is signed in and where
    Whoami,
    /// Send any API request, e.g. `mycrm api GET /api/objects`
    Api {
        /// GET, POST, PUT, PATCH or DELETE
        method: String,
        /// Path with the query, starting with /api/; percent-encode the values
        path: String,
        /// JSON body: the text itself, @file, or - for stdin
        #[arg(long, short)]
        body: Option<String>,
    },
    /// Roles of users: assign, unassign, list, history
    #[command(subcommand)]
    Role(RoleCommand),
}

#[derive(Subcommand)]
enum RoleCommand {
    /// Give additional roles. A role the user already has is left as it is
    Assign(Targets),
    /// Take additional roles away. A role the user does not have is not an error
    Unassign(Targets),
    /// Current assignments, main and additional
    List {
        #[command(flatten)]
        narrow: Narrow,
        /// CSV instead of JSON; `role assign --file` reads it back
        #[arg(long)]
        csv: bool,
    },
    /// Who gave and took roles and when, newest first
    History {
        #[command(flatten)]
        narrow: Narrow,
        /// How many events to show; a warning on stderr tells that there are more
        #[arg(long, default_value = "200", value_parser = clap::value_parser!(u32).range(1..))]
        limit: u32,
        /// CSV instead of JSON
        #[arg(long)]
        csv: bool,
    },
}

#[derive(Args)]
struct Targets {
    /// Role: Id or name. With --file it is used for the rows of a file without a role column
    #[arg(long, required_unless_present = "file")]
    role: Option<String>,
    /// User: Id or username; repeat for several users
    #[arg(long = "user", required_unless_present = "file", conflicts_with = "file")]
    users: Vec<String>,
    /// CSV file (- for stdin) with the columns user (Id or username) and role (Id or name)
    #[arg(long)]
    file: Option<String>,
}

#[derive(Args)]
struct Narrow {
    /// Only this user: Id or username
    #[arg(long)]
    user: Option<String>,
    /// Only this role: Id or name
    #[arg(long)]
    role: Option<String>,
}

fn main() -> ExitCode {
    match run(Cli::parse().command) {
        Ok(code) => code,
        Err(failure) => {
            eprintln!("{}", pretty(&failure.to_json()));
            ExitCode::FAILURE
        }
    }
}

fn pretty(value: &Value) -> String {
    format!("{value:#}")
}

/// Пишет ответ в stdout. Читатель закрыл конвейер — дописывать некому, это не ошибка.
fn print(text: &str) -> Result<(), Failure> {
    use std::io::Write;
    let mut out = io::stdout().lock();
    match out.write_all(text.trim_end_matches('\n').as_bytes()).and_then(|()| out.write_all(b"\n")).and_then(|()| out.flush()) {
        Err(e) if e.kind() != io::ErrorKind::BrokenPipe => Err(e.into()),
        _ => Ok(()),
    }
}

fn run(command: Command) -> Result<ExitCode, Failure> {
    match command {
        Command::Login { username, url } => {
            let (client, user) = Client::login(&url, &username, &read_password()?)?;
            print(&pretty(&json!({ "url": client.url(), "user": user })))?;
        }
        Command::Logout => {
            Client::logout()?;
            print(&pretty(&json!({ "signed_out": true })))?;
        }
        Command::Whoami => {
            let client = Client::saved()?;
            let user = client.get("/api/me", &[])?;
            print(&pretty(&json!({ "url": client.url(), "user": user })))?;
        }
        Command::Api { method, path, body } => {
            let body = body.map(|b| read_body(&b)).transpose()?;
            let answer = Client::saved()?.send(&method.to_ascii_uppercase(), &path, body.as_ref())?;
            // У ответа без тела (204) печатать нечего.
            if !answer.is_null() {
                print(&pretty(&answer))?;
            }
        }
        Command::Role(command) => return role(command),
    }
    Ok(ExitCode::SUCCESS)
}

fn role(command: RoleCommand) -> Result<ExitCode, Failure> {
    let (action, targets) = match command {
        RoleCommand::Assign(targets) => ("assign", targets),
        RoleCommand::Unassign(targets) => ("unassign", targets),
        RoleCommand::List { narrow, csv } => {
            let client = Client::saved()?;
            let (rows, _) = roles::pages(&client, "/api/role-assignments", "assignments", "after", narrow.query(), None)?;
            print(&if csv { roles::to_csv(roles::LIST_COLUMNS, &rows)? } else { pretty(&Value::Array(rows)) })?;
            return Ok(ExitCode::SUCCESS);
        }
        RoleCommand::History { narrow, limit, csv } => {
            let client = Client::saved()?;
            let (rows, more) = roles::pages(&client, "/api/role-assignments/history", "events", "before", narrow.query(), Some(limit as usize))?;
            print(&if csv { roles::to_csv(roles::HISTORY_COLUMNS, &rows)? } else { pretty(&Value::Array(rows)) })?;
            // Усечённая история не должна сойти за полную.
            if more {
                eprintln!("{}", pretty(&json!({ "warning": format!("only the newest {limit} events are shown, there are more: raise --limit") })));
            }
            return Ok(ExitCode::SUCCESS);
        }
    };
    // Файл читается и проверяется целиком до первого запроса.
    let pairs = match &targets.file {
        Some(file) => roles::read_pairs(&read_text(file)?, targets.role.as_deref())?,
        None => {
            let role = targets.role.unwrap_or_default();
            targets.users.iter().map(|user| roles::Pair { line: None, user: user.clone(), role: role.clone() }).collect()
        }
    };
    let client = Client::saved()?;
    let report = roles::change(action, &pairs, |body| client.send("POST", "/api/role-assignments", Some(body)));
    print(&pretty(&report.to_json(action)))?;
    Ok(if report.is_clean() { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

impl Narrow {
    fn query(self) -> Vec<(&'static str, String)> {
        [("user", self.user), ("role", self.role)].into_iter().filter_map(|(k, v)| Some((k, v?))).collect()
    }
}

/// Пароль с терминала без показа либо первой строкой stdin. Аргументом не принимается:
/// его увидел бы список процессов и история оболочки.
fn read_password() -> Result<String, Failure> {
    if io::stdin().is_terminal() {
        return Ok(rpassword::prompt_password("Password: ")?);
    }
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line)?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

fn read_text(file: &str) -> Result<String, Failure> {
    if file == "-" {
        let mut text = String::new();
        io::stdin().read_to_string(&mut text)?;
        return Ok(text);
    }
    fs::read_to_string(file).map_err(|e| Failure::local(format!("cannot read {file}: {e}")))
}

fn read_body(body: &str) -> Result<Value, Failure> {
    let text = match body.strip_prefix('@') {
        Some(file) => read_text(file)?,
        None if body == "-" => read_text(body)?,
        None => body.to_string(),
    };
    serde_json::from_str(&text).map_err(|e| Failure::local(format!("the body is not valid JSON: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn arguments_are_consistent() {
        Cli::command().debug_assert();
        let parse = |line: &str| Cli::try_parse_from(line.split(' ')).is_ok();
        assert!(parse("mycrm role assign --role Sales --user dana --user lee"));
        assert!(parse("mycrm role assign --file a.csv"));
        assert!(parse("mycrm role assign --file a.csv --role Sales"));
        assert!(!parse("mycrm role assign --role Sales"));
        assert!(!parse("mycrm role assign --user dana"));
        assert!(!parse("mycrm role assign --file a.csv --user dana"));
    }

    #[test]
    fn bodies_must_be_json() {
        assert_eq!(read_body(r#"{"a":1}"#).ok(), Some(json!({ "a": 1 })));
        assert!(read_body("{a}").is_err());
    }
}
