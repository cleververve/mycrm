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
    let error = |message: &str, offset: Option<u32>| ScriptError {
        message: message.to_string(),
        line: offset.map(|o| line_at(source, o)),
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
    let failed = |message: String| Outcome::Failed(ScriptError { message, line: None });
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
    let failed = |message: String, line| Outcome::Failed(ScriptError { message, line });
    let Some(value) = caught else {
        return failed("the script returned something unexpected".to_string(), None);
    };
    // Исключение «кончилась память» движку уже не из чего построить.
    if value.is_null() {
        return failed(format!("it needs more than {} MB of memory", MEMORY_LIMIT / 1024 / 1024), None);
    }
    let Some(object) = value.as_object() else {
        let text = value.ctx().json_stringify(&value).ok().flatten().and_then(|s| s.to_string().ok());
        return failed(format!("it threw {}", text.unwrap_or_else(|| "undefined".to_string())), None);
    };
    if let Ok(rejected) = object.get::<_, Object>("rejected") {
        return Outcome::Rejected {
            message: rejected.get("message").unwrap_or_default(),
            field: rejected.get("field").unwrap_or_default(),
        };
    }
    let stack: String = object.get("stack").unwrap_or_default();
    let message: String = object.get("message").unwrap_or_else(|_| "unknown error".to_string());
    let line = position(&stack).and_then(|(line, column)| script.source_line(line, column));
    if object.get("nested").unwrap_or(false) {
        return Outcome::Nested(ScriptError { message, line });
    }
    failed(message, line)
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
