# Audio Studio

A native macOS and iPhone audio editor built with Exact. Supplied scripts, recurring
show casts, generated performances, manual editing and agent review share one audio
workspace. There is no video timeline.

The current interface is recorded in the
[Claude UI pass resolution](docs/ui-audit/claude-2026-11-18/resolution.md). The service and
repository refactor done alongside it is recorded in the
[architecture resolution](docs/architecture-review/claude-2026-11-18/resolution.md). Both
records list their remaining gaps and validation.

[Download the current Mac development build](.tools/releases/Audio-Studio-Claude-pass-macOS.zip);
the same source is installed on the iPhone 16 Pro. The
[previous overhaul build](.tools/releases/Audio-Studio-UI-overhaul-macOS.zip) packages the earlier
[UI and navigation overhaul](docs/ui-audit/overhaul-2026-11-18/resolution.md). The earlier
[published iPhone trial · build 12](https://appdrop.app/d/hc4mgcde3d) and
[N9 Mac archive](.tools/releases/Audio-Studio-N9-macOS.zip) are older still.
See [N9 acceptance](docs/implementation-reviews/n9/release-gate.md) for those release
checks and trial limits. The [agreed roadmap](docs/EXECUTION-ROADMAP.md) is implemented.

## Editing and review

Shows contain episodes. Passages, takes, review notes and history states have native
navigation and stable addresses, and native Back preserves the listening place.

An episode has four sections, Edit, Produce, Review and Agents, which switch in place
rather than pushing new screens. On Mac, iPad and landscape iPhone the sections sit in
the toolbar. Every section shares the same header: Script ⇄ Timeline, Undo/Redo, Export,
and a ⋯ menu with Find in script, Insert audio, History, Cloud versions, Storage and
Settings. Script shows passages with measured waveforms, and the score has its own
search field. Timeline offers waveform lanes.

Tapping a line selects it and moves the playhead. The selected clip's strip offers
Play, Takes and **Edit**, which opens the clip editor. A long press or right click offers
the same actions. On iPhone, Edit pushes the clip screen. On Mac the inspector beside
the score changes in place. The clip has four tabs: Performance, Timing, Mix (with
fades and ducking) and Takes. ▲ ▼ step to the neighbouring clip. Timing has local zoom,
direct trim/move and millisecond fields on both platforms.

One audio engine owns playback. Each episode has one transport, the same in all four
sections: scrubber, −5 / Play / +5, **Mark** and Locate. Outside the episode, a
mini-player appears only while audio is playing or paused mid-episode. Settings, forms
and sheets have no player. A take, proposal, note or history audition explicitly claims
audio and parks the episode; Stop preview restores episode playback, paused, and keeps
the decision screen open. Contextual A/B keeps the same listening window and position,
and whole-version proposal A/B reaches distant moves and long passages.

Mark saves a Fix note at once, with the actual heard sources, gains, mute/solo state and
revision. Mark's menu saves Praise instead. A composer then docks above the transport
for an optional comment, and Fix ⇄ Praise can be changed there. Review lists the notes.
Send delivers the exact package to agents and returns to Review. A lost reply can be
checked without duplicating delivery, and edits made after sending remain unsent.
Time-machine history retains branches and supports Before/After listening, restore,
Undo and Redo.

Settings opens as a sheet over the episode: from ⋯ › Settings…, with ⌘, on any screen
(Mac, or iPad with a keyboard), or from Agents › Agent connections. Its pages push inside
the sheet, and Done returns to the untouched episode. From the Library, Settings is an
ordinary push.

Import WAV, MP3 or M4A into separate immutable recordings. Edit position, source range,
volume, mute, split, duplicate and overlaps. Export the reviewed mix locally as PCM WAV
or MP3. The bundled 22-second Maya/Eli recording and alternate performances use local
macOS system voices and are labeled as fixtures.

Playback, manual edits, cached auditions, notes, history, scripts and casts work offline.
Downloaded generated episodes reopen without replacing their local edits. Repair
re-downloads missing service recordings without another generation request. Cloud project/imported-audio sync retains both competing branches. Listen to this
device, cloud and merged versions, choose conflicts, then adopt locally and explicitly
share. A never-compared newer head is preserved. Recompare cached branches offline;
restore points retain both histories. The current cloud archive limit is 4 MiB.

## Providers and agents

Fish uses its subscription MCP connection and live tool schemas. OpenAI and Grok use
owner-supplied keys for supported speech/transcription operations; the in-app assistant
uses OpenAI to plan edits to existing audio. Show casts remember provider, voice,
personality and supported controls. Generation runs on the service while apps are closed.

The assistant returns reviewable gain/timing/removal proposals. Proposals pin an exact
source, revision and content identity, can be auditioned before acceptance, and create
one reversible history receipt. Complete refusals/no-change replies remain readable
answers. The assistant is an edit planner. Show pronunciation research and sourced music have
their own reviewable workflows.

Automatic approval is off by default. Its current verified rules allow only isolated,
bounded level reductions with unchanged words and recording ranges. These are
mathematical checks, not a model-authored confidence score. Owners can decline unused
authorizations; show-rule changes invalidate cached authorizations across episodes.
Creative/content/timing changes require review.

Provider keys stay on the service; supplied OpenAI/Grok keys are encrypted at rest.
Dollar limits default to zero. Fish has its own **credit limit**, set by the owner in
Settings › Providers & limits or the web console. It defaults to 10,000 credits. Choose **No limit**
to remove the global cap while keeping per-show limits, request budgets and usage history.
Save a number to restore the cap, including 0 to block new spending. Fish still bills for usage.
The limit is independent of the Fish account balance, which the app reads live from
Fish's `get_credit_balance` tool without spending credits. Lowering the limit never cancels
work already reserved; it only blocks new requests. `POST /v1/fish/disconnect` forgets the
Fish sign-in while keeping jobs and receipts readable.
**Fish credits.** Fish bills 1 credit per UTF-8 byte of the `text` it receives (inline tags
included; personality, directions and pronunciations travel in `instructions`, which are not
billed), double for another account's professional voice clone (PVC). Just before submitting
each line the worker asks Fish for a free `dry_run` quote of the exact arguments and reserves
exactly that quote. Without a quote (no `dry_run` in the live schema, or the quote fails), a line
reserves its UTF-8 text bytes ×1, ×2 for a voice an earlier quote showed to be a foreign PVC,
plus a fixed 16-credit safety margin per call (covers small text normalization; released at
settlement). `prepare_episode` reports the same estimate offline and never contacts Fish. A
finished line settles at Fish's reported charge, else its quote, else its reservation, and the
rest is released; a failure Fish reports is refunded (0); an uncertain submission (lost reply)
stays fully reserved until reviewed and is never resubmitted. A quote above the estimate that
no longer fits a limit holds the line unsubmitted until the owner raises the limit and the
episode is resumed. Rows from before reconciliation keep their old reservation as used.
The owner may also set a per-show Fish credit limit, applied in addition to the global one:
`GET`/`POST /v1/shows/{id}/fish-limit` with `{"cap": n}` (0–1,000,000,000) or `{"cap": null}`
to remove it. Both limits are owner-only. Agents read limits, usage and the Fish balance with
the read-scope MCP tool `get_fish_credits` (`showId` optional); `/v1/status` carries
`fish: {limit, used, reserved, charged, available}`. MCP responses declare `charset=utf-8`.
Dollar-provider requests reserve their conservative estimate. The owner can record a verified charge
from provider billing history to release unused reservation. Background work and receipts
are accessible even for unfinished episodes and remain readable after download offline.
An uncertain submission never resubmits automatically. Request again is an explicit new
attempt only for safely cancelled/rejected work or completed text requests.

External agents connect to **https://audio.j1philli.gg/mcp** using credentials created
in Settings › Agent connections › New connection…. Credentials made there can always read
and propose; generation is a separate switch. Access is All shows or Selected shows, optionally
narrowed to specific episodes. Access can't be edited after creation; revoke the
credential and create a new one. Provider keys, budgets, billing and approval rules
remain owner-controlled.
Modern streamable HTTP and older MCP clients are supported. Start with tool discovery:

- `list_shows`, `prepare_episode`, `generate_episode`, `list_episodes`, `get_episode`,
  `delete_episode` (generate scope; only episodes the same connection created);
- `get_provider_capabilities`, `search_fish_voices`;
- `list_episode_contexts`, `create_episode_context`, `get_episode_context`, `create_edit_proposal`;
- `list_provider_tasks`, `get_provider_task`, `request_provider_task_again`;
- `list_line_takes`, `get_take_response`, `request_line_retake` (also span retakes: `range` or `sentence`),
  `adopt_line_take`, `resume_episode`;
- `list_review_notes` (read scope), `link_review_note` and `address_review_note` (propose scope)
  for the owner’s notes. See [Review notes](#review-notes) below.
- `add_review_note` (propose scope; shown in the app's Review section under the connection's name);
- `list_sync_versions`, `get_sync_version`, `get_sync_review_note`, `propose_sync_edits` (gain up
  to +12 dB, timing, remove, automation swells/dips, and split, so a branch can cut a sentence inside a
  clip), `begin_sync_audio_upload` (`duration` = PCM frames ÷ sample rate, ±0.001 s).

Discover tools for the actual credential rather than assuming every scope exposes all
operations; the legacy direct-Fish tools (`generate_trial`, `trial_status`, `fish_*_schema`) are
owner-only. Identifiers are `episodeId`, `taskId`, `contextId` and `showId` (older names
still work for one release). Paginated lists return `nextCursor`; pass it back as `cursor` until it is
null. Read tools declare an `outputSchema`; failures are `isError` results with a stable
`code`. Persist request identities before sending; exact retries reopen their work.

When Fish refuses a line, the rest of the episode is held. A failed take carries
`providerError: {status?, code?, message}` in `list_line_takes` and on the line in
`get_episode` (sanitized, about 2 KB). `get_take_response {episodeId, takeId|jobId}` (read)
returns the whole retained provider response, redacted and bounded to about 32 KB. An agent with
the generate scope can request a retake, adopt it with `adopt_line_take` once it has succeeded
(only succeeded takes of episodes in its scope), and call `resume_episode`. Adoption is reversible
and recorded in `get_agent_activity` as `take_adopted` with who adopted it. `get_episode` lines
also carry `reserved`, `quoted`, `charged` and `takesCharged`, plus the episode's total `charged`.

Over HTTP, the same access is `resources: {shows, episodes?}` on
`POST /v1/agent-connections` (omitted means
every show). A limited credential lists only its shows and episodes, cannot create shows
(or episodes in a narrowed show), and any call naming another show's episode, context,
proposal, version or task fails with code `out_of_scope`. Cloud audio downloads follow
the same rule.

### Review notes

Call `list_review_notes` with just `episodeId` to read every owner note in script order.
The owner HTTP equivalent is `GET /v1/episodes/{id}/note-reviews`. Each note has a
`kind` (`fix` or `keep` for praise), a `state` (`open`, `addressed`, `fixed` or `reopened`)
and a `deleted` flag for withdrawals. An open keep note can contain a request such as
“Use this for socials.” Agent comments created with `add_review_note` are separate.

For pending fixes, pass `includePraise: false`, `includeDeleted: false` and
`states: ["open", "reopened"]`. You can also filter by `line` or `lineId`. Skip old
notes marked `readOnly` when linking or addressing work. `counts` totals live notes by
state across the episode, including praise unless explicitly excluded. Only unfixed,
live Fix taps that can be addressed together appear in `emptyClusters`.

## Run locally

On Apple Silicon with Xcode and Rust installed:

```sh
tools/bootstrap.sh
tools/native.sh mac --run
tools/native.sh ios --sim <simulator-udid> --run
```

The wrapper uses pinned Bun 1.4.5 and the SDK in ignored `vendor/exact`; SDK feedback is
disabled. `tools/make_fixture.py` and `tools/make_take_fixture.py` rebuild local audio.

For the service:

```sh
bun install --frozen-lockfile
bun run service
```

Pair the app with a code, not a secret. While no device is paired, the service prints a
one-time setup code (valid 24 h, replaced when it expires or on restart) in its JSON log on
stderr: `{"msg":"Pair your first device","setupCode":"XXXX-XXXX",...}`. Enter it in the app;
the app receives its own revocable device credential. A paired device (or the console's
**Pair a device** button) creates further 10-minute one-time codes, and lists or revokes
devices ([docs/pairing/API.md](docs/pairing/API.md)). Once any device is paired no setup code
exists; it returns only after every device is revoked and the service restarts. Wrong codes
are rate limited per client address; behind a reverse proxy set `TRUST_PROXY` to the number
of proxies that append `X-Forwarded-For` (default 0 ignores the header). The master token
(`STUDIO_TOKEN`, else `.runtime/pairing-token`) still works as a fallback for scripts and the
console at `http://127.0.0.1:4318`. Then connect Fish if desired.
Line checks (`check_episode_lines`, and `checkLines` on a show) use a free local speech
recognizer: the Docker image builds whisper.cpp with a pinned, SHA-256-checked English model and
sets `ASR_WHISPER_BIN` and `ASR_WHISPER_MODEL` (`ASR_THREADS` per line, default 2; `ASR_PARALLEL`
lines at once, default 2). Locally,
`AUDIO_STUDIO_ASR=1 tools/bootstrap.sh` fetches the same model; without a recognizer, checks
report `unavailable` ([docs/podbot-feedback-2026-11-19/round2/w12-qa.md](docs/podbot-feedback-2026-11-19/round2/w12-qa.md)).
Lines that say a show pronunciation term also get a glossary-prompted name pass, and
`list_name_occurrences` returns a short signed audition clip of every occurrence; stress and
sounds are still checked by ear ([round3/r3c-qa-names.md](docs/podbot-feedback-2026-11-19/round3/r3c-qa-names.md)).
Read live capabilities before requesting generation. Supplied scripts use
`Speaker: dialogue`; subsequent lines continue that speaker. Save an immutable cloud
draft, inspect its issues and reservations, then generate. Native apps can discover an
agent-started episode from the cloud library.

## Development

Prerequisites: Apple Silicon macOS, Xcode, Rust (`~/.cargo/bin`), FFmpeg/ffprobe and
Python 3. `tools/bootstrap.sh` installs pinned Bun 1.4.5 into ignored `.tools/bun`
(SHA-256 verified), fetches the pinned Exact SDK into ignored `vendor/exact`, installs
packages with the frozen lock and generates `studio/app.contract.d.ts`.

```sh
tools/bootstrap.sh          # once per clone
tools/check.sh              # contract build, biome, tsc, bun test service studio/tests; ~35 s
bun run service             # service on http://127.0.0.1:4318
tools/native.sh mac --run   # build and run the native Mac app
```

`studio/app.contract.d.ts` is generated, not committed; the service imports its types.
`tools/check.sh contract` (also run by `bun run test` and `bun run typecheck`) refreshes
it. `tools/check.sh` finds Bun via `$BUN`, `.tools/bun`, then `PATH`, and the Exact SDK
via `$EXACT` or `vendor/exact`. Docs are indexed in [docs/README.md](docs/README.md).

## Deployment

The service is **https://audio.j1philli.gg**, with Fish callback
`https://audio.j1philli.gg/oauth/callback`. Coolify and the named Cloudflare tunnel run
on the home server; `deploy/coolify.json` records resource identities. LAN diagnostics
use `http://192.168.1.88:43180`.

Keep `/data` on persistent storage and configure `STUDIO_TOKEN`, `PUBLIC_ORIGIN` and
`HOST=0.0.0.0`. Credentials, the encryption key, SQLite journals and audio must never be
committed. One active worker is fenced by a renewable lease; interrupted submissions
retain receipts for reconciliation. Transport sessions and media processing are bounded.

`python3 tools/deploy_coolify.py` uses the existing Coolify CLI context. Its helper builds
local modules with pinned Bun, retains a hash-verified source archive privately on the
persistent volume and installs a bounded bootstrap with the public frozen package lock.
It excludes credentials and native binaries. Startup verifies archive hash, bounds and
exact members before running as UID/GID 1000; ordinary Docker builds stay self-contained. FFmpeg and Python normalize service audio.

## Functionality checks

```sh
tools/check.sh
tools/native.sh test macos
tools/native.sh verify ios --strict --sim <simulator-udid>
tools/test_audio.sh
```

Permanent native provider fixtures in `tools/native_*_fixture.ts` use isolated stores,
bundled recordings and mocked transports. They require local port 4318 to be free and
never make real provider calls. Cumulative reviews and resolutions live in `docs/implementation-reviews`. Final N9
Claude rechecks were rate-limited and explicitly waived by the user; Astra completed
all correction3 paths and its finding was corrected.

The automated evidence does not establish live model quality, physical iPhone behavior,
Bluetooth latency, battery usage or production throughput. Fish is not connected and no
real provider credits have been spent. At roughly 1,950 clips, structural UI settlement
is about 3.3 seconds median on Mac and 3.4 seconds on iPhone; saved-file publication is faster.
N9 implements protected unused-take retention independently of the display filter,
local signal checks, imported-recording transcription, sourced pronunciation/reference
listening, internet music and credited exports, reversible fades/ducking, consent-gated
Fish voice operations and passage generation controls. These additions are included in this trial. Fish requests count their dry-run quote, then their actual charge, against the owner's Fish
credit limit, not the Fish billing balance. Same-day and active render caches may exceed their soft budget.

## License

MIT (see `LICENSE`). Exact, which `tools/bootstrap.sh` fetches into `vendor/exact`, is also MIT.
