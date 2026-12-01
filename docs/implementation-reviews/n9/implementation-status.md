# N9 completed — build 12

All agreed N1–N9 implementation milestones are delivered in the [iPhone trial](https://appdrop.app/d/hc4mgcde3d).
The [development-signed Mac package](../../../.tools/releases/Audio-Studio-N9-macOS.zip)
is ready. The owner’s existing Mac app and repository index were preserved.

[Release gate](release-gate.md), [acceptance](acceptance.json) and
[release source](release-source.json) record exact scope, baselines and evidence.

337 data tests / 6,988 assertions and types pass. Full Mac and strict iPhone suites each
pass 61 workflows; strict iPhone has zero findings and 63 largest-text screens.
All four Send/recovery variants pass; targeted passage/music workflows pass on both
platforms. Separate-workspace rebuild and ordinary/Coolify/hosted smoke checks pass.

Astra completed all correction3 paths; its Solo graph finding is fixed. Full native
verification also exposed a crowded passage bar, corrected by moving generation/mix
controls into More. Final Claude rechecks were rate-limited and explicitly waived;
their retries were cancelled and no final Claude approval is claimed.

The cloud service at https://audio.j1philli.gg is deployed and healthy with 51 MCP tools.
No paid provider calls or credits were spent. Fish is disconnected; dollar keys/caps
are absent/zero. Live-model quality, real human verification and physical-device/
Bluetooth behavior remain unverified. Large-project UI settlement is about 3.3–3.4 s
at 1,950 clips. Further material trial limits are disclosed in the release gate.
