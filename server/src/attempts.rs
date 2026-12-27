//! Неудачные попытки входа: после пятой подряд — пауза.
//!
//! Счёт отдельный у каждой пары «адрес и имя»: кто подбирает пароль, не закрывает вход хозяину имени с другого
//! компьютера. Второй счёт — у самого адреса, на все имена сразу: он не даёт перебирать имена и вытеснить чужие счётчики
//! выдуманными. Есть ли такое имя, здесь не знают, поэтому отказ о нём ничего не говорит. Счёт живёт в памяти: перезапуск
//! сервера его обнуляет.

use std::collections::HashMap;
use std::hash::Hash;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;

/// Сколько попыток до паузы.
const LIMIT: u32 = 5;
/// Сколько неудач за [`PAUSE`] разрешено одному адресу на все имена: за ним может быть и целый офис.
const ADDRESS_LIMIT: u32 = 60;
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

#[derive(Default)]
struct Counters {
    keys: HashMap<Key, Failures>,
    addresses: HashMap<Option<IpAddr>, Failures>,
}

#[derive(Clone, Default)]
pub struct Attempts(Arc<Mutex<Counters>>);

/// Сколько неудач в счёте; истёкший — забыт.
fn count<K: Eq + Hash>(all: &mut HashMap<K, Failures>, key: &K, now: Instant) -> u32 {
    if all.get(key).is_some_and(|f| f.until <= now) {
        all.remove(key);
    }
    all.get(key).map_or(0, |f| f.count)
}

/// Счёт для ещё одной неудачи. Полно — место уступает истёкший, потом старейший; стоящий на паузе — последним.
fn counter<'a, K: Eq + Hash + Clone>(all: &'a mut HashMap<K, Failures>, key: &K, limit: u32, now: Instant) -> &'a mut Failures {
    if !all.contains_key(key) && all.len() >= MAX_KEYS {
        all.retain(|_, f| f.until > now);
        if all.len() >= MAX_KEYS
            && let Some(oldest) = all.iter().min_by_key(|(_, f)| (f.count >= limit, f.until)).map(|(key, _)| key.clone())
        {
            all.remove(&oldest);
        }
    }
    all.entry(key.clone()).or_insert(Failures { count: 0, until: now + PAUSE })
}

impl Attempts {
    fn all(&self) -> MutexGuard<'_, Counters> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Записывает попытку; `false` — пауза. Записана она до проверки пароля, так что параллельные запросы паузу не обойдут.
    pub fn begin(&self, key: &Key) -> bool {
        self.begin_at(key, Instant::now())
    }

    fn begin_at(&self, key: &Key, now: Instant) -> bool {
        let Counters { keys, addresses } = &mut *self.all();
        if let Key::SignIn(address, _) = key {
            if count(addresses, address, now) >= ADDRESS_LIMIT || count(keys, key, now) >= LIMIT {
                return false;
            }
            // Срок — от первой неудачи: иначе редкие промахи целого офиса копились бы без конца.
            counter(addresses, address, ADDRESS_LIMIT, now).count += 1;
        } else if count(keys, key, now) >= LIMIT {
            return false;
        }
        let failures = counter(keys, key, LIMIT, now);
        failures.count += 1;
        failures.until = now + PAUSE;
        true
    }

    /// Пароль не проверили (сервер занят): попытка не в счёт.
    pub fn undo(&self, key: &Key) {
        let mut all = self.all();
        if let Some(failures) = all.keys.get_mut(key) {
            failures.count = failures.count.saturating_sub(1);
        }
        all.undo_address(key);
    }

    /// Пароль подошёл. У адреса снимается только эта попытка: свой верный пароль не прощает промахов по чужим именам.
    pub fn succeeded(&self, key: &Key) {
        let mut all = self.all();
        all.keys.remove(key);
        all.undo_address(key);
    }

    /// Пароль задали заново: прежние промахи не в счёт, откуда бы они ни были.
    pub fn forget(&self, user_id: &str, username: Option<[u8; 32]>) {
        self.all().keys.retain(|key, _| match key {
            Key::SignIn(_, name) => Some(*name) != username,
            Key::Change(id) => id != user_id,
        });
    }
}

impl Counters {
    fn undo_address(&mut self, key: &Key) {
        if let Key::SignIn(address, _) = key
            && let Some(failures) = self.addresses.get_mut(address)
        {
            failures.count = failures.count.saturating_sub(1);
        }
    }
}

/// Адрес того, кто прислал запрос, каким его считают ([`network`]).
pub struct Address(pub Option<IpAddr>);

impl<S: Sync> FromRequestParts<S> for Address {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(sender(parts).map(network)))
    }
}

/// Адрес того, кто прислал запрос. С этого же компьютера запросы передаёт клиент (Vite), и настоящий адрес он дописывает
/// последним в `X-Forwarded-For`; заголовку, присланному не с этого компьютера, верить нельзя.
pub(crate) fn sender(parts: &Parts) -> Option<IpAddr> {
    let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|info| info.0.ip().to_canonical());
    if peer.is_some_and(|ip| !ip.is_loopback()) {
        return peer;
    }
    let forwarded = parts.headers.get_all("x-forwarded-for").iter().next_back().and_then(|v| v.to_str().ok());
    let sender = forwarded.and_then(|v| v.rsplit(',').next()?.trim().parse::<IpAddr>().ok()).map(|ip| ip.to_canonical());
    sender.or(peer)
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
        assert_eq!(all.keys.len(), MAX_KEYS);
        assert!(!all.keys.contains_key(&key(0)) && all.keys.contains_key(&key(5)));
    }

    #[test]
    fn made_up_names_do_not_end_a_pause() {
        let (attempts, start) = (Attempts::default(), Instant::now());
        let sign_in = |from: u32, name: u32| {
            let mut hash = [0; 32];
            hash[..4].copy_from_slice(&name.to_le_bytes());
            Key::SignIn(Some(IpAddr::V4(from.into())), hash)
        };
        for _ in 0..LIMIT {
            assert!(attempts.begin_at(&sign_in(1, 0), start));
        }
        // С того же адреса — столько имён, сколько ему позволено, и ни одного сверх.
        let made = (1..20_000).filter(|&n| attempts.begin_at(&sign_in(1, n), start)).count();
        assert_eq!(made as u32, ADDRESS_LIMIT - LIMIT);
        // И со многих адресов сразу: стоящий на паузе уходит последним.
        for n in 0..MAX_KEYS as u32 + 300 {
            assert!(attempts.begin_at(&sign_in(2 + n, n), start + Duration::from_millis(n.into())));
        }
        assert!(attempts.all().keys.len() <= MAX_KEYS && attempts.all().addresses.len() <= MAX_KEYS);
        assert!(!attempts.begin_at(&sign_in(1, 0), start + Duration::from_secs(60)));
        // Срок адреса идёт от первой неудачи.
        assert!(attempts.begin_at(&sign_in(1, 7), start + PAUSE));
    }

    #[test]
    fn a_good_password_does_not_clear_the_address() {
        let (attempts, start) = (Attempts::default(), Instant::now());
        for n in 0..ADDRESS_LIMIT as u8 {
            assert!(attempts.begin_at(&Key::SignIn(None, [n; 32]), start));
            assert!(attempts.begin_at(&Key::SignIn(None, [255; 32]), start) || n == ADDRESS_LIMIT as u8 - 1);
            if n < ADDRESS_LIMIT as u8 - 1 {
                attempts.succeeded(&Key::SignIn(None, [255; 32]));
            }
        }
        assert!(!attempts.begin_at(&Key::SignIn(None, [255; 32]), start));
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
