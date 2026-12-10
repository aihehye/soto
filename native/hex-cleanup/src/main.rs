mod dictation;
mod protocol;

use std::{
    env,
    io::{self, BufWriter},
    path::PathBuf,
    process::ExitCode,
    time::Instant,
};

use dictation::cleanup::Runtime;
use serde_json::json;

fn model_dir() -> Result<PathBuf, String> {
    let mut args = env::args_os().skip(1);
    if args.next().is_some_and(|arg| arg == "--model-dir")
        && let Some(dir) = args.next()
        && !dir.is_empty()
        && args.next().is_none()
    {
        return Ok(dir.into());
    }
    Err("usage: wisper-hex-cleanup --model-dir <dir>".into())
}

fn run() -> Result<(), String> {
    let folder = model_dir()?;
    let started = Instant::now();
    let model = Runtime::load(&folder)
        .map_err(|error| format!("could not load {}: {error}", folder.display()))?;
    let ready = json!({
        "type": "ready",
        "version": "3.1",
        "loadMs": started.elapsed().as_millis() as u64,
    });

    let mut output = BufWriter::new(io::stdout().lock());
    protocol::write_line(&mut output, &ready)
        .and_then(|()| protocol::serve(io::stdin().lock(), &mut output, |request| {
            model.score(
                &request.text,
                request.asr_family,
                request.style.is_casual(),
                &request.protected_terms,
            )
        }))
        .map_err(|error| format!("protocol I/O: {error}"))
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("wisper-hex-cleanup: {error}");
            ExitCode::FAILURE
        }
    }
}
