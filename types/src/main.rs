use nanocode_app_host::{
    approvals::{ApprovalRequest, Decision},
    command::Command,
    settings::Configuration,
};
use ts_rs::{Config, TS};

fn main() {
    let Some(out) = std::env::args().nth(1) else {
        eprintln!("usage: nanocode-ts-types <out-dir>");
        std::process::exit(2);
    };
    let config = Config::new().with_out_dir(out).with_large_int("number");
    let exported = Command::export_all(&config)
        .and_then(|()| Configuration::export_all(&config))
        .and_then(|()| ApprovalRequest::export_all(&config))
        .and_then(|()| Decision::export_all(&config));
    if let Err(error) = exported {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
