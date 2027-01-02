use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    sync::Arc,
};

use nanocode::Tool;
use nanocode::{
    claude::ClaudeAuthProvider,
    process::FileHost,
    session_host::{LogEntry, LogPage, LoggedEvent, Submission, Submitted, TurnRecord},
};
use nanocode_app_host::{
    approvals::BoxFuture,
    host::{AppCore, Host, Published},
    layers::SharedLayer,
    providers::{Accounts, Catalog, Service},
    records::{Recorded, Records},
    session::{SharedSql, Storage},
    settings::{HostShell, McpServerConfig},
};
use nanocode_http::layer::Sender;
use serde_json::Value;

use super::{events, logs::Log, transport::WorkerTransport, workspace};

impl Records for Log {
    fn submit<'a>(&'a self, submission: &'a Submission) -> Recorded<'a, Submitted> {
        Box::pin(Self::submit(self, submission))
    }

    fn submit_buffered<'a>(&'a self, submission: &'a Submission) -> Recorded<'a, Submitted> {
        Box::pin(Self::submit_buffered(self, submission))
    }

    fn append<'a>(&'a self, entries: &'a [LogEntry]) -> Recorded<'a, Vec<LoggedEvent>> {
        Box::pin(Self::append(self, entries))
    }

    fn retry<'a>(
        &'a self,
        request_id: &'a str,
        error: &'a str,
        kind: &'a str,
        retry_at: u64,
    ) -> Recorded<'a, Option<(TurnRecord, Option<LoggedEvent>)>> {
        Box::pin(Self::retry(self, request_id, error, kind, retry_at))
    }

    fn interrupted<'a>(&'a self, request_id: &'a str, note: &'a str) -> Recorded<'a, ()> {
        Box::pin(Self::interrupted(self, request_id, note))
    }

    fn page(&self, after: u64, limit: usize) -> Recorded<'_, LogPage> {
        Box::pin(Self::page(self, after, limit))
    }

    fn page_bounded(&self, after: u64, limit: usize, max_bytes: usize) -> Recorded<'_, LogPage> {
        Box::pin(Self::page_bounded(self, after, limit, max_bytes))
    }

    fn turn_page<'a>(
        &'a self,
        request_id: &'a str,
        after: u64,
        limit: usize,
    ) -> Recorded<'a, LogPage> {
        Box::pin(Self::turn_page(self, request_id, after, limit))
    }

    fn turn_page_bounded<'a>(
        &'a self,
        request_id: &'a str,
        after: u64,
        limit: usize,
        max_bytes: usize,
    ) -> Recorded<'a, LogPage> {
        Box::pin(Self::turn_page_bounded(
            self, request_id, after, limit, max_bytes,
        ))
    }

    fn import_events<'a>(&'a self, after: u64, events: &'a [LoggedEvent]) -> Recorded<'a, u64> {
        Box::pin(Self::import_events(self, after, events))
    }
}

struct WorkerHost;

const REFUSED: &str = "this worker keeps that in its own host";

impl Accounts for WorkerHost {
    fn data_dir(&self) -> &Path {
        Path::new("/")
    }

    fn model(&self) -> Arc<dyn Sender> {
        Arc::new(WorkerTransport::CLAUDE)
    }

    fn paid(&self, _service: Service, _url: &str) -> Result<SharedLayer, String> {
        Err(REFUSED.into())
    }

    fn claude_plan(&self) -> Result<Arc<dyn ClaudeAuthProvider>, String> {
        Err(REFUSED.into())
    }

    fn http(&self) -> Result<Arc<dyn Sender>, String> {
        Ok(Arc::new(WorkerTransport::CODEX))
    }
}

impl Host for WorkerHost {
    fn send(&self, _message: Vec<u8>) {}

    fn platform(&self, _command: Value) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err(REFUSED.to_owned()) })
    }

    fn files(&self) -> Arc<dyn FileHost> {
        Arc::new(workspace::HostFiles)
    }

    fn shell(&self) -> Arc<dyn HostShell> {
        Arc::new(workspace::HostShell)
    }

    fn today(&self) -> fn() -> String {
        String::new
    }

    fn create_dir<'a>(&'a self, _path: &'a Path) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn sql(&self) -> BoxFuture<'_, Result<Arc<dyn SharedSql>, String>> {
        Box::pin(async { Err(REFUSED.to_owned()) })
    }

    fn mcp_tools(
        &self,
        _servers: Vec<McpServerConfig>,
        _paid: bool,
    ) -> BoxFuture<'_, Result<Vec<Arc<dyn Tool>>, String>> {
        Box::pin(async { Err(REFUSED.to_owned()) })
    }

    fn records<'a>(
        &'a self,
        _core: &'a AppCore,
        session: &'a str,
    ) -> BoxFuture<'a, Result<Arc<dyn Records>, String>> {
        Box::pin(async move { super::log(session).await.map(|log| log as Arc<dyn Records>) })
    }

    fn storage<'a>(&'a self, _data_dir: &'a Path) -> BoxFuture<'a, Result<Storage, String>> {
        Box::pin(async { Err(REFUSED.to_owned()) })
    }

    fn publish<'a>(
        &'a self,
        _session: &'a str,
        published: Published,
        events: &'a [LoggedEvent],
    ) -> BoxFuture<'a, Result<(), String>> {
        let events = events.to_vec();
        match published {
            Published::Logged => Box::pin(events::publish(events)),
            Published::Live => Box::pin(events::publish_live(events)),
        }
    }
}

#[cfg(feature = "codex")]
struct NoPlan;

#[cfg(feature = "codex")]
impl nanocode_app_codex::ChatGptPlan for NoPlan {
    fn chatgpt_plan(&self) -> BoxFuture<'_, Result<nanocode::codex::OpenAiAuth, String>> {
        Box::pin(async { Err(REFUSED.to_owned()) })
    }
}

thread_local! {
    static CORE: RefCell<Option<Core>> = const { RefCell::new(None) };
}

pub(crate) struct Core {
    _host: Arc<dyn Host>,
    core: Arc<AppCore>,
}

pub(crate) type Saved = Option<Core>;

pub(crate) fn save() -> Saved {
    CORE.with_borrow_mut(Option::take)
}

pub(crate) fn restore(saved: Saved) {
    CORE.set(saved);
}

fn catalogs() -> Vec<Arc<dyn Catalog>> {
    vec![
        #[cfg(not(nanocode_codex_only))]
        Arc::new(nanocode_app_host::claude::Claude::new()),
        #[cfg(feature = "codex")]
        Arc::new(nanocode_app_codex::Codex::new(
            std::sync::Weak::<NoPlan>::new(),
        )),
        #[cfg(feature = "pi")]
        Arc::new(nanocode_app_pi::Pi),
        #[cfg(feature = "antigravity")]
        Arc::new(nanocode_app_antigravity::Antigravity),
    ]
}

pub fn core() -> Arc<AppCore> {
    CORE.with_borrow_mut(|core| {
        let core = core.get_or_insert_with(|| {
            let host: Arc<dyn Host> = Arc::new(WorkerHost);
            let core = AppCore::cataloged(Arc::downgrade(&host), PathBuf::from("/"), catalogs());
            Core { _host: host, core }
        });
        Arc::clone(&core.core)
    })
}
