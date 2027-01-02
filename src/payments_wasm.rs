use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
};

use nanocode_app_payments::{
    ChannelKeeper, Channels, HostedChannelStore, KeepFuture, Network, Payments, SharedLayer,
    TOOL_DEPOSIT, is_tool_call,
};
use nanocode_http::{
    Method,
    header::{HeaderMap, HeaderName, HeaderValue},
    layer::{self, EventHook, Next},
};
use nanocode_sync::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::service_wasm::{Fetch, host, next_id, send_event};

struct Open {
    hooks: BTreeMap<u32, Box<dyn EventHook>>,
    layers: BTreeMap<u128, SharedLayer>,
    payments: Payments,
}

thread_local! {
    static OPEN: std::cell::RefCell<Option<Open>> = const { std::cell::RefCell::new(None) };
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
pub(crate) enum Command {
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

pub(crate) async fn execute(command: Command, body: Vec<u8>) -> Result<(Value, Vec<u8>), Value> {
    run(command, body).await.map_err(Value::String)
}

async fn run(command: Command, body: Vec<u8>) -> Result<(Value, Vec<u8>), String> {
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
