use std::{
    cell::RefCell,
    collections::BTreeMap,
    rc::Rc,
    sync::{Arc, atomic::AtomicU32},
};

use nanocode_app_plans::{
    ClaudeSubscriptionConfig, Options, PlanError, Plans, Provider, Record, Store,
};
use nanocode_http::layer::BoxFuture;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::service_wasm::{Fetch, host};

thread_local! {
    static OPEN: RefCell<BTreeMap<String, Rc<Plans>>> = const { RefCell::new(BTreeMap::new()) };
    static SETTINGS: RefCell<Option<Settings>> = const { RefCell::new(None) };
}

#[derive(Clone, Deserialize)]
pub(crate) struct Settings {
    claude: Option<ClaudeSubscriptionConfig>,
    issuer: Option<String>,
}

struct HostStore;

impl Store for HostStore {
    fn load<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Record, String>> {
        Box::pin(async move {
            let (value, _) = host(json!({ "op": "load", "key": key }), &[]).await?;
            Ok(Record {
                payload: value["payload"].as_str().map(str::to_owned),
                revision: value["revision"].as_u64().unwrap_or_default(),
            })
        })
    }

    fn compare_and_swap<'a>(
        &'a self,
        key: &'a str,
        revision: u64,
        payload: &'a str,
    ) -> BoxFuture<'a, Result<Option<u64>, String>> {
        Box::pin(async move {
            let (value, _) = host(
                json!({ "op": "compare_and_swap", "key": key, "payload": payload, "revision": revision }),
                &[],
            )
            .await?;
            Ok(value["revision"].as_u64())
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Command {
    Complete {
        account: String,
        code: String,
        provider: Provider,
    },
    Configure(Settings),
    Inject {
        account: String,
        provider: Provider,
    },
    Rejected {
        account: String,
        generation: String,
        provider: Provider,
    },
    SignIn {
        account: String,
        provider: Provider,
        redirect: Option<String>,
    },
    SignOut {
        account: String,
        provider: Provider,
    },
    Status {
        account: String,
        provider: Provider,
    },
}

async fn plans(account: String) -> Result<Rc<Plans>, PlanError> {
    if let Some(open) = OPEN.with_borrow(|open| open.get(&account).cloned()) {
        return Ok(open);
    }
    let settings = SETTINGS
        .with_borrow(Clone::clone)
        .ok_or_else(|| PlanError::Failed("plans are not configured".to_owned()))?;
    let defaults = Options::default();
    let plans = Rc::new(
        Plans::open(
            Arc::new(HostStore),
            Arc::new(Fetch {
                last: AtomicU32::new(0),
                pay: 0,
            }),
            Options {
                claude: settings.claude.unwrap_or(defaults.claude),
                issuer: settings.issuer.unwrap_or(defaults.issuer),
                prefix: account.clone(),
            },
        )
        .await
        .map_err(PlanError::Failed)?,
    );
    OPEN.with_borrow_mut(|open| open.insert(account, plans.clone()));
    Ok(plans)
}

async fn run(command: Command) -> Result<Value, PlanError> {
    match command {
        Command::Complete {
            account,
            code,
            provider,
        } => plans(account).await?.complete(provider, &code).await,
        Command::Configure(settings) => {
            SETTINGS.set(Some(settings));
            OPEN.with_borrow_mut(BTreeMap::clear);
            Ok(Value::Null)
        }
        Command::Inject { account, provider } => {
            Ok(json!(plans(account).await?.inject(provider).await?))
        }
        Command::Rejected {
            account,
            generation,
            provider,
        } => plans(account)
            .await?
            .rejected(provider, &generation)
            .await
            .map(|()| Value::Null),
        Command::SignIn {
            account,
            provider,
            redirect,
        } => plans(account).await?.sign_in(provider, redirect).await,
        Command::SignOut { account, provider } => plans(account)
            .await?
            .sign_out(provider)
            .await
            .map(|()| Value::Null),
        Command::Status { account, provider } => plans(account).await?.status(provider).await,
    }
}

pub(crate) async fn execute(command: Command, _: Vec<u8>) -> Result<(Value, Vec<u8>), Value> {
    run(command)
        .await
        .map(|value| (value, Vec::new()))
        .map_err(|error| json!(error))
}
