# N9 production quality — implementation sequence

Completed final milestone, published as AppDrop build 12. See the
[release gate](implementation-reviews/n9/release-gate.md) for exact evidence,
component baselines, the user-waived final Claude rechecks and remaining trial limits.
The implementation sequence below is retained as the agreed scope.

## Workflow and navigation

Keep Show → Episode → Passage. Add an episode Quality screen containing actual checks,
with each finding opening its exact audio moment. Pronunciation lives with the show and
is reachable from a passage; music discovery opens from the episode and a selected bed
uses the same timeline/inspector as other audio. Avoid a separate generic dashboard.
Keep the native title, Back hierarchy, single transport and Mac score/detail workspace.

1. **Measured audio and transcript checks.** Stream PCM outside the JavaScript heap.
   Report duration, sample peak, clipping and detected silence with explicit thresholds
   and windows. Do not call sample peak a true-peak or LUFS measurement. Extend the
   existing durable transcription path to verified uploaded/imported recordings, not
   just generation jobs. Compare the retained transcript against its exact script and
   recording hash, showing missing/changed words and real provider timing when returned.
   A passed lexical check is not a claim that emotion or pronunciation sounds correct.
   Keep local measurements available offline; paid STT uses existing caps/journals.
2. **Pronunciation research and show memory.** Store term, language/locale, intended
   meaning, sourced alternatives, reference audio, chosen rendering and confidence
   basis. Compare reference and generated take at the passage. External agents can
   submit evidence; in-app research uses a bounded cited search request when configured.
   Preserve URLs and quoted evidence separately from generation directions. Apply a
   chosen rule only using an actually supported provider field; unsupported IPA remains
   reference material rather than being sent as an invented parameter.
3. **Internet music discovery and beds.** Search real indexed audio, retain source page,
   author, license URL/version, attribution and retrieval date. Preview before import.
   A downloaded recording gets normal verified audio identity and history. Provide bed
   position, source trim, level and fades; ducking must have a deterministic visible
   envelope, not a promise in a text prompt. Export an attribution sidecar with the mix.
   Search is broad internet discovery, with Openverse as a first connector, not generated
   music. Agent-supplied candidates retain their independent provenance.
4. **Voice creation and passage controls.** Present supported controls at the selected
   passage, showing which are performance generation versus reversible mix edits. Fish
   cloning follows live MCP schemas and its speaker verification when required. Store
   the owner's consent/reference identity and returned verification state. Never emulate
   speaker verification or replay an uncertain clone request. OpenAI/xAI controls remain
   provider-specific; the cast saves the resulting voice and personality across episodes.
5. **Real retention and long-form responsiveness.** Default Last 3 counts unreferenced
   generated alternatives per passage; configurable All keeps them. Build reachability
   from current/undo/redo/retained branches, heard notes/receipts, pending tasks/transfers
   and original recordings before deleting local cache bytes. Bound regenerable renders,
   normalized copies, exports and completed transfer parts independently. Show reclaimed
   bytes and preserved reasons. Reduce repeated workspace/arrangement waveform payloads,
   avoid full-clip scans at 10 Hz, and cache media validation only with a safe invalidation
   strategy. Stream progress for long downloads, checks and exports.

## Verified provider/API basis (2026-11-18)

- [Openverse API](https://api.openverse.org/v1/) supports anonymous audio search and
  returns creator, source/landing page, license and attribution metadata. Respect rate
  limits, bounded pagination and errors. Indexed metadata is evidence to display, not
  a warranty that every supplied file has been licensed correctly.
- [MediaWiki Imageinfo](https://www.mediawiki.org/wiki/API:Imageinfo) exposes file and
  extended metadata; its extended values are HTML and must be treated as untrusted
  content. Use as a secondary source for pronunciation references and media evidence.
- [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search)
  returns URL citation annotations and can include consulted sources. Display clickable
  citations. A research task must reserve a bounded cost before submission, retain the
  result and handle refusals/no evidence as terminal results rather than stuck work.
- [Fish MCP tools](https://docs.fish.audio/overview/mcp/tools) documents
  `create_voice_clone`, `verify_voice_clone`, upload tools, synthesis and transcription.
  Discover actual schemas on connection. Verification-required is an actionable state
  requiring the actual speaker's recording, never an agent-generated substitute.
- [Fish pronunciation dictionaries](https://docs.fish.audio/developer-guide/core-features/fine-grained-control/pronunciation-dictionaries)
  supports published version identities and inline rules. Rules and phoneme notation
  depend on model/language. Preserve immutable version references and check the live
  exposed input schema before using them through MCP.

No credentials, provider account or subscription credits were used for this research.

## Functionality gates

Check each feature with focused data/native workflows before assembling final acceptance.
Use actual retained files and playback, not merely state assertions. Keep temporary test
stores isolated and preserve the owner's running Mac editor.

- Fixed PCM fixtures with known clipping/silence and transcript insertions/omissions;
  stale results cannot certify an edited recording or script.
- Two conflicting pronunciations with cited sources, explicit selection, offline reopen
  and provider-specific request construction; no unsupported parameter is invented.
- Real public music search smoke plus deterministic mocked pagination/errors; source
  and attribution survive verified import, trim, fades, history, sync and WAV/MP3 export.
- Mocked clone verification and lost replies with no duplicated request; live cloning
  remains unverified until connected and the speaker supplies required verification.
- Retention tests prove every referenced original/history/note/pending/branch survives,
  while the fourth unreferenced alternative and regenerable artifacts are reclaimed.
- A 30–60 minute multi-recording native episode on both platforms with actual edits,
  scroll/playback, source/destination auditions, offline changes and recovery. Measure
  command-to-visible-settlement and payload sizes separately from file-save time.

Final acceptance: external MCP agent starts supplied Maya/Eli script → background work
with apps closed → iPhone listening Fix/Praise and Send → agent proposal → Mac A/B and
acceptance → offline conflict choice → pronunciation and a sourced music bed → reviewed
WAV/MP3 plus attribution. Run full native suites/strict phone checks and independent
Fable/Astra/Opus cumulative reviews, resolve findings, deploy/smoke and publish build 12.

Live model quality, physical iPhone performance, Bluetooth latency and real provider
billing cannot be claimed from mocks. Fish's existing 10,000-credit authorization remains
the ceiling; USD-provider tasks require configured keys and actual caps. Implement and
verify independent functionality without waiting for unavailable live access.
