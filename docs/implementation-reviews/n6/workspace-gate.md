# N6 workspace refresh candidate

Previous freezes remain historical. The current source manifest is
`.tools/n6-workspace-source.json`, SHA-256
`693d69395aac440af4d59a2049b6cf1111f47267ecc73290677e0b09ec37b02a`
(116 first-party files).

This correction checks actual immutable content identity before reusing a clip reference,
covering abandoned sibling prepares. Frozen waveform geometry is memoized by segment
and bins identity; parsed envelope caches are bounded. Score rows reference the single
clip array instead of serializing a second copy. Review metadata remains fresh. Unneeded
navigation refresh and inactive moment-wave work are removed. Atomic writes invalidate
pending reads even when the write lands and its acknowledgement fails.

Data: 136 tests / 1,440 assertions, no failures. TypeScript clean. Contract compiled
without findings before the final test/driver-only changes. Native builds and sequential
structural timing are pending. The driver now separately checks undo and redo revisions,
and supports a small-project control. Native timing includes automation and IPC; no
isolated CPU or ordinary-use SLA is claimed. No provider calls or credit spend.

The prior deployed backend is byte-identical. Its authenticated public health, budget,
session and MCP smoke remains applicable. All native evidence must name this manifest;
older green runs are not counted as this candidate. Full suites, strict iPhone, four
isolated delivery variants, captures, three cumulative reviews, separate-workspace build
and a new AppDrop remain required before N6 closes. N7–N9 remain authorized and unfinished.

## Sequential timing progress

The small Mac control completed: 20 removals, 80 clips /21 states, undo19 and redo20,
no errors. Large Mac completed: 20 removals, 1,930 clips /471 states, undo469 and redo470,
no errors. Near-capacity screen settlement is still several seconds; this is a disclosed
pre-GA performance limitation, not claimed to be fully fixed. iPhone is running next;
no other native UI driver was started during these runs. Read-only reviewers may run
short data probes, so this is platform isolation, not an idle-machine benchmark.

`.tools/n6-workspace-acceptance.ts` is a private acceptance coordinator. It waits only
for the two native timing result artifacts, validates their manifest and empty error
lists, then starts full suites/typing, strict iPhone, four fresh-server Send/recovery
variants and eight current captures. It does not poll agents. Nothing is counted as
passed until the complete output is read. The separate workspace is prepared and all
48 studio hashes match this manifest; its current-source build is still pending.

## Completed functional evidence and review correction in progress

Both sequential structural runs finished with empty errors, 1,930 clips /471 states,
undo469 /redo470. The iPhone settlement upper median is4.30 s, maximum4.58 s. Mac remains
5.61 s /6.65 s. These include automation/IPC and remain a near-capacity performance
limitation. Full functional reports were read: Mac51 passed /one iPhone-only skip,
iPhone52 passed. Both logs carry this manifest. Separate-workspace signed Mac build
completed with all48 studio hashes checked before and after. It reused SDK caches and
is not a clean-machine bootstrap. Typing/strict/isolated fixtures/captures remain pending.

Astra completed its review and identified delayed activation data loss and a missing
media repair dead end. Its full final thread and report have been read. Current source
is still frozen while Fable and Opus finish. Corrections are being prepared outside
shipping files in `.tools/n6-recovery`: authoritative current/archive selection under
the project lock, immutable-job re-download without changing project/history/notes,
actual cached-file availability in take presentation, original/candidate audio recovery,
and a draft explicit Repair control. Five private data regressions /38 assertions pass;
the delayed-download reproduction fails on frozen code and passes on the private fix.
Private TypeScript passes. These are not shipping/native correction evidence yet.

Private correction integration now passes the mirrored full data suite plus five new
regressions:141 tests /1,479 assertions. Original listening deliberately downloads a
missing original on explicit request; the existing identity/offline test now asserts
that behavior and that paid submission count remains unchanged. The download test mock
now supplies its required project lock. Private Contract compiled `[]` with an actual
copied app manifest/assets (no symlinks or SDK changes); its final boolean error-visibility
condition still needs the normal promotion compile. No native result is claimed for
these private corrections. Promotion notes are `.tools/n6-recovery/PROMOTION.txt`.

## Freeze released after completed checks and all three reviews

All three reports and their full final thread messages have now been read. The complete
693d candidate acceptance finished: Mac51+one skip, iPhone52, strict iPhone52 /54 largest
text screens /0 findings (907.5s), both84-edit typing runs, four fresh-server delivery
variants and eight current captures. All four fixture reports are1/1 green. The eight
captures were visually inspected; the image labelled note actually shows the outbox's
inline note editor, not an addressed note page. New captures must navigate to marker1.
Keyboard was minimized by the attached-Mac simulator preference; those captures do not
prove the full software keyboard. Historical full-keypad evidence remains separate.
The source fingerprint still matched116 files. The separate-workspace build was verified
48/48 before and after. No SDK change or provider call occurred.

This freeze cannot close N6: Astra reproduced late activation data loss and missing-media
recovery; Fable and Opus identified wide Outline stack accumulation. The latter invalidates
Mac timing as a measure of editing cost. Small/large figures above are retained as raw
observations, not an attributed performance claim. The new driver will assert per-edit
and final stack depths before any new timing claim. Source corrections follow now that
reviews and the active native run are complete.

Review follow-through: fix activation/repair, wide stack growth, native editing shortcuts,
focus after removal, bounded parallel media checks, invalid fixture generation, legacy
cache eviction and explicit 1,000-change preflight notice. Per-visible-row waveform data,
header/arrangement payload refinement and 10Hz lookup profiling remain performance work
for production validation. Derived render/normalized/export retention must be bounded in
N9 before long-form production acceptance. These are tracked limitations, not closed by
the codec or by synthetic single-recording stress. N7–N9 remain unfinished.
