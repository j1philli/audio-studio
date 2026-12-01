# N8 — cloud and offline release gate

Accepted after Fable, Astra and Opus's independent cumulative reviews and the corrections
in [final-resolution.md](final-resolution.md). This is a pre-GA trial.

**Install [AppDrop build 11](https://appdrop.app/d/hc4mgcde3d).** The native Mac build is
also available locally through `tools/native.sh mac --run`. The owner's existing Mac
process was preserved throughout the work.

## Source and checks

Release manifest: [release-source.json](release-source.json), 223 first-party files,
SHA-256 `c0a1d35b0f13759f257076a349138b91df61b85ee48caf75c7c4bafaf1cfc80e`.
Machine-readable acceptance: [acceptance.json](acceptance.json).

- Data: **285 tests, 2,668 assertions**, zero failures; TypeScript clean.
- Mac: **59 workflows**, zero failures, one iPhone-only skip.
- Strict iPhone: **59 workflows**, zero failures/findings; **61 largest-text screens**
  without spills, plus cold relaunch and contrast/target checks at phone dimensions.
  Wide-window tests rendered scaled on the phone do not prove desktop target sizes.
- Enhanced sync on both hosts: manual offline edit, A/B/C, explicit conflict choice,
  offline Recompare after saving praise, praise retained through adoption, unheard newer
  head preserved, lost publication reply, fresh-device audio, canonical cold link,
  history-only recording repair, local cloud fork and cast reconciliation.
- Long-form synthetic sync on both hosts: **650 clips, 501→503 retained states**,
  unchanged intended gain, no heap/turn refusals. The full driven workflow took **147.2 s
  on Mac / 143.9 s on iPhone**. These are functionality results, not responsiveness claims;
  all clips repeat bundled audio, so this is not the real multi-recording N9 gate.
- Native archive boundary on both hosts: **4,129,269-byte archive**, exact recovered
  publication after a lost reply, **one publication request**, and oversized local work
  refused before publication. Client/service archive limit is **4 MiB**; native response
  limit is 8 MiB. Oversized local edits remain saved.
- All four native Send/lost-reply variants pass.
- Separate-workspace signed Mac build passes with **76 matching studio files**, before
  and after the build. It uses the pinned shared SDK/dependencies, not a fresh machine.
- Actual ordinary and Coolify Linux images build and pass isolated startup, console,
  pairing/CSP, owner settings and authenticated sync smoke checks.

Strict iPhone used manifest `6616fe41…`. Its app, service, Swift, contract and test files
are identical to the release; the only subsequent changes are two native fixture scripts
(bookmark settlement and returning from paused Praise's Review screen). The final Mac,
iPhone sync/boundary, delivery and separate-workspace checks use the release manifest;
the Mac scale run uses identical scale/app/service sources from `6616fe41…`.
The existing theme platform-note is informational and is not a strict finding.

## Delivered behavior

Project history, original/imported audio, notes and delivery context can be shared,
retained and reopened offline. A competing publication retains both branches. The owner
listens to this device/cloud/merged audio and chooses conflicts before adopting locally;
sharing remains explicit. A never-compared newer head cannot be silently replaced.
Offline recompare recalculates ancestry from the currently integrated branches, so a
locally deleted adopted passage stays deleted. Restore points retain both histories;
sharing a restored earlier mix intentionally sends that earlier mix to other devices.

External scoped agents can read published/retained versions, upload verified audio and
propose retained edit branches while apps are closed. Publication and branch choice
remain owner-controlled. Comments preserve the audio actually heard, including notes
whose original revisions collide across devices. Show-cast reconciliation is explicit.

## Service and limits

Coolify deployment **`xyg92osvubtbkpvitr2sibhh`** finished at
**https://audio.j1philli.gg**. Read-only HTTPS smoke negotiates modern MCP and discovers
**36 tools**, with nonce browser sessions and unchanged jobs/billing afterward.

**Zero paid provider calls or credits were spent.** Fish remains disconnected; OpenAI/xAI
keys are absent and dollar caps are zero. The Fish ceiling remains 10,000 credits.
Physical-device, Bluetooth and live-model quality are unverified.

N9 remains authorized work: pronunciation research/reference comparison and show memory,
music discovery/beds/attribution, audio/transcript checks, capability-driven cloning,
actual retention and cache cleanup, and real multi-recording long-form responsiveness.
See [N9 plan](../../N9-PRODUCTION-PLAN.md). N9 preparation is isolated and is not in build 11.
