# Raspberry Pi System Monitor (`rpi_stat`)

Domain vocabulary for the Raspberry Pi 5 monitoring and host-control dashboard.

## Language

### Hardware & LEDs

**Onboard LED**:
A physical status indicator built into the Raspberry Pi 5 board — either the **ACT LED** or the **PWR LED** — whose state can be read and toggled from the dashboard.
_Avoid_: Board light, status lamp, GPIO LED

**ACT LED**:
The Raspberry Pi 5's green activity **Onboard LED**; turning it on restores default storage-activity blinking, and turning it off makes it dark.
_Avoid_: Activity light, green LED

**PWR LED**:
The Raspberry Pi 5's red power **Onboard LED**; turning it on lights it solid red, and turning it off makes it dark.
_Avoid_: Power light, red LED

### Dashboard & Access

**Telemetry Portlet**:
A reorderable, pinnable, and shrinkable hardware or system card displayed in the System Telemetry view.
_Avoid_: Widget, tile, panel

**Admin Profile**:
The privileged dashboard session role permitted to change host settings, toggle an **Onboard LED**, or execute host actions.
_Avoid_: Superuser, root session, edit mode

**Read-Only Profile**:
The unprivileged dashboard session role that can inspect live telemetry and **Onboard LED** status without modifying host state.
_Avoid_: Normal user, viewer, guest

### Tools & Link Analysis

**Link Analyzer**:
The **Admin Profile**-only `Tools` utility that investigates a public HTTP/HTTPS target URL using the `link-architecture-investigator` workflow and renders the resulting **Architecture Report**.
_Avoid_: URL scanner, link investigator, site scraper

**Link Analysis Job**:
An asynchronous, single-concurrency background execution of local `agy --print` (`stream-json`) running inside an isolated scratch directory with live progress updates, a 5-minute timeout, and cancel support.
_Avoid_: Live scan, sync probe, agent session

**Architecture Report**:
The persisted Markdown output produced by a completed **Link Analysis Job** (stored under `<RPI_STAT_DATA_DIR>/link-analyses/`, retaining up to 20 reports) and displayed in `MarkdownReport` with Rendered/Raw toggle, Mermaid SVG diagrams, Copy, Download `.md`, Re-analyze, and Delete actions.
_Avoid_: Scan log, dump, audit transcript

**Skill Runtime Pack**:
The Git-tracked runtime bundle (`scripts/link-analyzer/`) containing the `link-architecture-investigator` instructions, report template, and `analyze_bundles.py` helper shipped into isolated production releases (overridable via `LINK_ANALYZER_SKILL_DIR`).
_Avoid_: Local skill copy, `.agents` folder
