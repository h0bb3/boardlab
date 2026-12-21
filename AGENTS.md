# BoardLab — Agent Notes and Project Rules

Read this file before changing BoardLab. Record durable project decisions and
non-obvious facts here in the same commit as the work.

## Ownership, Name, Privacy, and Language

- **Name:** **BoardLab** (renamed from the Swedish working name on 2026-12-21
  per Tobias's decision for an English title and English repository; Tobias may
  refine the name later).
- **Owner:** Tobias's personal project (not Sourceful).
- **Repository:** `https://github.com/h0bb3/boardlab`, **private** until Tobias
  explicitly decides to make it public. Never make the repository or a preview
  public without the owner's explicit yes.
- **Never push to `srcfl/*`.** BoardLab is completely separate from Sourceful
  repositories.
- **Never commit proprietary boards** (such as `MG21` or private customer
  designs). Only open-source demo fixtures (`ecc83`, `sonde_xilinx`,
  `pic_programmer` from KiCad demos) or synthetic test fixtures belong in git.
- **App language:** **English** for all user-facing text, repository/package
  names, MCP server/tool names, UI, AI designer conversation and demo,
  schematics/board labels, explanations, error messages, and user docs
  (decisions 2026-12-21, Circus m142 & t732).

## License and GPLv3 Compliance

- BoardLab is licensed under **GNU GPLv3 only (`GPL-3.0-only`)**; see
  `LICENSE` and `NOTICE`.
- `router/` incorporates `freerouting-rs` (commit `066f806`, `GPL-3.0-only`,
  derived from Freerouting 1.9.0) with permission (decision 2026-12-21, m141).
  Preserve all SPDX headers, copyright notices, and GPLv3 §5(a) modification
  dates whenever modifying files in `router/`.
- When distributing compiled WASM (`freerouting-rs.wasm`) to external users in
  the future, always provide exact Corresponding Source per GPLv3 §6.
- AGPLv3 for a hosted network service remains a future option for BoardLab's
  own server code, while `router/` keeps its `GPL-3.0-only` headers.

## Product and Architecture Principles

- **Conversation first, editor as view and verification:** The AI designer
  conversation (in-app or external MCP client) drives changes through small,
  deterministic JSON commands. The 2D PCB viewer is where the user inspects,
  points (`"this"`), reviews proposals, and approves or undoes.
- **CoreCAD-style MCP bridge:** The browser tab announces its JSON Schema tools
  over WebSocket (`/BoardLab/ws`) to the stateless Streamable HTTP MCP relay
  (`/BoardLab/mcp/<code>`). The relay adds `boardlab_status`. When no tab
  is attached, the standalone headless MCP endpoint (`/BoardLab/mcp`) runs
  the exact same tool set on the native Rust engine and renders PNG board
  previews server-side.
- **Proposals and revision safety:** `route_board` produces a previewable
  proposal by default (`apply: false`). Applying a proposal requires the
  matching `base_revision` and creates one undoable revision step.
- **Local WASM first, explicit server fallback:** Browser routing runs
  `freerouting-rs` compiled to `wasm32-wasip1` in a dedicated Web Worker with
  in-memory WASI Preview 1 (zero host paths, works offline). Server fallback
  (`POST /BoardLab/api/route`) uses multi-threaded native `freerouting-rs`
  for heavy boards and requires explicit user consent in the UI checkbox
  (external MCP tool arguments cannot override local UI consent), plus strict
  `Origin`, `Host`, and `Content-Type: application/json` enforcement.
- **Static & download safety:** When `SERVE_STATIC=1`, files are served only
  after rejecting `..`/nulls/backslashes and verifying `fs.realpathSync` stays
  strictly inside `index.html`, `style.css`, `LICENSE`, `NOTICE`, `src/`, or
  `assets/`. Export downloads sanitize filenames and require matching
  `X-BoardLab-File` headers. Error strings are sanitized at HTTP/MCP
  boundaries so no host paths leak.
- **Specctra DSN vs KiCad fabrication:** Specctra `.dsn` routing outputs a
  `.ses` session file; Gerber/Excellon fabrication export is refused on `.dsn`
  inputs so unrouted copper is never exported silently.
- **DRC coverage:** Built-in DRC checks all alive traces and vias (including
  `UserFixed` items imported from existing `.kicad_pcb` files) on both
  rectangular and polygon board outlines, and explicitly lists unsupported
  rules (silkscreen, full zone refill, NPTH mounting holes).
- **Step 2 schematic, parts, and ERC (`src/eda/`):**
  - Requirements explicitly separate `confirmed`, `assumed` (defaults), and
    `open` (unanswered) entries. Requirement swaps (such as `USB-C` ↔ `USB-A`)
    propagate across blocks, bound parts/footprints, schematic nets (e.g.
    adding/removing 5.1 kΩ CC1/CC2 pull-downs), PCB/DRC/fab staleness, and BOM
    cost deltas.
  - Component lookup (`search_parts`, `GET /BoardLab/api/parts`, `bind_part`,
    `estimate_cost`) uses a **read-only** curated LCSC/JLCPCB snapshot with
    stock, Basic/Extended feeder tiers, unit price breaks, and explicit
    distributor-vs-assembly stock & cost exclusions disclaimers. **BoardLab
    never places component or PCB orders.**
  - Deterministic ERC (`src/eda/erc.js`) checks `output_conflict` (e.g. TX↔TX),
    `input_undriven` (e.g. RX↔RX), `missing_power`, `pin_map_mismatch` (symbol
    pins vs bound footprint pads), `voltage_domain_mismatch`, and
    `unconnected_pin` (cleared via `set_no_connect`), and explicitly lists
    unsupported checks (SPICE, USB differential impedance, RF tuning/EMC,
    thermal derating, manufacturer datasheet revision sync).
  - Unified undo/redo history (`src/doc/state.js` & `bridge/mcp-headless.js`)
    covers requirement changes, part binds, schematic edits (including atomic
    multi-net `connect_pins` fixes), `compile_to_pcb`, and `apply_proposal`
    so every edit reverses in one step.
  - `compile_to_pcb` (`src/eda/pcb-compiler.js`) refuses compilation while ERC
    errors exist (unless `allow_erc_errors: true`), emits real KiCad 9
    `.kicad_pcb` + `.kicad_pro` including RF antenna copper/via/pour keepout
    zones, and feeds directly into `freerouting-rs` (WASM & native).
- **No build step for frontend:** Plain ES modules under `src/`, zero frontend
  bundler. Run `python3 tools/stamp.py` after changing any page file and keep
  all CSS colours as `light-dark(light, dark)` pairs checked by
  `python3 tools/pair_colours.py`.

## Router Invariants (`router/`)

- Pure `std` Rust — **zero external crate dependencies**.
- Keep `cargo clippy --all-targets -- -D warnings` and `cargo test` at 0
  warnings / 100% pass.
- Do not alter the autorouting algorithms from `066f806` without intentional
  benchmarking: `--deterministic` output must remain **byte-identical**
  between native x86_64 and `wasm32-wasip1` (verified by `tools/ci.sh` against
  reference SHA-256 hashes for `ecc83`, `sonde_xilinx`, and `pic_programmer`).
- Internal `Board` coordinates are math Y-up (KiCad Y is negated on load).
  Gerber RS-274X and Excellon `.drl` exports use standard Y-up millimetres;
  the 2D canvas negates Y for KiCad-style top-down visual orientation.
- Extensions added in BoardLab (`inspect.rs`, `drc.rs`, `fab.rs`) are
  opt-in CLI flags (`--inspect`, `--drc-json`, `--drc-only`, `--export-fab`)
  and never change default routing output.

## Working Environment and Resource Limits

- On `mira-ai`, `llama-server` holds 50–60 GB RAM. Run heavy Rust/WASM release
  builds inside a memory-capped user scope:
  ```sh
  systemd-run --user --scope -p MemoryMax=40G -- ./tools/build-router.sh
  ```
- Never touch `llama-server` or other users' processes.
- Stage files explicitly by name (`git add <files>`), never `git add -A`.
- Built `.wasm` binaries in `assets/router/` are gitignored and rebuilt by
  `./tools/build-router.sh` (or `npm run build:router`).

## Testing and CI

Run the full local suite before pushing:
```sh
./tools/ci.sh
```
GitHub Actions workflow template lives at `tools/github-ci.yml` (the `mira-ai`
fine-grained PAT does not hold GitHub's `workflow` scope; copy to
`.github/workflows/ci.yml` and push from `homarchy` when activating remote
`workflow_dispatch` runs).
This checks:
1. Rust `cargo test` and `cargo clippy --all-targets -- -D warnings`
2. Native + `wasm32-wasip1` builds and **byte-identical SHA-256** verification
   of WASM vs native `--deterministic` routing on `ecc83` and `sonde_xilinx`
3. Gerber RS-274X + Excellon `.drl` export validation (parse-back check)
4. Step 2 EDA tests (`bridge/test/eda-step2.test.js`): USB-C ↔ USB-A impact
   propagation, read-only LCSC/JLCPCB catalog & BOM cost, ERC rule coverage,
   1-step undo/redo, KiCad 9 Zigbee PCB compilation, bit-identical WASM vs
   native routing of the compiled Zigbee PCB, headless MCP, and `/api/parts`
5. Real headless Chrome E2E (`tools/e2e.mjs`) on desktop (1440×900) and mobile
   (390×844) covering the full Zigbee dongle workflow + live MCP tab relay
4. Frontend checks (`tools/stamp.py --check`, `tools/pair_colours.py`)
5. Bridge & MCP server unit/integration tests (`bridge/test/*.test.js`)
6. Real headless Chrome E2E verification on desktop (1440×900) and mobile
   (390×844): WASM routing in browser, server fallback, DRC, Gerber export,
   AI Designer demo walkthrough, and full MCP client → relay → live tab round
   trip with PNG preview screenshot.

## Publicering (Publishing)

**Publicering kräver inget ja från användaren. Agenter publicerar hela vägen på
det privata repot. Frågor går till direktören (Mira), aldrig till användaren.**
(Circus Minnet m100, m101, m35.)

- **Who:** The agent that makes a change takes it all the way: tests,
  independent review, commit, push to `main` on `h0bb3/boardlab`, and
  verification afterwards. Do not ask the user with `ask_user` or `task_done`
  questions about pushing or merging to the private repo. In doubt, ask the
  ringmaster (`Mira`) with `message_agent`.
- **Review:** Independent review before pushing by a different agent on Opus
  (or `gemini-4-neon-xhigh` if Claude quota is depleted). Visual UI changes are
  checked in both desktop (1440 px) and mobile (390 px) screenshots.
- **Private preview:** While `h0bb3/boardlab` is private, share previews via
  Circus (`show_ui` / `show_image`, `for: user`). Do **not** deploy a public
  URL or flip the GitHub repository to public without the owner's explicit yes.
- **Always requires owner approval first** (ask the ringmaster, who escalates
  to the owner):
  - making the repository or a hosted preview public;
  - deleting user data or rewriting git history (`force push`);
  - secrets, credentials, paid services, or component/PCB orders;
  - sending anything in the owner's name;
  - touching other people's or Sourceful (`srcfl`) repositories.
