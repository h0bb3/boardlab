// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).
// Modified 2026-12-21: copied into Kortlabbet and extended with opt-in --inspect, --drc-json,
// --drc-only, and --export-fab flags while preserving autorouter behavior and wasm32-wasip1 support.

//! freerouting-rs: Standalone native Rust PCB autorouter CLI (Specctra DSN -> Specctra SES
//! and native KiCad .kicad_pcb -> .kicad_pcb), plus Kortlabbet inspect/DRC/fab tools.
//! Zero JVM, zero JNI, zero GUI, zero Xvfb.

#![allow(dead_code)]

mod affinity;
mod autoroute;
mod batch;
mod board;
mod drc;
mod dsn;
mod fab;
mod fxhash;
mod geom;
mod inspect;
mod kicad;
mod netidx;
mod octtree;
mod pathfinder;
mod pour;
mod prof;
mod pulltight;
mod ses;
mod sexp;
mod trace;
mod viamin;

use std::env;
use std::path::PathBuf;
use std::process;
use std::time::Instant;

use batch::{run_batch_autorouter, BatchConfig};

fn print_usage() {
    eprintln!(
        "freerouting-rs — standalone native Rust PCB autorouter (DSN -> SES)\n\
         Usage:\n\
         \tfreerouting-rs -de <input.dsn> -do <output.ses> [options]\n\n\
         Options (Freerouting 1.9.0 CLI compatible):\n\
         \t-de <file>        Input Specctra DSN file\n\
         \t-do <file>        Output Specctra SES file\n\
         \t-mp <N>           Max autorouter passes (default: 20)\n\
         \t-j, --threads <N> Parallel portfolio worker threads (default: min(4, CPUs))\n\
         \t--deterministic   Reproducible single-thread clock-free mode (-j 1, ignores --max-time)\n\
         \t--max-time <sec>  Optional wall-clock time budget in seconds\n\
         \t-oit <pct>        Post-route optimization improvement threshold % (default: 1.0)\n\
         \t--seed <N>        Net-ordering seed (default: 0)\n\
         \t-dct <sec>        Ignored (headless CLI, zero GUI delay)\n\
         \t--no-opt          Skip post-route optimization\n\
         \t--verify-drc      Run exact built-in Euclidean clearance DRC check before exit\n\
         \t--no-board-file   With a .dsn input: do not import KiCad rules/obstacles from a\n\
         \t                  sibling .kicad_pcb (same stem or sole .kicad_pcb in folder)\n\
         \t--drc-only        Skip autorouting (inspect, DRC, and/or fab export only)\n\
         \t--inspect <json>  Write board geometry, nets, ratsnest, and stats as JSON\n\
         \t--drc-json <json> Run structured DRC and write JSON report\n\
         \t--export-fab <d>  Write RS-274X Gerbers, Excellon drill (.drl), and manifest to dir\n\
         \t-q, --quiet       Minimal stderr logging\n\
         \t-h, --help        Show this help"
    );
}

/// Tune glibc's malloc so freed search trees and board clones return to the OS instead of staying
/// pinned in per-thread arenas (glibc's dynamic mmap threshold otherwise grows up to 32 MB per
/// arena). Four arenas match the default 4-thread slot without lock contention.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn configure_allocator() {
    unsafe extern "C" {
        fn mallopt(param: std::ffi::c_int, value: std::ffi::c_int) -> std::ffi::c_int;
    }
    const M_TRIM_THRESHOLD: std::ffi::c_int = -1;
    const M_MMAP_THRESHOLD: std::ffi::c_int = -3;
    const M_ARENA_MAX: std::ffi::c_int = -8;
    unsafe {
        mallopt(M_ARENA_MAX, 4);
        mallopt(M_MMAP_THRESHOLD, 128 * 1024);
        mallopt(M_TRIM_THRESHOLD, 128 * 1024);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn configure_allocator() {}

fn main() {
    configure_allocator();
    trace::init();
    prof::start();
    let args: Vec<String> = env::args().collect();
    let mut input_dsn: Option<PathBuf> = None;
    let mut output_ses: Option<PathBuf> = None;
    let mut cfg = BatchConfig {
        threads: std::thread::available_parallelism()
            .map(|n| n.get().min(4))
            .unwrap_or(1),
        ..Default::default()
    };
    let mut deterministic_mode = false;
    let mut verify_drc = false;
    let mut use_board_file = true;
    let mut drc_only = false;
    let mut inspect_path: Option<PathBuf> = None;
    let mut drc_json_path: Option<PathBuf> = None;
    let mut export_fab_dir: Option<PathBuf> = None;

    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "-de" | "--input" => {
                i += 1;
                if i < args.len() {
                    input_dsn = Some(PathBuf::from(&args[i]));
                }
            }
            "-do" | "--output" => {
                i += 1;
                if i < args.len() {
                    output_ses = Some(PathBuf::from(&args[i]));
                }
            }
            "-mp" | "--max-passes" => {
                i += 1;
                if i < args.len() {
                    cfg.max_passes = args[i].parse().unwrap_or(20);
                }
            }
            "-oit" => {
                i += 1;
                if i < args.len() {
                    cfg.opt_improvement_threshold_pct = args[i].parse().unwrap_or(1.0);
                }
            }
            "--no-board-file" => use_board_file = false,
            "--seed" => {
                i += 1;
                if i < args.len() {
                    cfg.seed = args[i].parse().unwrap_or(0);
                }
            }
            "--max-time" => {
                i += 1;
                if i < args.len() {
                    cfg.max_time_secs = args[i].parse().ok();
                }
            }
            "-j" | "--threads" | "-t" | "-mt" => {
                i += 1;
                if i < args.len() {
                    cfg.threads = args[i].parse().unwrap_or(cfg.threads).clamp(1, 8);
                }
            }
            "--deterministic" => {
                deterministic_mode = true;
            }
            "-dct" | "-l" | "-dr" | "-di" | "-inc" => {
                // Drop-in Freerouting CLI compatibility: consume value and ignore
                i += 1;
            }
            "-hr" | "-da" | "-dl" | "-gui.enabled=false" => {
                // Drop-in compatibility boolean flags
            }
            "--no-opt" => {
                cfg.run_opt = false;
            }
            "--verify-drc" => {
                verify_drc = true;
            }
            "--drc-only" => {
                drc_only = true;
            }
            "--inspect" => {
                i += 1;
                if i < args.len() {
                    inspect_path = Some(PathBuf::from(&args[i]));
                }
            }
            "--drc-json" => {
                i += 1;
                if i < args.len() {
                    drc_json_path = Some(PathBuf::from(&args[i]));
                }
            }
            "--export-fab" => {
                i += 1;
                if i < args.len() {
                    export_fab_dir = Some(PathBuf::from(&args[i]));
                }
            }
            "-q" | "--quiet" => {
                cfg.verbose = false;
            }
            "-h" | "--help" => {
                print_usage();
                return;
            }
            other => {
                if other.starts_with('-') {
                    eprintln!("warning: ignoring unknown flag {other}");
                } else if input_dsn.is_none() {
                    input_dsn = Some(PathBuf::from(other));
                } else if output_ses.is_none() {
                    output_ses = Some(PathBuf::from(other));
                }
            }
        }
        i += 1;
    }

    if deterministic_mode {
        cfg.threads = 1;
        cfg.max_time_secs = None;
    }

    let Some(in_path) = input_dsn else {
        print_usage();
        process::exit(2);
    };
    let is_kicad_pcb = in_path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("kicad_pcb"));
    let out_path = output_ses.unwrap_or_else(|| {
        if is_kicad_pcb {
            let stem = in_path.file_stem().and_then(|s| s.to_str()).unwrap_or("board");
            in_path.with_file_name(format!("{stem}_routed.kicad_pcb"))
        } else {
            in_path.with_extension("ses")
        }
    });

    let t_total = Instant::now();
    let t_load = Instant::now();
    let mut board = if is_kicad_pcb {
        match kicad::load_kicad_pcb(&in_path) {
            Ok(b) => b,
            Err(e) => {
                eprintln!("error: {e}");
                process::exit(1);
            }
        }
    } else {
        match dsn::load_dsn(&in_path) {
            Ok(mut b) => {
                // Specctra DSN omits zone fill settings, copper text, solder-mask graphics,
                // footprint keepouts, and pad drill sizes. When the KiCad board it was exported
                // from lies beside it (and passes pad-coordinate verification), import those
                // extras (`--no-board-file` turns that off).
                if use_board_file {
                    if let Some(sib) = kicad::read_sibling_board_extras(&in_path, &mut b) {
                        eprintln!("note: loaded sibling board rules/obstacles from {}", sib.display());
                    }
                }
                b
            }
            Err(e) => {
                eprintln!("error: {e}");
                process::exit(1);
            }
        }
    };
    let load_s = t_load.elapsed().as_secs_f64();

    if cfg.verbose {
        trace::eline(format_args!(
            "loaded {}: {} layers ({} signal), {} nets, {} items, unit={} res={} ({:.3} s)",
            in_path.display(),
            board.layer_count(),
            board.signal_layers().len(),
            board.nets.len().saturating_sub(1),
            board.items.len(),
            board.unit,
            board.resolution,
            load_s
        ));
    }

    let input_format = if is_kicad_pcb { "kicad_pcb" } else { "dsn" };

    if !drc_only {
        let stats = run_batch_autorouter(&mut board, &cfg);
        board.snap_t_junctions();
        if trace::on() {
            trace::emit("final", stats.final_open, stats.final_vias, stats.final_length_mm, "");
            trace::emit_counters("counters");
            for net_no in 1..board.nets.len() {
                let comps = board.net_components(net_no as i32);
                let pin_comps = comps
                    .iter()
                    .filter(|c| {
                        c.iter().any(|&id| {
                            matches!(
                                board.items[id].kind,
                                board::ItemKind::Pin { .. } | board::ItemKind::ConductionArea { .. }
                            )
                        })
                    })
                    .count();
                if pin_comps > 1 {
                    eprintln!(
                        "@ open-net {} '{}' pins={} pin_comps={} plane_layers={:?} pour_layers={:?}",
                        net_no,
                        board.nets[net_no].name,
                        board.nets[net_no].pin_ids.len(),
                        pin_comps,
                        board.nets[net_no].plane_layers,
                        board.nets[net_no].signal_pour_layers
                    );
                    for c in &comps {
                        let pins: Vec<String> = c
                            .iter()
                            .filter_map(|&id| match &board.items[id].kind {
                                board::ItemKind::Pin { center, .. } => Some(format!("({},{})", center.x, center.y)),
                                _ => None,
                            })
                            .collect();
                        if !pins.is_empty() {
                            eprintln!("@   comp items={} pins={}", c.len(), pins.join(" "));
                        }
                    }
                }
            }
        }

        let t_save = Instant::now();
        let write_res = if is_kicad_pcb {
            kicad::write_kicad_pcb(&in_path, &out_path, &board)
        } else {
            ses::write_ses(&board, &out_path)
        };
        if let Err(e) = write_res {
            eprintln!("error: {e}");
            process::exit(1);
        }
        let save_s = t_save.elapsed().as_secs_f64();

        let total_s = t_total.elapsed().as_secs_f64();
        if cfg.verbose {
            trace::eline(format_args!(
                "done -> {}: open {} -> {} | vias {} | len {:.2} mm | passes {} (+{} opt) | route {:.3}s opt {:.3}s total {:.3}s (io {:.3}s)",
                out_path.display(),
                stats.initial_open,
                stats.final_open,
                stats.final_vias,
                stats.final_length_mm,
                stats.passes_run,
                stats.opt_passes_run,
                stats.route_secs,
                stats.opt_secs,
                total_s,
                load_s + save_s
            ));
        }
    }

    if let Some(ref p) = inspect_path {
        if let Err(e) = inspect::write_inspect_json(&board, input_format, p) {
            eprintln!("error: {e}");
            process::exit(1);
        }
    }

    if let Some(ref p) = drc_json_path {
        let report = drc::run_drc_report(&mut board, input_format);
        if let Err(e) = drc::write_drc_json(&report, p) {
            eprintln!("error: {e}");
            process::exit(1);
        }
    }

    if let Some(ref dir) = export_fab_dir {
        let stem = in_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("board");
        if let Err(e) = fab::export_fab(&board, dir, stem) {
            eprintln!("error: {e}");
            process::exit(1);
        }
    }

    if verify_drc {
        let (viols, samples) = board.verify_drc();
        if viols > 0 {
            eprintln!("DRC FAILED: {viols} clearance violations!");
            for s in samples {
                eprintln!("  - {s}");
            }
            process::exit(3);
        } else if cfg.verbose {
            trace::eline(format_args!("DRC OK: 0 clearance violations."));
        }
    }
    // The result is on disk: leave without taking the board apart piece by piece.
    process::exit(0);
}
