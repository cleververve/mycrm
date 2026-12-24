//! Ежедневные копии базы. Снимает их таймер (`release.py backup`, docs/backup.md), а сервер смотрит в их папку: остановились —
//! об этом узнаёт администратор, а не тот, кому копия понадобилась.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use serde_json::{Value, json};

use crate::AppState;
use crate::auth::CurrentUser;
use crate::error::ApiError;

/// Отметка о неудаче: её ставит и после удачной копии убирает `release.py`.
const FAILED: &str = "mycrm-daily.failed";
/// Копия — раз в сутки, и компьютер мог быть ночью выключен: одна пропущенная ещё не беда.
const LATE: Duration = Duration::from_secs(2 * 24 * 3600);

/// `GET /api/backups` — для администратора: `{"problem": null | "failed" | "late", "last": секунды с 1970 года | null}`.
/// Папка не задана (`CRM_BACKUPS`) — о копиях ничего не известно, и `problem` пуст.
pub async fn state(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let Some(folder) = state.backups else { return Ok(Json(json!({ "problem": null, "last": null }))) };
    let (failed, last) = tokio::task::spawn_blocking(move || look(&folder)).await.unwrap_or((false, None));
    // Копия «из будущего» — часы переводили: старой её не назвать.
    let late = last.is_none_or(|at| at.elapsed().is_ok_and(|age| age > LATE));
    let problem = if failed { Some("failed") } else { late.then_some("late") };
    let last = last.and_then(|at| at.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs());
    Ok(Json(json!({ "problem": problem, "last": last })))
}

/// Не удалась ли последняя попытка и когда снята последняя целая копия. Папки нет — нет и копий.
fn look(folder: &Path) -> (bool, Option<SystemTime>) {
    let copies = std::fs::read_dir(folder).into_iter().flatten().flatten().filter(|file| {
        let name = file.file_name();
        let name = name.to_string_lossy();
        name.starts_with("mycrm-daily-") && name.ends_with(".dump")
    });
    (folder.join(FAILED).exists(), copies.filter_map(|file| file.metadata().ok()?.modified().ok()).max())
}

/// Папка ежедневных копий из `CRM_BACKUPS`.
pub fn folder() -> Option<PathBuf> {
    std::env::var_os("CRM_BACKUPS").filter(|path| !path.is_empty()).map(PathBuf::from)
}
