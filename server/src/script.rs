//! Движок скриптов: TypeScript -> JavaScript -> QuickJS. О базе и записях модуль
//! ничего не знает: наружу скрипт обращается только через функцию `host`.
//!
//! Типы из TypeScript вырезаются, но не проверяются. Скрипту недоступны сеть,
//! файлы и таймеры; время и память ограничены.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use oxc::allocator::Allocator;
use oxc::ast::AstKind;
use oxc::codegen::{Codegen, CodegenOptions};
use oxc::parser::{ParseOptions, Parser};
use oxc::semantic::SemanticBuilder;
use oxc::span::{GetSpan, SourceType};
use oxc::transformer::{TransformOptions, Transformer};
use rquickjs::context::EvalOptions;
use rquickjs::{Context, Ctx, Function, Object, Runtime, Value};

/// Память одного скрипта.
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const STACK_LIMIT: usize = 512 * 1024;

/// Имя, под которым скрипт виден в стеке ошибки.
const SCRIPT_NAME: &str = "trigger";
const PRELUDE: &str = include_str!("prelude.js");

/// Ошибка скрипта; строка — в исходном тексте, с единицы.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptError {
    pub message: String,
    pub line: Option<usize>,
    /// Конец текста, который написала не CRM: движок или сам триггер (`throw`). Он не переводится.
    pub foreign: Option<String>,
}

impl ScriptError {
    /// Ошибка, которую описала сама CRM.
    pub fn ours(message: impl Into<String>) -> Self {
        Self { message: message.into(), line: None, foreign: None }
    }
}

impl std::fmt::Display for ScriptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.line {
            Some(line) => write!(f, "line {line}: {}", self.message),
            None => f.write_str(&self.message),
        }
    }
}

/// Скрипт, готовый к выполнению.
#[derive(Debug)]
pub struct Compiled {
    code: String,
    /// Точки соответствия: (строка, колонка) в `code` -> строка исходника; с нуля.
    lines: Vec<(u32, u32, u32)>,
}

impl Compiled {
    /// Строка исходника по месту в выполнявшемся коде (оба — с единицы).
    fn source_line(&self, line: u32, column: u32) -> Option<usize> {
        // Первую строку занимает обёртка.
        let line = line.checked_sub(2)?;
        let column = column.saturating_sub(1);
        let at = self.lines.partition_point(|(l, c, _)| (*l, *c) <= (line, column));
        let (_, _, source) = self.lines.get(at.checked_sub(1)?)?;
        Some(*source as usize + 1)
    }
}

fn line_at(source: &str, offset: u32) -> usize {
    source.as_bytes().iter().take(offset as usize).filter(|b| **b == b'\n').count() + 1
}

/// Разбирает скрипт и вырезает типы. Тело триггера — просто команды: `return` на
/// верхнем уровне завершает его раньше.
pub fn compile(source: &str) -> Result<Compiled, ScriptError> {
    // По этому событию тесты считают компиляции.
    tracing::debug!("compiling a script");
    let error = |message: &str, offset: Option<u32>| ScriptError {
        message: message.to_string(),
        line: offset.map(|o| line_at(source, o)),
        foreign: (!matches!(message, SYNC_HINT | MODULE_HINT)).then(|| message.to_string()),
    };
    let allocator = Allocator::default();
    let options = ParseOptions { allow_return_outside_function: true, ..ParseOptions::default() };
    let parsed =
        Parser::new(&allocator, source, SourceType::ts().with_script(true)).with_options(options).parse();
    if let Some(e) = parsed.diagnostics.first() {
        // «await только в async» подтолкнул бы не туда.
        let message = if e.message.starts_with("`await`") { SYNC_HINT } else { &e.message };
        return Err(error(message, e.labels.first().map(|l| l.offset())));
    }
    let mut program = parsed.program;
    let checked = SemanticBuilder::new()
        .with_enum_eval(true)
        .with_check_syntax_error(true)
        // Узлы нужны, чтобы найти async и import.
        .with_build_nodes(true)
        .build(&program);
    if let Some(e) = checked.diagnostics.first() {
        return Err(error(&e.message, e.labels.last().map(|l| l.offset())));
    }
    for node in checked.semantic.nodes().iter() {
        let (message, span) = match node.kind() {
            AstKind::Function(f) if f.r#async => (SYNC_HINT, f.span),
            AstKind::ArrowFunctionExpression(f) if f.r#async => (SYNC_HINT, f.span),
            AstKind::ImportDeclaration(d) => (MODULE_HINT, d.span),
            AstKind::ImportExpression(d) => (MODULE_HINT, d.span),
            AstKind::ImportMeta(d) => (MODULE_HINT, d.span()),
            AstKind::ExportDeclaration(d) => (MODULE_HINT, d.span()),
            AstKind::ExportNamedDeclaration(d) => (MODULE_HINT, d.span()),
            AstKind::ExportFromDeclaration(d) => (MODULE_HINT, d.span()),
            AstKind::TSExportAssignment(d) => (MODULE_HINT, d.span()),
            AstKind::TSImportEqualsDeclaration(d) => (MODULE_HINT, d.span()),
            AstKind::ExportDefaultDeclaration(d) => (MODULE_HINT, d.span()),
            AstKind::ExportAllDeclaration(d) => (MODULE_HINT, d.span()),
            _ => continue,
        };
        return Err(error(message, Some(span.start)));
    }
    let transformed = Transformer::new(&allocator, Path::new("trigger.ts"), &TransformOptions::default())
        .build_with_scoping(checked.semantic.into_scoping(), &mut program);
    if let Some(e) = transformed.diagnostics.first() {
        return Err(error(&e.message, e.labels.first().map(|l| l.offset())));
    }
    let options = CodegenOptions { source_map_path: Some(PathBuf::from("trigger.ts")), ..CodegenOptions::default() };
    let generated = Codegen::new().with_options(options).build(&program);
    let mut lines: Vec<(u32, u32, u32)> = generated
        .map
        .map(|map| map.get_tokens().map(|t| (t.get_dst_line(), t.get_dst_col(), t.get_src_line())).collect())
        .unwrap_or_default();
    lines.sort_unstable();
    Ok(Compiled { code: format!("(function () {{ \"use strict\";\n{}\n}})()", generated.code), lines })
}

const SYNC_HINT: &str =
    "async and await are not needed here: functions such as db.get() return the result directly";
const MODULE_HINT: &str = "import and export are not available in triggers";

/// Чем закончился скрипт.
#[derive(Debug)]
pub enum Outcome {
    /// Отработал; строка — JSON с полями, которые он изменил.
    Done(String),
    /// Вызвал `fail()`: сообщение для пользователя и поле, к которому оно относится.
    Rejected { message: String, field: Option<String> },
    Failed(ScriptError),
    /// Не перехватил ошибку другого триггера; сообщение уже называет виновника.
    Nested(ScriptError),
    /// Не перехватил отказ в обращении к базе из-за лимита на сохранение (`trigger_limit`),
    /// своём или вложенного триггера.
    Limit(ScriptError),
}

/// Выполняет скрипт в новом движке. Блокирует поток, поэтому из асинхронного кода
/// вызывается через `spawn_blocking`.
pub fn execute(
    script: &Compiled,
    input: &str,
    deadline: Instant,
    time_limit: Duration,
    host: impl Fn(String) -> Option<String> + 'static,
) -> Outcome {
    let failed = |message: String| Outcome::Failed(ScriptError::ours(message));
    let Ok(runtime) = Runtime::new() else {
        return failed("the script engine did not start".to_string());
    };
    runtime.set_memory_limit(MEMORY_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let Ok(context) = Context::full(&runtime) else {
        return failed("the script engine did not start".to_string());
    };
    context.with(|ctx| {
        let run = || -> rquickjs::Result<String> {
            let host = Function::new(ctx.clone(), move |ctx: Ctx<'_>, request: String| {
                // Ответа нет, если запрос пользователя уже прерван.
                host(request).ok_or_else(|| rquickjs::Exception::throw_message(&ctx, "the request was cancelled"))
            })?;
            ctx.globals().set("__host", host)?;
            let prelude: Function = ctx.eval_with_options(PRELUDE, options("prelude"))?;
            let finish: Function = prelude.call((input,))?;
            let _: Value = ctx.eval_with_options(script.code.as_str(), options(SCRIPT_NAME))?;
            finish.call(())
        };
        match run() {
            Ok(changes) => Outcome::Done(changes),
            Err(_) if Instant::now() >= deadline => failed(format!(
                "it was stopped: one save may spend at most {} seconds in triggers",
                time_limit.as_secs()
            )),
            Err(error) => {
                let caught = if error.is_exception() { Some(ctx.catch()) } else { None };
                describe(script, caught)
            }
        }
    })
}

fn options(name: &str) -> EvalOptions {
    let mut options = EvalOptions::default();
    options.filename = Some(name.to_string());
    options
}

/// Разбирает исключение: отказ через `fail()` или ошибка со строкой исходника.
fn describe(script: &Compiled, caught: Option<Value<'_>>) -> Outcome {
    let failed = |message: String| Outcome::Failed(ScriptError::ours(message));
    let Some(value) = caught else {
        return failed("the script returned something unexpected".to_string());
    };
    // Исключение «кончилась память» движку уже не из чего построить.
    if value.is_null() {
        return failed(format!("it needs more than {} MB of memory", MEMORY_LIMIT / 1024 / 1024));
    }
    let Some(object) = value.as_object() else {
        let text = value.ctx().json_stringify(&value).ok().flatten().and_then(|s| s.to_string().ok());
        return failed(format!("it threw {}", text.unwrap_or_else(|| "undefined".to_string())));
    };
    let code: Option<String> = object.get("code").unwrap_or_default();
    if code.as_deref() == Some("trigger_limit") {
        let stack: String = object.get("stack").unwrap_or_default();
        let line = position(&stack).and_then(|(line, column)| script.source_line(line, column));
        return Outcome::Limit(ScriptError { message: object.get("message").unwrap_or_default(), line, foreign: None });
    }
    if let Ok(rejected) = object.get::<_, Object>("rejected") {
        return Outcome::Rejected {
            message: rejected.get("message").unwrap_or_default(),
            field: rejected.get("field").unwrap_or_default(),
        };
    }
    let stack: String = object.get("stack").unwrap_or_default();
    let message: String = object.get("message").unwrap_or_else(|_| "unknown error".to_string());
    let line = position(&stack).and_then(|(line, column)| script.source_line(line, column));
    let foreign = if object.get("ours").unwrap_or(false) { object.get("foreign").unwrap_or_default() } else { Some(message.clone()) };
    let error = ScriptError { message, line, foreign };
    if object.get("nested").unwrap_or(false) { Outcome::Nested(error) } else { Outcome::Failed(error) }
}

/// Ближайшее к ошибке место в самом скрипте: `… (trigger:3:15)` -> (3, 15).
fn position(stack: &str) -> Option<(u32, u32)> {
    let marker = format!("{SCRIPT_NAME}:");
    stack.lines().find_map(|line| {
        let place = line.rsplit_once(&marker)?.1.trim_end_matches(')');
        let (line, column) = place.split_once(':')?;
        Some((line.parse().ok()?, column.parse().ok()?))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(source: &str) -> Outcome {
        run_with(source, r#"{"object":"account","timing":"before","event":"update","user":{"id":"U"},
            "record":{"id":"1","name":"Acme","revenue":10,"tags":["a"]},
            "old":{"id":"1","name":"Old","revenue":10,"tags":["a"]},"writable":["name","revenue","tags"]}"#)
    }

    fn run_with(source: &str, input: &str) -> Outcome {
        let limit = Duration::from_millis(500);
        let script = compile(source).unwrap_or_else(|e| panic!("{source}: {e}"));
        execute(&script, input, Instant::now() + limit, limit, |request| {
            Some(if request.contains("boom") {
                r#"{"error":{"message":"no such thing","code":"not_found","field":null}}"#.to_string()
            } else {
                format!(r#"{{"value":{{"id":"2","echo":{}}}}}"#, serde_json::to_string(&request).unwrap())
            })
        })
    }

    fn done(source: &str) -> serde_json::Value {
        match run(source) {
            Outcome::Done(record) => serde_json::from_str(&record).unwrap(),
            other => panic!("{source}: {other:?}"),
        }
    }

    fn failure(source: &str) -> (String, Option<usize>) {
        match run(source) {
            Outcome::Failed(e) => (e.message, e.line),
            other => panic!("{source}: {other:?}"),
        }
    }

    #[test]
    fn typescript_changes_the_record() {
        let source = "interface Named { name: string }\n\
                      const r: Named = record as Named;\n\
                      enum Tier { Big = 100 }\n\
                      if (changed('name')) record.name = r.name.toUpperCase();\n\
                      record.revenue = Tier.Big;\n\
                      record.tags!.push('b');\n\
                      if (!changed('id')) return;\n\
                      record.name = 'never';";
        assert_eq!(
            done(source),
            serde_json::json!({ "name": "ACME", "revenue": 100, "tags": ["a", "b"] })
        );
        assert_eq!(done("record.name = 'Acme'; record.tags = ['a']"), serde_json::json!({}));
        assert_eq!(done("record.name = undefined"), serde_json::json!({ "name": null }));
        assert_eq!(done("record.name = `${event} ${user.id} ${typeof Promise}`")["name"], "update U undefined");
    }

    #[test]
    fn syntax_errors_name_the_line() {
        let cases = [
            ("let a = 1;\nlet b = ;", 2, "Unexpected token"),
            ("let a = 1;\n\nlet a = 2;", 3, "already been declared"),
            ("let a = 1;\nconst x = await db.get('a', 'b');", 2, "return the result directly"),
            ("\nasync function f() {}", 2, "return the result directly"),
            ("const f = async () => 1;", 1, "return the result directly"),
            ("import x from 'y';", 1, "import and export"),
            ("let a = 1;\nexport const b = 2;", 2, "import and export"),
            ("export { x } from 'y';", 1, "import and export"),
            ("let a = 1;\nexport { a };", 2, "import and export"),
            ("export default 1;", 1, "import and export"),
        ];
        for (source, line, text) in cases {
            let e = compile(source).expect_err(source);
            assert!(e.message.contains(text) && e.line == Some(line), "{source}: {e:?}");
        }
    }

    #[test]
    fn runtime_errors_name_the_source_line() {
        // Интерфейс исчезает при компиляции, но номера строк остаются исходными.
        let types = "interface A {\n  x: number;\n}\n\n";
        for (code, text) in [
            ("record.nmae = 'x';", "unknown field \"nmae\""),
            ("const x = record.nmae;", "unknown field \"nmae\""),
            ("record.id = '2';", "\"id\" is read-only"),
            ("delete record.name;", "assign null"),
            ("old.name = 'x';", "previous values"),
            ("missing();", "missing is not defined"),
            ("changed('nmae');", "unknown field \"nmae\""),
            ("fail('');", "needs a message"),
            ("fail('x', 'nmae');", "unknown field \"nmae\""),
            ("db.get('boom', '1');", "no such thing"),
            ("db.get('a', '1').id = 5;", "use db.update"),
            ("db.query('a', { were: {} });", "unknown option \"were\""),
            ("db.query('a', { where: { x: undefined } });", "\"x\" is undefined"),
        ] {
            let (message, line) = failure(&format!("{types}{code}\nconst after = 1;\nafter;"));
            assert!(message.contains(text), "{code}: {message}");
            assert_eq!(line, Some(5), "{code}: {message}");
        }
        assert!(failure("record.revenue = 0 / 0;").0.contains("\"revenue\" is NaN"));
        assert!(failure("throw 5;").0.contains("it threw 5"));
        assert!(failure("record.name = '😀'.slice(0, 1);").0.contains("\"name\" has half of a character"));
        assert!(failure("db.insert('account', { name: 'a' + '😀'.slice(1) });").0.contains("half of a character"));
        assert_eq!(done("record.name = '😀'.slice(0, 2);")["name"], "😀");
        assert!(matches!(run("fail('😀'.slice(0, 1));"), Outcome::Rejected { .. } | Outcome::Failed(_)));
        assert!(failure("(function f() { f(); })()").0.contains("stack"));
    }

    #[test]
    fn errors_of_the_host_can_be_caught() {
        let record = done("try { db.get('boom', '1'); } catch (e: any) { record.name = e.code; }");
        assert_eq!(record["name"], "not_found");
    }

    #[test]
    fn fail_rejects_the_save() {
        match run("fail('Too small', 'revenue')") {
            Outcome::Rejected { message, field } => {
                assert_eq!((message.as_str(), field.as_deref()), ("Too small", Some("revenue")));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(run("fail('No')"), Outcome::Rejected { field: None, .. }));
    }

    #[test]
    fn time_and_memory_are_limited() {
        // Перехватить остановку скрипт не может.
        let (message, _) = failure("for (;;) { try { for (;;) {} } catch (e) {} }");
        assert!(message.contains("it was stopped"), "{message}");
        let (message, _) = failure("const a: unknown[] = []; for (;;) a.push(new Float64Array(1e6));");
        assert!(message.contains("memory"), "{message}");
        assert!(matches!(run("new ArrayBuffer(70 * 1024 * 1024)"), Outcome::Failed(_)), "over the limit at once");
        done("new ArrayBuffer(40 * 1024 * 1024)");
    }

    fn batch(source: &str, timing: &str, event: &str) -> Outcome {
        let writable = if timing == "before" { r#"["name","revenue"]"# } else { "null" };
        let old = if event == "insert" { "{}" } else { r#"{"1":{"id":"1","name":"Old","revenue":10},"2":{"id":"2","name":"Two","revenue":20}}"# };
        let records = if event == "insert" {
            r#"[{"id":null,"name":"Acme","revenue":10},{"id":null,"name":"Globex","revenue":20}]"#
        } else {
            r#"[{"id":"1","name":"Acme","revenue":10},{"id":"2","name":"Two","revenue":21}]"#
        };
        run_with(
            source,
            &format!(
                r#"{{"object":"account","timing":"{timing}","event":"{event}","scope":"batch","user":{{"id":"U"}},
                    "records":{records},"old":{old},"writable":{writable}}}"#
            ),
        )
    }

    fn report(outcome: Outcome) -> serde_json::Value {
        match outcome {
            Outcome::Done(report) => serde_json::from_str(&report).unwrap(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_batch_trigger_sees_all_records() {
        // Поля меняются у каждой записи, отказ не прерывает скрипт, повторный добавляет сообщение.
        let source = "for (const r of records) {
                          if (changed(r, 'name')) r.revenue = old[r.id!].revenue + 1;
                          if (changed(r, 'revenue') && r.revenue > 20) { fail(r, 'Too much', 'revenue'); fail(r, 'Really', 'name'); }
                      }
                      records[0].name = `${records.length} ${event}`;";
        assert_eq!(
            report(batch(source, "before", "update")),
            serde_json::json!({
                "changes": [{ "name": "2 update", "revenue": 11 }, {}],
                "rejected": [{ "index": 1, "messages": [{ "message": "Too much", "field": "revenue" }, { "message": "Really", "field": "name" }] }],
            })
        );
        // При создании `old` пуст, а изменилось всё, что задано.
        let source = "if (Object.keys(old).length !== 0 || !changed(records[1], 'name')) fail(records[0], 'wrong');
                      records[1].name = 'G';";
        assert_eq!(
            report(batch(source, "before", "insert")),
            serde_json::json!({ "changes": [{}, { "name": "G" }], "rejected": [] })
        );
    }

    #[test]
    fn a_batch_trigger_has_no_single_record() {
        for (source, text) in [
            ("record.name = 'x';", "use records"),
            ("const r = record;", "use records"),
            ("fail({ id: '1' }, 'No');", "must be one of records"),
            ("changed(records[0], 'nmae');", "unknown field \"nmae\""),
            ("fail(records[0], 'No', 'nmae');", "unknown field \"nmae\""),
            ("fail(records[0], '');", "needs a message"),
            ("records.push(records[0]);", "not extensible"),
            ("old['1'].name = 'x';", "previous values"),
        ] {
            match batch(source, "before", "update") {
                Outcome::Failed(e) => assert!(e.message.contains(text), "{source}: {e:?}"),
                other => panic!("{source}: {other:?}"),
            }
        }
        // После записи поля не меняются; исключение — не отказ одной записи.
        assert!(matches!(batch("records[0].name = 'x';", "after", "insert"), Outcome::Failed(_)));
        assert!(matches!(batch("throw new Error('all');", "after", "insert"), Outcome::Failed(_)));
        // Построчному `records` не дан.
        assert!(failure("records.length;").0.contains("records is not defined"));
    }

    #[test]
    fn host_errors_keep_the_index_and_the_limit() {
        let input = r#"{"object":"account","timing":"after","event":"insert","user":{},
            "record":{"id":"1","name":"Acme"},"old":null,"writable":null}"#;
        let limit = Duration::from_millis(500);
        let execute_with = |source: &str, answer: &'static str| {
            let script = compile(source).unwrap();
            execute(&script, input, Instant::now() + limit, limit, move |_| Some(answer.to_string()))
        };
        let answer = r#"{"error":{"message":"x is required","code":"required_field","field":"x","index":2}}"#;
        match execute_with("try { db.insert('a', [{}, {}, {}]); } catch (e: any) { fail(`${e.index} ${e.code}`); }", answer) {
            Outcome::Rejected { message, .. } => assert_eq!(message, "2 required_field"),
            other => panic!("{other:?}"),
        }
        let answer = r#"{"error":{"message":"one save may make at most 1000 db calls in triggers","code":"trigger_limit","field":null}}"#;
        match execute_with("\ndb.count('a');", answer) {
            Outcome::Limit(e) => assert_eq!(e.line, Some(2), "{e:?}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn arrays_go_to_the_host_as_one_call() {
        let input = r#"{"object":"account","timing":"after","event":"insert","user":{},
            "record":{"id":"1","name":"Acme"},"old":null,"writable":null}"#;
        let limit = Duration::from_millis(500);
        let script = compile(
            "const made = db.insert('contact', [{ last_name: 'A' }, { last_name: 'B' }]);
             const changed = db.update('contact', made.map((c) => ({ id: c.id, title: 'T' })));
             db.update('contact', '5', { title: 'U' });
             if (made.length !== 2 || changed[1].id !== 'B') fail('wrong');
             made[0].id = 'x';",
        )
        .unwrap();
        // Хост отвечает записями с Id, равным фамилии или Id в запросе.
        let requests = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let seen = requests.clone();
        let outcome = execute(&script, input, Instant::now() + limit, limit, move |request| {
            let request: serde_json::Value = serde_json::from_str(&request).unwrap();
            seen.borrow_mut().push(request.clone());
            let one = |v: &serde_json::Value| serde_json::json!({ "id": v.get("id").or(v.get("last_name")).cloned() });
            let value = match &request["values"] {
                serde_json::Value::Array(list) => list.iter().map(one).collect(),
                _ => one(&serde_json::json!({ "id": request["id"] })),
            };
            Some(serde_json::json!({ "value": value }).to_string())
        });
        // Записи из db.* не меняются через свойства.
        assert!(matches!(&outcome, Outcome::Failed(e) if e.message.contains("use db.update")), "{outcome:?}");
        let requests = requests.borrow();
        assert_eq!(requests.len(), 3, "{requests:?}");
        assert_eq!(requests[0]["op"], "insert");
        assert_eq!(requests[1], serde_json::json!({ "op": "update", "object": "contact",
            "values": [{ "id": "A", "title": "T" }, { "id": "B", "title": "T" }] }));
        assert_eq!(requests[2], serde_json::json!({ "op": "update", "object": "contact", "id": "5", "values": { "title": "U" } }));
    }

    #[test]
    fn a_saved_record_cannot_be_changed() {
        let input = r#"{"object":"account","timing":"after","event":"insert","user":{},
            "record":{"id":"1","name":"Acme","tags":["a"]},"old":null,"writable":null}"#;
        for source in ["record.name = 'x'", "record.tags.push('b')"] {
            assert!(matches!(run_with(source, input), Outcome::Failed(_)), "{source}");
        }
        assert!(matches!(run_with("if (old !== null || !changed('name')) fail('x')", input), Outcome::Done(_)));
    }
}
