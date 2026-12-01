# Episode activation intent isolation

Implemented in the controller and data module; no view, provider, billing, deployment, SDK or native driver changes in this slice.

Every route activation, cloud episode open, saved session open and local-to-cloud fork now receives the invoking route URL, its native route entry identity and a monotonically increasing opening intent. Replies carry those same request fields, the target episode source, its canonical location and the source that was active when the request began. Completion handlers compare their own reply metadata against the current route and intent. They no longer use the shared latest `routeAttempt` or `routeBeforeSource` to decide whether an older reply should navigate.

The root `activationScope` resource observes route identity, URL and intent. Its source records only window-local in-memory request scope, keyed by the data module's Storage instance. An older queued request cannot claim a newer scope. Native Back changes the observed scope even when no new episode request follows it.

Before an opening starts, its current document identity is captured under the existing project writer lock. This ordering preserves an import already holding that lock. Cached activation, media repair completion, newly downloaded audio, published cloud edits and cloud-fork installation check the request scope and current document under the existing writer locks before replacing the active document. Completed immutable downloads can remain cached after cancellation. They do not authorize a late project swap. Existing current or archived target edits stay authoritative; reopening the same active source does not reinstall an older document.

Explicit request arguments were added to affected service tests. The previous delayed-download test now expects a superseded request to fail while retaining the newer active episode and its archived edits; it still reopens the retained episode and verifies the saved gain and history.

## Verification

- `tools/native.sh contract build app.contract --json --errors-only`: `[]`, source fingerprint `2c34dc216949971d3117d57ae0cea4dff90a0df4e9ee72d7a14c7af9f825a11e` at that check.
- Root TypeScript check: passed.
- Activation intent, navigation and activation/repair tests: 26 passed, 177 assertions.
- Native production/takes data tests, mocked mixed-provider production, recording-download and sync-source tests: 15 passed, 185 assertions. These use local fixtures and mocked transports, without actual providers.
- Added `studio/activation-intent.test.contract` to verify the reactive scope follows native Back from a passage to its episode and then Library. The parent owns execution of this native gate and all final native builds.

The five focused race tests cover delayed A followed by edited B, Back without a replacement open, stale queued route requests and result identity, preservation of same-document edits, and Back during cloud-copy preparation. The existing import serialization test remains green.

## Scope limits

The intent record is local to one data-module Storage instance. It coordinates this window's navigation; it is not a persisted cross-window navigation protocol. Existing project and review locks continue to serialize file mutations, and document identity checks reject newer local work at activation. Native resource invalidation is specified by the added Back journey; its actual device execution remains part of the parent's final gate.

Production edits for this slice are complete and frozen. Later parent changes may produce a newer source fingerprint than the compile noted above.
