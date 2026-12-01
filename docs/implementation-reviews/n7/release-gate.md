# N7 providers and agents — corrected acceptance

N7 is complete and published as [AppDrop build 10](https://appdrop.app/d/hc4mgcde3d). N8/N9 are still
planned work, not completed features.

Fable, Astra and Opus independently reviewed the whole cumulative project on
`bd6afd…de93`. All three reports are retained here. The parent resolved their findings
without another delegate round; [resolution.md](resolution.md) maps each correction.
Pre-GA migration compatibility was not added. No SDK/vendor edits or feedback occurred.

## Source and verification provenance

The final native candidate is `release-source.json`, **188 files**, SHA-256
`d8355af8b0629e979d554ec18207ed4d3639cb207302288360ff32a48cac5cdf`.
It remains reproducible after both native builds and the independent workspace build.

The checks form a full regression baseline followed by a narrowly tested final data
correction. They are not represented as one same-manifest run:

| Evidence | Source / result |
|---|---|
| Full Mac regression | `acdc1965…be40`: 57 pass, zero fail, one iPhone-only skip |
| Full iPhone regression | `c5d20627…9f31f`: 57 pass, zero fail, one Mac-only skip |
| Strict iPhone | `acdc1965…be40`: 57 pass, zero findings, 59 largest-text screens fit |
| Corrected external MCP/assistant A/B workflow | Mac and iPhone pass, including a move to 55 seconds, position-preserving whole A/B, local acceptance, lost acknowledgement and Undo/Redo |
| Model capability controls | Both hosts pass four control kinds, invalid-value rejection, offline reopening; zero generation calls |
| Provider owner workflow | Both hosts pass cancel → explicit retry after lost reply → one mocked completed answer → verified charge → offline receipt, without changing the active episode |
| Send / lost-reply recovery | All four host/variant combinations pass |
| Final data suite | **231 pass, zero fail, 2,298 assertions**; TypeScript clean |
| Final native approval workflow | Both hosts rebuilt on `d8355af8…cdf`; auto acceptance, owner veto, rules revocation, Undo/Redo, mocked transcription and offline receipts pass |
| Final independent workspace | 61 studio files match before/after signed Mac build; shared pinned SDK/dependencies, not a fresh-machine build |
| Expanded software keyboard | Final source; actual keyboard captured, height 328 → 0 on Done; no refused/unhandled native operations |

`c5d20627…` differs from `acdc1965…` only in the native fixture's proposal-ID assertion.
The initial fixture had assumed array order after adding another proposal; its failed
assertion attempts were superseded by the corrected passing runs. `189423cd…` adds
only the deployment packaging helper correction. The final `d8355af8…` delta changes
approval-cache data handling and its tests: latest rules are shared by show/service,
old responses cannot overwrite newer rules, final application rechecks under the project
lock, and a revoked/replaced grant cannot apply from an already captured request. The
cross-episode Source test, full data/type suite and both focused native approval runs
verify this correction. **Contract views, styles and native Swift are byte-identical to
the clean strict/full native baseline.** The full suites/strict were not rerun for this
small data-only delta.

Logs live in `.tools/n7-policy-final-*`, `n7-resolved2-*`, `n7-resolved-all-ios.log`,
`n7-resolved-acceptance-results.json` and `n7-expanded-keyboard-final.log`. Native evidence
in `docs/ui-audit/evidence/navigation-n7-*` was recaptured and inspected. The provider
keyboard capture includes actual software keys; earlier minimized-keyboard images are
not used for that claim. The first keyboard attempt had no service session and therefore
no editable key field; the isolated authenticated fixture supersedes it.

## Service delivery

Coolify deployment **`mrcgeoppidbpxjzqpiskodue`** is finished at
**https://audio.j1philli.gg**. A read-only HTTPS/modern-MCP smoke passes: protocol
2026-07-28, 28 tools, provider capability discovery, nonce browser session, zero dollar
budgets, no supplied provider keys, zero jobs/reservations, and unchanged state afterward.
The final local approval-cache correction does not enter the server bundle: its built
artifact hash is unchanged from the deployed image.

The first deployment exceeded Coolify's shell-argument limit and failed before replacing
the old service. The corrected package builds local modules with pinned Bun, leaves npm
packages external under the public frozen lockfile, compresses/splits the payload and
rejects oversize arguments locally. Its real Linux image builds, starts with networking
disabled, reports no connected keys/tasks, and shuts down with exit zero. Private registry
URLs were replaced without changing any of the 125 package versions/integrities; a clean
frozen public-registry production install passes.

## Scope and limits

All provider transports in repeated checks are mocked; bundled audio uses local system
voices. **Zero real provider calls or credits were spent.** Fish remains disconnected.
These checks do not prove live model quality, physical iPhone performance, Bluetooth
latency or battery usage. The service retains unknown billing reservations until an owner
records evidence; it does not invent actual charges. One USD task runs at a time.

The assistant plans existing-audio edits; automatic approval currently supports narrow
verified level reductions, not a subjective confidence score. Full project/imported-audio
sync and conflict audition are N8. Pronunciation research, music discovery, expanded audio
verification, voice-cloning workflows, disk retention and long-form performance are N9.
At about 1,950 clips, structural UI settlement remains roughly four seconds. Last 3 limits
the take list; it does not yet delete older recordings. Current imports/history are kept.

## Trial publication

`n7-share.log` reports revision **10**, action `updated`, on the existing AppDrop link.
The iPhone package was rebuilt from the final source and the fingerprint matches after
publication. The CLI notes that the app has not been attached to an AppDrop account;
publication succeeded and account login was not needed. The separate current Mac build
is also ready; the user's existing Mac process was preserved.
