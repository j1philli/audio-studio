# N8 cloud and offline implementation

N8 follows the corrected N7 release. It must sync actual editable projects and audio,
retain both sides of conflicts, and let remote agents work while the apps are closed.
It must not turn an old download into the active project over newer local edits.

## Data and publication

The service stores immutable episode versions with a compare-and-swap published head.
Each version carries the complete validated editing archive, review notes/directions,
its exact parent, device/request identity and an audio manifest. An idempotent replay
returns the original version, even after another head arrives. A stale publisher keeps
its branch and gets a conflict; it never overwrites the newer head. An explicit choice
or resolved merge is guarded against a third arrival. Published versions remain
addressable for history and recovery.

Audio uses verified content identities and bounded transfers. Existing server recordings
can be referenced without another provider call. Imported/local recordings upload in
bounded pieces, outside the JavaScript heap where supported; incomplete uploads remain
unpublished. The service validates final byte count, digest and audio metadata before a
version can reference it. Downloaded files stage and validate before replacing a local
recording. All recordings needed by either retained branch remain reachable.

A device persists its last shared base and outgoing snapshot before networking. Lost
responses retry the same publication, never make a new branch accidentally. Playback,
manual editing, notes, undo and local history remain offline.

### Automatic sync between the person's own devices

The person asked for this explicitly ("start a review on my phone, continue at my Mac"):
while a cloud episode is open, edits move between devices with no Share/Compare/Adopt step
unless both devices changed it (`studio/sync-auto.ts`, scheduled by
`members-autosync.contract`: on open, 3 s after the timeline's revision stops changing,
and every 30 s). Each cycle settles a pending publication first (same request key), then
refreshes. Decisions use a document-only print (`documentPrint`: the current timeline
without notes, history, revision or show); `sharedDocument` in the sync state records it
whenever the local document is known to equal `base`.

- Local print differs from `sharedDocument` and the head is still `base` (or there is no
  head): the edit is published, exactly as Share does.
- Local print equals `sharedDocument` and the head moved: a fast-forward. Its audio is
  downloaded before any lock is taken; then, under the sync and project locks, the device
  rechecks it is still unedited and the head unchanged, imports the branch's history,
  commits the cloud timeline, keeps a restore point (the newest ten are kept) and sets
  `base` to the head and `sharedDocument` to the new print. It never publishes in turn, so
  nothing loops. It waits while the episode plays and never pauses playback.
- The local review is kept as it is through a fast-forward: notes sync on their own
  channel (`deliverNotes`) and are never replaced by a branch's notes.
- Both changed: nothing automatic. Cloud versions says so and the compare/choose flow
  above applies; once a merge is adopted it publishes automatically.

## Native conflict workspace

A native Sync route belongs to the episode. It shows the local state, last shared base,
cloud state, pending transfers and the last successful publication. Conflicts are audio
work: compare Local/Cloud over a common window, visit each changed passage, then choose
local, cloud or a resolved merge. Independent volume/text/timing changes can be proposed
as a three-way merge; conflicting performance/timing is kept together as one decision.
The UI must show what remains unresolved before allowing publication. Both original
branches remain available after the choice.

Choosing a version adds a reversible local history state and preserves downloaded branch
archives. Review comments with competing edits require an explicit choice or Keep both;
they must not be resolved by timestamps. Exact Send packages and receipts keep their
original identities and heard context. Applying a downloaded branch rechecks the local
source, editing identity and review state under the project lock after all network work.
The local project/review update needs a recoverable write protocol so interruption cannot
leave a mixed pair.

External MCP exposes branch discovery, publication proposals and conflict context under
explicit scopes. An agent may retain a proposed branch; owner publication and approval
rules must not be bypassed by directly replacing the head. New generated recordings can
be shared from the server while no app is running. Account credentials stay outside
version documents and audio manifests.

## Functionality gates

1. Immutable versions, optimistic concurrency, lost replies and restart recovery with
   two independent devices and a third-arrival race.
2. Actual bounded audio upload/download, partial/corrupt data rejection and zero provider
   resubmission during repair.
3. Native offline local edits followed by sync; independent changes merge, conflicting
   takes/timing/comments retain both sides; Local/Cloud A/B uses one audio owner.
4. Native interrupted adoption, wrong episode, late download and changed-local guards;
   both Mac and iPhone exercise the same capability.
5. Full data/type checks, affected native suites and strict iPhone verification. All three
   cumulative reviewers inspect the whole project, then implemented-scope findings are
   resolved before deployment and a new trial.

During N8 synchronization, derive the visible eligible-grant state from the newest
shared show-policy cache. Final automatic application already blocks a stale grant,
but a sibling episode's old banner can otherwise remain until its next inbox refresh.
