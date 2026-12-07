# UI design reference

Verdict is a dark-first desktop developer tool with one accent colour. Its interface is calm and precise, with clear status, compact information, and room around important decisions.

## Design principles

- Keep the dark surfaces quiet and use the cyan accent for actions, focus, selection, and active work.
- Make status legible through a glyph and label as well as colour.
- Use compact density for logs and tables; give decisions and dialogs more space.
- Keep provider locality and trust state visible wherever they affect a run.
- Treat score bands as presentation and label in-progress scores as provisional.

## Tokens

### Colours

| Token | Value | Role |
|---|---|---|
| bg-0 | #0B0D10 | Window, rail, code blocks, dialog footer |
| bg-1 | #101317 | Panels, cards, dialogs |
| bg-2 | #151920 | Raised panel content: counters, table headers, notes |
| bg-3 | #1B2028 | Hover, selected row/nav, tags, progress track |
| line | #212831 | Hairline borders, row dividers |
| line-2 | #2E3641 | Strong borders, inputs, secondary buttons |
| text | #E6E9EE | Primary text (15.3:1 on bg-1) |
| text-2 | #A4ADB8 | Secondary text (8.2:1) |
| text-3 | #858E9A | Meta, labels, timestamps (5.6:1) |
| accent | #5CC8F0 | Primary action, focus ring, active nav/tab, live/running, selection (9.7:1) |
| on-accent | #04131B | Text/icons on accent fills (9.9:1) |
| warn | #EFB54E | Cloud model badge, trust/consent icons, “Not trusted”, partial run; same hue as flaky by intent (“look again”) |
| link | #8FD6F5 (hover #C2E9FA) | Inline links |

### Status colours

| Status | Value | Glyph and label |
|---|---|---|
| Passed | #4ED08A | Check — Passed |
| Failed | #F26B5E | Cross — Failed; also high/critical severity and danger button |
| Flaky | #EFB54E | Zigzag — Flaky; also medium severity |
| Healed | #B69AF6 | Plus in ring — Healed |
| Skipped | #858E9A | Dash — Skipped (same as text-3) |

Derived fills: chips and tinted rows use `color-mix(in srgb, <status> 14%, transparent)` for chips, 6–10% for row/banner backgrounds, and 35–50% for tinted borders. The selected mode card uses accent at 7%.

Score ring bands: ≥85 passed colour, 60–84 flaky colour, <60 failed colour, n/a = empty track with “n/a” (never 100). Running score is labelled “provisional”.

### Type scale and fonts

Use Inter for UI and JetBrains Mono for code, paths, logs, durations, model names, and commands. Bundle Inter and JetBrains Mono locally as woff2 in the renderer; never load fonts from Google at runtime. Mono has ligatures off (`font-variant-ligatures: none`) so `--`, `=>` and `>=` render literally. Numbers in tables and counters use `tabular-nums`.

| Token | Size / line height · weight |
|---|---|
| text-display | 36/40 · 600 (score ring; ring number is 30% of ring size) |
| text-title | 22/28 · 600, -0.01em (page titles; Dashboard h1 24/30) |
| text-heading | 16/22 · 600 (section and dialog titles 14–18) |
| text-body | 13/20 · 400 (base UI size) |
| text-small | 12/16 · 400 (meta, help text, table secondary) |
| text-label | 11/14 · 600, uppercase, 0.06em (section labels, table headers 0.04em) |
| text-mono | 12/18 · 400 |

### Spacing, radii, borders, and elevation

Spacing uses a 4 px base, with scale 4 8 12 16 20 24 32 40 56. Dense zones (log rows 3px/16px, table rows 32px, chips) use 4–12; decision zones (dashboard, failure bundle, dialogs) use 16–40.

Radii: 4 chip/tag/checkbox · 6 button/input/nav item · 8 card inside panel · 10 panel · 14 dialog · 999 dot/pill.

Panels are flat (1px border, no shadow). Only dialogs get `0 24px 64px rgba(0,0,0,.55)` plus line-2 border, over a `rgba(4,5,7,.72)` scrim.

Sizes: rail 60px, top bar min 52px, buttons 30 (sm) / 34 (md) / 48 (lg, Run Verdict only), inputs 34, table rows 32 (live tests) / 48 (history), focus ring 2px accent with 2px offset.

### Contrast

All text/status colours pass 4.5:1 on every surface (lowest: text-3 on bg-3 = 4.9:1). Never communicate status by colour alone.

## Tailwind v4 theme mapping

Put tokens in `@theme` so utilities come out of them; no `tailwind.config.js` is needed.

```css
@import "tailwindcss";

@theme {
  --color-*: initial;               /* drop the default palette: only tokens exist */
  --color-bg-0: #0B0D10;
  --color-bg-1: #101317;
  --color-bg-2: #151920;
  --color-bg-3: #1B2028;
  --color-line: #212831;
  --color-line-2: #2E3641;
  --color-text: #E6E9EE;
  --color-text-2: #A4ADB8;
  --color-text-3: #858E9A;
  --color-accent: #5CC8F0;
  --color-on-accent: #04131B;
  --color-link: #8FD6F5;
  --color-passed: #4ED08A;
  --color-failed: #F26B5E;
  --color-flaky: #EFB54E;
  --color-healed: #B69AF6;
  --color-skipped: #858E9A;
  --color-warn: #EFB54E;
  --color-transparent: transparent;
  --color-current: currentColor;

  --font-sans: Inter, "Segoe UI", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", "Cascadia Mono", Consolas, monospace;

  --text-display: 36px;  --text-display--line-height: 40px;
  --text-title: 22px;    --text-title--line-height: 28px;
  --text-heading: 16px;  --text-heading--line-height: 22px;
  --text-body: 13px;     --text-body--line-height: 20px;
  --text-small: 12px;    --text-small--line-height: 16px;
  --text-label: 11px;    --text-label--line-height: 14px;

  --spacing: 4px;        /* p-1 = 4px, p-3 = 12px, p-4 = 16px, p-10 = 40px, p-14 = 56px */

  --radius-chip: 4px;
  --radius-control: 6px;
  --radius-card: 8px;
  --radius-panel: 10px;
  --radius-dialog: 14px;

  --shadow-dialog: 0 24px 64px rgb(0 0 0 / 0.55);
}

@layer base {
  html { color-scheme: dark; }
  body { @apply bg-bg-0 text-text font-sans text-body antialiased; }
  .font-mono, code, kbd, pre { font-variant-ligatures: none; }
  :focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}
```

## Motion

### Tokens

| Token | Value | Use |
|---|---|---|
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` | Enter/exit and press; default for UI |
| `--ease-in-out` | `cubic-bezier(0.77, 0, 0.175, 1)` | On-screen movement and pulse |
| `--ease-drawer` | `cubic-bezier(0.32, 0.72, 0, 1)` | Drawers and sheets (later) |
| `--duration-press` | `120ms` | Button press scale |
| `--duration-hover` | `150ms` | Hover colour (ease) |
| `--duration-state` | `200ms` | Status colour changes (ease) |
| `--duration-enter` / `--duration-exit` | `220ms` / `160ms` | Panels appearing and leaving |
| `--duration-view-enter` / `--duration-view-exit` | `240ms` / `160ms` | View swaps |
| `--motion-press-scale` | `0.97` | `:active` scale |
| `--motion-enter-scale` | `0.98` | Panel start scale (never from 0) |
| `--motion-rise` | `6px` | Entering travel |
| `--motion-blur` | `2px` | Crossfade bridge |
| `animate-pulse-soft` | `1.6s ease-in-out infinite`, opacity to `0.45` | Transient status dot |
| `animate-spin` | `700ms linear` | Spinner |

### Rules

- Buttons press to `scale(0.97)` over `120ms` with ease-out. Hover changes colour only and is gated by `@media (hover: hover) and (pointer: fine)`. Show the busy spinner only after `150ms`; busy buttons keep full strength and use `cursor: progress`.
- Use the `Presence` helper for enter and exit. Enter from opacity `0`, `translateY(6px)`, and `scale(0.98)` to the resting state over `220ms` ease-out. Exit back to that state over `160ms`, then unmount. Interrupted animations continue from their frozen current style.
- Use `ViewTransition` for view swaps. The outgoing view leaves layout immediately, fades with `2px` blur over `160ms`, and the incoming view rises `6px` from blur over `240ms` ease-out. The first view is instant unless `animateInitial` is set.
- The properties allowed to animate are `transform`, `opacity`, and `filter`. Colour transitions are also used for hover and status colour changes.
- Reduced motion removes movement: press uses opacity `0.85`, spinner uses an opacity pulse, panels and views use opacity-only fades with the same timing, and the status pulse is off. Colour transitions stay.
- Dialogs (OpenAPI approval included) use the Presence enter and exit: the panel rises from `translateY(6px) scale(0.98)` over `220ms` and leaves over `160ms`, while the scrim fades in step. Mode cards press to `scale(0.98)`; checkboxes and selection borders change colour over `200ms`. The active round's dot uses `animate-pulse-soft`.


Tokens live in the `@theme` blocks in `apps/desktop/src/index.css`, mirrored by `apps/desktop/src/motion/tokens.ts`; `test/motion-tokens.test.ts` keeps them equal.
## Component inventory

- AppShell: icon rail (logo, Dashboard, Current run, History, Settings; active = bg-3 + accent icon), top bar (project name + mono path, per-role provider status with dot, model in mono, Local/Cloud model badge).
- Button: primary / secondary / ghost / danger, sizes sm/md/lg, optional leading icon. IconButton (32px, aria-label).
- StatusIcon + StatusChip (passed, failed, flaky, healed, skipped, plus running and queued in tables); never colour alone.
- Tag (neutral, mono variant), Badge: CloudModelBadge (warn outline), LocalBadge (neutral outline), PatchStatusBadge (applies / does not apply).
- ServiceChip: dot + name + state (starting = accent, up = passed, reused = text-2, failed = failed) + mono URL.
- PhaseBar: segments flex-weighted by sub-budget; states done / active (partial fill) / skipped (dashed) / pending; label + mono time under each bar.
- ElapsedBudget: mono “2:47 / 5:00”.
- Panel: header (title, right slot) + body; used for log, tests, health, screenshot, steps, runs, diff.
- LiveLog: mono rows (time, optional WARN/ERR tag, message), pinned to newest, “streaming” indicator.
- TestTable: sticky header, status, title, priority (p0 brighter), duration, attempts (2 in flaky colour), failed rows tinted; FilterChips with counts.
- ScoreRing (sizes 40/72/120), SubScoreRow (bar + note, n/a state), SeverityCounter grid, LatestFinding link card.
- ModeCard (radio-style, selected = accent border + tint): name, estimate, budget, test cap, model-call cap, extras.
- ProjectCard (+ trust state, stack tags, last-run strip), RecentProjectRow, AttachUrlField.
- HealBanner (healed tint): message, Reject / Approve as revision N.
- ScreenshotFrame (caption + failure outline legend), StepTimeline (numbered, connector, healed note, failed step error block).
- Tabs (underline = inset accent bar) with count / ok markers. ObservationItem (ID, kind label, text, EvidenceChips). HypothesisBlock (confidence meter, cites, critic verdict, ruled out). DiffView (old/new line numbers, ± tint, hunk header).
- EvidenceTile grid; VisualBaselineCard (baseline / this run / diff thumbnails, Keep / Approve).
- RunHistoryTable (checkbox select, score + bar, partial-run note); RunDiffPanel (score delta, 4 counters, grouped lists).
- Settings: SectionNav, RoleRow (profile select + locality badge), ProfileList (groups Local / Cloud · API key / Custom, connection dot), ProfileEditor (read-only endpoint, model select, masked key with keyring note, consent row, Test connection and Recalibrate result cards).
- Dialog: icon tile, title, body, footer on bg-0; WorkspaceTrustDialog (path box, launch plan table), CloudConsentDialog (sent list, caveats, acknowledgement checkbox gating Allow).
- OpenApiApprovalDialog (720 px, warn icon tile): origin in a mono box plus service tag (`api · attached`) and document source (`/openapi.json · OpenAPI 3.0.3`); three counters on bg-2 (selected of eligible, GET that can't run, non-GET never called); toolbar with a filter input and Select No parameters / All / None ghost buttons; OperationRow checklist; storage note with lock icon; footer `Skip OpenAPI` (secondary) and `Approve N operations` (primary, count live, `aria-disabled` at 0). Compact variants share the dialog shell: Empty (no GET operations) and Too many (over 2,000 operations, striped overflow meter); both offer only `Continue without OpenAPI`.
- OperationRow: 16 px checkbox (radius 4, accent fill when checked), `GET` method tag (mono 11/600 on bg-3, never colour alone), mono path with `{param}` segments in accent, summary in text-2, then a mono line with the values used (`sku = "LIN-OVR-M" (example)`, `limit = 20 (default)` or `no parameters`). Default checked only when the operation needs no parameter values. An operation whose required parameter has no example or default is listed disabled with the reason in warn. Non-GET operations are never listed, only counted.
- VisualBaselineCard states: Changed (header with Low or Medium SeverityChip, compare meta, `Keep current baseline` / `Approve as new baseline`; ChangeMeter; baseline / this run / diff thumbnails with captions), Approved (passed icon tile and chip, "not reported again", survives run deletion; the next run shows `0.0% changed · no visual finding`), Kept (lock icon, reported again next run), First baseline (`First run` neutral chip, single thumbnail, PNG meta, no actions), Size mismatch (Medium chip, two outlines drawn to scale with mono sizes, "counts as fully changed", same two actions; wording follows the engine's mismatch policy).
- ChangeMeter: big changed % (30/34 · 600, tabular) with mono pixel count, beside a three-zone scale: 0–1 % no finding (bg-3), 1–10 % Low (text-2 at 42 %), >10 % Medium (flaky at 34 %); a 2 px marker with the value above it. Zones are piecewise, not linear, so the 1 % band stays readable. Low severity uses a neutral chip (bg-3, text-2, dash glyph); Medium uses the flaky colour with a triangle glyph.
- ModeCard adaptive row: under a hairline, "Adaptive rounds", one 14×4 px pip per round (accent on the selected card, line-2 strength otherwise), the count, and extras on the right (`+ SAST`, `+ SAST, security probes`). Quick reads "none".
- PhaseBar adaptive segments: one segment per round (`Adapt 1`, `Adapt 2`), each weighted by its sub-budget and covering that round's adapt and run work. Done rounds show `1:26 · +6` (time and specs added); the active round uses the loop icon in accent and `elapsed / budget`. When no model is available the Adapt segment renders skipped (dashed) with `skipped · no model`.
- AdaptiveRoundsPanel: one row per round (name and state, what the round asked for, counter tags `8 proposed` / `6 added` (accent tint) / `1 duplicate` / `1 not relevant`, a reason line for each dropped spec, time and model calls, passed/failed StatusChips). The active row is tinted accent 4 % and shows a pulse dot and up to 8 progress pips for streamed specs.

## Screen layouts

### Dashboard

Project card with trust state and last-run strip; mode cards (Quick/Standard/Deep, calibrated estimate, budget, test and model-call caps); Run Verdict. Side column: model status per role (Local / Cloud model badge), recent projects (including an untrusted one), Attach to URL.

### Workspace trust dialog

Overlay with canonical path, “does not sandbox” statement, launch plan with resolved commands, cwd, port and health URL, and lifecycle-script notice. Actions: Attach to URL instead / Cancel / Trust and launch.

### RunView

Header with elapsed/budget (2:47 / 5:00) and Cancel. Phase bar with segments weighted by sub-budget (done / active with fill / skipped dashed / pending). Service chips. Live log (newest pinned at bottom), test table with filter counts, Health panel (provisional ring, sub-scores with p0-cap note, security n/a, finding counters, latest finding).

### TestDetail

Header chips, pending heal banner (approve as new revision / reject). Screenshot left (failure-linked elements outlined), step timeline right (healed step, failed step with error). Tabs: Observations (with evidence chips) / Hypothesis (confidence, cites, critic verdict, ruled out) / Recommendation / Patch (diff, “Applies cleanly” or “Does not apply”, Copy patch) / Evidence (evidence list and visual baseline approval card).

### History

Run table with two runs selected (score bar, failed/flaky counts, partial run row). Diff panel: score delta, four counters, grouped lists for new failures / fixed / still failing / newly flaky.

### Settings > Providers

Section nav. Model roles (planner / analyzer each pick a profile). Profiles grouped Local / Cloud · API key / Custom. Built-in cloud profile editor has endpoint, model, API key (masked, OS keyring note, Replace/Remove), consent status (Review/Revoke), Test connection and Recalibrate results.

### Cloud consent dialog

Overlay with endpoint host, what leaves the machine, redaction caveat, per-origin storage, persistent badge, acknowledgement checkbox, Keep local / Allow.

### Phase 4 additions

Mockups: `docs/images/design/p4-standard-mode.png`, `p4-visual-baseline.png`, `p4-openapi-approval.png`.

- **Dashboard, Standard selected:** mode cards gain the adaptive row (Quick none, Standard 2, Deep 5). The line beside Run Verdict states what the mode adds ("Up to 2 adaptive rounds after the first analysis, then SAST").
- **RunView, Standard:** the phase bar gains one Adapt segment per round between Analyze and Scan; an Adaptive rounds panel sits next to the live log, whose adapting lines name every dropped spec and why. Below the bar the counters read `41 of 64 tests · 15 of 20 model calls`.
- **TestDetail Evidence tab:** the VisualBaselineCard follows the evidence tiles. Approve and Keep swap the card header in place (Presence enter); the thumbnails and meter stay put so the decision is visible next to its evidence.
- **OpenAPI operation approval dialog:** opens before an attach or reuse run's OpenAPI smoke, only when the document was found on an origin in the run's OriginSet. It never appears for a managed launch of a trusted workspace. Browser tests continue while it is open. The choice is stored per project and origin and can be changed later; a kept `api_get` spec whose operation is no longer approved is skipped with the reason.

## Implementation notes

- Status tints: use Tailwind's opacity modifier, which compiles to `color-mix`. Chips are `bg-failed/14 text-failed`, row tints `bg-failed/6`, the heal banner `bg-healed/9 border-healed/35`, the cloud badge `border-warn/50 text-warn`, the selected mode card `border-accent bg-accent/7`.
- Map one status enum to colour, icon and label in a single module (`statusStyle.ts`), shared by StatusChip, StatusIcon, TestTable and History. The score band function (≥85 / 60–84 / <60 / n/a) lives next to it. Keep the band thresholds out of `Scorer.ts`: they are presentation only.
- The phase bar segment `flex-grow` comes from the mode's phase sub-budgets (SPEC §3.1). The Scan segment renders “skipped” when the mode has no scanning.
- Live log: render newest-at-bottom inside a `flex-col-reverse` scroller, so it stays pinned without scroll JS. Virtualise past ~2,000 rows.
- Tables use `tabular-nums` and a mono font for durations and IDs. Durations are right-aligned.
- The Cloud model badge is driven by provider-role state (any role on a non-local profile), not by the page. It lives in the top bar on every screen.
- Theme switching is out of scope (dark only). All colours go through tokens, so a light theme later is a second `@theme` block under a selector.
- Icons: 1.75–2.4 px stroke line icons at 13–20 px (Lucide-like). Lucide React covers every icon used. Keep `aria-hidden` on decorative icons and `aria-label` on icon-only buttons.
- Minimum window: layouts flex-wrap (side columns drop below main content). A practical Tauri `minWidth` is 1024. Below 760 px the rail turns horizontal.

## Phase 5

Mockups: `docs/images/design/p5-security-findings.png`, `p5-dependency-audit-consent.png`, `p5-health-panel.png`. Sample data continues northwind-shop: run #44, Standard, finished, overall 75, security 0.33.

### Rule ids and severities

- SAST: `secrets.private-key`, `secrets.provider-token`, `secrets.high-entropy-literal`, `code.eval-non-literal` (covers `eval` and `new Function`), `sql.string-concat`, `exec.child-process-non-literal`, `xss.dangerously-set-inner-html`, `cors.wildcard-with-credentials`.
- Headers (from crawl responses), one rule per header: `headers.missing-csp` (medium), and at low severity `headers.missing-x-content-type-options`, `headers.missing-frame-protection` (satisfied by `X-Frame-Options` or CSP `frame-ancestors`), `headers.missing-referrer-policy` and `headers.missing-hsts` (checked on `https:` origins only; on `http:` the header list shows `not checked on http`).
- Dependency advisories: `deps.advisory:<id>` (for example `deps.advisory:GHSA-7fh5-64p2-3v2j`), with the package as target. Advisories are deterministic and count toward the security sub-score like scanner findings.
- Rule ids are shown in mono 11 px exactly as stored; the UI never rewrites them.

### Verification states

One module maps each state to a chip (22 px high, radius 4, 11/600, 12 px glyph at 2.2 stroke), next to `statusStyle.ts`:

| State | Chip | Glyph | Counts toward security |
|---|---|---|---|
| Deterministic | bg-3 fill, text-2 | check in a rounded square | yes |
| LLM-verified | bg-3 fill, text, label `LLM-verified 0.91` (verified confidence) | check in a circle | yes, when verified confidence ≥ 0.8 |
| Unverified | `warn` at 12 % fill, `warn` text, `warn` at 40 % border | question mark in a circle | no |
| Rejected | transparent, text-3, line-2 border, label `Rejected 0.12` | slashed circle | no |

Severity uses the existing SeverityLabel: critical and high = failed colour + cross, medium = flaky colour + triangle, low = text-2 + dash. A rejected finding's title drops to text-2. Never colour alone: every chip carries glyph and word.

### RunView › Security section

- **Run section tabs** (finished run): Overview / Tests / Findings / Security / Log, 38 px high, active tab = text + 600 weight + `inset 0 -2px 0 accent`. Counts are text-3, tabular.
- **SecuritySummaryStrip**: one panel, cells `repeat(auto-fit, minmax(128px, 1fr))`, padding 12×16, dividers in `line`. Cells: Security sub-score (24/28 value, `penalty 0.67` in mono text-2, 4 px band-coloured bar); `N counted in the score` (`deterministic or verified ≥ 0.8`); `N unverified, not counted` (value in warn, reason such as `model calls used up (20 of 20)`); `N rejected by verification` (`kept for review`); `214 files scanned, 7 rule families` (`plus 31 crawl responses · 1:12`); dependency audit (`Not run` / `N advisories` / `Failed`, with `not counted, score unaffected` when not run).
- **Layout**: content padding 20×24, gap 16. Below 1180 px the detail panel stacks under the list.
  - Main split: list `minmax(0,1fr)`, detail panel 500 px (sticky, top 16).
- **SecurityFindingList** (Panel): header `Security findings  8` and a right slot (`SAST · dependency audit no consent`).
  - Toolbar: severity FilterChips (All / Critical / High / Medium / Low with counts), a 1 px line-2 divider, verification chips (Any state / Counted / Unverified / Rejected), and a search input `Rule, file or URL` (30 px).
  - Chips are 28 px with radius 6; pressed = bg-3 + line-2 border + `aria-pressed`.
  - Column grid `92px minmax(0,1fr) 48px 128px 52px`, gap 14, header row on bg-2 (label style 11/600, 0.04em).
  - Each row is one `<button>` with `aria-pressed`, padding 9×16, a hairline divider and two lines: title (body, ellipsis), then mono 11 px `rule  <icon> target`.
    - The target is shown as path (ellipsis) plus `:line:col` (never cut), with a code icon for files and a globe icon for URLs.
  - Confidence: mono 12, right-aligned, text-2 when below 0.80.
  - Score: `−0.40` mono for counted rows, `—` text-3 otherwise, with `aria-label` `lowers security by 0.40` or `not counted`.
  - Selected row: bg-3 + `inset 2px 0 0 accent`.
  - Footer note: `Findings under 0.8 confidence are checked by the analyzer model with 30 lines of context on each side, while model calls remain. Each rule and target counts once.`
- **SecurityFindingDetail** (Panel, 500 px), sections divided by hairlines, padding 14×18:
  1. Header: SeverityChip (status at 14 %), mono rule tag, mono source tag (`SAST` or `crawl response`), title 16/22 600, target in mono 12 with ghost `Copy path` / `Copy URL` (switches to `Copied` with a check for 1.4 s).
  2. Verification: state chip plus meta (`rule match, no model call`; `analyzer · <model> · 61 lines of context`; `needs verification: below 0.80`). Two 6 px meters: `Scanner confidence` (fill #5C6673) and `Verified confidence` (accent for verified, #5C6673 for rejected; `not needed` / `not run` when absent). Both have a 1 px text-2 tick at 0.80. Below them, the verdict sentence in text-2.
  3. Evidence:
     - **Code** (`lines 45–51`): bg-0 block, 44 px line-number gutter, mono 12/20, no wrapping (scrolls). The flagged line has a severity tint at 10 % and `inset 2px 0 0 <severity>`.
     - **Response headers**: the request line, then one row per checked header with `present` (passed colour), `missing` (severity colour on the flagged row, text-3 otherwise) or `not checked on http`.
     - Secrets are masked (`sk_live_51H••••Qx3f`), with a lock note: `The value is masked here, in stored findings and in exports.`
  4. Recommendation: body text plus an optional mono fix block.
  5. Footer on bg-0: `Security score  −0.20  high weight, counted once for this rule and target`, or `±0.00  not counted until verified` / `not counted: rejected by verification`.
- **DependencyAuditBlock** (Panel): title, state chip, body. Not-run states use a 36 px icon tile, a title (600), body in text-2 (max 72ch), the line `Not counted. A skipped audit never lowers the score.` (dash glyph, text-3) and an optional secondary sm button that opens the consent dialog. The six states:

| State | Chip | Title | Body | Action |
|---|---|---|---|---|
| Ran | `N advisories` (warn tint, triangle) | — | Meta row: `pnpm audit --json` · `to https://registry.npmjs.org` · `1,284 packages from pnpm-lock.yaml` · `0:09`; advisory table `92px minmax(0,1fr) 120px 52px` (Severity / Advisory · rule · package · path / Fixed in / Score); footnote `Advisories are deterministic and count like scanner findings, under rule deps.advisory:<id> with the package as target.` | — |
| No consent | `Not run` | `Not run: dependency audit is off for this project` | `Auditing sends your dependency names and versions to the package registry, so Verdict asks first. Nothing was sent.` | `Enable dependency audit…` |
| Registry changed | `Not run` | `Not run: the registry changed since you allowed the audit` | `Consent is tied to one registry origin. The project now resolves a different one, so Verdict did not run the audit and will ask again.` plus a bg-2 grid: `Consent for` / `Project now uses <origin> from .npmrc` | `Review the new registry…` |
| Quick mode | `Not run` | `Not run: Quick mode has no scanner` | `Dependency audit runs with the scanner in Standard and Deep runs.` | — |
| Attach run | `Not run` | `Not run: needs a trusted workspace` | `The audit runs pnpm audit --json in the project folder. Attached runs never execute project commands.` | — |
| Failed | `Did not complete` | `Did not complete: the registry did not answer within 30 s` | `pnpm audit --json exited with code 1 (ETIMEDOUT <registry>). No result was used.` | — |

Icon tiles: package icon on bg-3 / text-2 (no consent), warn triangle on `warn` 14 % (registry changed, failed), dash on bg-3 / text-3 (Quick, attach). The package manager name follows the project (`npm audit --json` for npm).

### Dependency audit consent dialog

- **Shell and title**: the Dialog shell is 600 px wide with a 40 px warn icon tile (package glyph; a triangle for the changed variant). Title 18/24, lead 14/22 in text-2. No acknowledgement checkbox. Footer on bg-0 holds only the buttons, right-aligned: secondary decline, then primary allow, whose label names the registry host.
- **Opens from**: the Settings › Projects `Dependency audit` switch when it is turned on, the audit block's action, and (changed variant) when the registry resolved before an audit differs from the stored origin. It never opens for Quick runs, attach runs or untrusted workspaces.
- **First ask**:
  - Title `Allow dependency audit for <project>?`
  - Lead `Standard and Deep runs can check your dependencies for known advisories. pnpm asks the package registry, so your dependency list leaves this machine.`
  - Origin box (bg-0, line-2 border, mono 14): `https://registry.npmjs.org`, with the resolution source on the right (`pnpm default · no .npmrc override` or `from .npmrc`).
  - Buttons: `Not now` / `Allow audit via registry.npmjs.org`.
- **Registry changed** (non-blocking; the run continues and its audit is reported as not run):
  - Title `The package registry changed`
  - Lead `Your consent covers one registry origin. Before this run's audit Verdict resolved a different one, so it skipped the audit and is asking again. The rest of the run carries on.`
  - Comparison grid: `You allowed` (mono text-2 origin, date) above `Now resolved` (mono 14 origin, then `from .npmrc line 1 · registry=…`).
  - Buttons: `Keep audit off` / `Allow audit via <new host>`.
- **What is sent** (bg-2 section `What pnpm sends on each audit`, chevron list, 14/22):
  - `Names and versions of the 1,284 packages in pnpm-lock.yaml`, with a ghost `Preview list` / `Hide list` toggle (`aria-expanded`) that reveals a two-column mono list of the first 8 packages and `and 1,276 more, with dev and production dependencies alike`.
  - `The registry credentials configured in .npmrc, if any. The package manager sends them with the request.`
- **Notes** (13/20, text-3, 16 px icons):
  - shield: `Source code, environment variables, test results and findings stay on this machine.`
  - lock: `Stored for <project> and this exact registry origin. Verdict resolves the registry before every audit; if it changes, the audit is skipped and you are asked again. Turn it off any time in Settings › Projects.`
  - clock: `Runs only in Standard and Deep runs of a trusted workspace, as the fixed command pnpm audit --json. Without consent the audit is reported as not run and never lowers the score.`
- **Settings › Projects row**:
  - Project name with a `Trusted` chip and the package manager version.
  - `Dependency audit` with a `role="switch"` 36×20 switch (on = accent track, on-accent knob).
  - A status line: `On · allowed for <origin>` (passed, check), `Consent no longer matches · asked again before the next audit` (warn, triangle) or `Off · nothing is sent` (text-3, dash).
  - Then `Registry now`, `Resolved` (`before each audit from .npmrc and pnpm config`) and `Command`.
  - Turning the switch off revokes the consent at once; turning it on opens the dialog.

### Health panel with security

- **Rows**: four SubScoreRows in this order: Functional, Stability, Accessibility, Security (322 px column, 4 px bar, band colours as before). The security bar uses the same bands (≥85 / 60–84 / <60).
- **Security notes when scored**: `Penalty 0.67 from 5 counted findings` (text-2), `Not counted: 2 unverified, 1 rejected` (text-3), and, when the audit did not run, `Dependency audit not run · no consent` (dash, text-3).
- **Not scored** (value `n/a` in text-3, no bar, never 100):

| Case | Value | Notes |
|---|---|---|
| Scan in progress | `scanning` | accent 55 % progress bar; `Scanning · 142 of 214 files` with the pulsing dot; `Joins the score when the scan completes` |
| Quick mode | `n/a` | `Not part of Quick mode` |
| Scanner did not complete | `n/a` | warn triangle + `Scanner did not complete: <reason>` (for example `its 1:30 share of the budget ran out at 171 of 214 files`, or the error); `The 4 findings it reported are listed, not scored` |

- **ScoreBreakdown disclosure**: ghost button `How this score is built` (chevron rotates 90°, `aria-expanded`), revealed with the Presence enter.
  - With security scored, a bg-2 card `Security penalty` lists `1 critical × 0.40 0.40`, `1 high × 0.20`, `1 medium × 0.05`, `2 low × 0.01`, then `Security = 1 − penalty   1 − 0.67 = 0.33` and `Each rule and target counts once. Unverified and rejected findings, and a skipped dependency audit, add nothing. The penalty is capped at 1.`
  - When security is n/a, one sentence states why and that the other weights are divided by 0.80.
    - Quick: `Quick mode has no scanner, so security is n/a and adds nothing. Its 0.20 weight is dropped and the other three are divided by 0.80.`
    - Incomplete: `A partial scan could miss findings, so it is not scored. Security is n/a and overall uses the other three, divided by 0.80. The next complete scan scores again.`
- **WeightsBar**: label `Weights in overall` with `overall 0.75` in mono on the right. Four segments, `flex-grow` = base weight (0.40 / 0.25 / 0.15 / 0.20), each a 10 px track filled to its sub-score in its band colour, labelled with the name and effective weight in mono. An n/a segment keeps its width as a dashed line-2 outline labelled `n/a`, and the others show re-normalised weights (0.50 / 0.31 / 0.19).

### Motion used in Phase 5

All values come from the motion tokens above.

| Element | Tokens |
|---|---|
| Buttons, chips, rows | press `--motion-press-scale` over `--duration-press`, `--ease-out`; hover colour over `--duration-hover` |
| Finding detail and audit block swaps | ViewTransition (`--duration-view-enter`, `--motion-rise`, `--motion-blur`), keyed by finding id or audit state |
| Consent dialog | Presence enter/exit (`--duration-enter` / `--duration-exit`, `--motion-enter-scale`) with the scrim fading in step |
| Package preview, score breakdown | Presence enter |
| Disclosure chevron and switch knob | transform over `--duration-state` with `--ease-out` |
| Filter chips and switch track | colour over `--duration-state` |
| Sub-score and weight bars | `scaleX` from 0 over 480 ms `--ease-out` on first show |
| Scanning dot | `animate-pulse-soft` |

Reduced motion keeps colour changes. Press becomes opacity 0.85, swaps and Presence become opacity-only, bars appear at rest, and the pulse is off.
