//! CLI mycrm (`docs/cli.md`): тонкая обёртка над HTTP API для скриптов и агента.
//! Ответы — JSON в stdout, ошибки — JSON в stderr и код выхода 1.

mod accounting;
mod bulk;
mod client;
mod groups;
mod prices;
mod rates;
mod translations;
mod roles;

use std::fs;
use std::io::{self, BufRead, IsTerminal, Read};
use std::path::PathBuf;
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
    /// Members of user groups: add, remove, list, users. Groups themselves are records of
    /// the user_group object: use `mycrm api`
    #[command(subcommand)]
    Group(GroupCommand),
    /// Price rules: list, and their tables as CSV files. To create, change, reorder or try a
    /// rule use `mycrm api`
    #[command(subcommand)]
    PriceRule(PriceRuleCommand),
    /// Exchange rates by date: list, set, delete
    #[command(subcommand)]
    Rate(RateCommand),
    /// Translations of CRM into a language: list, load. Languages and custom labels: use `mycrm api`
    #[command(subcommand)]
    Translation(TranslationCommand),
    /// Invoices and payments for accounting as CSV files: export, list, files, take-back
    #[command(subcommand)]
    Accounting(AccountingCommand),
}

#[derive(Subcommand)]
enum AccountingCommand {
    /// Export what has not been exported yet and save its three files
    Export {
        /// First day, like 2027-01-01
        #[arg(long)]
        from: String,
        /// Last day, like 2027-01-31
        #[arg(long)]
        to: String,
        /// Folder for the files
        #[arg(long, default_value = ".")]
        dir: PathBuf,
        /// Only show how much would be exported, and what was missed before these dates
        #[arg(long)]
        dry_run: bool,
    },
    /// The last 100 exports, newest first
    List,
    /// Save the files of an earlier export again
    Files {
        number: u32,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },
    /// Undo an export whose files were not loaded into accounting: its records can be exported again
    TakeBack { number: u32 },
}

#[derive(Subcommand)]
enum TranslationCommand {
    /// Every text with its translation
    List {
        /// Code of the language, like uk
        #[arg(long)]
        language: String,
        /// missing - not translated, outdated - the text has changed since, own - changed by you
        #[arg(long, value_parser = ["missing", "outdated", "own"])]
        state: Option<String>,
        /// Kinds, separated by commas: object, field, value, section, app, activity, rule, template, label, record, interface,
        /// message, document
        #[arg(long)]
        kind: Option<String>,
        /// CSV instead of JSON; `translation load` reads it back
        #[arg(long)]
        csv: bool,
    },
    /// Load translations from a file. An empty translation changes nothing; a row whose text has changed in CRM is skipped
    Load {
        #[arg(long)]
        language: String,
        /// CSV file (- for stdin) with the columns of `translation list --csv`
        #[arg(long)]
        file: String,
    },
}

#[derive(Subcommand)]
enum RateCommand {
    /// Rates, newest first
    List {
        #[arg(long)]
        currency: Option<String>,
        /// CSV instead of JSON; `rate set --file` reads it back
        #[arg(long)]
        csv: bool,
    },
    /// Set rates: one with --currency, --date and --rate, or many with --file. The rate of the same
    /// day is replaced
    Set(RateArgs),
    /// Delete rates: one with --currency and --date, or many with --file
    Delete(RateDays),
    /// Show the company currency, or change it with --currency (only while there are no rates)
    Company {
        #[arg(long)]
        currency: Option<String>,
    },
}

#[derive(Args)]
struct RateDays {
    #[arg(long, required_unless_present = "file")]
    currency: Option<String>,
    /// Day like 2027-01-31
    #[arg(long, required_unless_present = "file")]
    date: Option<String>,
    /// CSV file (- for stdin) with the columns currency and date, and rate or inverse_rate to set
    #[arg(long, conflicts_with_all = ["currency", "date"])]
    file: Option<String>,
}

#[derive(Args)]
struct RateArgs {
    #[command(flatten)]
    days: RateDays,
    /// How much of the company currency one unit costs, like 1.0875
    #[arg(long, required_unless_present = "file", conflicts_with = "file")]
    rate: Option<String>,
    /// The rate is the other way round: units of this currency for one unit of the company currency
    #[arg(long, conflicts_with = "file")]
    inverse: bool,
}

#[derive(Subcommand)]
enum PriceRuleCommand {
    /// All rules in the order they are applied
    List,
    /// Table of a rule
    Rows {
        /// Rule: Id or name
        #[arg(long)]
        rule: String,
        /// CSV instead of JSON; `price-rule load --file` reads it back
        #[arg(long)]
        csv: bool,
    },
    /// Replace all rows of the table of a rule; one bad row and nothing changes
    Load {
        /// Rule: Id or name
        #[arg(long)]
        rule: String,
        /// CSV file (- for stdin): the columns of the table, from and value. Records are
        /// named by Id or name, an empty cell means any value
        #[arg(long)]
        file: String,
    },
}

#[derive(Subcommand)]
enum GroupCommand {
    /// Add users, roles and other groups. A member the group already has is left as it is
    Add(Members),
    /// Remove members. A member the group does not have is not an error
    Remove(Members),
    /// Direct members of the groups
    List {
        #[command(flatten)]
        narrow: GroupNarrow,
        /// CSV instead of JSON; `group add --file` reads it back
        #[arg(long)]
        csv: bool,
    },
    /// Users who are in the group in effect: themselves, by a role or through other groups
    Users {
        /// Group: Id or name
        #[arg(long)]
        group: String,
        /// CSV instead of JSON
        #[arg(long)]
        csv: bool,
    },
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("members").args(["users", "roles", "member_groups", "file"]).required(true).multiple(true)))]
struct Members {
    /// Group: Id or name. With --file it is used for the rows of a file without a group column
    #[arg(long, required_unless_present = "file")]
    group: Option<String>,
    /// User: Id or username; repeat for several
    #[arg(long = "user", conflicts_with = "file")]
    users: Vec<String>,
    /// Role: Id or name; everyone who has it is in the group. Repeat for several
    #[arg(long = "role", conflicts_with = "file")]
    roles: Vec<String>,
    /// Another group: Id or name; repeat for several
    #[arg(long = "member-group", conflicts_with = "file")]
    member_groups: Vec<String>,
    /// CSV file (- for stdin) with the column group and the columns user, role and
    /// member_group, exactly one of them filled in every row
    #[arg(long)]
    file: Option<String>,
}

#[derive(Args)]
struct GroupNarrow {
    /// Only this group: Id or name
    #[arg(long)]
    group: Option<String>,
    /// Only groups with this user as a direct member: Id or username
    #[arg(long)]
    user: Option<String>,
    /// Only groups with this role as a direct member: Id or name
    #[arg(long)]
    role: Option<String>,
    /// Only groups with this group as a direct member: Id or name
    #[arg(long)]
    member_group: Option<String>,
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
        Command::Group(command) => return group(command),
        Command::PriceRule(command) => price_rule(command)?,
        Command::Rate(command) => return rate(command),
        Command::Translation(command) => return translation(command),
        Command::Accounting(command) => accounting(command)?,
    }
    Ok(ExitCode::SUCCESS)
}

fn role(command: RoleCommand) -> Result<ExitCode, Failure> {
    let (action, done, targets) = match command {
        RoleCommand::Assign(targets) => ("assign", "assigned", targets),
        RoleCommand::Unassign(targets) => ("unassign", "unassigned", targets),
        RoleCommand::List { narrow, csv } => {
            let (rows, _) = bulk::pages(&Client::saved()?, "/api/role-assignments", "assignments", "after", narrow.query(), None)?;
            return print_rows(rows, csv.then_some(roles::LIST_COLUMNS));
        }
        RoleCommand::History { narrow, limit, csv } => {
            let client = Client::saved()?;
            let (rows, more) = bulk::pages(&client, "/api/role-assignments/history", "events", "before", narrow.query(), Some(limit as usize))?;
            let code = print_rows(rows, csv.then_some(roles::HISTORY_COLUMNS))?;
            // Усечённая история не должна сойти за полную.
            if more {
                eprintln!("{}", pretty(&json!({ "warning": format!("only the newest {limit} events are shown, there are more: raise --limit") })));
            }
            return Ok(code);
        }
    };
    let rows = match &targets.file {
        Some(file) => roles::read_rows(&read_text(file)?, targets.role.as_deref())?,
        None => {
            let role = targets.role.unwrap_or_default();
            targets.users.iter().map(|user| roles::row(None, user, &role)).collect()
        }
    };
    send_rows("/api/role-assignments", "assignments", action, done, &rows)
}

fn group(command: GroupCommand) -> Result<ExitCode, Failure> {
    let (action, done, members) = match command {
        GroupCommand::Add(members) => ("add", "added", members),
        GroupCommand::Remove(members) => ("remove", "removed", members),
        GroupCommand::List { narrow, csv } => {
            let query = given([
                ("group", narrow.group),
                ("user", narrow.user),
                ("role", narrow.role),
                ("member_group", narrow.member_group),
            ]);
            let (rows, _) = bulk::pages(&Client::saved()?, "/api/group-members", "members", "after", query, None)?;
            return print_rows(rows, csv.then_some(groups::LIST_COLUMNS));
        }
        GroupCommand::Users { group, csv } => {
            let query = vec![("group", group)];
            let (rows, _) = bulk::pages(&Client::saved()?, "/api/group-members/users", "users", "after", query, None)?;
            return print_rows(rows, csv.then_some(groups::USERS_COLUMNS));
        }
    };
    let rows = match &members.file {
        Some(file) => groups::read_rows(&read_text(file)?, members.group.as_deref())?,
        None => {
            let group = members.group.unwrap_or_default();
            let given = [&members.users, &members.roles, &members.member_groups];
            let named = groups::MEMBERS.iter().zip(given).flat_map(|(kind, names)| names.iter().map(move |name| (kind, name)));
            named.map(|(kind, name)| groups::row(None, &group, kind, name)).collect()
        }
    };
    send_rows("/api/group-members", "members", action, done, &rows)
}

fn price_rule(command: PriceRuleCommand) -> Result<(), Failure> {
    const PATH: &str = "/api/price-rules";
    match command {
        PriceRuleCommand::List => print(&pretty(&Client::saved()?.get(PATH, &[])?["rules"])),
        PriceRuleCommand::Rows { rule, csv } => {
            let client = Client::saved()?;
            let rule = prices::find(&client.get(PATH, &[])?, &rule)?;
            let keys = prices::keys(&rule)?;
            let answer = client.get(&format!("{PATH}/{}/rows", rule["id"].as_str().unwrap_or_default()), &[])?;
            print(&if csv { prices::to_csv(&keys, &answer)? } else { pretty(&answer) })
        }
        PriceRuleCommand::Load { rule, file } => {
            let text = read_text(&file)?;
            let client = Client::saved()?;
            let rule = prices::find(&client.get(PATH, &[])?, &rule)?;
            let body = prices::with_rows(&rule, prices::read_rows(&text, &prices::keys(&rule)?)?);
            let path = format!("{PATH}/{}", rule["id"].as_str().unwrap_or_default());
            let saved = client.send("PUT", &path, Some(&body))?;
            print(&pretty(&json!({ "rule": saved["label"], "rows": saved["row_count"], "replaced": rule["row_count"] })))
        }
    }
}

fn translation(command: TranslationCommand) -> Result<ExitCode, Failure> {
    let client = Client::saved()?;
    match command {
        TranslationCommand::List { language, state, kind, csv } => {
            print_rows(translations::list(&client, &language, kind, state)?, csv.then_some(translations::COLUMNS))
        }
        TranslationCommand::Load { language, file } => {
            print(&pretty(&translations::load(&client, &language, &read_text(&file)?)?))?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn accounting(command: AccountingCommand) -> Result<(), Failure> {
    use accounting::PATH;
    let client = Client::saved()?;
    let answer = match command {
        AccountingCommand::Export { from, to, dry_run: true, .. } => client.get(&format!("{PATH}/preview"), &[("from", from), ("to", to)])?,
        AccountingCommand::Export { from, to, dir, .. } => {
            accounting::require_dir(&dir)?;
            let mut made = client.send("POST", PATH, Some(&json!({ "from": from, "to": to })))?;
            // Выгрузка уже записана: не вышло сохранить файлы — их скачают ещё раз.
            let files = accounting::save(&client, &made["number"], &dir).inspect_err(|_| {
                eprintln!("{}", json!({ "warning": format!("export {} is made, but its files are not saved: run `mycrm accounting files {} --dir <folder>`", made["number"], made["number"]) }));
            })?;
            made["files"] = json!(files);
            made
        }
        AccountingCommand::List => client.get(PATH, &[])?["exports"].take(),
        AccountingCommand::Files { number, dir } => json!({ "files": accounting::save(&client, &json!(number), &dir)? }),
        AccountingCommand::TakeBack { number } => {
            client.send("DELETE", &format!("{PATH}/{number}"), None)?;
            json!({ "taken_back": number })
        }
    };
    print(&pretty(&answer))
}

fn rate(command: RateCommand) -> Result<ExitCode, Failure> {
    const PATH: &str = "/api/exchange-rates";
    let (action, done, days, given) = match command {
        RateCommand::List { currency, csv } => {
            let (rows, _) = bulk::pages(&Client::saved()?, PATH, "rates", "before", given([("currency", currency)]), None)?;
            return print_rows(rows, csv.then_some(rates::COLUMNS));
        }
        RateCommand::Company { currency } => {
            let client = Client::saved()?;
            let answer = match currency {
                Some(currency) => client.send("PUT", "/api/currencies/company", Some(&json!({ "currency": currency })))?,
                None => client.get("/api/currencies", &[])?,
            };
            print(&pretty(&json!({ "company_currency": rates::company(&answer) })))?;
            return Ok(ExitCode::SUCCESS);
        }
        RateCommand::Set(RateArgs { days, rate, inverse }) => ("set", "set", days, rate.map(|rate| (rate, inverse))),
        RateCommand::Delete(days) => ("delete", "deleted", days, None),
    };
    let rows = match &days.file {
        Some(file) => rates::read_rows(&read_text(file)?, action == "delete")?,
        None => {
            let (currency, date) = (days.currency.unwrap_or_default(), days.date.unwrap_or_default());
            vec![rates::row(None, &currency, &date, given.as_ref().map(|(rate, inverse)| (rate.as_str(), *inverse)))]
        }
    };
    send_rows(PATH, "rates", action, done, &rows)
}

/// Выгрузка: CSV с этими колонками либо JSON.
fn print_rows(rows: Vec<Value>, csv: Option<&[(&str, &str)]>) -> Result<ExitCode, Failure> {
    print(&match csv {
        Some(columns) => bulk::to_csv(columns, &rows)?,
        None => pretty(&Value::Array(rows)),
    })?;
    Ok(ExitCode::SUCCESS)
}

/// Массовое изменение: файл к этому времени прочитан и проверен целиком. Код выхода 1 — не
/// прошла хотя бы одна строка.
fn send_rows(path: &str, key: &str, action: &str, done: &str, rows: &[bulk::Row]) -> Result<ExitCode, Failure> {
    let client = Client::saved()?;
    let report = bulk::change(action, key, rows, |body| client.send("POST", path, Some(body)));
    print(&pretty(&report.to_json(done)))?;
    Ok(if report.is_clean() { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

/// Названные параметры отбора.
fn given<const N: usize>(query: [(&'static str, Option<String>); N]) -> Vec<(&'static str, String)> {
    query.into_iter().filter_map(|(k, v)| Some((k, v?))).collect()
}

impl Narrow {
    fn query(self) -> Vec<(&'static str, String)> {
        given([("user", self.user), ("role", self.role)])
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
        assert!(parse("mycrm group add --group Team --user dana --role Sales --member-group Inner"));
        assert!(parse("mycrm group remove --file a.csv"));
        assert!(parse("mycrm group add --file a.csv --group Team"));
        assert!(!parse("mycrm group add --group Team"));
        assert!(!parse("mycrm group add --user dana"));
        assert!(!parse("mycrm group add --file a.csv --role Sales"));
        assert!(!parse("mycrm group users"));
        assert!(parse("mycrm price-rule load --rule Volume --file -"));
        assert!(!parse("mycrm price-rule load --rule Volume"));
        assert!(parse("mycrm rate set --currency EUR --date 2027-01-01 --rate 1.08"));
        assert!(parse("mycrm rate set --currency UAH --date 2027-01-01 --rate 41.5 --inverse"));
        assert!(parse("mycrm rate set --file rates.csv"));
        assert!(parse("mycrm rate delete --currency EUR --date 2027-01-01"));
        assert!(!parse("mycrm rate set --currency EUR --date 2027-01-01"));
        assert!(!parse("mycrm rate set --file rates.csv --rate 1.08"));
        assert!(!parse("mycrm rate delete --currency EUR"));
        assert!(parse("mycrm translation list --language uk --state missing --csv"));
        assert!(parse("mycrm translation load --language uk --file -"));
        assert!(!parse("mycrm translation list --language uk --state new"));
        assert!(parse("mycrm accounting export --from 2027-01-01 --to 2027-01-31 --dry-run"));
        assert!(!parse("mycrm accounting export --from 2027-01-01"));
        assert!(parse("mycrm accounting files 3 --dir /tmp"));
        assert!(parse("mycrm accounting take-back 3"));
    }

    #[test]
    fn bodies_must_be_json() {
        assert_eq!(read_body(r#"{"a":1}"#).ok(), Some(json!({ "a": 1 })));
        assert!(read_body("{a}").is_err());
    }
}
