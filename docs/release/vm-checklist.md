# Clean Windows VM acceptance checklist

Manual acceptance for a packaged release ([PHASES.md, Phase 7](../PHASES.md#phase-7--verdicts-own-e2e-packaging-demo)). CI approximates it on a clean hosted runner; this checklist is the real thing: a fresh Windows VM with no development toolchain. Run it for every release candidate and copy the filled-in [results table](#results) into the phase report or the release notes.

It has two parts, each starting from a fresh snapshot:

- **Part A, with Node:** install → first-run browser download → trust a fixture → Quick run → report.
- **Part B, without Node:** managed launch is refused with the prerequisite message; an attach run against a fixture started separately succeeds.

## What you need

- A Windows 11 x64 VM image (Windows 10 22H2 also works), 4 or more vCPUs, 8 GB RAM (16 GB if a local model runs in the same VM), 40 GB free disk, internet access.
- The release under test: `Verdict_<version>_x64-setup.exe` from the draft release (tag `vX.Y.Z`) or from the `verdict-bundle-Windows` artifact of a CI run.
- The source archive of the same tag, for the fixtures: `https://github.com/ayberkaarda/Verdict/archive/refs/tags/vX.Y.Z.zip`. No git is needed.
- For Part A: the Node.js LTS installer (`.msi` from <https://nodejs.org>) and either Ollama (<https://ollama.com>) or another OpenAI-compatible server (LM Studio, llama.cpp, vLLM).
- For Part B: the Node.js LTS **zip** for Windows x64 (not the installer), used only to serve the fixture.

## 0. Prepare the clean snapshot

1. Install Windows with all updates and nothing else. Do not install Visual Studio, Build Tools, Rust, Git, Python, Node.js or a browser test tool.
2. In PowerShell, confirm the image is clean. Every line must print `False` or nothing:

   ```powershell
   Get-Command node, npm, pnpm, yarn, bun, git, cargo -ErrorAction SilentlyContinue
   Test-Path "$env:LOCALAPPDATA\ms-playwright"
   Test-Path "$env:APPDATA\dev.verdict.desktop"
   [Environment]::GetEnvironmentVariable('PLAYWRIGHT_BROWSERS_PATH', 'User')
   [Environment]::GetEnvironmentVariable('PLAYWRIGHT_BROWSERS_PATH', 'Machine')
   ```

3. Copy the installer, the source archive and the Node.js zip into `C:\verdict-test\`.
4. Take snapshot **`clean`**. Record the Windows edition and build (`winver`) in the results table.

## Part A: with Node, from install to report

Start from snapshot `clean`.

### A1. Host prerequisites

1. Install Node.js LTS from the `.msi` with default options. Open a **new** PowerShell and record `node --version` and `npm --version`.
2. Install the fixture's package manager, pnpm: `npm install -g pnpm`, then record `pnpm --version`.
3. Install Ollama, then pull a model that fits the VM, for example `ollama pull qwen2.5-coder:7b`. Record `ollama --version` and the model. (With an OpenAI-compatible server instead, record its name, version, model and base URL; it must listen on loopback.)
4. Take snapshot **`clean-node`** (optional, saves time on reruns).

### A2. Prepare the fixture

The fixture is `fixtures/next-app`: a Next.js shop with 4 seeded defects (a page error on `/crash`, a server error on `/orders`, a broken link to `/deals/spring-sale`, accessibility issues on `/about`), described in [fixtures/README.md](../../fixtures/README.md#next-app).

1. Extract the source archive and copy `fixtures\next-app` to `C:\verdict-fixtures\next-app` (outside the extracted repository).
2. In that folder run `pnpm install --ignore-workspace --frozen-lockfile` and `pnpm build`. Both must succeed.

### A3. Install the app

1. Run `Verdict_<version>_x64-setup.exe`. If SmartScreen shows "Windows protected your PC", choose **More info**, then **Run anyway**, and note it in the results table.
2. Expected: no administrator prompt (per-user install), the app installs under `%LOCALAPPDATA%`, a Start menu entry exists. Record the installer size and the install time.
3. Start Verdict from the Start menu.

### A4. First-run provisioning

1. Expected: the first-run screen lists the host tools: Node.js and pnpm found (absolute path and version), npm found; Chromium missing. Managed launch is shown as available.
2. Click **Download Chromium**. Expected: progress with bytes and a bar, a **Cancel** button; nothing is downloaded before the click.
3. Optional: cancel once, confirm the partial files are removed and **Retry** starts over.
4. Wait for "Chromium is ready". Record the download time and the size shown. Confirm the browser is in `%APPDATA%\dev.verdict.desktop\browsers` and that `%LOCALAPPDATA%\ms-playwright` still does not exist.
5. Continue to the dashboard.

### A5. Model provider

1. Open **Settings › Providers**, add or select the Ollama profile (`http://127.0.0.1:11434`) or your OpenAI-compatible server, test the connection and pick the model for the planner and analyzer roles.
2. Expected: the provider is shown as local; no cloud consent is requested.

### A6. Trust and pick the fixture

1. Add the project `C:\verdict-fixtures\next-app`.
2. Expected: the trust prompt names the folder and states that managed launch runs the project's scripts with your privileges. Trust it.
3. Expected: the launch plan shows pnpm and the fixture's script.
4. Open **Settings › Trust and consent**: a "workspace trust granted" entry for this folder is listed.

### A7. Quick run and report

1. Start a **Quick** run in managed mode and start a stopwatch.
2. Record the time to the first diagnostic event (first page or test result in the run view) and the total run time.
3. Expected: the run completes within 5 minutes; services start and stop cleanly; the report shows the health score, test results and findings; at most 6 model calls.
4. Expected: the 4 seeded defects appear as failures or findings. Record how many were found and any finding with no seeded defect behind it.
5. Click **Share** on the run. Pick a destination folder. Expected: a new `verdict-report-<runId>` folder with `report.html` and `report.json`. Open `report.html` with the network disconnected: it renders fully and contains no logs, screenshots or local absolute paths.
6. Close Verdict and confirm no `node.exe` or Chromium process is left (`Get-Process node, chrome-headless-shell -ErrorAction SilentlyContinue` prints nothing).

## Part B: without Node, attach mode

Restore snapshot `clean`. Node.js, pnpm and the model server are **not** installed.

### B1. Install and provision

1. Repeat [A3](#a3-install-the-app).
2. Expected on the first-run screen: "Managed launch is off: Node.js was not found", with a link to the Node.js download and a **Check again** button; attach mode is offered.
3. Download Chromium as in [A4](#a4-first-run-provisioning).

### B2. Managed launch is refused

1. Copy `fixtures\next-app` from the source archive to `C:\verdict-fixtures\next-app` (no install needed) and add it as a project. Trust it.
2. Try to start a **Quick** run in managed mode.
3. Expected: the run is refused before anything starts, with the prerequisite message ("Managed launch refused: Node.js is not installed", naming Node.js and how to install it) and a **Use attach mode** action. No process is started and no run is stored.

### B3. Attach run against a separately started fixture

The fixture is `fixtures/scanner-app`, a dependency-free Node HTTP server ([fixtures/README.md](../../fixtures/README.md#scanner-app)). It is started with a portable Node that is **not** on `PATH`, so Verdict still sees a host without Node.

1. Extract the Node.js zip to `C:\tools\node-portable\` and copy `fixtures\scanner-app` from the source archive to `C:\verdict-fixtures\scanner-app`. Do not add either folder to `PATH`.
2. In a PowerShell window:

   ```powershell
   & C:\tools\node-portable\node.exe C:\verdict-fixtures\scanner-app\server.mjs
   ```

   Confirm `http://127.0.0.1:3300/` answers in another window (`Invoke-WebRequest http://127.0.0.1:3300/ -UseBasicParsing`).
3. In Verdict, choose **Use attach mode** (or **Attach** in the project card), enter `http://127.0.0.1:3300` and start a **Quick** run (no model provider is configured, so the run is LLM-free).
4. Expected: the run completes, crawls the fixture's pages and reports their smoke tests; nothing asks for Node.js. Record the total run time.
5. Close Verdict; stop the fixture with Ctrl+C.

## Results

Fill in one column per VM run. Mark each check **pass**, **fail** (with a note) or **n/a**.

| Item | Run 1 | Run 2 |
|---|---|---|
| Date | | |
| Tester | | |
| VM host and hypervisor | | |
| VM image (edition, version, build) | | |
| vCPU / RAM | | |
| Verdict version and installer file | | |
| Installer source (draft release or CI artifact, run id) | | |
| Installer size | | |
| SmartScreen prompt shown (yes / no) | | |
| Node.js version (Part A) | | |
| npm / pnpm versions (Part A) | | |
| Model server, version and model (Part A) | | |
| Portable Node version used to serve the fixture (Part B) | | |
| A3 per-user install, no administrator prompt | | |
| A4 host tools detected correctly | | |
| A4 Chromium download: size, time, progress shown | | |
| A4 cancel and retry (optional) | | |
| A5 local provider connected | | |
| A6 trust prompt and history entry | | |
| A7 first diagnostic event (s) | | |
| A7 total Quick run time (s) | | |
| A7 model calls (≤ 6) | | |
| A7 seeded defects found (of 4) / false positives | | |
| A7 shared report: files, opens offline, no logs or paths | | |
| A7 no leftover processes after closing | | |
| B1 first-run screen reports Node.js missing | | |
| B2 managed launch refused with the prerequisite message | | |
| B3 attach run completed, total time (s) | | |
| Overall result | | |
| Notes | | |
