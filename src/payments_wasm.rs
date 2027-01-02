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
use nanocode_app_payments::{
    ChannelKeeper, Channels, HostedChannelStore, KeepFuture, Network, Payments, SharedLayer,
    TOOL_DEPOSIT, is_tool_call,
};
use nanocode_http::{
    Method, StatusCode,
    header::{HeaderMap, HeaderName, HeaderValue},
    layer::{self, BoxFuture, Error, EventHook, Next, Sender},
};
use nanocode_platform::LocalFuture;
use nanocode_sync::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};

#[link(wasm_import_module = "payments")]
unsafe extern "C" {
    fn call(id: u32, pointer: *const u8, length: usize);
    fn clock(monotonic: u32) -> f64;
    fn emit(pointer: *const u8, length: usize);
    fn panicked(pointer: *const u8, length: usize);
    fn random(pointer: *mut u8, length: usize);
    fn respond(id: u32, pointer: *const u8, length: usize);
}

type Answer = Result<(Value, Vec<u8>), String>;

struct Open {
    hooks: BTreeMap<u32, Box<dyn EventHook>>,
    layers: BTreeMap<u128, SharedLayer>,
    payments: Payments,
}

thread_local! {
    static POOL: RefCell<LocalPool> = RefCell::new(LocalPool::new());
    static SPAWNER: LocalSpawner = POOL.with_borrow(LocalPool::spawner);
    static PENDING: RefCell<BTreeMap<u32, oneshot::Sender<Answer>>> = const { RefCell::new(BTreeMap::new()) };
    static NEXT: Cell<u32> = const { Cell::new(1) };
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static INSTALLED: Cell<bool> = const { Cell::new(false) };
}

fn next_id() -> u32 {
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

async fn host(request: Value, body: &[u8]) -> Answer {
    let id = next_id();
    let (sender, receiver) = oneshot::channel();
    PENDING.with_borrow_mut(|pending| pending.insert(id, sender));
    let bytes = pack(&request, body);
    unsafe { call(id, bytes.as_ptr(), bytes.len()) };
    receiver
        .await
        .unwrap_or_else(|_| Err("the host dropped the call".to_owned()))
}

fn send_event(value: &Value) {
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

struct Fetch {
    last: AtomicU32,
    pay: u32,
}

fn status(value: &Value) -> Result<StatusCode, Error> {
    value["status"]
        .as_u64()
        .and_then(|status| u16::try_from(status).ok())
        .and_then(|status| StatusCode::from_u16(status).ok())
        .ok_or_else(|| Error::new("the host answered with no status"))
}

fn headers(value: &Value) -> HeaderMap {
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

struct Keeper;

impl ChannelKeeper for Keeper {
    fn keep<'a>(&'a self, key: &'a str, entry: Option<&'a str>) -> KeepFuture<'a> {
        Box::pin(async move {
            host(json!({ "op": "keep", "key": key, "entry": entry }), &[])
                .await
                .map(drop)
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Command {
    Close,
    Done {
        hook: u32,
    },
    Event {
        data: String,
        hook: u32,
        name: String,
    },
    Forget,
    FundingUrl,
    Install(Value),
    Open {
        channels: Option<Vec<String>>,
        network: String,
    },
    Pay {
        deposit: Option<String>,
        headers: Vec<(String, String)>,
        method: String,
        url: String,
    },
    Status,
}

fn payments() -> Result<Payments, String> {
    OPEN.with_borrow(|open| open.as_ref().map(|open| open.payments.clone()))
        .ok_or_else(|| "payments are not open".to_owned())
}

fn open(network: &str, channels: Option<Vec<String>>) -> Result<Value, String> {
    let network = match network {
        "testnet" => Network::Testnet,
        _ => Network::Mainnet,
    };
    let channels = match channels {
        Some(entries) => Channels::Hosted(Arc::new(
            HostedChannelStore::open(entries, Arc::new(Keeper))
                .map_err(|error| error.to_string())?,
        )),
        None => Channels::Memory,
    };
    let payments = Payments::new(network, channels);
    payments.on_change(|message| send_event(&message));
    let status = payments.status();
    OPEN.set(Some(Open {
        hooks: BTreeMap::new(),
        layers: BTreeMap::new(),
        payments,
    }));
    Ok(status)
}

fn layer(deposit: u128) -> Result<SharedLayer, String> {
    OPEN.with_borrow_mut(|open| {
        let open = open.as_mut().ok_or("payments are not open")?;
        let payments = open.payments.clone();
        Ok(open
            .layers
            .entry(deposit)
            .or_insert_with(|| payments.paying(deposit))
            .clone())
    })
}

async fn pay(
    deposit: Option<&str>,
    method: &str,
    url: String,
    pairs: Vec<(String, String)>,
    body: Vec<u8>,
) -> Result<(Value, Vec<u8>), String> {
    let tool = is_tool_call(&body);
    let deposit = match deposit {
        Some(deposit) => deposit
            .parse::<u128>()
            .map_err(|error| format!("deposit: {error}"))?,
        None => TOOL_DEPOSIT,
    };
    let layer = layer(deposit)?;
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.append(name, value);
        }
    }
    let request = layer::Request {
        method: Method::from_bytes(method.as_bytes()).map_err(|error| error.to_string())?,
        url,
        headers,
        body: body.into(),
    };
    let fetch = Fetch {
        last: AtomicU32::new(0),
        pay: next_id(),
    };
    let response = layer
        .0
        .send(request, Next::new(&fetch))
        .await
        .map_err(|error| error.to_string())?;
    let (status, headers, mut stream, events) = response.into_parts();
    if tool {
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            bytes.extend(chunk.map_err(|error| error.to_string())?);
        }
        let pairs = headers
            .iter()
            .filter_map(|(name, value)| Some([name.as_str(), value.to_str().ok()?]))
            .collect::<Vec<_>>();
        return Ok((
            json!({
                "headers": pairs,
                "pay": fetch.pay,
                "status": status.as_u16(),
            }),
            bytes,
        ));
    }
    let hook = events.map(|events| {
        let hook = next_id();
        OPEN.with_borrow_mut(|open| {
            if let Some(open) = open.as_mut() {
                open.hooks.insert(hook, events);
            }
        });
        hook
    });
    Ok((
        json!({
            "handle": fetch.last.load(Ordering::Relaxed),
            "hook": hook,
            "pay": fetch.pay,
            "status": status.as_u16(),
        }),
        Vec::new(),
    ))
}

async fn event(hook: u32, name: &str, data: &str) -> Result<Value, String> {
    let work = OPEN.with_borrow_mut(|open| {
        let events = open.as_mut()?.hooks.get_mut(&hook)?;
        events.event(layer::Event {
            name: Some(name),
            data,
        })
    });
    if let Some(work) = work {
        work.await.map_err(|error| error.to_string())?;
    }
    Ok(Value::Null)
}

async fn execute(command: Command, body: Vec<u8>) -> Result<(Value, Vec<u8>), String> {
    let plain = |value: Result<Value, String>| value.map(|value| (value, Vec::new()));
    match command {
        Command::Close => plain(Ok(json!(payments()?.close().await))),
        Command::Done { hook } => {
            OPEN.with_borrow_mut(|open| open.as_mut().and_then(|open| open.hooks.remove(&hook)));
            plain(Ok(Value::Null))
        }
        Command::Event { data, hook, name } => plain(event(hook, &name, &data).await),
        Command::Forget => {
            payments()?.forget();
            plain(Ok(Value::Null))
        }
        Command::FundingUrl => plain(Ok(json!(payments()?.funding_url()))),
        Command::Install(credentials) => plain(payments()?.install(&credentials)),
        Command::Open { channels, network } => plain(open(&network, channels)),
        Command::Pay {
            deposit,
            headers,
            method,
            url,
        } => pay(deposit.as_deref(), &method, url, headers, body).await,
        Command::Status => plain(Ok(payments()?.status())),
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
                Err(error) => Err(error.to_string()),
            },
            Err(error) => Err(error),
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
