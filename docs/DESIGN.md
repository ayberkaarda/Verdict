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
- ToneChip (22 px, neutral / accent / passed / warn / failed tint, optional glyph), ProgressBar (6 px, `scaleX` only, time or step motion), CopyButton (copies a path or address and says `Copied` for 1.6 s). The Dialog icon tile takes a tone (warn by default; accent, passed, failed).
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

## Phase 6

Mockups: `docs/images/design/p6-dashboard-deep.png`, `p6-probe-authorisation.png`, `p6-run-probes.png`, `p6-health-probes.png`. Sample data continues northwind-shop: run #45, Deep, managed launch of web (`localhost:3000`), with api (`127.0.0.1:4000`) and admin (`localhost:4100`) reused; runs #46 and #47 attach to `http://localhost:5173`. No new colour, type or motion tokens.

### Probe ids, rules and caps

| Probe id | Label | Rule id | Severity | Cap | Methods |
|---|---|---|---|---|---|
| `verbose_errors` | Verbose errors | `probe.errors.stack-trace` | medium | 12 requests | GET |
| `reflected_xss` | Reflected XSS | `probe.xss.reflected` | high | 16 requests | GET |
| `open_redirect` | Open redirect | `probe.redirect.open` | medium | 16 requests | GET, redirects read and never followed |
| `idor` | ID manipulation | `probe.idor.id-manipulation` | high | 24 requests | GET |
| `auth_bypass` | Session after logout | `probe.auth.session-after-logout` | high | 24 requests | GET, POST to the app's logout form |
| `rate_limit` | Login rate limit | `probe.auth.no-rate-limit` | medium | 20 attempts | POST to the app's login form |

Probes are listed in this run order everywhere. All in-scope origins share one budget of 150 requests. Method tags are mono 11/600 on bg-3 (`GET`, `POST logout`, `POST login`), never colour alone.

### Shared glyph and source vocabulary

- **Probe glyph**: a crosshair (circle plus four ticks, Lucide `crosshair`). It marks the Probe source badge, the Probe filter chip, the probe summary header, the dialog icon tile and the Dashboard probe note.
- **Source badge** (finding rows): 18 px, radius 4, 1 px line-2 border, Inter 11/600 text-2, 11 px glyph. Labels `SAST` (code glyph), `Crawl` (globe), `Probe` (crosshair). In the detail header the long form is used: `SAST`, `crawl response`, `Probe`.
- **Origin authorisation chip** (22 px, radius 4, 11/600, 12 px glyph), from `ProbeOriginStatusValues`:

| Status | Label | Glyph | Style |
|---|---|---|---|
| `managed` | Managed | check | passed at 14 % fill, passed text |
| `pre_authorised` | Pre-authorised | check | passed at 14 % fill, passed text |
| `answered` | Answered | check | passed at 14 % fill, passed text |
| `declined` | Declined | dash | bg-3 fill, text-2 |
| `not_answered` | Not answered | clock | warn at 12 % fill, warn text, warn at 40 % border |
| `non_loopback` | Non-loopback | slashed circle | transparent, text-3, line-2 border |
| `not_in_origin_set` | Not in this run | slashed circle | transparent, text-3, line-2 border |

- **Probe status chip** (same shape): `Completed` (check, bg-3, text-2), `Running` (pulsing accent dot, accent at 12 %), `Queued` (open circle, text-3, line-2 border), `Incomplete` (triangle, warn as above), `Not run` (dash, text-3, line-2 border). A reason line in 12/16 text-3 follows under the chip when there is one: `not authorised`, `no test account configured` (`no_credentials`), `no login form found` (`no_login_page`), `deadline`, `request budget used up` (`budget`), plus `login_failed`, `no_logout`, `no_targets`, `cancelled`, `app_not_started` in the same plain wording.

### Dashboard › Deep mode

- **Deep mode card**: extras read `+ SAST, security probes`. The adaptive row wraps, so the extras move to a second line, right-aligned, when the card is narrow.
- **Run line**: under Run Verdict, the Deep sub-line reads `Up to 5 adaptive rounds, SAST, then active security probes against this run's loopback origins.`
- **ProbeNote**: a panel under the run line (36 px icon tile, title 600, body text-2 max 80ch). Its content depends on mode and target:

| Case | Tile | Title | Body |
|---|---|---|---|
| Deep, managed launch | crosshair on accent 12 % | `Probes run on the services this run starts` | `web and api start from this trusted workspace, so Verdict probes them without asking. A service it finds already running and reuses is asked about during the run; tests do not wait for the answer.` |
| Deep, loopback attach | question mark on warn 14 % | `Verdict asks before probing this app` | `Verdict did not start <url>, so Run Verdict first asks whether to probe it in this run. The answer is never stored, and the run goes ahead either way.` plus the link `Preview the authorisation dialog` |
| Deep, non-loopback attach | slashed circle on bg-3 | `Probes will not run: non-loopback target` | `<host> is not a loopback address. Deep runs every other step against it and reports the probes as not run (non-loopback). Nothing is asked and no probe request is sent.` |
| Quick or Standard | dash on bg-3 | `No security probes in <mode> mode` | `Active probes run only in Deep runs. …` |

  The managed and loopback cases add four fact tags (24 px, bg-3, text-2, 12 px glyph): `Loopback origins only`, `GET and HEAD; POST to login and logout forms`, `Six probes, at most 150 requests`, `Authorised per run, never stored`.
- **AttachUrlField host line**: one 12 px line under the input, classified live as the URL is typed: `Loopback · localhost · Deep asks before probing it` (check), `Not loopback · allowed in Settings · probes will not run` (slashed circle) or `Not a valid URL yet.` (dash). Loopback means `localhost`, `127.0.0.0/8` or `[::1]`.
- **Who is asked before probing** (side panel): Services this run starts → `Not asked`; Attach URL on loopback → `Asked` (warn, before the run); Reused service on loopback → `Asked` (warn, during the run, until probing starts); Any non-loopback origin → `Never probed`.
- **Run Verdict with Deep and a loopback attach URL** opens the pre-run ProbeAuthorisationDialog; the answer becomes `probeOrigins` for that run only.

### Probe authorisation dialog

- **Shell**: the Dialog shell, 680 px wide, with a 40 px warn icon tile holding the crosshair. Title 18/24, lead 14/22 in text-2. There is no acknowledgement checkbox. The footer on bg-0 has a left status slot and, on the right, `Not this run` (secondary) then `Authorise for this run` (primary).
- **Pre-run variant** (Deep attach from the Dashboard):
  - Title `Authorise security probes for this run?`
  - Lead `Deep mode sends requests that try to break your app's security: malformed input, redirect and session tricks, and repeated logins. Verdict did not start this app, so it asks before probing it.`
  - Footer status `Asked before run #46 starts · applies to this origin only`.
- **In-run variant** (a reused loopback service, opened from the `log` event carrying `probeAuthorisation`):
  - Title `Probe a reused service as well?`
  - Lead `Verdict found api already running on this address and reused it instead of starting it, so it did not launch that process. Tests keep running while you decide.`
  - Footer status is a `role="timer"` countdown: clock glyph, `Probing starts in about`, mono `0:42`, and an 88×4 px bar that shrinks with `scaleX`. The bar is accent and turns warn in the last 10 s. The time is the engine's estimate of when PROBING starts plus the 2 s grace.
- **Withdrawn state** (in-run, unanswered when PROBING starts plus 2 s): a warn banner above the origin box (warn at 8 % fill, 35 % border, triangle) reads `Withdrawn: probing started without an answer` / `This origin was not probed in run #45 and the summary records it as not answered. Tests and the scan were not affected. The next Deep run asks again.` The footer swaps to `Not answered · not probed in this run` (clock) and a single `Close` button. The two answer buttons are removed, not disabled.
- **Body, in order**:
  1. Origin box (bg-0, line-2 border, mono 14) with a kind tag (`attached` or `api · reused`, mono 11 on bg-3) and on the right `✓ Loopback · 127.0.0.1`. Under it, 12 px text-3: where the origin came from, and that other origins are not probed unless asked about (pre-run), or that the managed web service is probed without asking (in-run).
  2. Three fact cells on bg-2 (`repeat(3, minmax(0, 1fr))`, stacked below 640 px): `This run only` / `Never stored. Every Deep run asks again.`; `Loopback only` / `Requests to any other host are refused.`; `Marked requests` / `User agent Verdict-Probe/0.6.0`.
  3. Probe list on bg-2: header `Six probes, at most 150 requests in total`, right `run after the scan, one request at a time`. Each row has the name (600), a one-line description in text-2, the method tags, and the cap in mono (`≤ 12` over `requests`, `≤ 20` over `attempts`). A footer line reads `GET and HEAD only. POST goes only to this app's own login and logout forms. Never PUT, PATCH, DELETE or an API POST. The 150 requests are shared by every origin authorised in this run.`
  4. Notes (13/20 text-3, 16 px icons). User: `After all tests, the session probe signs in and out once with the configured test account, qa@northwind.test. The rate-limit probe tries 20 logins as a synthetic user, verdict-probe-…@example.invalid, never your account.` Triangle: `The rate-limit probe runs last and stops at the first sign of a limit. If the app locks out by address, logins from this machine may be slowed for a while.`
- **Result card** after closing: `Probes authorised for this run` (passed check), `Not probed in this run` (dash), or `Not probed: not answered in time` (warn clock), followed by the origin in mono and one line saying what the summary will record.
- **Never opens** for a managed launch of a trusted workspace, for Quick or Standard runs, or for a non-loopback target.

### RunView › Security probes

- **Phase bar**: Deep adds a `Probe` segment between `Scan` and `Report`, with `flex-grow` from `probeMs` (90 s) and a minimum width of 100 px so its state text fits; the other Deep segments use a 64 px minimum. Segment states:
  - active: accent fill, pulsing dot, `0:38 / 1:30`.
  - done: check, `1:04`.
  - incomplete: done track in warn at 55 %, triangle, `incomplete` in warn.
  - skipped: dashed, `not authorised` or `non-loopback`.
  Quick and Standard have no Probe segment, because no probing phase event exists. An attach run shows `Start app` skipped with `attached`.
- **Services row**: reused services show `reused` in text-2 with their mono URL; an attach run shows one `app · attached` chip.
- **ProbeSummaryCard** (Panel, at the top of the Security tab; History › run detail uses the same card):
  - Header: crosshair, `Security probes`, status chip (`Probing` with pulse / `Completed` / `Incomplete · deadline` / `Not run`).
  - Strip of four cells (`repeat(auto-fit, minmax(170px, 1fr))`):
    - `Probe requests`: `70 of 150, shared by all origins` with a 4 px bar. The bar is accent while running, #5C6673 when done and warn when incomplete.
    - `N probe findings`, with `5 counted, 1 unverified`, `so far, scored when the run ends` or `all kept and counted`.
    - `N origins probed`, with a short reason.
    - Probing time in mono, `of the 1:30 probing share`, and `user agent Verdict-Probe/0.6.0`.
  - Body: two columns (`minmax(0,1fr) minmax(0,1.4fr)`, stacked below 1180 px):
    - Origins: chip, mono origin, service tag and note. A `not_answered` row adds the link `Authorise on the next run`.
    - Probes table (`minmax(0,1fr) 150px 92px 56px`: Probe · rule / Status / Requests / Found): name 500 with the mono rule underneath; status chip with reason; mono `9 / 16` over a 64×3 px bar; findings count, or `—` when not run. The running row is tinted accent at 4 %.
  - Footer note in text-3 explaining the state.
  - **Not authorised** state: adds a CTA block above the columns: dash tile, `Not run: no origin was authorised for probing`, body `You chose Not this run for <origin>, so Verdict sent no probe requests. Authorisation is never stored, so the next Deep run asks again before it starts.`, the line `Not counted. Probes that did not run never lower the score or mark it partial.`, and the secondary sm button `Authorise on the next run` (crosshair). The button opens the Dashboard with Deep and that attach URL; the dialog then asks at start.
- **Security findings list**:
  - Toolbar: a Source group (`All sources` / `SAST` / `Crawl` / `Probe`, with glyphs and counts) before the verification chips and the search. The severity chips from Phase 5 stay (left out of the board for space); the toolbar wraps.
  - Rows: each row's second line starts with the source badge, then the rule and the target.
  - IDOR targets keep `{id}` and show it in accent, as OpenAPI params do.
  - Empty probe filter: `No probe findings in this run.`
  - Footer note: `Probe findings come from deterministic checks on real responses, with no model call. Each rule and target counts once. An ID manipulation finding without an ownership signal stays unverified and is not scored.`
- **Probe finding detail** (Panel, 540 px, sticky):
  - Header: Probe source tag.
  - Verification: chip (`Deterministic`, or `Unverified` for IDOR without an ownership signal) and the meta `probe check, no model call`. Then a `Probe confidence` meter with the 0.80 tick, a key-value pair `Requests 9 of 16` and `Origin Managed`/`Answered`, and the verdict sentence.
  - IDOR unverified also shows a bg-2 note: `Ownership signal: none found. With one (the test account named in its own order, or a different owner in the neighbour) this check is deterministic at 0.85 and scored.` Its footer reads `±0.00  not scored: unverified, no ownership signal`. As an unverified high finding it marks security partial.
- **HttpExchangeViewer** (evidence section `HTTP exchanges`, meta `N recorded · up to 3 per finding`):
  - Selector: a vertical segmented list, one 28 px mono row per exchange (`1  GET  /api/orders/1042  200`), pressed row on bg-3, 5xx status in the failed colour.
  - Caption in text-2 saying what the exchange shows (`The cookie captured before logout, replayed afterwards.`).
  - One bg-0 block, mono 12/20, three parts divided by hairlines:
    - **Request**: method in 600 plus path exactly as sent (URL-encoded), then the selected headers in a `176px minmax(0,1fr)` grid: `user-agent`, `x-verdict-probe`, `cookie`, `content-type`, and a `form body` line for POSTs.
    - **Response**: status line, timing and type on the right, then the selected headers. The decisive header row is tinted with the severity at 10 % plus the inset bar. Missing headers read `(not sent)` in text-3.
    - **Body excerpt** (`lines 40–43 · redacted`): a 40 px line-number gutter, no wrapping, horizontal scroll, and the matched line marked like a flagged code line.
  - Redirects and header-only exchanges show one text-3 line instead of a body (`No body: a redirect. verdict-probe.invalid was never contacted.`).
  - Lock note: `Shown as plain text, never rendered. Cookies, tokens and passwords are masked here, in stored findings and in exports; bodies are cut to 1 KB.`
  - Implementation: every value is a text node inside a `pre`-like element. Never use `dangerouslySetInnerHTML` or markup parsing, so the XSS marker `<vrdct-…>` shows literally. Secrets use the Phase 5 mask (`sid=••••••••3a1f`).

### Health panel with probes

- **Partial chip**: next to the `Security` label, 18 px, warn at 14 %, triangle and `Partial`, shown when security is scored and partial.
- **Notes**, warn triangle, in this order:
  - `Partial: probes did not finish (deadline)` (text), then a text-2 line naming the probes that did not finish (`Session after logout incomplete, login rate limit not run`).
  - `N high or critical finding(s) could not be verified`, as in Phase 5.
  - The penalty line, which names the probe share (`Penalty 0.61 from 7 counted findings, 5 of them from probes`).
- **Other states**:
  - Running: `Probing · 41 of 150 requests · 4 of 6 probes` with the pulsing dot, and `Probe findings join the score as they are found`. The score is provisional, not n/a, because the scanner has already completed.
  - Probes not authorised: `Probes not run · not authorised` (dash, text-3). Not partial, and the score is unaffected.
  - Completed: `Probes completed · 70 of 150 requests` (check, text-3).
- **Ring caption**: `partial` when the run stopped at its deadline while probing.
- **Breakdown disclosure**: the penalty footnote becomes `Each rule and target counts once, probe findings included. Unverified and rejected findings, a skipped audit and probes that did not run add nothing. The penalty is capped at 1.` The deadline explanation reads `Probes stopped at the run deadline, so security is marked partial: the probes that did not finish could have found more. The findings they did report count like scanner findings. The next Deep run that finishes its probes scores in full.`

### Motion used in Phase 6

All values come from the motion tokens above.

| Element | Tokens |
|---|---|
| Authorisation dialog and scrim | Presence enter/exit (`--duration-enter` / `--duration-exit`, `--motion-enter-scale`, `--motion-rise`) |
| Variant switch, withdrawn banner, footer swap | ViewTransition (`--duration-view-enter`, `--motion-rise`, `--motion-blur`), keyed by variant |
| Countdown bar | `transform: scaleX()` over 1000 ms linear per tick (time progress, so linear); colour to warn over `--duration-state` |
| Probe summary state swap, exchange swap, finding detail swap | ViewTransition keyed by run state, exchange index or finding id |
| Request meters and active phase fill | `scaleX` from 0 over 480 ms `--ease-out` on first show |
| Running probe, Probing chip, active Probe segment, health probing line | `animate-pulse-soft` |
| Buttons, chips, rows, mode cards | press `--motion-press-scale` (mode cards 0.98) over `--duration-press`; hover colour over `--duration-hover` |

Reduced motion keeps colour changes. Press becomes opacity 0.85, swaps and Presence become opacity-only, bars appear at rest, the countdown bar steps once a second without a transition, and the pulse is off.

## Phase 7

First-run provisioning, the trust and consent history, report sharing and the managed-launch refusal (SPEC §1.2, §4.9, §9.8). No new colour, type or motion tokens.

### First-run setup

- **When**: at start, when the test browser is not installed (always), or when managed launch is not possible (Node.js or every package manager missing) and the user has not continued past that before (`verdict.setup.toolsDismissed` in local storage). It replaces the shell (no rail) and swaps with it through `ViewTransition`. If the status cannot be read (engine still starting), the app opens as usual and the next successful check decides.
- **Layout**: one centred 720 px column on bg-0, 48 px from the top: a 40 px logo tile, title 24/30, lead 14/22 text-2 (62ch). Two cards (bg-1, line border, radius-panel) with a 14/20 title and a ToneChip on the right.
- **Tools for managed launch**: a 12/18 text-3 note, then rows of 32 px glyph tile, name (600) and a sub line (mono when it is a path), and the state on the right: spinner + `Checking` (text-3), check + version in mono (passed glyph, text), or triangle + `Not found` (warn). Rows: Node.js, Package manager (`npm 10.9.2 and pnpm 9.15.0 found · yarn and bun not installed`), Engine runtime (`Bundled`). Chip: `Checking…` (neutral), `Ready` (passed), `Attach only` (warn).
- **Node.js missing block** (Presence): warn 8 % tint and 35 % border, `Managed launch is off: Node.js was not found`, the attach-mode explanation, `Check again` (secondary sm, busy while checking) and `Copy Node.js download link` (ghost sm) beside the mono address. The app cannot open links, so the address is offered to copy.
- **Browser for tests**: `Chromium <expected version> for Playwright`, `In Verdict’s app data folder` (or `From PLAYWRIGHT_BROWSERS_PATH`), and the size once known. Body states, swapped by `ViewTransition`:
  - idle / cancelled: the download note, primary `Download Chromium` (the only thing that starts a download) and the `PLAYWRIGHT_BROWSERS_PATH` hint; cancelled adds `Download cancelled. The partial file was removed.`
  - running: 6 px ProgressBar (accent), mono `84.2 MB of 172.4 MB`, mono percent, `10.4 MB/s · about 9 s left` (`Connecting…`, `Unpacking…`, `Checking the files…` in the other phases), secondary sm `Cancel`.
  - failed: the bar turns failed, then a failed alert `Download failed at 61.0 MB: <reason>` with primary sm `Retry download`. `env_managed` reads `The browser comes from PLAYWRIGHT_BROWSERS_PATH` with no retry; `not_writable` names the folder problem.
  - done: bg-2 row with a passed check disc, `Chromium is ready` and the installed version.
- **Footer**: a status line (text-3, text-2 once ready) swapped by `ViewTransition`; ghost `Set up later` (this session only) while not ready; a 40 px continue button, secondary and disabled until the browser is ready, then primary `Open Dashboard` or `Continue in attach mode` (remembers the dismissal).

### Settings › Trust and consent

- Fifth Settings section (`settings-trust`), after Engine. One panel: title 16/22 with a `Read-only` lock chip and a summary on the right (`15 entries since 26 Nov 2026`, `2 of 15 entries`, `50 entries shown · more below`).
- **Filter chips** (`filter-chip`, 28 px, `aria-pressed`): All, Workspace trust, Cloud provider, Dependency audit, MCP approval, Probe authorisation. Each filter asks the engine (`engine.consentHistory.list` with `kind`); counts (mono 11, accent when pressed) appear only once every entry has been read, and never when the history is empty.
- **Table** (`role="table"`, min 860 px, scrolls sideways): header row on bg-0 (Time 84, Kind 176, Decision 164, Target, Where 160), rows grouped by local day (`Today`, `Yesterday`, then the weekday, with the full date in text-3). Time in mono text-2; kind with its glyph (folder, cloud, package, plug, crosshair); DecisionChip; target in mono (the registry for an audit, else the folder, else the origin); where in text-3 (`MCP · managed launch`, `Run #44 · northwind-shop`, `–` when the entry does not say).
- **DecisionChip**: passed tint with a check for `Granted`, `Allowed` (audit), `Approved` (MCP), `Authorised · 1 run` (probes); neutral bg-3 with a hairline and an undo glyph for `Revoked`; neutral with a dash for `Declined`.
- **Paging**: 50 per page; secondary sm `Show older entries` while the engine returns a cursor.
- **Empty states**: shield tile, `No trust or consent decisions yet` and what gets recorded; for a filter, `No entries of this kind yet` with secondary sm `Show all kinds`.
- **Footer** (bg-0, 12/18 text-3): where the data lives, that no secrets are recorded, and links that scroll to Providers and Projects. No edit or delete action anywhere.

### Share report

- **Entry points**: secondary `Share report` (share glyph, `aria-haspopup="dialog"`) in a finished run's header, before `History` / `New run`; an icon-only ghost button in the last column of every finished History row. One `ShareReportHost` serves both.
- **Dialog** (640 px, Dialog shell, icon tile accent; passed when done, failed when failed). Body swapped by `ViewTransition` keyed by state:
  - explain: `Share a read-only report of run #41`; two bg-2 columns `Included` (passed label) and `Never included` (text-2 label); the redaction note with `[REDACTED]` in mono; `Save to` with the folder in a mono field (`No folder chosen yet` in text-3) and `Choose…` / `Change…`; `A new folder named after the run is created inside it.` Footer: `2 files · nothing is uploaded`, `Cancel`, primary `Build report` (asks for a folder first when none is set).
  - building: ProgressBar in step motion and the four steps (`Read the run from the database`, `Redact every text field`, `Write report.html`, `Write report.json`) with check / spinner / ring markers; footer `Step 2 of 4`. Not dismissible: the engine writes in one call and leaves nothing partial on failure, so there is no Cancel.
  - done: `Report ready to share`; the new folder in a mono box; report.html and report.json with their notes and sizes; `0 log lines`, `0 evidence files` chips. Footer `Close` and primary `Copy folder path`.
  - failed: the engine's message in a failed alert; `Try again`, or `Choose another folder…` for an unusable folder; none for a run that is not stored.
- **Toast** after closing on a built report: bottom right, bg-2, line-2 border, dialog shadow, `Report of run #41 saved`, the new folder's name in mono (full path as its title), `Copy path` and a dismiss button; Presence in and out, leaves after 8 s.
- **Folder**: the renderer cannot know the Documents folder and the shell has no reveal method, so the first share asks with the folder picker and the choice is remembered (`verdict.share.destination`). `Copy folder path` stands in for `Show in folder`.

### Managed launch refused (Node.js missing)

- **When**: the last provisioning check found no Node.js, or the engine refused a managed start with `node_missing`. Attach runs are never affected.
- **Project card**: a `Launch` row (Presence) with a Managed / Attach segmented radio group (`filter-chip` press); Managed carries a warn `needs Node.js` tag. Attach shows `URL of the running app` (the same value as the side attach field) and a `pnpm dev` hint.
- **Alert** (Presence, `role="alert"`): failed 7 % tint, 40 % border, 32 px failed tile; `Managed launch refused: Node.js is not installed` after a refusal (`Nothing was started.`), `Managed launch needs Node.js` before one; a mono box with the node and package-manager lines in warn; primary `Use attach mode` (switches and focuses the URL field), secondary `Check again` (busy while checking), ghost `Copy Node.js download link`.
- **Run**: disabled while Managed is selected and Node.js is missing; the run line reads `Unavailable until Node.js is found. Attach mode works now.`
- **This computer** panel at the top of the side column while Node.js or the browser is missing: Node.js, Package manager, Engine runtime, Test browser, each with a state and a note; `Set up the browser…` reopens the first-run screen.

### Motion used in Phase 7

| Element | Tokens |
|---|---|
| First-run screen ↔ app, browser card states, host row states, footer line, share dialog states, trust filter swap | ViewTransition (`--duration-view-enter` / `--duration-view-exit`, `--motion-rise`, `--motion-blur`) |
| Node.js missing block, refusal alert, launch row, This computer panel, share toast | Presence enter/exit (`--duration-enter` / `--duration-exit`) |
| Share dialog and scrim | Dialog Presence, as in earlier phases |
| Download bar (`.progress-fill`) | `transform: scaleX()` over 250 ms linear per sample (byte progress, so linear); colour to failed over `--duration-state` |
| Share step bar (`.step-fill`) | `scaleX` over 480 ms `--ease-out` per step; steps advance every 650 ms and wait on the last until the engine replies |
| Checking and building spinners | `animate-spin` |
| Buttons, filter chips, launch segments | press `--motion-press-scale` over `--duration-press`; chips and tone colours over `--duration-state` |

Reduced motion: swaps and Presence fade only, the bars jump to each value without a transition, spinners become the opacity pulse, press becomes opacity 0.85. Colour changes stay.
