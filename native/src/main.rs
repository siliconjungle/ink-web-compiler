use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufWriter},
    path::PathBuf,
    process::ExitCode,
};

use clap::Parser;
use ink_web_render::{Action, Result, Screen, View};

mod generated;

/// Run an Ink web view compiled into a native executable.
#[derive(Parser)]
#[command(version)]
struct Args {
    /// Write a PNG of the current viewport.
    #[arg(short, long)]
    output: Option<PathBuf>,
    #[arg(long, default_value_t = 1024)]
    width: u32,
    #[arg(long, default_value_t = 768)]
    height: u32,
    #[arg(long, default_value_t = 1.)]
    scale: f32,
    #[arg(long)]
    dark: bool,
    #[arg(long)]
    transparent: bool,
    /// Open an interactive desktop window (requires the window feature).
    #[arg(long)]
    window: bool,
    /// Replay a JSON input event. Repeat to build a sequence.
    #[arg(long)]
    action: Vec<String>,
    /// Include matching elements' text and CSS viewport rects.
    #[arg(long)]
    inspect: Vec<String>,
    /// Write the JSON result to a file instead of standard output.
    #[arg(long)]
    report: Option<PathBuf>,
}

fn run(args: Args) -> Result<()> {
    let program = generated::program();
    let screen = Screen {
        width: args.width,
        height: args.height,
        scale: args.scale,
        dark: args.dark,
    };
    let window = args.window
        || (args.output.is_none()
            && args.action.is_empty()
            && args.inspect.is_empty()
            && args.report.is_none());
    if window {
        if args.output.is_some()
            || args.report.is_some()
            || !args.action.is_empty()
            || !args.inspect.is_empty()
            || args.transparent
        {
            return Err("Window mode cannot be combined with capture, replay or inspection".into());
        }
        #[cfg(feature = "window")]
        return ink_web_render::open_window(program, screen);
        #[cfg(not(feature = "window"))]
        return Err("Build the renderer with --features window to open a desktop window".into());
    }
    if args.output.is_some() && args.output == args.report {
        return Err("Use distinct paths for the PNG and JSON report".into());
    }
    let mut view = View::new(program, screen)?;
    for encoded in &args.action {
        let action: Action = serde_json::from_str(encoded)?;
        view.dispatch(&action)?;
    }
    let mut elements = BTreeMap::new();
    for selector in args.inspect {
        elements.insert(selector.clone(), view.inspect(&selector)?);
    }
    let frame = view.paint(args.transparent)?;
    let screen = view.screen();
    let report = serde_json::json!({
        "format":"ink-web-frame-v1",
        "width":frame.width, "height":frame.height,
        "viewport":{"width":screen.width,"height":screen.height,"scale":screen.scale,"dark":screen.dark},
        "elements":elements
    });
    if let Some(output) = args.output {
        let mut stream = BufWriter::new(fs::File::create(output)?);
        frame.write_png(&mut stream)?;
        io::Write::flush(&mut stream)?;
    }
    if let Some(path) = args.report {
        fs::write(path, serde_json::to_vec_pretty(&report)?)?;
    } else {
        println!("{report}");
    }
    Ok(())
}

fn main() -> ExitCode {
    match run(Args::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("ink-web-render: {error}");
            ExitCode::FAILURE
        }
    }
}
