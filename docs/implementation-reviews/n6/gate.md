# N6 cumulative project review — frozen review candidate, not closed

Fingerprint: `3b5d7c1ab3e0a00cc72a5641eb1b103eba8ae49a372bd4523e5cd3d0db9fc479`.
All 97 first-party studio/service/tools hashes: `.tools/n6-polished-source.json`.
Reproduce fingerprint with SHA-256 of Python `json.dumps(files,sort_keys=True)`.
N5 is staged as the baseline; unstaged/new source is N6. Review the entire cumulative
project independently, not just this diff. Do not read other N6 reviewers' reports.

## Implemented slice

- One responsive authored workspace template under native routes: wide Mac shows
  library, score or arrangement, and passage/review/history detail together. Narrow
  screens push. The automatic 320pt list split stays disabled. Actual plot resize
  measurements replace viewport-based timeline width guesses. Selecting a score
  passage updates the addressed detail without seeking or growing the stack.
- Episode Listen/Arrange and phone passage modes occupy the native navigation bar;
  Mac gets the actual native toolbar title/segments. More uses a native pull-down.
  A compact wide transport retains the same audio owner. Modified shortcuts share
  the declared button actions and leave ordinary comment typing intact.
- Note/history listening windows display source envelopes, with focus and active
  cursor. Takes use a common duration scale and cached actual source bins. Whole
  revisions group sequential clips into speaker lanes; simultaneous recordings stay
  separate and each lane is reduced to at most 240 source peaks. No summed-peak PCM
  claim. Async envelope construction yields through native CPU turns.
- Timeline-note Back returns to its opening audio surface; note traversal replaces
  the addressed note, cold links still reconstruct hierarchy. History list is
  virtualized. History A/B selected state uses committed plan kind, not pending intent.
- Version-3 storage interns immutable waveform bins, assets and clip records, with
  per-state ordered references, parent, affected range, undo/redo and current cursor.
  Actual file text is reread before cache reuse, so equal size/mtime cannot hide an
  external change. Runtime edits remain immutable and old state branches are retained.
- The latest source also builds in a separate workspace originally created without
  targets/generated artifacts. The old atomic_try_update failure was Homebrew Cargo
  preceding rustup on PATH; the normal launcher already pins `$HOME/.cargo/bin` first.
  No SDK patch, changed Rust pin, bootstrap flag or vendor feedback was needed.

## Completed evidence

- **94 data/service tests, 648 assertions**, clean TypeScript and Contract. Existing
  platform-accent note only. `.tools/n6-polished-{service,types,contract}.log`.
- Both native builds succeed. `.tools/n6-polished-{mac,ios}-build.log`.
- Initial N6 complete regressions: **49 Mac pass, one iPhone-only skip**, **50 iPhone
  pass**, no failures. `.tools/n6-all-{mac,ios}.log`. These precede the final two small
  changes (wide Arrange duplicate-card cleanup and grouped whole-revision envelopes).
- Latest frozen source: **9 passage workflows and 6 review/history workflows pass
  on EACH host**. Includes wide editing beside timeline, Locate, trim/zoom/drag,
  neighbor trips, take selection, immutable notes, shared comment drafts, history,
  import/range sheets and timeline-note Back. `.tools/n6-polished-{passage,review}-{mac,ios}.log`.
- The earlier menu/modified-shortcut workflows passed on both hosts as part of full
  regressions. Ordinary text never becomes an unmodified audio shortcut.
- Frozen Mac synthetic scale: 600 clips / 60 minutes / 501 states opens; native
  volume edit creates state 501 (502 retained states), full history audition uses
  **8 lanes / 3600 seconds**, Return and Undo retain history. Logs
  `.tools/n6-polished-scale{,-wave}-mac.log`. Packed file is about 1.8 MB. Reproduce
  with `bun tools/make_workbench_fixture.ts 60 <scratch-data>/project.json 500`.
  This repeats one bundled system-voice recording; it is not 600 independent files.
- A 2,000-clip/501-state archive roundtrip is tested in Bun, packed about 6 MB. This
  is a structural/storage check, not a claim of native performance at that maximum.
- Separate-workspace current-source build `.tools/n6-repro-polished-mac.log`, hashes
  `.tools/n6-repro-source.json`; first fresh SDK build `.tools/n6-fresh-pinned-mac.log`.
- Current real native captures in `docs/ui-audit/evidence/`: `navigation-n6-arrange-mac.png`,
  `navigation-n6-takes-mac.png`, `navigation-n6-{takes,note}-iphone.png`,
  `navigation-n6-hour-mac.png`, `navigation-n6-hour-history-mac.png`. Parent inspected
  captures. Earlier `.tools/n6-scale-history-mac.png` has incomplete window pixels
  and is superseded. Native bars require `agent --chrome platform` for their capture.

## Open checks and known current finding — do not assume green

- Strict iPhone `.tools/n6-verify-ios.log` is RUNNING on this frozen source, including
  all workflows, normal/large-text layout, light/dark and final native relaunch.
- Full current-source Mac `.tools/n6-polished-all-mac.log` is RUNNING after scale probes.
  Read the final report, not just the exit code. Neither is currently claimed green.
- **Known open performance defect:** the 600-clip/501-state cold-load log records one
  `navigation` CPU overrun (108 ms versus 100 ms), recovered by the host's retry after
  250 ms. UI/edit/undo subsequently work, but this is not a pristine scale pass. Parent
  plans cooperative chunked document decode and/or coalescing repeated initial reads.
  Assess this fix path and identify other scaling issues; do not count retries as clean.
- N6 cannot close until current-scope findings and complete verification are resolved.
  Source stays frozen through native verification and all reviewers' initial reports.

## Full review scope and boundaries

All three reviewers inspect UI/navigation/workflow/design, controller races, data and
storage, native audio, service/jobs/MCP, deployment boundaries, tests and evidence.
Challenge usability and correctness. Give concrete, feasible fixes and evidence with
paths/lines. Separate implemented defects from remaining N7 providers/in-app assistant/
agent proposals; N8 cloud/offline conflicts; N9 pronunciation/music/evaluation. Those
milestones are still authorized and will follow this one, rather than being claimed
complete. User explicitly says pre-GA, so no historical migration/compatibility gate.

The Apple PCM engine is unchanged from N4's 46 hardware/native checks. Consumed-frame
return is not measured acoustic-output latency. No real provider calls/spend. Fish
is still unconnected; authorized cap is 10,000 credits, reserved/spent zero. N5's
hosted reconciliation service remains deployed, unchanged by N6 app work.

Reviewer may read all source/docs/captures and run read-only unit/type checks using
`.tools/bun/bun-darwin-aarch64/bun`. Do not drive UI, build native apps, publish,
contact providers/deployments, read secrets, submit SDK feedback, or modify any app,
service, SDK or test file. Write only your assigned `docs/implementation-reviews/n6`
report. Do not read another N6 reviewer report. Produce blockers, other defects,
evidence objections, design feedback and separately identified future scope.
