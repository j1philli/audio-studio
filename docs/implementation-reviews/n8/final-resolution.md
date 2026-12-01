# N8 final-review corrections — accepted build 11

These corrections are accepted in published build 11. See `release-gate.md` and
`acceptance.json` for the completed checks. The sections below record their progression
after the reviewed `5ab98732…` candidate.
The reviewed candidate's iPhone scale step failed its 20-second settlement bound; the
coordinator cancelled the subsequent full suites and delivery fixtures. Those checks
must be rerun on the corrected source and read to completion.

| Finding | Correction | Verification |
|---|---|---|
| Astra A1: cached recompare reused an obsolete ancestor | Online comparison and offline Recompare share an ancestry builder using the current base and integrated parents. Fresh choices bind the current local archive. Automatic addressed-link loading no longer hides a stale comparison. | Removed adopted passage stays removed for both paths; late-head cases explicitly reopen before adoption. Native offline Recompare plus praise preservation added. |
| Fable A1 / Opus F1: one-entry cache thrashes | Two-entry LRU retains only verified objects and byte hashes, with no serialized archive strings. Already verified branch passes directly into audition authorization. | Alternating branch/base/branch returns identical validated objects; modified disk bytes still fail identity verification. Native scale and heap acceptance pending. |
| Astra A2: accepted archives could exceed native response bound | Shared 4 MiB archive limit for client and service, beneath the 8 MiB native response limit. Local preparation checks before uploads/outbox publication and again after normalization/media. | Oversized local and server refusal; near-limit lost reply recovered without resubmission. Native boundary check added, pending. |
| Astra A3: decoded cache containers mutable | Freeze decoded document/collections and return the already deeply frozen snapshot/review, without traversing lazy project getters. | Mutation probes throw; rereading verified bytes returns unchanged cursor/review. |
| Fable A2: scale error falsely claimed duplication | Wait for completed adoption with a 180-second bound; distinguish unfinished adoption, duplicate states, and wrong gain. | Corrected native runs pending. Larger bound is a functionality check, not a responsiveness claim. |
| Fable A3: review conflicts expose raw reference JSON | Format comments as kind, heard moment, speakers and comment. Keep full equality/choice payloads internally. | Source-level status test checks two conflicting comments and excludes reference field names. |
| Fable A4: ledger refuses recording after it is installed | Check ledger identity even if destination is absent, before assembling/installing. | Swift test deletes an original, refuses different bytes without installing them, then restores the correct original. |
| Opus F3: restore/share semantics unclear | Restore copy explains that the earlier mix becomes current and sharing sends that earlier mix to other devices. | Restore followed by Share pins the earlier mix as published. |
| Opus F4/F5: spread overflow and dead branch | Iterate freeze children; remove unreachable second Reopen implementation. | Data suite/type check. |

Publication acknowledgements now include the stored creation timestamp. The client
reconstructs its own immutable branch from the durable outgoing snapshot and verifies
its returned version hash, avoiding an unnecessary full-archive download after publishing
or resolving a lost reply. Refresh first verifies an already cached head. Unheard newer
heads still require their actual immutable archive and never advance publication authority.

Focused correction suite: 285 tests / 2,668 assertions, zero failures; TypeScript clean.
Standalone Swift sync checks pass. Native gates, current captures, release packaging,
deployment smoke and AppDrop remain pending. No paid provider calls were made.

Remaining work belongs to N9: ancestry metadata-only reads, cancelable validation,
large note/history indexing, explicit storage quotas/retention, conflict latency budgets,
workspace payload reduction and real multi-recording performance. Physical-device,
Bluetooth and live-model quality remain unverified. No backwards-compatibility work is
required for this pre-GA initiative.

## Acceptance update

The corrected source has passed the full Mac suite (59 workflows, one phone-only skip),
strict iPhone verification (59 workflows, zero failures/findings, 61 largest-text screens),
both Mac Send variants, and the independent 76-file studio build. Strict iPhone used
manifest `6616fe41…`; final `c0a1d35b…` differs only in the two native fixture scripts
(bookmark settling and returning from paused Praise's Review screen). App, service,
Swift, contract and test sources are byte-identical across those manifests.

The Mac long-form run retained 650 clips and 501→503 states without heap/turn refusals;
147.2 seconds is the entire driven workflow, not an edit latency claim. Native Mac
boundary acceptance published a 4,129,269-byte archive, recovered its lost reply with
exactly one publication request, and refused an oversized archive before publication.

Both actual Linux packaging paths pass startup/owner/auth/MCP smoke. Coolify deployment
`xyg92osvubtbkpvitr2sibhh` finished; public HTTPS smoke discovers 36 modern MCP tools,
with zero jobs/reservations, no connected model keys and no provider calls. Both hosts' enhanced sync, long-form, archive boundary and delivery fixtures pass.

Final: all native, archive-boundary and delivery/recovery checks passed; AppDrop build 11 was published at https://appdrop.app/d/hc4mgcde3d. N9 continues separately.
