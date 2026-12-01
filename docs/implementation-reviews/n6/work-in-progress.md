# N6 implementation record (superseded by gate.md)

N5 is staged as the accepted baseline. Current unstaged changes implement the wide
Mac library/score/detail workspace and phone pushes with a single persistent transport.
Episode and passage modes use native header segments; More is a native pull-down.
Modified audio shortcuts share the button actions and avoid unmodified typing keys.
Timeline notes preserve their opening audio screen as Back's destination; note-to-note
traversal still replaces one entry and cold links reconstruct their hierarchy.

Captured moments and revision details display the source envelopes for their exact
listening window. Overlapping sources remain separate lanes, rather than claiming
that source peaks are mixed PCM. Cached takes use a common duration scale. Missing
cached take waveforms are stated plainly. A committed audition kind is separate from
pending preview intent for the history A/B selected state.

Storage format 3 interns immutable bins, assets and clip records; snapshots preserve
ordered references, branches, parent links, undo/redo and the current cursor. Runtime
editing remains immutable. Repeated reads compare actual atomic-file text before
reusing decoded state; size/mtime are deliberately not treated as revision tokens.
The data suite includes external same-size rewrites and captured-gain preservation.

Current evidence:
- 93 data/service tests, 645 assertions; TypeScript clean.
- Current Contract compiles with only the existing platform-accent note.
- Both native builds succeed. Full native regressions are still running in
  `.tools/n6-all-{mac,ios}.log`; no gate has been declared from partial logs.
- The synthetic 600-passage, 60-minute project with 501 revisions opens in the Mac
  app and reaches its history. Its packed file is 1,801,073 bytes. Reproduce with
  `bun tools/make_workbench_fixture.ts 60 <named-scratch-data>/project.json 500`.
  This repeats bundled system voice, rather than distinct real provider assets.
- The 2,000-clip/501-state structural roundtrip is a Bun data check, not a native
  performance claim. Packed size is about 6 MB; see document-codec.test.ts logs.
- A separate workspace created without app targets/generated artifacts builds with
  the pinned SDK. The prior atomic_try_update failure used Homebrew Cargo before
  rustup on PATH; putting `$HOME/.cargo/bin` first fixes it without SDK changes.
  `.tools/n6-fresh-pinned-mac.log` is the fresh SDK build; the latest own-source
  snapshot also builds there (`.tools/n6-repro-current-mac.log`, source hashes in
  `.tools/n6-repro-source.json`). SDK revision and Rust pin are unchanged.

Pending before review: finish both native suites, resolve any findings, check wide
Arrange focus/duplicate passage cards and complete settled native captures. The
first scale capture has incomplete right-edge window pixels and is not accepted as
full layout evidence. Then freeze the final source for strict iPhone accessibility/
layout/relaunch and all three cumulative reviews. The Apple PCM engine is unchanged;
N4's separate hardware checks remain the latest physical audio evidence.

No real Fish/OpenAI/xAI calls or spend; no vendor edits or SDK feedback.

The frozen candidate, complete initial suites and current open checks are recorded in gate.md.

## Frozen candidate checks completed after gate opened

- Full current-source Mac `.tools/n6-polished-all-mac.log`: **50 pass, 0 fail,
  one iPhone-only skip** across all six files.
- Strict iPhone `.tools/n6-verify-ios.log`: **51 pass, 0 fail**, but **48 visual
  findings**, so the gate remains OPEN. 16 contrast, 16 largest-text overlap,
  7 ordinary overlap, 6 indistinct cards and 3 covered elements. Detailed report
  read in full; `.exact/verify/ios-findings.txt` copied in the log. Most overlap
  reports are the menu test ending with an intentionally open native pull-down;
  inspect that distinction rather than blindly moving background content.
- All 97 frozen hashes remained intact. Native relaunch passed. App keeps its own
  dark scheme; a light/dark scan is not a two-theme design claim.

Astra's completed full report is read. Its six current findings are being prepared
outside frozen sources: cooperative decode/packing and exact-text in-flight cache;
union-timeline history interval with silence on the shorter side; explicit readable
plain-button colors; SVG-contained focus tint/cursor to prevent native waveform
occlusion; referential/timing/allocation archive validation; bounded streamed media
processing with deadlines. Remaining initial reviewer reports are still pending.

Isolated prototypes (not promoted into the app yet):
- `.tools/n6-cooperative/codec.ts`: synchronous/cooperative pack/decode factory,
  reference and timing validation; `.tools/n6-cooperative.test.ts` 3 pass/11 assertions.
- `.tools/n6-cooperative/history.ts`: deletion/shortening/movement interval plans;
  `.tools/n6-history-window.test.ts` passes, preserving distant removed audio and
  aligning silence instead of moving the window to a shorter project's end.
- `.tools/n6-cooperative/media.ts`, `audio_metadata.py`: capped streamed downloads,
  killable bounded-output subprocesses, preflight media limits, chunked PCM peaks;
  `.tools/n6-media.test.ts` passes. History/media combined: 5 pass/26 assertions.
- Prototype TypeScript passes `.tools/n6-cooperative-types.log`.

Additional evidence correction: the scale probe's first “quieter” tap reapplied
50% to an already-50% clip. It did serialize/restore a retained state, but was a
semantic no-op, so do not claim it proves a changed-gain edit. Repeat from the
fixture with 75% and inspect actual gains/focus. Consider avoiding no-op history
entries; their default whole-project affected interval also explains the full-width
focus background in the hour-history capture. A4 remains a rendering defect: peaks
are occluded, regardless of whether a full-width focus was intended.

The completed Mac background command is confirmed as exit 0 for the scale probe plus
all six regression files (50 pass, one platform skip). Independent cache prototype
`.tools/n6-cooperative/text-cache.ts` now shares pending hydration and retains a newer
installed write when an older decode resolves or fails. `.tools/n6-cache.test.ts`:
2 pass/7 assertions, including equal-length replacement. Prototype types remain clean.
