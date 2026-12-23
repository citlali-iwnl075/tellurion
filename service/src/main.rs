mod activity;
mod approvals;
mod collaboration;
mod collaboration_reads;
mod commands;
mod control;
mod cron;
mod cross_team;
mod daily_hold;
mod db;
mod dispatch;
mod duty;
mod file_edits;
mod forget;
mod goal_board;
mod goal_flow;
mod housemates;
mod http;
mod job_runner;
mod memory;
mod nicknames;
mod pairing;
mod partner_limit;
mod partners;
mod peer_dispatch;
mod peer_tasks;
mod questions;
mod quota;
mod recap;
mod remote_http;
#[allow(dead_code)]
mod remote_session;
mod search;
mod storage;
mod submissions;
mod teams;
mod wire;

use std::{
    io::{Read, Write},
    path::PathBuf,
};
use tokio::{net::TcpListener, sync::oneshot};
use wire::{PROTOCOL, Ready};

#[derive(Debug)]
enum Error {
    Storage,
    Busy,
    Invalid,
    Missing,
    KeyReuse,
    Revision,
    PartnerBusy,
    SummaryBusy,
    NothingToSummarize,
    Cursor,
    Unauthorized,
    TooLarge,
    AlreadyReviewed,
    // S216 (#123 B2): cross-team send route (§4.1 error table).
    TargetNotFound,
    TargetPartnerNotFound,
    SameTeam,
    SamePartner,
    LoopLimit,
    RateLimited,
    // S247 中12: deleting a task that is referenced by dependencies or has an in-flight run.
    TaskInUse,
    TaskHasDependents,
    // S325: archiving or deleting a team that still has running runs or an in-progress task.
    TeamBusy,
    TeamDeleted,
}
type Result<T> = std::result::Result<T, Error>;
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref().and_then(|arg| arg.to_str()) == Some("--job-runner") {
        let rest = match args
            .map(|arg| arg.into_string())
            .collect::<std::result::Result<Vec<String>, _>>()
        {
            Ok(rest) => rest,
            Err(_) => std::process::exit(64),
        };
        std::process::exit(job_runner::run(&rest));
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(async_main())
}
async fn async_main() -> std::process::ExitCode {
    match serve().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("Tellurion: {reason}");
            if reason == "profile locked or incompatible" {
                return std::process::ExitCode::from(78);
            }
            std::process::ExitCode::FAILURE
        }
    }
}
async fn serve() -> std::result::Result<(), &'static str> {
    let mut args = std::env::args_os().skip(1);
    let dir = args
        .next()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("expected an absolute profile directory")?;
    let (mut demo, mut dispatch, mut catalog) = (false, false, false);
    for arg in args {
        if arg == "--demo" {
            demo = true
        } else if arg == "--dispatch" {
            dispatch = true
        } else if arg == "--catalog" {
            catalog = true
        } else {
            return Err("unexpected arguments");
        }
    }
    if catalog && (demo || dispatch) {
        return Err("invalid catalog mode");
    }
    cron::set_demo(demo);
    let (start, started) = oneshot::channel();
    let (end, ended) = oneshot::channel();
    // Parent owns stdin. No bootstrap secrets on disk, argv, stdout or URLs.
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut bytes = [0u8; 65];
        if input.read_exact(&mut bytes).is_ok()
            && bytes[64] == b'\n'
            && bytes[..64].iter().all(u8::is_ascii_hexdigit)
        {
            let _ = start.send(String::from_utf8_lossy(&bytes[..64]).into_owned());
            bytes.fill(0);
            let _ = input.read_exact(&mut [0u8; 1]);
        }
        let _ = end.send(());
    });
    let secret = tokio::time::timeout(std::time::Duration::from_secs(15), started)
        .await
        .map_err(|_| "bootstrap timeout")?
        .map_err(|_| "invalid bootstrap")?;
    let (db, stopped) = db::Db::open(&dir, demo).map_err(|_| "profile locked or incompatible")?;
    let socket = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "bind failed")?;
    let addr = socket.local_addr().map_err(|_| "no local address")?;
    if dispatch {
        db.mutate(dispatch::enable)
            .await
            .map_err(|_| "dispatcher initialization failed")?;
        cron::spawn(db.clone(), demo);
    } else if catalog {
        db.mutate(|db| dispatch::ensure_catalog(db))
            .await
            .map_err(|_| "partner initialization failed")?;
    }
    // Attachment orphan sweep: once at startup, then hourly.
    storage::spawn_cleanup(db.clone());
    let router = http::router(db.clone(), secret, addr.to_string(), dispatch, catalog);
    let ready = Ready {
        protocol: PROTOCOL,
        port: addr.port(),
    };
    writeln!(
        std::io::stdout(),
        "{}",
        serde_json::to_string(&ready).map_err(|_| "startup failed")?
    )
    .and_then(|_| std::io::stdout().flush())
    .map_err(|_| "parent unavailable")?;
    let result = tokio::select! {
        _ = ended => Ok(()),
        result = axum::serve(socket, router) => result.map_err(|_| "listener failed"),
    };
    db.stop().await;
    stopped.await.map_err(|_| "database thread failed")?;
    result
}
