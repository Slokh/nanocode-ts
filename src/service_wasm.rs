use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use futures_channel::oneshot;
use futures_executor::{LocalPool, LocalSpawner};
use futures_util::task::LocalSpawnExt;
use nanocode_http::{
    StatusCode,
    header::{HeaderMap, HeaderName, HeaderValue},
    layer::{self, BoxFuture, Error, Sender},
};
use nanocode_platform::LocalFuture;
use serde_json::{Value, json};

#[cfg(feature = "payments")]
use crate::payments_wasm::{Command, execute};
#[cfg(all(feature = "plans", not(feature = "payments")))]
use crate::plans_wasm::{Command, execute};

#[link(wasm_import_module = "service")]
unsafe extern "C" {
    fn call(id: u32, pointer: *const u8, length: usize);
    fn clock(monotonic: u32) -> f64;
    #[cfg(feature = "payments")]
    fn emit(pointer: *const u8, length: usize);
    fn panicked(pointer: *const u8, length: usize);
    fn random(pointer: *mut u8, length: usize);
    fn respond(id: u32, pointer: *const u8, length: usize);
}

pub(crate) type Answer = Result<(Value, Vec<u8>), String>;

thread_local! {
    static POOL: RefCell<LocalPool> = RefCell::new(LocalPool::new());
    static SPAWNER: LocalSpawner = POOL.with_borrow(LocalPool::spawner);
    static PENDING: RefCell<BTreeMap<u32, oneshot::Sender<Answer>>> = const { RefCell::new(BTreeMap::new()) };
    static NEXT: Cell<u32> = const { Cell::new(1) };
    static INSTALLED: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn next_id() -> u32 {
    NEXT.with(|next| {
        let id = next.get();
        next.set(id.wrapping_add(1).max(1));
        id
    })
}

fn pack(value: &Value, body: &[u8]) -> Vec<u8> {
    let text = value.to_string();
    let mut out = Vec::with_capacity(4 + text.len() + body.len());
    out.extend_from_slice(&u32::try_from(text.len()).unwrap_or(u32::MAX).to_le_bytes());
    out.extend_from_slice(text.as_bytes());
    out.extend_from_slice(body);
    out
}

fn unpack(bytes: &[u8]) -> Answer {
    let (length, rest) = bytes
        .split_first_chunk::<4>()
        .ok_or("the host answered with no header")?;
    let length = u32::from_le_bytes(*length) as usize;
    let (text, body) = rest
        .split_at_checked(length)
        .ok_or("the host answer is short")?;
    let value: Value = serde_json::from_slice(text).map_err(|error| error.to_string())?;
    match value.get("error").and_then(Value::as_str) {
        Some(error) => Err(error.to_owned()),
        None => Ok((value, body.to_vec())),
    }
}

pub(crate) async fn host(request: Value, body: &[u8]) -> Answer {
    let id = next_id();
    let (sender, receiver) = oneshot::channel();
    PENDING.with_borrow_mut(|pending| pending.insert(id, sender));
    let bytes = pack(&request, body);
    unsafe { call(id, bytes.as_ptr(), bytes.len()) };
    receiver
        .await
        .unwrap_or_else(|_| Err("the host dropped the call".to_owned()))
}

#[cfg(feature = "payments")]
pub(crate) fn send_event(value: &Value) {
    let text = value.to_string();
    unsafe { emit(text.as_ptr(), text.len()) };
}

fn spawn(future: impl Future<Output = ()> + 'static) {
    SPAWNER.with(|spawner| {
        let _ = spawner.spawn_local(future);
    });
}

fn run() {
    POOL.with(|pool| {
        if let Ok(mut pool) = pool.try_borrow_mut() {
            pool.run_until_stalled();
        }
    });
}

struct Platform;

impl nanocode_platform::Host for Platform {
    fn spawn_local(&self, future: LocalFuture<'static, ()>) {
        spawn(future);
    }

    fn sleep(&self, duration: Duration) -> LocalFuture<'static, ()> {
        let milliseconds = u64::try_from(duration.as_millis()).unwrap_or(u64::MAX);
        Box::pin(async move {
            let _ = host(json!({ "op": "sleep", "ms": milliseconds }), &[]).await;
        })
    }

    fn monotonic_time(&self) -> Duration {
        Duration::from_secs_f64(unsafe { clock(1) } / 1000.0)
    }

    fn system_time(&self) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs_f64(unsafe { clock(0) } / 1000.0)
    }

    fn fill_random(&self, bytes: &mut [u8]) -> std::io::Result<()> {
        unsafe { random(bytes.as_mut_ptr(), bytes.len()) };
        Ok(())
    }
}

pub(crate) struct Fetch {
    pub(crate) last: AtomicU32,
    pub(crate) pay: u32,
}

fn status(value: &Value) -> Result<StatusCode, Error> {
    value["status"]
        .as_u64()
        .and_then(|status| u16::try_from(status).ok())
        .and_then(|status| StatusCode::from_u16(status).ok())
        .ok_or_else(|| Error::new("the host answered with no status"))
}

pub(crate) fn headers(value: &Value) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for pair in value["headers"].as_array().into_iter().flatten() {
        let (Some(name), Some(value)) = (pair[0].as_str(), pair[1].as_str()) else {
            continue;
        };
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.append(name, value);
        }
    }
    headers
}

impl Sender for Fetch {
    fn send(&self, request: layer::Request) -> BoxFuture<'_, Result<layer::Response, Error>> {
        Box::pin(async move {
            let body = request.body.collect().await?;
            let pairs = request
                .headers
                .iter()
                .filter_map(|(name, value)| Some([name.as_str(), value.to_str().ok()?]))
                .collect::<Vec<_>>();
            let (reply, _) = host(
                json!({
                    "op": "fetch",
                    "pay": self.pay,
                    "method": request.method.as_str(),
                    "url": request.url,
                    "headers": pairs,
                }),
                &body,
            )
            .await
            .map_err(|error| Error::new(error).unsent(true))?;
            let handle = reply["handle"]
                .as_u64()
                .and_then(|handle| u32::try_from(handle).ok())
                .ok_or_else(|| Error::new("the host answered with no body"))?;
            self.last.store(handle, Ordering::Relaxed);
            let body = nanocode_sync::stream::unfold(Some(handle), |handle| async move {
                let handle = handle?;
                match host(json!({ "op": "read", "handle": handle }), &[]).await {
                    Ok((reply, _)) if reply["done"] == true => None,
                    Ok((_, bytes)) => Some((Ok(bytes), Some(handle))),
                    Err(error) => Some((Err(Error::new(error)), None)),
                }
            });
            Ok(layer::Response::new(
                status(&reply)?,
                headers(&reply),
                Box::pin(body),
            ))
        })
    }
}

fn install() {
    if INSTALLED.replace(true) {
        return;
    }
    std::panic::set_hook(Box::new(|info| {
        let text = info.to_string();
        unsafe { panicked(text.as_ptr(), text.len()) };
    }));
    let _ = nanocode_platform::install(Rc::new(Platform));
    nanocode_http::install(Arc::new(Fetch {
        last: AtomicU32::new(0),
        pay: 0,
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; length].into_boxed_slice()).cast()
}

unsafe fn take(pointer: *mut u8, length: usize) -> Box<[u8]> {
    unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn command(id: u32, pointer: *mut u8, length: usize) {
    let bytes = unsafe { take(pointer, length) };
    install();
    spawn(async move {
        let result = match unpack(&bytes) {
            Ok((value, body)) => match serde_json::from_value::<Command>(value) {
                Ok(command) => execute(command, body).await,
                Err(error) => Err(Value::String(error.to_string())),
            },
            Err(error) => Err(Value::String(error)),
        };
        let reply = match result {
            Ok((value, body)) => pack(&json!({ "ok": value }), &body),
            Err(error) => pack(&json!({ "error": error }), &[]),
        };
        unsafe { respond(id, reply.as_ptr(), reply.len()) };
    });
    run();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn answer(id: u32, pointer: *mut u8, length: usize) {
    let bytes = unsafe { take(pointer, length) };
    if let Some(sender) = PENDING.with_borrow_mut(|pending| pending.remove(&id)) {
        let _ = sender.send(unpack(&bytes));
    }
    run();
}
