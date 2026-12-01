# N6 incremental editing candidate — gate pending

The `72eb…` final candidate passed all three cumulative reviews, strict iPhone (52
workflows /54 largest-text screens /zero findings), Mac 51+one skip, all four isolated
Send/recovery fixtures, and a separate-workspace build. The reviewed backend is deployed
and authenticated smoke is green. None of that is relabeled as this new frontend build.

Its required structural stress then exposed unacceptable delay at 1,950 clips /451
states: 20 removals preserved all history, but Mac publication ~6–8 s and settlement
median 13.0 s; iPhone publication ~5.9–6.4 s and settlement median 11.4 s. Timing includes
automation/scroll, IPC and view refresh, not isolated codec CPU. Both baselines remain
in `.tools/n6-final-structural-{macos,ios}.result.json` with their matching driver logs.

The freeze was released after both completed and the full review/verify reports were
read. No review agent is currently running. This correction is required, not accepted
as a deferred usability limitation.

## Current freeze

`.tools/n6-incremental-source.json`, 115 files, exact manifest digest:
`209e265b7bb7cf8c38e830a2b52e4981cbbb54be4d0dd7e5a8d9bc7bed09a239`.

- `document-codec.ts`: owned editing snapshots are immutable. Exact same project and
  snapshot metadata reuse their already validated stored state and pool references.
  Newly changed states still encode and validate; external archive hydration validates
  fully. The reuse certificate is internal, never read from JSON. Projects from a
  different decoding context fall back to full encoding. Abandoned prepare does not
  mutate the earlier document's pools or counters.
- Each successful compact save recreates getters against its new decoder. It does not
  keep old reader closures/dictionaries alive. Its four-layout LRU can seed from the
  previous cache; the temporary seed list is cleared so it cannot pin obsolete arrays
  per generation. Segment-reference metadata carries a bare lineage token, not a prior
  document/context. No history states, branches or media are pruned.
- `document-flight.ts`: overlapping project reads share one I/O operation. Completed
  reads still read exact current bytes; atomic writes invalidate old flights and stale
  callbacks retry against the new file. Actual app-answer race/coalescing tests pass.
- Session archive serialization uses the same incremental path without another full
  history scan. File format remains v4; no migration work is required.
- `tools/native_structural_stress.ts`: permanent reproducible 20-removal native timing
  driver, using fresh owned stores, source provenance, publication + settlement timings,
  expected persisted revisions/counts and undo/redo. Output label is its third argument.
- The slow mixed-history correctness test now has an explicit 30-second allowance;
  assertions are unchanged, and native timing is measured separately.

## Evidence / next checks

Initial combined data/type gate: 130 tests /1,415 assertions green, TypeScript clean.
A final frozen rerun is in progress. Prototype structural saves were roughly 6–13 ms
in Bun; that is not native or file-I/O evidence. No new native speed claim yet.

Both hosts are rebuilding, then running:
`EXACT_SOURCE_MANIFEST=.tools/n6-incremental-source.json bun tools/native_structural_stress.ts HOST n6-incremental-structural`.
Complete targeted timing before full suites/strict verify. Any error or latency remains
an open gate. Then final captures, delivery fixtures, all three cumulative reviews,
separate-workspace build and AppDrop follow. Backend source is unchanged by this correction.
N7 scratch prototypes remain outside the shipping tree and outside N6 acceptance.

Frozen data rerun completed: `.tools/n6-incremental-frozen-data.log`, 130 pass,
0 fail, 1,415 assertions; frozen TypeScript clean; Contract compile `[]`.
Both `.tools/n6-incremental-{mac,ios}-build.log` contain completed native builds
on this manifest. Structural native drivers are now running. No native timing result
on the new candidate has been claimed yet.

## Completed evidence and remaining correction

Both structural runs completed on `209e…`, 20 removals each, 471 states,
1,930 clips, empty errors. Median publication: Mac 620 ms, iPhone 453 ms; full
settlement: Mac 7.19 s, iPhone 5.32 s. Runs were concurrent and timings include
automation; do not present them as an isolated ordinary-use SLA. Both full functional
suites also passed (Mac 51 +one platform skip; iPhone52). Both 84-edit typing stress
runs retained585 states and correct final values. Strict iPhone completed clean:
52 pass, 54 largest-text screens fit, relaunch passed, 0 findings, 942.1 s.

All three incremental reviews and completion messages have now been read in full.
Astra found no new P1/P2; Fable and Opus independently reproduced a latent sibling-save
content-reference collision. It is unreachable through current serialized app edits,
but will be fixed before publication, rather than carried into proposals. All agree
post-publication refresh is still slow at structural scale.

Mac small control:100 clips /one state,20 removals ->80 clips/21 states; median
settlement1.71 s, maximum3.58 s, and an upward trend also on this small case. This is
not a constant pure-app automation floor. Source logs in
`.tools/n6-incremental-small-control-macos.result.json`. The supported hatch profiler
reported only native hatches, not data-source durations. A temporary-copy attempt to
measure data sources with clocks was rejected by the SDK, and nothing was driven;
no per-source native wall-time breakdown is claimed. Primary sources stayed frozen.

A scratch row-memo/one-pass workspace prototype is output-equivalent through edits,
restores, review changes and replacement bins; warm builds ~2 ms in Bun. A private
Contract prototype resolves compact score-row indices into the single clip array,
removing duplicate clip metadata. Neither is counted as shipping/native evidence yet.
The next freeze will include these corrections and the sibling-save regression.

## Freeze released after completed verification

All three reviews and complete current native reports were read before releasing
`209e…`. Full Mac51+one skip, iPhone52, strict iPhone52/54screens/0findings, both
84-edit/typing checks and both structural runs are green on that historical source.
The separate small control and profiling limitations are recorded above.

Now integrating the independently reproduced content-reference fix and tested
workspace prototype: frozen-segment geometry reuse, bounded sample caches, one-pass
track/sample metadata, fewer conservative yields, and compact score-row references.
Private Contract compile is `[]`; prototype payload at1,950 clips is2,178,916 bytes
versus3,041,038, with all clip data/path values preserved. These are not final native
results. Native metrics will be rerun one host at a time on a new manifest.
