# N6 reviewed corrections — pending native gate

The previous693d workspace freeze completed full native/strict/fixture/capture and
separate-workspace checks, but cannot close because the independent reviews found
activation data loss, missing-media recovery and wide Outline stack accumulation.
All three reports and final messages were read before source edits resumed.

Implemented corrections:
- Resolve active/latest registered archive inside the project lock. A late download
  yields to newer active or archived edits; regression includes a subsequent durable reopen.
- Explicit Repair downloaded audio on the unavailable episode screen. Recover immutable
  job recordings while preserving the exact project, history and notes. Re-read the
  authoritative document after network work. Missing imported originals get an honest
  restore-from-backup message. Original/candidate listening repairs missing cached media;
  take availability reflects local files and refreshes after audition preparation.
- Outline opens in the current wide episode workspace and replaces an existing narrow
  passage instead of accumulating visits. Only the top wide workspace mounts heavy
  content; phone parents remain mounted for interactive Back. The timing driver now
  checks every edit's stack depth plus final depth, revisions and undo/redo.
- After wide deletion, select the next chronological passage or the preceding final one.
- Native Space, Cmd-Z and Shift-Cmd-Z. Text-field focus drops these shortcuts so native
  text editing keeps its keys. Cmd shortcuts populate native Edit; playback is in View.
- Media validation uses bounded16-way independent checks, waits for the entire chunk,
  and never caches completed availability. A600-recording regression checks concurrency
  and detects deletion on the next edit. This is data evidence, not measured native latency.
- Reject invalid synthetic counts/source extents, remove repeated legacy cache eviction,
  and show the1,000-change package cap when reached.

New native regressions: `navigation-guards.test.contract` exercises five wide Outline
trips, selection after removal, text-safe transport and Edit shortcuts.
`tools/native_media_repair_fixture.ts` plus `studio/tools/media-repair.test.contract`
exercise the real Repair control and missing-candidate listening using bundled local
HTTP audio, and verify project/review files remain byte-identical. No provider calls.

Do not reuse prior Mac timing as an editing-cost claim: it included growing stacks.
Both structural timings and small control must be rerun sequentially on the new manifest.
Then complete both full suites, strict iPhone, isolated Send/recovery, current captures,
separate-workspace build and AppDrop. No new paid credentials or credit spend.

Tracked production work before final long-form acceptance: per-visible waveform/header/
arrangement payloads; playback lookup profiling; derived render/normalized/export cache
bounds and export progress. N7–N9 remain authorized and unfinished. The backend source
is unchanged, so the deployed authenticated smoke remains applicable.

Frozen source: `.tools/n6-recovery-source.json`,120 files, exact manifest SHA-256
`fb8c8d72f16016db20787d62debf764a26999f5746e69bd5198a2cbc18f09be1`.
Data143 /1,491 assertions green; TypeScript clean; Contract `[]`. Native builds pending.

## Native correction evidence and fixture-only update

Mac guard suite2/2 and iPhone guard1/1+Mac-only skip passed onfb8c…; all studio/app,
model, service and native files are byte-identical in the current candidate. The native
repair fixture initially used `agent --test`, which intentionally isolates storage and
therefore did not read the seeded document. The runner now translates its permanent
plan into native agent operations in its owned store and checks every state/tree
assertion, plus native diagnostics and byte-identical project/review files. Its init
performs an authenticated local404 download lookup to persist the test credential before
the second drive; merely typing a token leaves it in transient UI state. All these
fixture requests stay on127.0.0.1. No SDK or app changes were required by either harness fix.
The initial failed attempts are retained undern6-recovery-media andn6-recovery2-media.

Both corrected native Repair runs now pass: Mac and iPhone each download exactly two
immutable recordings, return to paused playback, show the new cached status, and preserve
project/review files byte-for-byte. Results:`.tools/n6-recovery3-media-{macos,ios}.result.json`.

Current manifest is`.tools/n6-recovery3-source.json`,120 files, exact SHA-256
`a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a`.
Only`tools/native_media_repair_fixture.ts` changed sincefb8c…; every app/service/native
file and guard remains identical. Current-source data/type rerun and sequential
small-Mac/large-Mac/large-iPhone stress are running. The private acceptance coordinator
validates both structural result manifests/errors before starting full suites/typing,
strict iPhone, fresh-server delivery/recovery and current captures (including addressed
note navigation). The separate-workspace source has50 matching studio files and its
build waits for timing completion. No new timing or full-suite claim on this manifest yet.

## Recovery review resolutions in progress

All three recovery reports and final thread messages were read. Their confirmed P2s
and the sheet/control guard gaps are being corrected directly. The superseded A5 native
coordinator was stopped before strict verification completed; only its owned process
family was terminated, preserving the user's Mac app. Its completed full suites and
typing remain historical; the strict run is cancelled, not green. Cancellation details:
`.tools/n6-recovery3-cancelled-native.json`. The prior structural and separate-workspace
results are retained. No additional review agent is needed for these small corrections;
the next milestone again gets all three cumulative reviews.

Corrections now compile with only the existing platform-color note (the action-order
warnings are resolved with explicit pre-action bindings). Data146 /1,524 assertions and
TypeScript pass. Repair is reachable from the episode menu and healthy-current listening
errors, save/playback failures refresh readiness, repair clears handled errors, and wide
sheets retain the topmost workspace rather than requiring it to be the top route. Wide
addressed deletion returns to the existing episode root with its successor. Space yields
to focused controls as well as text. Missing archives are pruned from the saved index
under lock; cloud opens can re-download, while local-open errors explicitly mention cloud
recovery versus restoring local edits from backup. Repair prioritizes current recordings
and identifies a failed history recording without changing edits. Candidate repair saves
a typed credential consistently. Native fixture hatch counters are now asserted directly
and its result carries the manifest hash.

Frozen correction manifest:`.tools/n6-final-review-fixes-source.json`,121 files,
SHA-256`7fa18d20b0ba3f94c522d75589f4803b4939e3f375e3551f2ee7a904c3c2d22f`.
New native plans cover healthy-current missing history/note audio, mid-session loss,
cold addressed deletion and last-clip focus, focused controls/text undo, and sheet parent
retention. Native execution is pending. The backend remains unchanged; no paid calls.
