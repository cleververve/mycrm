//! Логика условий выражением по номерам: `1 AND (2 OR 3)`, как filter logic в Salesforce.
//!
//! Номер — место условия в списке, с единицы. Есть `AND`, `OR`, `NOT` и скобки; регистр не
//! важен. `NOT` относится к тому, что стоит сразу за ним. `AND` и `OR` рядом без скобок —
//! ошибка: порядок их выполнения иначе пришлось бы помнить. Каждое условие упомянуто хотя
//! бы раз. Тот же разбор у клиента — `web/src/lib/conditionLogic.ts`; общие примеры —
//! `tests/condition_logic.json`.

use std::collections::BTreeSet;
use std::fmt;

/// Длина выражения, знаков.
const MAX_LENGTH: usize = 2000;
/// Вложенность скобок и `NOT`.
const MAX_DEPTH: usize = 20;

#[derive(Debug, Clone, PartialEq)]
pub enum Tree {
    /// Номер условия, с единицы.
    Condition(usize),
    Not(Box<Tree>),
    And(Vec<Tree>),
    Or(Vec<Tree>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Token {
    Number(usize),
    And,
    Or,
    Not,
    Open,
    Close,
}

fn tokens(text: &str) -> Result<Vec<Token>, String> {
    let mut found = Vec::new();
    let mut rest = text.trim_start();
    while let Some(first) = rest.chars().next() {
        let length = match first {
            '(' | ')' => 1,
            _ => rest.find(|c: char| c.is_whitespace() || c == '(' || c == ')').unwrap_or(rest.len()),
        };
        let (word, tail) = rest.split_at(length);
        found.push(match word.to_ascii_uppercase().as_str() {
            "(" => Token::Open,
            ")" => Token::Close,
            "AND" => Token::And,
            "OR" => Token::Or,
            "NOT" => Token::Not,
            number if number.bytes().all(|b| b.is_ascii_digit()) && (number == "0" || !number.starts_with('0')) => {
                Token::Number(number.parse().map_err(|_| format!("there is no condition {word}"))?)
            }
            _ => return Err(format!("\"{word}\" is not a condition number, AND, OR, NOT or a parenthesis")),
        });
        rest = tail.trim_start();
    }
    Ok(found)
}

struct Parser {
    tokens: Vec<Token>,
    at: usize,
}

impl Parser {
    fn peek(&self) -> Option<Token> {
        self.tokens.get(self.at).copied()
    }

    fn group(&mut self, depth: usize) -> Result<Tree, String> {
        let first = self.operand(depth)?;
        let Some(glue @ (Token::And | Token::Or)) = self.peek() else { return Ok(first) };
        let mut parts = vec![first];
        while let Some(next @ (Token::And | Token::Or)) = self.peek() {
            if next != glue {
                return Err("put parentheses around AND or OR where both are used, like 1 AND (2 OR 3)".into());
            }
            self.at += 1;
            parts.push(self.operand(depth)?);
        }
        Ok(if glue == Token::And { Tree::And(parts) } else { Tree::Or(parts) })
    }

    fn operand(&mut self, depth: usize) -> Result<Tree, String> {
        if depth > MAX_DEPTH {
            return Err(format!("more than {MAX_DEPTH} levels of parentheses and NOT"));
        }
        let token = self.peek();
        self.at += 1;
        match token {
            Some(Token::Number(number)) => Ok(Tree::Condition(number)),
            Some(Token::Not) => Ok(Tree::Not(Box::new(self.operand(depth + 1)?))),
            Some(Token::Open) => {
                let inner = self.group(depth + 1)?;
                if self.peek() != Some(Token::Close) {
                    return Err("a closing parenthesis is missing".into());
                }
                self.at += 1;
                Ok(inner)
            }
            _ => Err("a condition number is missing next to AND, OR, NOT or a parenthesis".into()),
        }
    }
}

impl Tree {
    /// Разбирает выражение над `count` условиями.
    pub fn parse(text: &str, count: usize) -> Result<Self, String> {
        if text.trim().is_empty() {
            return Err("the expression is empty".into());
        }
        if text.chars().count() > MAX_LENGTH {
            return Err(format!("the expression is longer than {MAX_LENGTH} characters"));
        }
        let mut parser = Parser { tokens: tokens(text)?, at: 0 };
        let tree = parser.group(0)?;
        match parser.peek() {
            None => {}
            Some(Token::Close) => return Err("a closing parenthesis has no opening one".into()),
            Some(_) => return Err("AND or OR is missing between conditions".into()),
        }
        let numbers = tree.numbers();
        if let Some(number) = numbers.iter().find(|n| !(1..=count).contains(*n)) {
            return Err(format!("there is no condition {number}"));
        }
        if let Some(number) = (1..=count).find(|n| !numbers.contains(n)) {
            return Err(format!("condition {number} is not used"));
        }
        Ok(tree)
    }

    /// Номера упомянутых условий.
    pub fn numbers(&self) -> BTreeSet<usize> {
        match self {
            Self::Condition(number) => BTreeSet::from([*number]),
            Self::Not(inner) => inner.numbers(),
            Self::And(parts) | Self::Or(parts) => parts.iter().flat_map(Self::numbers).collect(),
        }
    }

    /// То же выражение на SQL; `conditions` — выражения условий по порядку. Условие, на
    /// которое база ответила бы NULL (пустое поле), не выполнено, и `NOT` от него истинно.
    pub fn to_sql(&self, conditions: &[String]) -> String {
        let join = |parts: &[Tree], glue: &str| {
            format!("({})", parts.iter().map(|p| p.to_sql(conditions)).collect::<Vec<_>>().join(glue))
        };
        match self {
            Self::Condition(number) => format!("coalesce({}, false)", conditions[number - 1]),
            Self::Not(inner) => format!("(NOT {})", inner.to_sql(conditions)),
            Self::And(parts) => join(parts, " AND "),
            Self::Or(parts) => join(parts, " OR "),
        }
    }

    /// Выражение для того, кому условия `hidden` неизвестны: истинно, только когда истинно
    /// при любом их исходе. `None` — такого не бывает.
    pub fn without_unknown(self, hidden: &impl Fn(usize) -> bool) -> Option<Self> {
        self.certain(hidden, true)
    }

    /// `wanted` — какой исход ищется: под `NOT` он обратный. Неизвестное условие ни одного
    /// исхода не даёт: `AND` истинно, когда известны все части, а ложно — когда хоть одна.
    fn certain(self, hidden: &impl Fn(usize) -> bool, wanted: bool) -> Option<Self> {
        let (parts, is_and) = match self {
            Self::Condition(number) => return (!hidden(number)).then_some(self),
            Self::Not(inner) => return Some(Self::Not(Box::new(inner.certain(hidden, !wanted)?))),
            Self::And(parts) => (parts, true),
            Self::Or(parts) => (parts, false),
        };
        let kept = parts.into_iter().map(|part| part.certain(hidden, wanted));
        let mut kept: Vec<Self> =
            if is_and == wanted { kept.collect::<Option<_>>()? } else { kept.flatten().collect() };
        match kept.len() {
            0 | 1 => kept.pop(),
            _ => Some(if is_and { Self::And(kept) } else { Self::Or(kept) }),
        }
    }

    /// Те же условия под новыми номерами: место номера в `numbers`, с единицы.
    pub fn renumbered(self, numbers: &BTreeSet<usize>) -> Self {
        let all = |parts: Vec<Self>| parts.into_iter().map(|p| p.renumbered(numbers)).collect();
        match self {
            Self::Condition(number) => Self::Condition(numbers.range(..=number).count()),
            Self::Not(inner) => Self::Not(Box::new(inner.renumbered(numbers))),
            Self::And(parts) => Self::And(all(parts)),
            Self::Or(parts) => Self::Or(all(parts)),
        }
    }
}

impl fmt::Display for Tree {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let nested = |f: &mut fmt::Formatter<'_>, part: &Tree| match part {
            Self::And(_) | Self::Or(_) => write!(f, "({part})"),
            _ => write!(f, "{part}"),
        };
        let (parts, glue) = match self {
            Self::Condition(number) => return write!(f, "{number}"),
            Self::Not(inner) => {
                f.write_str("NOT ")?;
                return nested(f, inner);
            }
            Self::And(parts) => (parts, " AND "),
            Self::Or(parts) => (parts, " OR "),
        };
        for (index, part) in parts.iter().enumerate() {
            if index > 0 {
                f.write_str(glue)?;
            }
            nested(f, part)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn cases(kind: &str) -> Vec<(String, usize, Option<String>)> {
        let all: Value = serde_json::from_str(include_str!("../../tests/condition_logic.json")).unwrap();
        let list = all[kind].as_array().unwrap().iter();
        list.map(|c| {
            let count = c["count"].as_u64().unwrap() as usize;
            (c["text"].as_str().unwrap().to_string(), count, c["canonical"].as_str().map(str::to_string))
        })
        .collect()
    }

    #[test]
    fn shared_examples_are_understood_the_same_way() {
        for (text, count, canonical) in cases("valid") {
            assert_eq!(Tree::parse(&text, count).map(|t| t.to_string()), Ok(canonical.unwrap()), "{text}");
        }
        for (text, count, _) in cases("invalid") {
            assert!(Tree::parse(&text, count).is_err(), "{text}");
        }
        assert!(Tree::parse(&format!("1{}", " ".repeat(MAX_LENGTH)), 1).is_err());
    }

    #[test]
    fn unknown_conditions_never_make_the_expression_true() {
        let left = |text: &str, count, hidden: &[usize]| {
            Tree::parse(text, count).unwrap().without_unknown(&|n| hidden.contains(&n)).map(|tree| {
                let numbers = tree.numbers();
                tree.renumbered(&numbers).to_string()
            })
        };
        let some = |text: &str| Some(text.to_string());
        assert_eq!(left("1 AND (2 OR 3)", 3, &[2]), some("1 AND 2"));
        assert_eq!(left("1 AND (2 OR 3)", 3, &[1]), None);
        assert_eq!(left("1 AND (2 OR 3)", 3, &[2, 3]), None);
        assert_eq!(left("1 OR (2 AND 3)", 3, &[2]), some("1"));
        assert_eq!(left("(1 AND 2) OR 3", 3, &[2]), some("1"));
        assert_eq!(left("NOT 1", 1, &[1]), None);
        assert_eq!(left("NOT (1 AND 2)", 2, &[1]), some("NOT 1"));
        assert_eq!(left("NOT (1 OR 2)", 2, &[1]), None);
        assert_eq!(left("NOT (1 OR NOT 2) OR 3", 3, &[1]), some("1"));
        assert_eq!(left("NOT (NOT 1 AND 2 AND 3)", 3, &[1]), some("NOT (1 AND 2)"));
    }
}
