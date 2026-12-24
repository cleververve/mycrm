//! Неудачные попытки входа: после пятой подряд — пауза.
//!
//! Счёт отдельный у каждой пары «адрес и имя»: кто подбирает пароль, не закрывает вход хозяину имени с другого
//! компьютера. Есть ли такое имя, здесь не знают, поэтому отказ о нём ничего не говорит. Счёт живёт в памяти:
//! перезапуск сервера его обнуляет.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;

/// Сколько попыток до паузы.
const LIMIT: u32 = 5;
/// Пауза; она же — сколько помнится последняя неудача.
const PAUSE: Duration = Duration::from_secs(5 * 60);
/// Больше счётчиков не держим: имена приходят снаружи, и память ими не занять.
const MAX_KEYS: usize = 10_000;

/// Чей пароль проверяют и откуда.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Key {
    /// Вход; имя — хэшем: оно приходит любой длины.
    SignIn(Option<IpAddr>, [u8; 32]),
    /// Нынешний пароль при его смене.
    Change(String),
}

struct Failures {
    count: u32,
    until: Instant,
}

#[derive(Clone, Default)]
pub struct Attempts(Arc<Mutex<HashMap<Key, Failures>>>);

impl Attempts {
    fn all(&self) -> MutexGuard<'_, HashMap<Key, Failures>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Записывает попытку; `false` — пауза. Записана она до проверки пароля, так что параллельные запросы паузу не обойдут.
    pub fn begin(&self, key: &Key) -> bool {
        self.begin_at(key, Instant::now())
    }

    fn begin_at(&self, key: &Key, now: Instant) -> bool {
        let mut all = self.all();
        if all.get(key).is_some_and(|f| f.until <= now) {
            all.remove(key);
        }
        if !all.contains_key(key) && all.len() >= MAX_KEYS {
            all.retain(|_, f| f.until > now);
            if all.len() >= MAX_KEYS
                && let Some(oldest) = all.iter().min_by_key(|(_, f)| f.until).map(|(key, _)| key.clone())
            {
                all.remove(&oldest);
            }
        }
        let failures = all.entry(key.clone()).or_insert(Failures { count: 0, until: now });
        if failures.count >= LIMIT {
            return false;
        }
        failures.count += 1;
        failures.until = now + PAUSE;
        true
    }

    /// Пароль не проверили (сервер занят): попытка не в счёт.
    pub fn undo(&self, key: &Key) {
        if let Some(failures) = self.all().get_mut(key) {
            failures.count = failures.count.saturating_sub(1);
        }
    }

    /// Пароль подошёл.
    pub fn succeeded(&self, key: &Key) {
        self.all().remove(key);
    }

    /// Пароль задали заново: прежние промахи не в счёт, откуда бы они ни были.
    pub fn forget(&self, user_id: &str, username: Option<[u8; 32]>) {
        self.all().retain(|key, _| match key {
            Key::SignIn(_, name) => Some(*name) != username,
            Key::Change(id) => id != user_id,
        });
    }
}

/// Адрес того, кто прислал запрос. С этого же компьютера запросы передаёт клиент (Vite), и настоящий адрес он дописывает
/// последним в `X-Forwarded-For`; заголовку, присланному не с этого компьютера, верить нельзя.
pub struct Address(pub Option<IpAddr>);

impl<S: Sync> FromRequestParts<S> for Address {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|info| info.0.ip().to_canonical());
        if peer.is_some_and(|ip| !ip.is_loopback()) {
            return Ok(Self(peer.map(network)));
        }
        let forwarded = parts.headers.get_all("x-forwarded-for").iter().next_back().and_then(|v| v.to_str().ok());
        let sender = forwarded.and_then(|v| v.rsplit(',').next()?.trim().parse::<IpAddr>().ok()).map(|ip| ip.to_canonical());
        Ok(Self(sender.or(peer).map(network)))
    }
}

/// У одного компьютера адресов IPv6 сколько угодно — общая у них сеть /64.
fn network(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(ip) => Ipv6Addr::from_bits(ip.to_bits() & (!0 << 64)).into(),
        v4 => v4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(n: usize) -> Key {
        Key::Change(n.to_string())
    }

    #[test]
    fn five_failures_and_a_pause() {
        let (attempts, start) = (Attempts::default(), Instant::now());
        for _ in 0..LIMIT {
            assert!(attempts.begin_at(&key(1), start));
        }
        assert!(!attempts.begin_at(&key(1), start));
        assert!(attempts.begin_at(&key(2), start));
        // Отказы паузу не продлевают.
        assert!(!attempts.begin_at(&key(1), start + PAUSE - Duration::from_secs(1)));
        assert!(attempts.begin_at(&key(1), start + PAUSE));
        // Непроверенная попытка не в счёт.
        for _ in 0..2 * LIMIT {
            attempts.undo(&key(1));
            assert!(attempts.begin_at(&key(1), start + PAUSE));
        }
    }

    #[test]
    fn memory_is_limited() {
        let (attempts, start) = (Attempts::default(), Instant::now());
        for n in 0..MAX_KEYS + 5 {
            assert!(attempts.begin_at(&key(n), start + Duration::from_millis(n as u64)));
        }
        let all = attempts.all();
        assert_eq!(all.len(), MAX_KEYS);
        assert!(!all.contains_key(&key(0)) && all.contains_key(&key(5)));
    }

    #[tokio::test]
    async fn the_address_is_the_one_the_proxy_saw() {
        let address = async |peer: Option<&str>, forwarded: Option<&str>| {
            let mut request = axum::http::Request::builder();
            if let Some(value) = forwarded {
                request = request.header("x-forwarded-for", value);
            }
            let mut parts = request.body(()).unwrap().into_parts().0;
            if let Some(peer) = peer {
                parts.extensions.insert(ConnectInfo(SocketAddr::new(peer.parse().unwrap(), 1)));
            }
            let Ok(Address(ip)) = Address::from_request_parts(&mut parts, &()).await;
            ip.map(|ip| ip.to_string()).unwrap_or_default()
        };
        assert_eq!(address(Some("127.0.0.1"), Some("::ffff:192.168.1.7")).await, "192.168.1.7");
        // Начало заголовка мог написать кто угодно.
        assert_eq!(address(Some("127.0.0.1"), Some("10.0.0.1,192.168.1.7")).await, "192.168.1.7");
        assert_eq!(address(Some("192.168.1.9"), Some("10.0.0.1")).await, "192.168.1.9");
        assert_eq!(address(Some("127.0.0.1"), Some("nonsense")).await, "127.0.0.1");
        assert_eq!(address(Some("127.0.0.1"), None).await, "127.0.0.1");
        assert_eq!(address(Some("127.0.0.1"), Some("fe80:1:2:3:4:5:6:7")).await, "fe80:1:2:3::");
        assert_eq!(address(None, None).await, "");
    }
}
