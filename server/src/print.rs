//! Печать документов: шаблон typst и данные превращаются в PDF (контракт — `docs/quote-pdf.md`).
//!
//! Шаблон пишет администратор, а остановить вёрстку на полпути движок не умеет, поэтому печатает отдельный процесс — этот же
//! сервер с командой [`COMMAND`]: ему ограничены время и память, и настроек сервера он не видит. Файлы и сеть шаблону закрыты.

use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{ExitCode, Stdio};
use std::time::Duration;

use axum::http::StatusCode;
use rustix::process::{Resource, Rlimit, setrlimit};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Semaphore;
use typst::diag::{FileError, FileResult};
use typst::foundations::{Bytes, Datetime, Dict};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World, WorldExt};
use typst_layout::PagedDocument;

use crate::currencies::DIGITS;
use crate::error::ApiError;

/// Команда сервера, которая печатает: задание — на stdin, PDF — на stdout.
pub const COMMAND: &str = "render-pdf";
/// Каталог своих шрифтов, в дополнение к встроенным.
const FONTS: &str = "CRM_FONTS";
/// Стандартный вид квоты.
pub const QUOTE: &str = include_str!("print/quote.typ");
/// Стандартный вид счёта.
pub const INVOICE: &str = include_str!("print/invoice.typ");
/// Помощники шаблонов.
const HELPERS: &str = include_str!("print/crm.typ");

const TIME_LIMIT: Duration = Duration::from_secs(20);
/// Сколько ждать, пока допечатают другие.
const QUEUE_LIMIT: Duration = Duration::from_secs(30);
const MEMORY_LIMIT: u64 = 2 << 30;
/// Столько байтов предсмертных слов печати попадает в журнал.
const LOGGED: u64 = 4 << 10;
/// Код выхода печати, когда не удался сам шаблон: на stdout — [`Fault`].
const TEMPLATE_FAILED: u8 = 3;
/// Код выхода паники.
const PANICKED: i32 = 101;
/// Что говорит паника, когда память кончилась; `WouldBlock` — ею отвечает система, не дав потоку стека.
const OUT_OF_MEMORY: [&str; 5] = ["capacity overflow", "allocation error", "out of memory", "MemError", "WouldBlock"];

/// Печатать сразу больше двух документов — отнять машину у остальных запросов.
static PRINTERS: Semaphore = Semaphore::const_new(2);

/// Ошибка шаблона.
#[derive(Serialize, Deserialize)]
struct Fault {
    message: String,
    line: Option<usize>,
}

/// Печатает шаблон `text` с данными `data`; `logo` — картинка `/logo`.
pub async fn print(server: &Path, text: &str, data: &Value, logo: Option<&[u8]>) -> Result<Vec<u8>, ApiError> {
    let broken = |message: String| ApiError::bad_request("template_failed", message);
    let Ok(printer) = tokio::time::timeout(QUEUE_LIMIT, PRINTERS.acquire()).await else {
        return Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "too many documents are being prepared: try again in a minute"));
    };
    let _printer = printer.map_err(internal)?;
    let mut job = serde_json::to_vec(&serde_json::json!({ "text": text, "data": data })).map_err(internal)?;
    job.push(b'\n');
    job.extend_from_slice(logo.unwrap_or_default());
    let mut command = Command::new(server);
    command.arg(COMMAND).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if let Some(fonts) = std::env::var_os(FONTS) {
        command.env(FONTS, fonts);
    }
    let mut child = command.spawn().map_err(internal)?;
    let mut input = child.stdin.take().expect("stdin is piped");
    let said = child.stderr.take().expect("stderr is piped");
    let work = async {
        // Печать, которая упала, не дочитает задание: ответ скажет код выхода.
        let send = async {
            let _ = input.write_all(&job).await;
            drop(input);
        };
        // Лишнее печать пишет в закрытый канал: журналу хватит начала.
        let hear = async {
            let mut start = Vec::new();
            let _ = said.take(LOGGED).read_to_end(&mut start).await;
            String::from_utf8_lossy(&start).trim().to_string()
        };
        let ((), said, done) = tokio::join!(send, hear, child.wait_with_output());
        (said, done)
    };
    let Ok((said, done)) = tokio::time::timeout(TIME_LIMIT, work).await else {
        return Err(broken(format!("the document was not ready in {} seconds: make the template simpler", TIME_LIMIT.as_secs())));
    };
    let done = done.map_err(internal)?;
    match done.status.code() {
        Some(0) => Ok(done.stdout),
        Some(code) if code == i32::from(TEMPLATE_FAILED) => {
            let fault: Fault = serde_json::from_slice(&done.stdout).map_err(internal)?;
            Err(broken(match fault.line {
                Some(line) => format!("line {line}: {}", fault.message),
                None => fault.message,
            }))
        }
        code => {
            tracing::error!("printing ended with {}: {said}", done.status);
            Err(if ran_out(code, &said) {
                broken("the document needs too much time or memory: make the template simpler".to_string())
            } else {
                failed()
            })
        }
    }
}

/// Печати не хватило времени или памяти. Обычно её убивает сигнал, но о памяти библиотеки кончают и паникой: свой размер вектору,
/// свой запас вёрстке, стек новому потоку. Прочие паники — поломка самой печати.
fn ran_out(code: Option<i32>, said: &str) -> bool {
    match code {
        None => true,
        Some(PANICKED) => OUT_OF_MEMORY.iter().any(|words| said.contains(words)),
        Some(_) => false,
    }
}

fn internal(error: impl std::fmt::Display) -> ApiError {
    tracing::error!("printing failed: {error}");
    failed()
}

fn failed() -> ApiError {
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "internal server error")
}

#[derive(Deserialize)]
struct Job {
    text: String,
    data: typst::foundations::Value,
}

/// Процесс печати.
pub fn run() -> ExitCode {
    let limit = |most: u64| Rlimit { current: Some(most), maximum: Some(most) };
    // Предел времени держит и сам процесс: сервер мог уже остановиться.
    let limited = setrlimit(Resource::As, limit(MEMORY_LIMIT)).and(setrlimit(Resource::Cpu, limit(TIME_LIMIT.as_secs())));
    if limited.is_err() {
        return ExitCode::FAILURE;
    }
    let mut input = Vec::new();
    if io::stdin().read_to_end(&mut input).is_err() {
        return ExitCode::FAILURE;
    }
    let end = input.iter().position(|&byte| byte == b'\n').unwrap_or(input.len());
    let Ok(job) = serde_json::from_slice::<Job>(&input[..end]) else { return ExitCode::FAILURE };
    let logo = input.get(end + 1..).unwrap_or_default().to_vec();
    let (output, code) = match typeset(job, logo) {
        Ok(pdf) => (pdf, ExitCode::SUCCESS),
        Err(fault) => (serde_json::to_vec(&fault).unwrap_or_default(), ExitCode::from(TEMPLATE_FAILED)),
    };
    if io::stdout().write_all(&output).is_err() { ExitCode::FAILURE } else { code }
}

fn typeset(job: Job, logo: Vec<u8>) -> Result<Vec<u8>, Fault> {
    let mut inputs = Dict::new();
    inputs.insert("data".into(), job.data);
    let fonts = fonts();
    let desk = Desk {
        library: LazyHash::new(Library::builder().with_inputs(inputs).build()),
        book: LazyHash::new(FontBook::from_fonts(&fonts)),
        fonts,
        main: Source::new(file("/quote.typ"), job.text),
        helpers: Source::new(file("/crm.typ"), HELPERS.to_string()),
        logo: (file("/logo"), Bytes::new(logo)),
    };
    let fault = |errors: &[typst::diag::SourceDiagnostic]| {
        let Some(error) = errors.first() else { return Fault { message: "the template failed".to_string(), line: None } };
        let hints = error.hints.iter().map(|hint| format!(" ({})", hint.v));
        // Ошибка внутри помощника — это ошибка места, откуда его позвали.
        let spans = std::iter::once(error.span).chain(error.trace.iter().map(|point| point.span.into()));
        let line = spans.filter(|span| span.id() == Some(desk.main.id())).find_map(|span| {
            let range = desk.range(span)?;
            Some(desk.main.text()[..range.start].matches('\n').count() + 1)
        });
        Fault { message: format!("{}{}", error.message, hints.collect::<String>()), line }
    };
    let document = typst::compile::<PagedDocument>(&desk).output.map_err(|errors| fault(&errors))?;
    typst_pdf::pdf(&document, &Default::default()).map_err(|errors| fault(&errors))
}

fn file(path: &str) -> FileId {
    RootedPath::new(VirtualRoot::Project, VirtualPath::new(path).expect("the path is valid")).intern()
}

fn fonts() -> Vec<Font> {
    let own = std::env::var_os(FONTS).and_then(|folder| std::fs::read_dir(folder).ok());
    let own = own.into_iter().flatten().flatten().filter_map(|entry| std::fs::read(entry.path()).ok()).map(Bytes::new);
    // У встроенных шрифтов нет арабских букв.
    let arabic: [&[u8]; 2] = [include_bytes!("print/fonts/NotoNaskhArabic-Regular.ttf"), include_bytes!("print/fonts/NotoNaskhArabic-Bold.ttf")];
    typst_assets::fonts().chain(arabic).map(Bytes::new).chain(own).flat_map(Font::iter).collect()
}

/// Всё, что видит шаблон.
struct Desk {
    library: LazyHash<Library>,
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
    main: Source,
    helpers: Source,
    logo: (FileId, Bytes),
}

impl World for Desk {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }

    fn main(&self) -> FileId {
        self.main.id()
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        [&self.main, &self.helpers].into_iter().find(|source| source.id() == id).cloned().ok_or(FileError::AccessDenied)
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if id == file("/currency_digits.json") {
            return Ok(Bytes::from_string(DIGITS));
        }
        if id == self.logo.0 && !self.logo.1.is_empty() { Ok(self.logo.1.clone()) } else { Err(FileError::AccessDenied) }
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.get(index).cloned()
    }

    /// День документа — в данных: у сервера и у пользователя он может быть разный.
    fn today(&self, _: Option<typst::foundations::Duration>) -> Option<Datetime> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Печать, которая сломалась сама, — ошибка сервера, а не шаблона.
    #[tokio::test]
    async fn a_broken_printer_is_not_the_fault_of_the_template() {
        let error = print("/bin/false".as_ref(), "= Hi", &Value::Null, None).await.unwrap_err();
        assert_eq!((error.status, error.code.as_ref()), (StatusCode::INTERNAL_SERVER_ERROR, "internal_error"));
    }

    #[test]
    fn money_has_as_many_digits_as_its_currency() {
        let shown = |data: Value| {
            let text = "#import \"/crm.typ\": *\n#panic((\"1200\", \"1200.500\", decimal(\"1234.57\") * decimal(\"0.21\"), \"0.0045\").map(money).join(\" \"), (\"7\", \"0.00450\").map(unit-money).join(\" \"), number(\"1200.50\"), number(\"2.345\", digits: 2))";
            let job = serde_json::from_value(serde_json::json!({ "text": text, "data": data })).unwrap();
            typeset(job, Vec::new()).err().unwrap().message
        };
        let of = |currency: Value| serde_json::json!({ "lines": [], "invoice": { "currency": currency } });
        for (data, money, unit) in [
            (of("JPY".into()), "1,200 1,200.5 259.26 0", "7 0.0045"),
            (of("KWD".into()), "1,200.000 1,200.500 259.260 0.005", "7.000 0.0045"),
            (of("EUR".into()), "1,200.00 1,200.50 259.26 0.00", "7.00 0.0045"),
            (of("Points".into()), "1,200.00 1,200.50 259.26 0.00", "7.00 0.0045"),
            // Валюта закрыта печатающему: её нет в записи вовсе.
            (of(Value::Null), "1,200.00 1,200.50 259.26 0.00", "7.00 0.0045"),
            (serde_json::json!({ "lines": [], "quote": {} }), "1,200.00 1,200.50 259.26 0.00", "7.00 0.0045"),
            (serde_json::json!({ "lines": [], "quote": { "currency": "JPY" } }), "1,200 1,200.5 259.26 0", "7 0.0045"),
        ] {
            let said = shown(data.clone());
            assert_eq!(said, format!("panicked with: {money}, {unit}, 1,200.50, 2.35"), "{data}");
        }
    }

    /// Слова паник — настоящие, снятые у предела памяти.
    #[test]
    fn a_panic_about_memory_is_the_fault_of_the_template() {
        for said in [
            "thread 'main' panicked at ecow-0.2.6/src/vec.rs:1227:5:\ncapacity overflow",
            "thread 'main' panicked at bumpalo-3.20.4/src/alloc.rs:30:5:\nencountered allocation error: Layout { size: 67108864, align: 1 (1 << 0) }",
            "thread 'main' panicked at rayon-core-1.13.0/src/registry.rs:171:10:\nThe global thread pool has not been initialized.: ThreadPoolBuildError { kind: IOError(Os { code: 11, kind: WouldBlock, message: \"Resource temporarily unavailable\" }) }",
            "thread '<unnamed>' panicked at zlib-rs-0.6.10/src/stable.rs:353:9:\nassertion `left == right` failed\n  left: MemError\n right: Ok",
        ] {
            assert!(ran_out(Some(PANICKED), said), "{said}");
        }
        assert!(ran_out(None, ""));
        assert!(!ran_out(Some(PANICKED), "thread 'main' panicked at print.rs:1:1:\nindex out of bounds: the len is 1 but the index is 2"));
        assert!(!ran_out(Some(1), "capacity overflow"));
    }
}
