use std::fmt::Write as _;
use std::path::Path;
use std::{env, fs};

/// Словари из поставки: `locale/<язык>/{setup,messages,documents,interface}.json`. Новый язык — новая папка, перечня в коде нет.
fn main() {
    println!("cargo:rerun-if-changed=../migrations");
    println!("cargo:rerun-if-changed=../locale");
    let root = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../locale");
    let mut folders: Vec<_> = fs::read_dir(&root).unwrap().map(|e| e.unwrap()).filter(|e| e.path().is_dir()).collect();
    folders.sort_by_key(|e| e.file_name());
    let mut code = String::from("&[\n");
    for folder in folders {
        let name = folder.file_name().into_string().unwrap();
        println!("cargo:rerun-if-changed=../locale/{name}");
        let file = |file: &str| {
            let path = folder.path().join(file);
            if path.exists() { format!("include_str!({:?})", path.canonicalize().unwrap()) } else { "\"{}\"".to_string() }
        };
        writeln!(code, "({name:?}, [{}, {}, {}, {}]),", file("setup.json"), file("messages.json"), file("documents.json"), file("interface.json")).unwrap();
    }
    code.push(']');
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("locales.rs"), code).unwrap();
}
