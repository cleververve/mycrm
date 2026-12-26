//! Команды `mycrm accounting`: счета и оплаты для бухгалтерии файлами (`docs/accounting-export.md`).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::client::{Client, Failure};

pub const PATH: &str = "/api/accounting-exports";
const FILES: [&str; 3] = ["invoices.csv", "invoice-lines.csv", "payments.csv"];

/// Кладёт файлы выгрузки `number` в папку `dir` и возвращает их пути. Файл с таким именем уже есть — отказ до первой записи.
pub fn save(client: &Client, number: &Value, dir: &Path) -> Result<Vec<PathBuf>, Failure> {
    let paths = targets(number, dir)?;
    // Сначала получить все три: обрыв связи не оставит в папке половины.
    let texts = FILES.iter().map(|file| client.file(&format!("{PATH}/{number}/{file}"))).collect::<Result<Vec<_>, _>>()?;
    for (n, (path, text)) in paths.iter().zip(&texts).enumerate() {
        let written = OpenOptions::new().write(true).create_new(true).open(path).map_err(|e| (n, e)).and_then(|mut out| out.write_all(text.as_bytes()).map_err(|e| (n + 1, e)));
        if let Err((ours, e)) = written {
            // Начатое убрать: с ним повтор отказал бы.
            paths[..ours].iter().for_each(|path| _ = fs::remove_file(path));
            return Err(Failure::local(format!("{}: {e}", path.display())));
        }
    }
    Ok(paths)
}

fn targets(number: &Value, dir: &Path) -> Result<Vec<PathBuf>, Failure> {
    let paths: Vec<PathBuf> = FILES.iter().map(|file| dir.join(format!("export-{number}-{file}"))).collect();
    match paths.iter().find(|path| path.exists()) {
        Some(taken) => Err(Failure::local(format!("{} already exists", taken.display()))),
        None => Ok(paths),
    }
}

/// Папка для файлов есть и открыта для записи: узнать это надо до выгрузки, а не после.
pub fn require_dir(dir: &Path) -> Result<(), Failure> {
    let writable = fs::metadata(dir).is_ok_and(|found| found.is_dir() && !found.permissions().readonly());
    if writable { Ok(()) } else { Err(Failure::local(format!("{} is not a folder that can be written to", dir.display()))) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_existing_file_is_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("mycrm-accounting-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let free = targets(&json!(7), &dir).ok();
        fs::write(dir.join("export-7-payments.csv"), "mine").unwrap();
        let taken = targets(&json!(7), &dir).is_err();
        let is_dir = require_dir(&dir).is_ok() && require_dir(&dir.join("export-7-payments.csv")).is_err() && require_dir(&dir.join("none")).is_err();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(free.unwrap()[0], dir.join("export-7-invoices.csv"));
        assert!(taken && is_dir);
    }
}
