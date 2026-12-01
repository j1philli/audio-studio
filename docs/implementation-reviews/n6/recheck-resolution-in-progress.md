# N6 second correction pass — not closed

All three cumulative rechecks completed and were read in full. Historical reviewed
manifest is `.tools/n6-reviewed-source.json` (8cb052d4…de673); it is not overwritten.
Its final strict iPhone report was 51 pass, one draft-switching failure, one native
selector contrast finding; 54 largest-text screens did not spill and relaunch passed.
The freeze was released only after the report was read.

Implemented in this pass:
- Structural layout splice deltas; checkpoints still bound ancestry to 49 links.
  500 splits roundtrip at 0.88 MB, 500 removals at 0.41 MB; a 1,950-clip/451-state
  split history is about 1.24 MB. Short digest keys compare full entries on collisions;
  forced-collision and evicted-parent branch tests pass. Encoder retains four expanded
  entry layouts rather than every future branch's arrays.
- Every successful save installs the cooperatively decoded lazy representation,
  including newly created states. `prepareDocumentSave` regression sustains edits,
  retains all states/branches and captured references, and asserts all project segment
  arrays are getter-backed after each save.
- Repeated splitting exposed independent rounding drift after ~99 subdivisions.
  Source cuts now derive from the rounded timeline cut, preserving the source/timeline
  offset rather than rounding them independently. The 500-split roundtrip covers it.
- Whole-revision A/B now uses the union duration, padding the shorter side with
  silence. Lanes rank focus-overlap duration, then coverage, then first start; the
  edited lane remains in the visible cap. SVG focus has a minimum 0.6-unit width.
- Native downloads use Exact file-body streaming with a 400 MiB/180s ceiling,
  app-owned staging, UUID validation, native PCM format/duration/edge validation,
  then rename. The standard Fetch small-fixture path has an 8 MiB streamed limit.
  Episode timing is checked before any line download. Invalid/interrupted bodies
  preserve the existing recording and document.
- Service downloads publish from unique partial files. A completed raw artifact is
  processed on retry/restart without another GET or paid submission. It is removed
  after success; failed processing retains it for explicit recovery. Regression
  covers processing timeout, expired URL and interrupted replacement integrity.
- Original-performance history scan yields. Additional malformed codec cases cover
  splice bounds/references, cycles, duplicate asset identities, parent order and
  overlapping timing updates. Text header/label types are checked.
- Draft editors have an explicit initialized owner and source-bound field callbacks;
  tests settle the native transition before typing. Last-3/Last-10/All are readable
  segmented choices. Take and episode cards now have explicit boundaries.
- Native launcher prints a first-party fingerprint before commands. Final runs will
  enforce a new manifest, not infer provenance from mtimes or build-lock messages.

Completed interim evidence:
- `.tools/n6-large-interrupted-mac.log` and `-iphone.log`: native 72,000,044-byte,
  1,500-second WAV, interrupted first response leaves original project, retry opens
  complete audio. 1/1 on each host; native validation and file-body path exercised.
  Mock local server stopped and its temporary WAV/SQLite/test removed. No providers.
- `.tools/n6-corrected-main-ios.log`: 23/23 main workflows, including previously
  failing show-owned draft switching, on the corrected source.
- `.tools/n6-targeted-quality-data.log`: 12 waveform/history/download checks pass.
- `.tools/n6-splice-negative.log`: 8 codec tests / 545 assertions pass.
- Data changes after earlier target builds are disclosed; these are interim checks,
  not a final frozen full-native gate. All required final suites/captures still follow.

Running: tools/native_stress.ts on both hosts, split (1,950 clips) then repeated
cached take adoption/ripple, volume and position edits in one process with 501 seeded
states. The script verifies persisted counts, gains, take identity and positions and
rejects native budget/refusal diagnostics. Its fixtures repeat bundled audio.

Input-save performance uses immutable audio-geometry caching and a dedicated direction
mutation, preserving per-keystroke durability. The frozen rapid-typing stress passes
on both hosts: 84 actual audio edits, 585 retained states, final direction and comment
text verified, no reported native budget or memory failures.

Still required: current captures, both
Send/recovery fixture variants on both final hosts, new frozen full suites and strict
iPhone, separate-workspace build, all required review resolutions, service deployment
smoke and AppDrop publication. N7–N9 remain authorized, unfinished future milestones.
