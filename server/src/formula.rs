//! Поля-формулы (MC-26, `docs/formula-fields.md`): разбор языка, проверка типов и перевод
//! в SQL.
//!
//! Язык — как в crmsf: `IF(amount > 1000, "Big", account_id.industry)`. Формула
//! переводится в выражение над строкой таблицы объекта (псевдоним `t`) и встаёт колонкой
//! в представление `crm.v_<объект>`, поэтому списки, фильтр, сортировка, правила и триггеры
//! видят её как обычное поле. Другая формула в тексте подставляется целиком: у неё нет
//! колонки, на которую можно сослаться.
//!
//! Правила перевода:
//!
//! - выражение никогда не отказывает при чтении (одна запись закрыла бы весь список): всё,
//!   что в SQL может быть ошибкой, — через `crm.fx_*` или `nullif`, итог тогда пуст;
//! - `Bool` никогда не NULL, пустой текст и NULL — одно и то же;
//! - в SQL попадают только имена из реестра и литералы, собранные здесь, — не текст формулы.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::attributes;
use crate::error::ApiError;
use crate::meta::quote_ident;

/// Символов в формуле.
const MAX_LENGTH: usize = 5000;
/// Вложенность выражений, в том числе длина цепочки `a + b + …`: глубже — риск
/// переполнить стек и здесь, и у PostgreSQL.
const MAX_DEPTH: usize = 150;
/// Формула в формуле в формуле…
const MAX_NESTING: usize = 10;
/// Ссылок в пути: `account_id.owner_id.name` — две.
const MAX_LINKS: usize = 5;
/// Символов в тексте, который даёт формула или склейка: лишнее отрезается. Иначе склейка
/// длинных полей не поместилась бы в память. То же число — в `crm.fx_substitute`.
const MAX_TEXT: usize = 100_000;
/// Длина готового SQL вместе с SQL всех подставленных формул: они подставляются целиком и множатся.
const MAX_SQL: usize = 60_000;

// ---------------------------------------------------------------------------
// Разбор
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Number(String),
    Text(String),
    /// Имя функции, константы или поля (путь через точку).
    Name(String),
    /// Знак операции, скобка или запятая.
    Sign(&'static str),
    End,
}

/// Ошибка формулы: что не так и где (номер символа с нуля).
#[derive(Debug, PartialEq)]
struct Problem {
    message: String,
    at: usize,
}

type Parsed<T> = Result<T, Problem>;

fn problem<T>(at: usize, message: impl Into<String>) -> Parsed<T> {
    Err(Problem { message: message.into(), at })
}

impl Problem {
    /// Ответ API: место — строкой и столбцом с единицы.
    fn into_error(self, source: &str) -> ApiError {
        let before: Vec<char> = source.chars().take(self.at).collect();
        let line = before.iter().filter(|c| **c == '\n').count() + 1;
        let column = before.iter().rev().take_while(|c| **c != '\n').count() + 1;
        invalid(format!("line {line}, column {column}: {}", self.message))
    }
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_formula", message.into()).with_field("formula")
}

/// Знаки языка: длинные раньше коротких.
const SIGNS: &[&str] =
    &["<>", "!=", "<=", ">=", "==", "&&", "||", "+", "-", "*", "/", "&", "=", "<", ">", "!", "(", ")", ","];

fn tokens(source: &str) -> Parsed<Vec<(Token, usize)>> {
    let chars: Vec<char> = source.chars().collect();
    let mut found = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let (c, start) = (chars[i], i);
        if c.is_whitespace() {
            i += 1;
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            let end = (i + 2..chars.len()).find(|&j| chars[j] == '*' && chars.get(j + 1) == Some(&'/'));
            i = end.ok_or(Problem { message: "the comment is not closed with */".into(), at: start })? + 2;
        } else if c == '"' || c == '\'' {
            let mut text = String::new();
            i += 1;
            loop {
                match chars.get(i) {
                    None => return problem(start, format!("the text is not closed with {c}")),
                    Some(&q) if q == c => break,
                    // \" \' \\ \n; иначе обратная черта — просто символ.
                    Some('\\') => {
                        match chars.get(i + 1) {
                            Some(&e @ ('"' | '\'' | '\\')) => text.push(e),
                            Some('n') => text.push('\n'),
                            _ => {
                                text.push('\\');
                                i -= 1;
                            }
                        }
                        i += 2;
                    }
                    Some('\0') => return problem(i, "unexpected character"),
                    Some(&other) => {
                        text.push(other);
                        i += 1;
                    }
                }
            }
            i += 1;
            found.push((Token::Text(text), start));
        } else if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(char::is_ascii_digit)) {
            let mut dots = 0;
            while let Some(&d) = chars.get(i).filter(|d| d.is_ascii_digit() || **d == '.') {
                dots += usize::from(d == '.');
                i += 1;
            }
            let number: String = chars[start..i].iter().collect();
            if dots > 1 || number.ends_with('.') || number.len() > 39 {
                return problem(start, format!("\"{number}\" is not a number"));
            }
            found.push((Token::Number(number), start));
        } else if c.is_ascii_alphabetic() || c == '_' {
            while chars.get(i).is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.')) {
                i += 1;
            }
            found.push((Token::Name(chars[start..i].iter().collect()), start));
        } else if let Some(sign) = SIGNS.iter().find(|s| s.chars().eq(chars[i..].iter().copied().take(s.len()))) {
            i += sign.len();
            found.push((Token::Sign(sign), start));
        } else {
            return problem(start, format!("unexpected character \"{c}\""));
        }
    }
    found.push((Token::End, chars.len()));
    Ok(found)
}

#[derive(Debug, Clone, PartialEq)]
struct Node {
    expr: Expr,
    /// Где в тексте: для сообщений об ошибках.
    at: usize,
    /// Высота поддерева: предел — [`MAX_DEPTH`].
    depth: usize,
}

#[derive(Debug, Clone, PartialEq)]
enum Expr {
    Number(String),
    Text(String),
    Bool(bool),
    Null,
    Field(String),
    /// Знак минус или отрицание.
    Unary(&'static str, Box<Node>),
    Binary(&'static str, Box<Node>, Box<Node>),
    /// Имя функции — прописными.
    Call(String, Vec<Node>),
}

struct Parser {
    tokens: Vec<(Token, usize)>,
    next: usize,
    nested: usize,
}

/// Двуместные операции от слабых к сильным; `&` — на уровне сложения.
const LEVELS: &[&[&str]] =
    &[&["||"], &["&&"], &["=", "==", "<>", "!="], &["<", ">", "<=", ">="], &["+", "-", "&"], &["*", "/"]];

fn parse(source: &str) -> Parsed<Node> {
    if source.chars().count() > MAX_LENGTH {
        return problem(0, format!("the formula is longer than {MAX_LENGTH} characters"));
    }
    let mut parser = Parser { tokens: tokens(source)?, next: 0, nested: 0 };
    if *parser.peek() == Token::End {
        return problem(0, "the formula is empty");
    }
    let node = parser.level(0)?;
    match parser.peek() {
        Token::End => Ok(node),
        other => {
            let type_token = shown(other);
            problem(parser.at(), format!("unexpected {type_token}: an operator is expected"))
        }
    }
}

/// Лексема в сообщении.
fn shown(token: &Token) -> String {
    match token {
        Token::Number(n) => format!("\"{n}\""),
        Token::Text(_) => "text".into(),
        Token::Name(n) => format!("\"{n}\""),
        Token::Sign(s) => format!("\"{s}\""),
        Token::End => "end of the formula".into(),
    }
}

impl Parser {
    fn peek(&self) -> &Token {
        &self.tokens[self.next].0
    }

    fn at(&self) -> usize {
        self.tokens[self.next].1
    }

    fn take(&mut self) -> (Token, usize) {
        let taken = self.tokens[self.next].clone();
        // Последняя — End: дальше неё не уходим.
        self.next = (self.next + 1).min(self.tokens.len() - 1);
        taken
    }

    fn accept(&mut self, signs: &[&str]) -> Option<(&'static str, usize)> {
        let found = match self.peek() {
            Token::Sign(s) if signs.contains(s) => (*s, self.at()),
            _ => return None,
        };
        self.take();
        Some(found)
    }

    fn expect(&mut self, sign: &str, why: &str) -> Parsed<()> {
        match self.accept(&[sign]) {
            Some(_) => Ok(()),
            None => {
                let type_token = shown(self.peek());
                problem(self.at(), format!("\"{sign}\" is expected {why}, not {type_token}"))
            }
        }
    }

    fn node(&self, expr: Expr, at: usize, children: usize) -> Parsed<Node> {
        let depth = children + 1;
        if depth > MAX_DEPTH {
            return problem(at, "the formula is too deeply nested: move a part of it into another formula field");
        }
        Ok(Node { expr, at, depth })
    }

    fn level(&mut self, level: usize) -> Parsed<Node> {
        let Some(signs) = LEVELS.get(level) else { return self.unary() };
        let mut left = self.level(level + 1)?;
        while let Some((sign, at)) = self.accept(signs) {
            let right = self.level(level + 1)?;
            let depth = left.depth.max(right.depth);
            left = self.node(Expr::Binary(sign, Box::new(left), Box::new(right)), at, depth)?;
        }
        Ok(left)
    }

    fn unary(&mut self) -> Parsed<Node> {
        // Скобки, аргументы и унарные знаки — рекурсия разбора: считаем её отдельно.
        self.nested += 1;
        if self.nested > MAX_DEPTH {
            return problem(self.at(), "the formula is too deeply nested: move a part of it into another formula field");
        }
        let node = match self.accept(&["-", "+", "!"]) {
            Some((sign, at)) => {
                let inner = self.unary()?;
                let depth = inner.depth;
                if sign == "+" { inner } else { self.node(Expr::Unary(sign, Box::new(inner)), at, depth)? }
            }
            None => self.primary()?,
        };
        self.nested -= 1;
        Ok(node)
    }

    fn primary(&mut self) -> Parsed<Node> {
        let (token, at) = self.take();
        match token {
            Token::Number(n) => self.node(Expr::Number(n), at, 0),
            Token::Text(t) => self.node(Expr::Text(t), at, 0),
            Token::Sign("(") => {
                let inner = self.level(0)?;
                self.expect(")", "to close the bracket")?;
                Ok(inner)
            }
            Token::Name(name) if *self.peek() == Token::Sign("(") => {
                self.take();
                let mut args = Vec::new();
                if self.accept(&[")"]).is_none() {
                    loop {
                        args.push(self.level(0)?);
                        if self.accept(&[","]).is_none() {
                            break;
                        }
                    }
                    self.expect(")", &format!("after the arguments of {}", name.to_uppercase()))?;
                }
                let depth = args.iter().map(|a| a.depth).max().unwrap_or(0);
                self.node(Expr::Call(name.to_uppercase(), args), at, depth)
            }
            Token::Name(name) => {
                let expr = match name.to_uppercase().as_str() {
                    "TRUE" => Expr::Bool(true),
                    "FALSE" => Expr::Bool(false),
                    "NULL" => Expr::Null,
                    _ => Expr::Field(name),
                };
                self.node(expr, at, 0)
            }
            other => {
                let type_token = shown(&other);
                problem(at, format!("unexpected {type_token}: a value is expected"))
            }
        }
    }
}

impl Node {
    /// Поля, названные в выражении, с местом первого упоминания.
    fn fields<'n>(&'n self, found: &mut BTreeMap<&'n str, usize>) {
        match &self.expr {
            Expr::Field(path) => {
                found.entry(path).or_insert(self.at);
            }
            Expr::Unary(_, a) => a.fields(found),
            Expr::Binary(_, a, b) => {
                a.fields(found);
                b.fields(found);
            }
            Expr::Call(name, args) => {
                args.iter().for_each(|a| a.fields(found));
                if name == AS_OF_TODAY {
                    DATING.iter().for_each(|field| {
                        found.entry(field).or_insert(self.at);
                    });
                }
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Поля объектов
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Field {
    field_type: String,
    references: Option<String>,
    scale: Option<i32>,
    formula: Option<Node>,
}

/// Поля `attr.<code>` лежат среди полей объекта под полным именем: ступень `attr` — не ссылка.
fn names(path: &str) -> Vec<&str> {
    let start = path.rfind(&format!("{}.", attributes::ATTR)).filter(|at| *at == 0 || path.as_bytes()[at - 1] == b'.');
    match start {
        Some(at) if !path[at + attributes::ATTR.len() + 1..].contains('.') => {
            path[..at].split('.').filter(|name| !name.is_empty()).chain([&path[at..]]).collect()
        }
        _ => path.split('.').collect(),
    }
}

/// Поля всех объектов, до которых дотягивается формула (и формулы внутри неё).
type Schema = HashMap<String, HashMap<String, Field>>;

/// Ступени пути: `account_id.owner_id.name` → (contact, account_id), (account, owner_id),
/// (app_user, name). Объекты по пути уже загружены.
fn steps<'s>(schema: &'s Schema, object: &str, path: &str, at: usize) -> Parsed<Vec<(String, String, &'s Field)>> {
    let names = names(path);
    if names.len() > MAX_LINKS + 1 {
        return problem(at, format!("\"{path}\" goes through more than {MAX_LINKS} lookups"));
    }
    let mut object = object.to_string();
    let mut found = Vec::with_capacity(names.len());
    for (n, name) in names.iter().enumerate() {
        let field = schema.get(&object).and_then(|fields| fields.get(*name));
        let field = field.ok_or_else(|| Problem { message: format!("{object} has no field \"{name}\""), at })?;
        found.push((object.clone(), name.to_string(), field));
        if n + 1 < names.len() {
            object = field.references.clone().ok_or_else(|| Problem {
                message: format!("\"{name}\" of {object} is not a lookup: it has no fields of its own"),
                at,
            })?;
        }
    }
    Ok(found)
}

async fn load_fields(conn: &mut PgConnection, object: &str) -> Result<HashMap<String, Field>, ApiError> {
    type Row = (String, String, Option<String>, Option<i32>, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT f.column_name, f.type, rc.relname::text, f.scale, x.expression
           FROM crm.field f
           LEFT JOIN pg_class rc ON rc.oid = f.references_rel
           LEFT JOIN crm.formula x ON x.object_rel = f.object_rel AND x.column_name = f.column_name
          WHERE f.object_rel = to_regclass('crm.' || quote_ident($1))
            -- Свои у каждого пользователя: их нет в таблице объекта.
            AND f.column_name NOT IN ('last_viewed_date', 'last_referenced_date')",
    )
    .bind(object)
    .fetch_all(&mut *conn)
    .await?;
    let mut attributes = Vec::new();
    if rows.iter().any(|(name, field_type, ..)| name == attributes::FIELD && field_type == attributes::FIELD_TYPE) {
        attributes = attributes::values_object(conn).await?.fields;
    }
    let attributes = attributes.into_iter().map(|f| {
        Ok((format!("{}.{}", attributes::ATTR, f.name), Field { field_type: f.field_type, references: None, scale: None, formula: None }))
    });
    rows.into_iter()
        .map(|(name, field_type, references, scale, expression)| {
            // Сохранённая формула уже разбиралась.
            let formula = expression.map(|e| parse(&e).map_err(|p| p.into_error(&e))).transpose()?;
            Ok((name, Field { field_type, references, scale, formula }))
        })
        .chain(attributes)
        .collect()
}

/// Загружает объекты, которые читает формула `node` объекта `object`, и всё, что читают
/// формулы, названные в ней.
async fn load_schema(conn: &mut PgConnection, object: &str, node: &Node, source: &str) -> Result<Schema, ApiError> {
    let mut schema = Schema::from([(object.to_string(), load_fields(conn, object).await?)]);
    let mut queue = vec![(object.to_string(), node.clone())];
    let mut seen = BTreeSet::new();
    while let Some((object, node)) = queue.pop() {
        let mut paths = BTreeMap::new();
        node.fields(&mut paths);
        for (path, at) in paths {
            // Объекты по пути — по одному: следующий известен только из предыдущего.
            let mut current = object.clone();
            for name in names(&path).into_iter().take(MAX_LINKS + 1) {
                if !schema.contains_key(&current) {
                    let fields = load_fields(conn, &current).await?;
                    schema.insert(current.clone(), fields);
                }
                match schema[&current].get(name).and_then(|f| f.references.clone()) {
                    Some(next) => current = next,
                    None => break,
                }
            }
            // Неизвестное поле назовёт перевод; у вложенной формулы его быть не может.
            let Ok(steps) = steps(&schema, &object, path, at) else { continue };
            let (owner, name, field) = steps.last().expect("a path has a field");
            if let Some(inner) = &field.formula
                && seen.insert((owner.clone(), name.clone()))
            {
                queue.push((owner.clone(), inner.clone()));
            }
        }
        if seen.len() > 200 {
            return Err(Problem { message: "the formula depends on more than 200 other formulas".into(), at: 0 }
                .into_error(source));
        }
    }
    Ok(schema)
}

// ---------------------------------------------------------------------------
// Перевод в SQL
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Type {
    Number,
    Text,
    Bool,
    Date,
    DateTime,
    /// Значения мульти-пиклиста: только `INCLUDES` и `ISBLANK`.
    List,
    /// `NULL`: подходит к любому типу.
    Null,
}

impl Type {
    fn shown(self) -> &'static str {
        match self {
            Type::Number => "a number",
            Type::Text => "text",
            Type::Bool => "true or false",
            Type::Date => "a date",
            Type::DateTime => "a date and time",
            Type::List => "a list of values",
            Type::Null => "blank",
        }
    }

    fn sql(self) -> &'static str {
        match self {
            Type::Number => "numeric",
            Type::Text | Type::Null => "text",
            Type::Bool => "boolean",
            Type::Date => "date",
            Type::DateTime => "timestamptz",
            Type::List => "text[]",
        }
    }
}

/// Тип результата формулы по типу поля.
fn result_type(field_type: &str) -> Option<Type> {
    Some(match field_type {
        "decimal" => Type::Number,
        "text" => Type::Text,
        "checkbox" => Type::Bool,
        "date" => Type::Date,
        "datetime" => Type::DateTime,
        _ => return None,
    })
}

struct Sql {
    sql: String,
    kind: Type,
}

struct Compiler<'s> {
    schema: &'s Schema,
    /// Номер следующего псевдонима связанной записи.
    aliases: usize,
    /// Длина SQL всех подставленных формул.
    size: usize,
}

/// Литерал `text`. NUL в формуле невозможен ([`tokens`]), обратная черта — обычный символ
/// (`standard_conforming_strings`).
fn quoted(text: &str) -> String {
    format!("'{}'::text", text.replace('\'', "''"))
}

/// Текст, в котором NULL — пустая строка.
fn blank_as_empty(sql: &str) -> String {
    format!("coalesce({sql}, '')")
}

impl Compiler<'_> {
    /// Формула целиком: проверяет тип результата и приводит значение к виду поля.
    fn whole(&mut self, object: &str, alias: &str, node: &Node, field_type: &str, scale: i32, nesting: usize) -> Parsed<Sql> {
        let kind = result_type(field_type)
            .ok_or_else(|| Problem { message: format!("a formula cannot give \"{field_type}\""), at: 0 })?;
        let value = self.node(object, alias, node, nesting)?;
        if value.kind != kind && value.kind != Type::Null {
            let (type_given, type_held) = (value.kind.shown(), kind.shown());
            return problem(node.at, format!("the formula gives {type_given}, but the field holds {type_held}"));
        }
        let value = cast(value, kind);
        let sql = match kind {
            Type::Number => format!("crm.fx_round({}, {scale})", value.sql),
            Type::Text => format!("nullif(left({}, {MAX_TEXT}), '')", value.sql),
            _ => value.sql,
        };
        self.size += sql.len();
        if self.size > MAX_SQL {
            return problem(0, "the formula is too large together with the formulas it uses");
        }
        Ok(Sql { sql, kind })
    }

    fn node(&mut self, object: &str, alias: &str, node: &Node, nesting: usize) -> Parsed<Sql> {
        let at = node.at;
        let done = |kind: Type, sql: String| Ok(Sql { sql, kind });
        match &node.expr {
            Expr::Number(n) => done(Type::Number, format!("{n}::numeric")),
            Expr::Text(t) => done(Type::Text, quoted(t)),
            Expr::Bool(b) => done(Type::Bool, b.to_string()),
            Expr::Null => done(Type::Null, "NULL::text".into()),
            Expr::Field(path) => self.field(object, alias, path, at, nesting),
            Expr::Unary(sign, inner) => {
                let inner_sql = self.node(object, alias, inner, nesting)?;
                if *sign == "!" {
                    return done(Type::Bool, format!("(NOT {})", want(inner_sql, Type::Bool, inner.at, "!")?));
                }
                done(Type::Number, format!("(- {})", want(inner_sql, Type::Number, inner.at, "-")?))
            }
            Expr::Binary(sign, left, right) => {
                let a = self.node(object, alias, left, nesting)?;
                let b = self.node(object, alias, right, nesting)?;
                binary(sign, a, b, at, left.at, right.at)
            }
            Expr::Call(name, args) if name == AS_OF_TODAY => match args.as_slice() {
                [Node { expr: Expr::Field(path), at, .. }] => {
                    // За ссылкой уже есть готовое поле: его и подсказать.
                    if path.contains('.')
                        && let Some((owner, field, _)) = steps(self.schema, object, path, *at)?.last()
                        && is_dated(owner, field)
                    {
                        return problem(*at, format!("ASOFTODAY works only with fields of the subscription itself: here use {path}_today instead"));
                    }
                    as_of_today(object, alias, path, *at)
                }
                _ => problem(at, "ASOFTODAY needs one argument: a field"),
            },
            Expr::Call(name, args) => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push((self.node(object, alias, arg, nesting)?, arg.at));
                }
                call(name, values, at)
            }
        }
    }

    /// Поле самой записи или записи за ссылками. Запись за ссылкой читается подзапросом
    /// мимо прав (решение пользователя: доступ решают права на саму формулу); удалённая — пуста.
    fn field(&mut self, object: &str, alias: &str, path: &str, at: usize, nesting: usize) -> Parsed<Sql> {
        let schema = self.schema;
        let steps = steps(schema, object, path, at)?;
        let (last_object, name, field) = steps.last().expect("a path has a field");
        let mut wrap: Option<(String, String)> = None;
        let mut current = alias.to_string();
        for (owner, link, _) in &steps[..steps.len() - 1] {
            let next = format!("r{}", self.aliases);
            self.aliases += 1;
            let target = schema[owner][link].references.as_deref().expect("a link refers to an object");
            let link = format!("{current}.{}", quote_ident(link));
            let id = match wrap.take() {
                // Ссылка самой записи; дальше — ссылка, прочитанная подзапросом.
                None => link,
                Some((_, tail)) => format!("(SELECT {link} {tail})"),
            };
            let from = format!("FROM crm.{} {next} WHERE {next}.id = {id} AND NOT {next}.is_deleted", quote_ident(target));
            wrap = Some((next.clone(), from));
            current = next;
        }
        let value = match &field.formula {
            Some(inner) => {
                if nesting >= MAX_NESTING {
                    return problem(at, format!("\"{path}\" is a formula nested more than {MAX_NESTING} levels deep"));
                }
                // Ошибка внутри чужой формулы — о ней, а не о месте в этой.
                self.whole(last_object, &current, inner, &field.field_type, field.scale.unwrap_or(0), nesting + 1)
                    .map_err(|p| Problem { message: format!("formula field \"{path}\": {}", p.message), at })?
            }
            None => match name.strip_prefix(&format!("{}.", attributes::ATTR)) {
                Some(code) => {
                    let values = format!("{current}.{}", quote_ident(attributes::FIELD));
                    stored(&attributes::value_sql(&values, code, &field.field_type), &field.field_type)
                }
                None => stored(&format!("{current}.{}", quote_ident(name)), &field.field_type),
            }
                .ok_or_else(|| Problem { message: format!("\"{path}\" cannot be used in a formula"), at })?,
        };
        Ok(match wrap {
            None => value,
            Some((_, from)) => {
                let sql = format!("(SELECT {} {from})", value.sql);
                // Нет связанной записи — флажок не отмечен.
                Sql { sql: if value.kind == Type::Bool { format!("coalesce({sql}, false)") } else { sql }, kind: value.kind }
            }
        })
    }
}

/// Поля подписки, у которых есть история изменений (`crm.subscription_change`).
const DATED: [&str; 3] = ["quantity", "unit_price", "period_total"];
const AS_OF_TODAY: &str = "ASOFTODAY";
/// Что ещё читает `ASOFTODAY`, хотя в формуле этого не видно.
const DATING: [&str; 4] = ["start_date", "end_date", "cancelled_on", "changed_on"];

fn is_dated(object: &str, field: &str) -> bool {
    object == "subscription" && DATED.contains(&field)
}

/// Значение поля подписки, которое действует сегодня; подписка не действует — пусто (условие — как у `is_in_effect`).
/// Сама она хранит последнее принятое, а оно может быть с будущего дня: тогда — из истории, по которой считаются и счета.
/// Изменения идут по порядку дней, в один день верно последнее. Нужного дня в истории нет — значение самой подписки.
fn as_of_today(object: &str, alias: &str, field: &str, at: usize) -> Parsed<Sql> {
    if !is_dated(object, field) {
        return problem(at, "ASOFTODAY works only with quantity, unit_price and period_total of a subscription");
    }
    // День считается один раз на запрос, а не на каждую строку: на 100 тыс. подписок это вдвое быстрее `TODAY()`.
    let today = "(SELECT crm.local_date(now()))";
    // Знаков — как у самого поля: в истории сумма точная.
    let places = if field == "unit_price" { 6 } else { 2 };
    let sql = format!(
        "(CASE WHEN {alias}.start_date <= {today} AND coalesce({alias}.end_date >= {today}, true) \
         AND coalesce({alias}.cancelled_on > {today}, true) \
         THEN CASE WHEN {alias}.changed_on > {today} THEN coalesce((SELECT round(h.{field}, {places}) FROM crm.subscription_change h \
         WHERE h.subscription_id = {alias}.id AND h.changed_on <= {today} ORDER BY h.version DESC LIMIT 1), {alias}.{field}) \
         ELSE {alias}.{field} END END)::numeric"
    );
    Ok(Sql { sql, kind: Type::Number })
}

/// Значение колонки. Даты вне годов 1–9999, бесконечные в том числе, пусты: арифметика и
/// перевод в текст по ним — ошибка.
fn stored(column: &str, field_type: &str) -> Option<Sql> {
    let (kind, sql) = match field_type {
        // Id хранятся с правилами сравнения "C", остальной текст — с обычными: вместе их не сравнить.
        "text" | "textarea" | "picklist" | "autonumber" | "id" | "lookup" | "masterdetail" => {
            (Type::Text, format!("({column}::text COLLATE \"default\")"))
        }
        "integer" | "decimal" => (Type::Number, format!("{column}::numeric")),
        "checkbox" => (Type::Bool, format!("coalesce({column}, false)")),
        "date" => (Type::Date, format!("(CASE WHEN {column} BETWEEN '0001-01-01' AND '9999-12-31' THEN {column} END)")),
        "datetime" => (
            Type::DateTime,
            format!("(CASE WHEN {column} BETWEEN '0001-01-01 00:00Z' AND '9999-12-31 23:59:59.999999Z' THEN {column} END)"),
        ),
        "multipicklist" => (Type::List, column.to_string()),
        _ => return None,
    };
    Some(Sql { sql, kind })
}

/// `NULL` получает нужный тип; остальное остаётся как есть.
fn cast(value: Sql, kind: Type) -> Sql {
    match value.kind {
        Type::Null if kind == Type::Bool => Sql { sql: "false".into(), kind },
        Type::Null => Sql { sql: format!("NULL::{}", kind.sql()), kind },
        _ => value,
    }
}

/// Аргумент нужного типа.
fn want(value: Sql, kind: Type, at: usize, whose: &str) -> Parsed<String> {
    if value.kind != kind && value.kind != Type::Null {
        let (type_needed, type_given) = (kind.shown(), value.kind.shown());
        return problem(at, format!("{whose} needs {type_needed}, not {type_given}"));
    }
    Ok(cast(value, kind).sql)
}

/// Значение текстом, как его даёт `TEXT()`.
fn as_text(value: Sql, at: usize, whose: &str) -> Parsed<String> {
    Ok(match value.kind {
        Type::Text | Type::Null => value.sql,
        Type::Number => format!("trim_scale({})::text", value.sql),
        Type::Date => format!("to_char({}::timestamp, 'YYYY-MM-DD')", value.sql),
        Type::DateTime => format!("to_char({} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS\"Z\"')", value.sql),
        Type::Bool | Type::List => {
            let type_given = value.kind.shown();
            return problem(at, format!("{whose} cannot turn {type_given} into text"));
        }
    })
}

/// Общий тип значений (`IF`, `CASE`, `MAX`…); все NULL — `Null`.
fn common(values: &[(Sql, usize)], whose: &str) -> Parsed<Type> {
    let mut kind = Type::Null;
    for (value, at) in values {
        if value.kind == Type::Null {
            continue;
        }
        if kind == Type::Null {
            kind = value.kind;
        } else if kind != value.kind {
            let (type_one, type_other) = (kind.shown(), value.kind.shown());
            return problem(*at, format!("{whose} mixes {type_one} and {type_other}"));
        }
    }
    if kind == Type::List {
        return problem(values[0].1, format!("{whose} cannot use a multi-select picklist: use INCLUDES"));
    }
    Ok(kind)
}

fn equal(a: Sql, b: Sql, at: usize, whose: &str) -> Parsed<String> {
    let pair = [(a, at), (b, at)];
    let kind = common(&pair, whose)?;
    let [a, b] = pair.map(|(value, _)| cast(value, kind).sql);
    Ok(match kind {
        Type::Text | Type::Null => format!("({} = {})", blank_as_empty(&a), blank_as_empty(&b)),
        Type::Bool => format!("({a} = {b})"),
        _ => format!("({a} IS NOT DISTINCT FROM {b})"),
    })
}

fn binary(sign: &str, a: Sql, b: Sql, at: usize, left: usize, right: usize) -> Parsed<Sql> {
    use Type::{Bool, Date, DateTime, Null, Number, Text};
    let whose = format!("\"{sign}\"");
    let done = |kind: Type, sql: String| Ok(Sql { sql, kind });
    let mismatch = |a: Type, b: Type| {
        let (type_left, type_right) = (a.shown(), b.shown());
        problem(at, format!("{whose} cannot be used between {type_left} and {type_right}"))
    };
    match sign {
        "||" | "&&" => {
            let word = if sign == "||" { "OR" } else { "AND" };
            let (a, b) = (want(a, Bool, left, &whose)?, want(b, Bool, right, &whose)?);
            done(Bool, format!("({a} {word} {b})"))
        }
        "=" | "==" => done(Bool, equal(a, b, at, &whose)?),
        "<>" | "!=" => done(Bool, format!("(NOT {})", equal(a, b, at, &whose)?)),
        "<" | ">" | "<=" | ">=" => match (a.kind, b.kind) {
            (x, y) if x == y && matches!(x, Number | Date | DateTime) => {
                done(Bool, format!("coalesce({} {sign} {}, false)", a.sql, b.sql))
            }
            (x, y) => mismatch(x, y),
        },
        "&" => {
            let (a, b) = (as_text(a, left, &whose)?, as_text(b, right, &whose)?);
            done(Text, joined(&a, &b))
        }
        "+" => match (a.kind, b.kind) {
            (Text, Text) => done(Text, joined(&a.sql, &b.sql)),
            (day @ (Date | DateTime), Number) => done(day, format!("crm.fx_add_days({}, {})", a.sql, b.sql)),
            (Number, day @ (Date | DateTime)) => done(day, format!("crm.fx_add_days({}, {})", b.sql, a.sql)),
            (Number | Null, Number | Null) => arithmetic(sign, a, b),
            (x, y) => mismatch(x, y),
        },
        "-" => match (a.kind, b.kind) {
            (Date, Date) => done(Number, format!("({} - {})::numeric", a.sql, b.sql)),
            (DateTime, DateTime) => done(Number, format!("(extract(epoch FROM {} - {}) / 86400)", a.sql, b.sql)),
            (day @ (Date | DateTime), Number) => done(day, format!("crm.fx_add_days({}, - {})", a.sql, b.sql)),
            (Number | Null, Number | Null) => arithmetic(sign, a, b),
            (x, y) => mismatch(x, y),
        },
        _ => match (a.kind, b.kind) {
            (Number | Null, Number | Null) => arithmetic(sign, a, b),
            (x, y) => mismatch(x, y),
        },
    }
}

fn joined(a: &str, b: &str) -> String {
    format!("left({} || {}, {MAX_TEXT})", blank_as_empty(a), blank_as_empty(b))
}

fn arithmetic(sign: &str, a: Sql, b: Sql) -> Parsed<Sql> {
    let (a, b) = (cast(a, Type::Number).sql, cast(b, Type::Number).sql);
    let sql = if sign == "/" { format!("({a} / nullif({b}, 0))") } else { format!("({a} {sign} {b})") };
    Ok(Sql { sql, kind: Type::Number })
}

/// Функции и сколько у них аргументов (наименьшее и наибольшее).
const FUNCTIONS: &[(&str, usize, usize)] = &[
    ("IF", 3, 3), ("CASE", 4, 199), ("AND", 1, 99), ("OR", 1, 99), ("NOT", 1, 1),
    ("ISBLANK", 1, 1), ("ISNULL", 1, 1), ("BLANKVALUE", 2, 2), ("NULLVALUE", 2, 2), ("ISNUMBER", 1, 1),
    ("ISPICKVAL", 2, 2), ("INCLUDES", 2, 2),
    ("TODAY", 0, 0), ("NOW", 0, 0), ("DATE", 3, 3), ("DATEVALUE", 1, 1), ("ADDMONTHS", 2, 2), ("ASOFTODAY", 1, 1),
    ("YEAR", 1, 1), ("MONTH", 1, 1), ("DAY", 1, 1), ("WEEKDAY", 1, 1),
    ("ABS", 1, 1), ("ROUND", 2, 2), ("FLOOR", 1, 1), ("CEILING", 1, 1), ("MFLOOR", 1, 1), ("MCEILING", 1, 1), ("MOD", 2, 2), ("SQRT", 1, 1),
    ("MIN", 1, 99), ("MAX", 1, 99), ("VALUE", 1, 1),
    ("TEXT", 1, 1), ("LEN", 1, 1), ("LEFT", 2, 2), ("RIGHT", 2, 2), ("MID", 3, 3), ("LOWER", 1, 1),
    ("UPPER", 1, 1), ("TRIM", 1, 1), ("CONTAINS", 2, 2), ("BEGINS", 2, 2), ("FIND", 2, 3),
    ("SUBSTITUTE", 3, 3), ("LPAD", 2, 3), ("RPAD", 2, 3),
];

fn call(name: &str, args: Vec<(Sql, usize)>, at: usize) -> Parsed<Sql> {
    use Type::{Bool, Date, DateTime, List, Null, Number, Text};
    let Some((_, least, most)) = FUNCTIONS.iter().find(|(f, _, _)| *f == name) else {
        return problem(at, format!("unknown function {name}"));
    };
    if !(*least..=*most).contains(&args.len()) {
        let needed = if least == most { least.to_string() } else { format!("{least} or more") };
        let given = args.len();
        let message = if *least == 1 { format!("{name} needs {needed} argument, not {given}") } else { format!("{name} needs {needed} arguments, not {given}") };
        return problem(at, message);
    }
    let done = |kind: Type, sql: String| Ok(Sql { sql, kind });
    let count = args.len();
    let mut args = args.into_iter();
    // Следующий аргумент нужного типа.
    macro_rules! arg {
        ($kind:expr) => {{
            let (value, at) = args.next().expect("the number of arguments is checked");
            want(value, $kind, at, name)?
        }};
    }
    match name {
        "IF" => {
            let condition = arg!(Bool);
            let values: Vec<_> = args.collect();
            let kind = common(&values, name)?;
            let [a, b]: [String; 2] =
                values.into_iter().map(|(v, _)| cast(v, kind).sql).collect::<Vec<_>>().try_into().expect("two values");
            done(kind, format!("(CASE WHEN {condition} THEN {a} ELSE {b} END)"))
        }
        // CASE(значение, что1, итог1, что2, итог2, …, иначе)
        "CASE" => {
            if count % 2 == 1 {
                return problem(at, "CASE needs pairs of a value and a result, then the result for everything else");
            }
            let (mut tests, mut results) = (Vec::new(), Vec::new());
            for (n, value) in args.enumerate() {
                if n == 0 || (n % 2 == 1 && n + 1 < count) { tests.push(value) } else { results.push(value) }
            }
            let (test_kind, kind) = (common(&tests, name)?, common(&results, name)?);
            // Сравниваются текстом: пустое равно пустому, как у `=`, а NULL в SQL не равен ничему.
            let test = |value: Sql| match test_kind {
                Text | Null => blank_as_empty(&value.sql),
                Bool => cast(value, Bool).sql,
                Number => blank_as_empty(&format!("trim_scale({})::text", cast(value, Number).sql)),
                _ => blank_as_empty(&format!("{}::text", cast(value, test_kind).sql)),
            };
            let mut tests = tests.into_iter().map(|(v, _)| test(v));
            let mut results = results.into_iter().map(|(v, _)| cast(v, kind).sql);
            let mut sql = format!("(CASE {}", tests.next().expect("the value to compare"));
            for when in tests {
                sql.push_str(&format!(" WHEN {when} THEN {}", results.next().expect("a result for every value")));
            }
            sql.push_str(&format!(" ELSE {} END)", results.next().expect("the last result")));
            done(kind, sql)
        }
        "AND" | "OR" => {
            let parts = args.map(|(v, at)| want(v, Bool, at, name)).collect::<Parsed<Vec<_>>>()?;
            done(Bool, format!("({})", parts.join(&format!(" {name} "))))
        }
        "NOT" => done(Bool, format!("(NOT {})", arg!(Bool))),
        "ISBLANK" | "ISNULL" => {
            let (value, at) = args.next().expect("one argument");
            match value.kind {
                Text | Null => done(Bool, format!("({} = '')", blank_as_empty(&value.sql))),
                List => done(Bool, format!("(coalesce(cardinality({}), 0) = 0)", value.sql)),
                Bool => problem(at, format!("{name} cannot be used with a checkbox: it is always true or false")),
                _ => done(Bool, format!("({} IS NULL)", value.sql)),
            }
        }
        "BLANKVALUE" | "NULLVALUE" => {
            let values: Vec<_> = args.collect();
            let kind = common(&values, name)?;
            let mut sql = values.into_iter().map(|(v, _)| cast(v, kind).sql);
            let (value, instead) = (sql.next().expect("a value"), sql.next().expect("a replacement"));
            let value = if kind == Text { format!("nullif({value}, '')") } else { value };
            done(kind, format!("coalesce({value}, {instead})"))
        }
        "ISNUMBER" => done(Bool, format!("(crm.fx_number({}) IS NOT NULL)", arg!(Text))),
        "ISPICKVAL" => {
            let (value, value_at) = args.next().expect("two arguments");
            if value.kind == List {
                return problem(value_at, "ISPICKVAL cannot use a multi-select picklist: use INCLUDES");
            }
            let a = want(value, Text, value_at, name)?;
            done(Bool, format!("({} = {})", blank_as_empty(&a), blank_as_empty(&arg!(Text))))
        }
        "INCLUDES" => {
            let (list, value) = (arg!(List), arg!(Text));
            done(Bool, format!("coalesce({value} = ANY (({list})::text[]), false)"))
        }
        "TODAY" => done(Date, "crm.local_date(now())".into()),
        "NOW" => done(DateTime, "now()".into()),
        "DATE" => done(Date, format!("crm.fx_date({}, {}, {})", arg!(Number), arg!(Number), arg!(Number))),
        "DATEVALUE" => {
            let (value, at) = args.next().expect("one argument");
            match value.kind {
                DateTime => done(Date, format!("crm.local_date({})", value.sql)),
                Date => Ok(value),
                _ => done(Date, format!("crm.fx_date_of({})", want(value, Text, at, name)?)),
            }
        }
        "ADDMONTHS" => done(Date, format!("crm.fx_add_months({}, {})", arg!(Date), arg!(Number))),
        "YEAR" | "MONTH" | "DAY" => done(Number, format!("extract({name} FROM {})", arg!(Date))),
        // Воскресенье — 1, как в crmsf.
        "WEEKDAY" => done(Number, format!("(extract(DOW FROM {}) + 1)", arg!(Date))),
        "ABS" => done(Number, format!("abs({})", arg!(Number))),
        // `trunc` с одним аргументом — функция на SQL: вложенную планировщик раскрывает долго.
        // Как в crmsf: FLOOR — к нулю, CEILING — от нуля; MFLOOR и MCEILING — вниз и вверх.
        "FLOOR" => done(Number, format!("trunc({}, 0)", arg!(Number))),
        "CEILING" => done(Number, format!("crm.fx_ceiling({})", arg!(Number))),
        "MFLOOR" => done(Number, format!("floor({})", arg!(Number))),
        "MCEILING" => done(Number, format!("ceil({})", arg!(Number))),
        "ROUND" => {
            done(Number, format!("round({}, crm.fx_int({}, -38, 38))", arg!(Number), arg!(Number)))
        }
        "MOD" => done(Number, format!("mod({}, nullif({}, 0))", arg!(Number), arg!(Number))),
        "SQRT" => done(Number, format!("crm.fx_sqrt({})", arg!(Number))),
        "MIN" | "MAX" => {
            let values: Vec<_> = args.collect();
            let kind = common(&values, name)?;
            if !matches!(kind, Number | Date | DateTime) {
                let type_given = kind.shown();
                return problem(at, format!("{name} compares numbers or dates, not {type_given}"));
            }
            let values: Vec<_> = values.into_iter().map(|(v, _)| cast(v, kind).sql).collect();
            done(kind, format!("{}({})", if name == "MIN" { "least" } else { "greatest" }, values.join(", ")))
        }
        "VALUE" => done(Number, format!("crm.fx_number({})", arg!(Text))),
        "TEXT" => {
            let (value, at) = args.next().expect("one argument");
            done(Text, as_text(value, at, name)?)
        }
        "LEN" => done(Number, format!("length({})::numeric", blank_as_empty(&arg!(Text)))),
        "LEFT" | "RIGHT" => {
            let (text, count) = (arg!(Text), arg!(Number));
            done(Text, format!("{}({text}, crm.fx_int({count}, 0, {MAX_TEXT}))", name.to_lowercase()))
        }
        "MID" => done(
            Text,
            format!(
                "substr({}, crm.fx_int({}, 1, 10000000), crm.fx_int({}, 0, {MAX_TEXT}))",
                arg!(Text), arg!(Number), arg!(Number)
            ),
        ),
        "LOWER" | "UPPER" => done(Text, format!("{}({})", name.to_lowercase(), arg!(Text))),
        "TRIM" => done(Text, format!("btrim({})", arg!(Text))),
        "CONTAINS" | "BEGINS" => {
            let (text, part) = (blank_as_empty(&arg!(Text)), blank_as_empty(&arg!(Text)));
            done(Bool, if name == "BEGINS" { format!("starts_with({text}, {part})") } else { format!("(strpos({text}, {part}) > 0)") })
        }
        // FIND(что, где[, с какого места]): место с единицы, нет — 0.
        "FIND" => {
            let (part, text) = (arg!(Text), arg!(Text));
            let start = if count == 3 { arg!(Number) } else { "1".into() };
            done(Number, format!("coalesce(crm.fx_find({part}, {text}, {start}), 0)"))
        }
        "SUBSTITUTE" => done(Text, format!("crm.fx_substitute({}, {}, {})", arg!(Text), arg!(Text), arg!(Text))),
        "LPAD" | "RPAD" => {
            let (text, length) = (arg!(Text), arg!(Number));
            let pad = if count == 3 { arg!(Text) } else { "' '".into() };
            done(
                Text,
                format!(
                    "{}({text}, crm.fx_int({length}, 0, 1000), {})",
                    name.to_lowercase(),
                    blank_as_empty(&pad)
                ),
            )
        }
        _ => problem(at, format!("unknown function {name}")),
    }
}

// ---------------------------------------------------------------------------
// Проверка, сохранение и пересборка
// ---------------------------------------------------------------------------

/// Формула, готовая к записи.
pub struct Compiled {
    sql: String,
    /// Поля, названные в тексте, вместе со ссылками по пути: (объект, поле).
    used: BTreeSet<(String, String)>,
}

impl Compiled {
    /// Выражение над записью псевдонима `t`.
    pub fn sql(&self) -> &str {
        &self.sql
    }

    /// Поля, названные в тексте, вместе со ссылками по пути: (объект, поле).
    pub fn used(&self) -> &BTreeSet<(String, String)> {
        &self.used
    }
}

/// Разбирает формулу поля `name` объекта `object` и переводит её в SQL.
pub async fn compile(
    conn: &mut PgConnection,
    object: &str,
    expression: &str,
    field_type: &str,
    scale: Option<i32>,
) -> Result<Compiled, ApiError> {
    let node = parse(expression).map_err(|p| p.into_error(expression))?;
    let schema = load_schema(conn, object, &node, expression).await?;
    let mut compiler = Compiler { schema: &schema, aliases: 0, size: 0 };
    let compiled = compiler
        .whole(object, "t", &node, field_type, scale.unwrap_or(0), 0)
        .map_err(|p| p.into_error(expression))?;
    let mut used = BTreeSet::new();
    let mut paths = BTreeMap::new();
    node.fields(&mut paths);
    for (path, at) in paths {
        let steps = steps(&schema, object, path, at).map_err(|p| p.into_error(expression))?;
        used.extend(steps.into_iter().map(|(object, name, _)| {
            // В реестре полей атрибуты — одно поле.
            let attribute = name.starts_with(&format!("{}.", attributes::ATTR));
            (object, if attribute { attributes::FIELD.to_string() } else { name })
        }));
    }
    Ok(Compiled { sql: compiled.sql, used })
}

/// Правки формул идут по очереди: иначе две, проверенные порознь, замкнули бы круг.
pub async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.formula'))").execute(conn).await?;
    Ok(())
}

/// Записывает формулу поля, пересобирает формулы, которые её читают, и представления всех
/// затронутых объектов. Перед ним — [`lock`].
pub async fn save(conn: &mut PgConnection, object: &str, name: &str, expression: &str) -> Result<(), ApiError> {
    let changed = (object.to_string(), name.to_string());
    let mut expression = expression.to_string();
    refuse_cycle(conn, &changed, &expression).await?;
    // Сначала сама формула, затем читающие её: каждая — после тех, что читает она.
    let mut order = vec![changed];
    order.extend(readers(conn, object, name).await?);
    let mut objects = BTreeSet::new();
    for (n, (object, name)) in order.iter().enumerate() {
        let (field_type, scale, stored): (String, Option<i32>, Option<String>) = sqlx::query_as(
            "SELECT f.type, f.scale, x.expression FROM crm.field f
               LEFT JOIN crm.formula x ON x.object_rel = f.object_rel AND x.column_name = f.column_name
              WHERE f.object_rel = ('crm.' || quote_ident($1))::regclass AND f.column_name = $2",
        )
        .bind(object)
        .bind(name)
        .fetch_one(&mut *conn)
        .await?;
        if n > 0 {
            expression = stored.unwrap_or_default();
        }
        let compiled = compile(conn, object, &expression, &field_type, scale).await.map_err(|e| {
            if n == 0 { e } else { invalid(format!("formula field \"{name}\" of {object} uses this field: {}", e.message)) }
        })?;
        let (rels, columns): (Vec<String>, Vec<String>) =
            compiled.used.into_iter().map(|(o, c)| (format!("crm.{}", quote_ident(&o)), c)).unzip();
        sqlx::query("SELECT crm.set_formula(('crm.' || quote_ident($1))::regclass, $2, $3, $4, $5::text[]::regclass[], $6)")
            .bind(object)
            .bind(name)
            .bind(&expression)
            .bind(&compiled.sql)
            .bind(rels)
            .bind(columns)
            .execute(&mut *conn)
            .await?;
        objects.insert(object.clone());
    }
    if let Some(rule) = crate::price_rules::circular(conn).await? {
        return Err(invalid(format!("{rule} uses this field, so it cannot depend on what rules set")));
    }
    if let Some((process, _)) = crate::approval_processes::moving(conn).await? {
        return Err(invalid(format!("approval process \"{process}\" uses this field, so it cannot depend on TODAY() or NOW()")));
    }
    for object in objects {
        sqlx::query("SELECT crm.refresh_object_view(('crm.' || quote_ident($1))::regclass)")
            .bind(object)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Кусок SQL ` || {формулы объекта}` к JSON записи, собранной не из представления
/// (псевдоним `t`): формулы считаются по её значениям. Нет формул — пусто.
pub async fn recalculated(conn: &mut PgConnection, object: &str) -> Result<String, ApiError> {
    Ok(values(conn, object).await?.map(|formulas| format!(" || {formulas}")).unwrap_or_default())
}

/// Выражение SQL: JSON со значениями всех формул объекта для записи `t`. `None` — формул нет.
pub async fn values(conn: &mut PgConnection, object: &str) -> Result<Option<String>, ApiError> {
    let formulas: Vec<(String, String)> = sqlx::query_as(
        "SELECT column_name, sql FROM crm.formula WHERE object_rel = ('crm.' || quote_ident($1))::regclass
          ORDER BY column_name",
    )
    .bind(object)
    .fetch_all(conn)
    .await?;
    if formulas.is_empty() {
        return Ok(None);
    }
    let columns: Vec<String> = formulas.iter().map(|(name, sql)| format!("{sql} AS {}", quote_ident(name))).collect();
    Ok(Some(format!("(SELECT to_jsonb(f) FROM (SELECT {}) f)", columns.join(", "))))
}

type FieldKey = (String, String);

/// Кто что читает: только поля-формулы с обеих сторон.
async fn formula_graph(conn: &mut PgConnection) -> Result<Vec<(FieldKey, FieldKey)>, ApiError> {
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT c.relname::text, r.column_name, uc.relname::text, r.used_column
           FROM crm.formula_reference r
           JOIN pg_class c ON c.oid = r.object_rel
           JOIN pg_class uc ON uc.oid = r.used_rel
           JOIN crm.formula x ON x.object_rel = r.used_rel AND x.column_name = r.used_column
          ORDER BY 1, 2, 3, 4",
    )
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|(o, f, uo, uf)| ((o, f), (uo, uf))).collect())
}

/// Формулы, которые читают это поле, — и через другие формулы; читаемая — раньше читающей.
async fn readers(conn: &mut PgConnection, object: &str, name: &str) -> Result<Vec<FieldKey>, ApiError> {
    let graph = formula_graph(conn).await?;
    let mut found = BTreeSet::from([(object.to_string(), name.to_string())]);
    while let Some((reader, _)) = graph.iter().find(|(reader, used)| found.contains(used) && !found.contains(reader)) {
        found.insert(reader.clone());
    }
    let mut done = BTreeSet::from([(object.to_string(), name.to_string())]);
    let mut order = Vec::new();
    // Кругов нет ([`refuse_cycle`]), поэтому каждый проход кого-нибудь да ставит.
    while order.len() + 1 < found.len() {
        let next = found.iter().find(|key| {
            !done.contains(*key) && graph.iter().all(|(r, used)| r != *key || !found.contains(used) || done.contains(used))
        });
        let next = next.ok_or_else(|| invalid("formula fields refer to each other in a circle"))?.clone();
        done.insert(next.clone());
        order.push(next);
    }
    Ok(order)
}

/// Отказ, если формула читает саму себя — прямо или через другие.
async fn refuse_cycle(conn: &mut PgConnection, field: &FieldKey, expression: &str) -> Result<(), ApiError> {
    let node = parse(expression).map_err(|p| p.into_error(expression))?;
    let mut paths = BTreeMap::new();
    node.fields(&mut paths);
    let readers = readers(conn, &field.0, &field.1).await?;
    for (path, at) in paths {
        // Путь по реестру: формула внутри круга в [`load_schema`] не вошла бы ни в какой предел.
        let mut object = field.0.clone();
        let names: Vec<&str> = path.split('.').take(MAX_LINKS + 1).collect();
        for (n, name) in names.iter().enumerate() {
            if n + 1 == names.len() {
                let used = (object.clone(), name.to_string());
                if used == *field || readers.contains(&used) {
                    let message = if used == *field {
                        "the formula refers to itself".to_string()
                    } else {
                        format!("\"{path}\" is a formula that itself uses this field")
                    };
                    return Err(Problem { message, at }.into_error(expression));
                }
                break;
            }
            let next: Option<String> = sqlx::query_scalar(
                "SELECT c.relname::text FROM crm.field f JOIN pg_class c ON c.oid = f.references_rel
                  WHERE f.object_rel = to_regclass('crm.' || quote_ident($1)) AND f.column_name = $2",
            )
            .bind(&object)
            .bind(name)
            .fetch_optional(&mut *conn)
            .await?;
            match next {
                Some(next) => object = next,
                // Не ссылка или нет такого поля: скажет перевод.
                None => break,
            }
        }
    }
    Ok(())
}

/// Проверка без сохранения: ошибка либо `{"reveals": […]}` — поля, которые формула покажет
/// ролям, от которых они скрыты: `{"object", "object_label", "field", "label", "roles": [название]}`.
/// `name` — поле, чью формулу правят; у новой его нет.
pub async fn check(
    conn: &mut PgConnection,
    object: &str,
    name: Option<&str>,
    expression: &str,
    field_type: &str,
    scale: Option<i32>,
) -> Result<Value, ApiError> {
    if let Some(name) = name {
        refuse_cycle(conn, &(object.to_string(), name.to_string()), expression).await?;
    }
    let compiled = compile(conn, object, expression, field_type, scale).await?;
    let (objects, columns): (Vec<String>, Vec<String>) = compiled.used.into_iter().unzip();
    // Правка видна и через формулы, которые эту читают, — ролям, которым открыты они.
    let readers = match name {
        Some(name) => readers(conn, object, name).await?,
        None => Vec::new(),
    };
    let (reader_objects, reader_columns): (Vec<String>, Vec<String>) = readers.into_iter().unzip();
    // Кто увидит итог: роль, которая читает объект формулы (ей формулу можно открыть), или
    // роль, которой открыта формула поверх неё. Скрыто от роли — закрыто поле или его объект.
    let reveals: Value = sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'object', s.object, 'object_label', o.label, 'field', f.column_name, 'label', f.label, 'roles', h.roles)
                    ORDER BY o.label, f.label, f.column_name), '[]'::jsonb)
           FROM unnest($2::text[], $3::text[]) AS s (object, field)
           JOIN crm.field f ON f.object_rel = ('crm.' || quote_ident(s.object))::regclass AND f.column_name = s.field
           JOIN crm.object_type o ON o.rel = f.object_rel
           JOIN LATERAL (
                SELECT jsonb_agg(r.name ORDER BY lower(r.name), r.id) AS roles
                  FROM crm.role r
                 WHERE NOT r.is_deleted
                   AND (crm.role_reads(r.id, ('crm.' || quote_ident($1))::regclass)
                        OR EXISTS (SELECT 1 FROM unnest($4::text[], $5::text[]) AS w (object, field)
                                     JOIN crm.field wf ON wf.object_rel = ('crm.' || quote_ident(w.object))::regclass
                                                      AND wf.column_name = w.field
                                    WHERE crm.role_reads_field(r.id, wf)))
                   AND NOT crm.role_reads_field(r.id, f)) h ON h.roles IS NOT NULL",
    )
    .bind(object)
    .bind(objects)
    .bind(columns)
    .bind(reader_objects)
    .bind(reader_columns)
    .fetch_one(conn)
    .await?;
    Ok(json!({ "reveals": reveals }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schema() -> Schema {
        let field = |field_type: &str, references: Option<&str>, formula: Option<&str>| Field {
            field_type: field_type.into(),
            references: references.map(str::to_string),
            scale: (field_type == "decimal").then_some(2),
            formula: formula.map(|f| parse(f).unwrap()),
        };
        let fields = |list: Vec<(&str, Field)>| list.into_iter().map(|(n, f)| (n.to_string(), f)).collect();
        HashMap::from([
            (
                "deal".to_string(),
                fields(vec![
                    ("amount", field("decimal", None, None)), ("stage", field("picklist", None, None)),
                    ("tags", field("multipicklist", None, None)), ("open", field("checkbox", None, None)),
                    ("due", field("date", None, None)), ("seen", field("datetime", None, None)),
                    ("account_id", field("lookup", Some("account"), None)),
                    ("double", field("decimal", None, Some("amount * 2"))),
                ]),
            ),
            (
                "account".to_string(),
                fields(vec![
                    ("name", field("text", None, None)), ("vip", field("checkbox", None, None)),
                    ("parent_id", field("lookup", Some("account"), None)),
                    ("title", field("text", None, Some("UPPER(name)"))),
                ]),
            ),
        ])
    }

    fn sql(source: &str, kind: &str) -> Result<String, String> {
        let schema = schema();
        let node = parse(source).map_err(|p| format!("{}: {}", p.at, p.message))?;
        let mut compiler = Compiler { schema: &schema, aliases: 0, size: 0 };
        compiler.whole("deal", "t", &node, kind, 2, 0).map(|s| s.sql).map_err(|p| format!("{}: {}", p.at, p.message))
    }

    #[test]
    fn operators_bind_as_in_crmsf() {
        let tree = |source: &str| {
            fn show(n: &Node) -> String {
                match &n.expr {
                    Expr::Number(v) | Expr::Field(v) => v.clone(),
                    Expr::Unary(s, a) => format!("({s}{})", show(a)),
                    Expr::Binary(s, a, b) => format!("({}{s}{})", show(a), show(b)),
                    other => format!("{other:?}"),
                }
            }
            show(&parse(source).unwrap())
        };
        assert_eq!(tree("1 + 2 * 3 - 4"), "((1+(2*3))-4)");
        assert_eq!(tree("a || b && c = 1 + 2"), "(a||(b&&(c=(1+2))))");
        assert_eq!(tree("- a * -2"), "((-a)*(-2))");
        assert_eq!(tree("(1 + 2) /* note */ / 3"), "((1+2)/3)");
        assert_eq!(tree("!a && b"), "((!a)&&b)");
        assert_eq!(tree("a < b = c >= d"), "((a<b)=(c>=d))");
    }

    #[test]
    fn problems_name_their_place() {
        for (source, kind, expected) in [
            ("amount +", "decimal", "8: unexpected end of the formula: a value is expected"),
            ("amount amount", "decimal", "7: unexpected \"amount\": an operator is expected"),
            ("IF(open, 1", "decimal", "10: \")\" is expected after the arguments of IF, not end of the formula"),
            ("\"abc", "text", "0: the text is not closed with \""),
            ("1.2.3", "decimal", "0: \"1.2.3\" is not a number"),
            ("amount # 2", "decimal", "7: unexpected character \"#\""),
            ("  ", "text", "0: the formula is empty"),
            ("nope", "text", "0: deal has no field \"nope\""),
            ("account_id.nope", "text", "0: account has no field \"nope\""),
            ("amount.name", "text", "0: \"amount\" of deal is not a lookup: it has no fields of its own"),
            ("SUM(amount)", "decimal", "0: unknown function SUM"),
            ("IF(open, 1)", "decimal", "0: IF needs 3 arguments, not 2"),
            ("CASE(stage, \"a\", 1)", "decimal", "0: CASE needs 4 or more arguments, not 3"),
            ("CASE(stage, \"a\", 1, \"b\", 2)", "decimal", "0: CASE needs pairs of a value and a result, then the result for everything else"),
            ("IF(open, 1, \"x\")", "decimal", "12: IF mixes a number and text"),
            ("amount & open", "text", "9: \"&\" cannot turn true or false into text"),
            ("amount > due", "checkbox", "7: \">\" cannot be used between a number and a date"),
            ("stage > \"a\"", "checkbox", "6: \">\" cannot be used between text and text"),
            ("due - seen", "decimal", "4: \"-\" cannot be used between a date and a date and time"),
            ("LEN(amount)", "decimal", "4: LEN needs text, not a number"),
            ("ISPICKVAL(tags, \"a\")", "checkbox", "10: ISPICKVAL cannot use a multi-select picklist: use INCLUDES"),
            ("ISBLANK(open)", "checkbox", "8: ISBLANK cannot be used with a checkbox: it is always true or false"),
            ("ASOFTODAY(amount)", "decimal", "10: ASOFTODAY works only with quantity, unit_price and period_total of a subscription"),
            ("ASOFTODAY(quantity)", "decimal", "10: ASOFTODAY works only with quantity, unit_price and period_total of a subscription"),
            ("ASOFTODAY(amount + 1)", "decimal", "0: ASOFTODAY needs one argument: a field"),
            ("amount", "text", "0: the formula gives a number, but the field holds text"),
        ] {
            assert_eq!(sql(source, kind).unwrap_err(), expected, "{source}");
        }
        assert_eq!(
            parse("1 +\n  *").unwrap_err().into_error("1 +\n  *").message,
            "line 2, column 3: unexpected \"*\": a value is expected"
        );
    }

    #[test]
    fn related_and_nested_values_are_subqueries() {
        assert_eq!(
            sql("account_id.vip", "checkbox").unwrap(),
            "coalesce((SELECT coalesce(r0.\"vip\", false) FROM crm.\"account\" r0 \
             WHERE r0.id = t.\"account_id\" AND NOT r0.is_deleted), false)"
        );
        let deep = sql("account_id.parent_id.title", "text").unwrap();
        assert!(deep.contains("WHERE r1.id = (SELECT r0.\"parent_id\" FROM crm.\"account\" r0 WHERE r0.id = t.\"account_id\""), "{deep}");
        assert!(deep.contains("upper((r1.\"name\"::text"), "{deep}");
        assert_eq!(sql("double", "decimal").unwrap(), "crm.fx_round(crm.fx_round((t.\"amount\"::numeric * 2::numeric), 2), 2)");
    }

    #[test]
    fn text_never_leaves_its_quotes() {
        assert_eq!(sql(r#""it's \"x\" \\ ); DROP""#, "text").unwrap(), r#"nullif(left('it''s "x" \ ); DROP'::text, 100000), '')"#);
        assert_eq!(sql(r"'a\d'", "text").unwrap(), r"nullif(left('a\d'::text, 100000), '')");
    }

    #[test]
    fn deep_and_large_formulas_are_refused() {
        for source in [
            "(".repeat(400) + "1" + &")".repeat(400),
            "-".repeat(400) + "1",
            "NOT(".repeat(400) + "open" + &")".repeat(400),
            vec!["1"; 400].join("+"),
        ] {
            let error = sql(&source, "decimal").unwrap_err();
            assert!(error.contains("too deeply nested"), "{error}");
        }
        assert!(sql(&vec!["1"; 140].join("+"), "decimal").is_ok());
        assert!(sql(&"1".repeat(5001), "decimal").unwrap_err().contains("longer than 5000"));
        assert!(sql("account_id.parent_id.parent_id.parent_id.parent_id.parent_id.name", "text").unwrap_err().contains("more than 5 lookups"));
    }
}
