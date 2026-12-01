# Parent review notes — native iOS navigation

Evidence notes for the combined review. Fable, Astra and Opus are complete; the
parent decision is recorded in [README.md](README.md). The native bars/menu/Export slice is now
implemented in build 8; subsequent route/audio gates remain open.

## Evidence and checks

Fresh UIKit captures: `studio/.exact/nav-review-home.png`,
`nav-review-outbox.png`, `nav-review-library.png`, `nav-review-export.png`.
They include native bars. Mac native drives paint authored headers by default;
that does not establish what a real Mac window toolbar shows. A fresh current
`--chrome platform` capture at studio/.exact/workbench-release-mac.png confirms
native Mac Back/Forward, the episode title, Library and gear. The source's current
header styling did not prevent that native projection in this capture. Strip
unnecessary styling for clean semantics, but do not claim that doing so creates a
native bar that was absent. The substantive issues are hierarchy, density and bar
contents. The older live Mac inspection also showed native Back/Forward.

Current workbench correction pass: all 20 Mac interaction tests pass
(`.tools/workbench-mac-tests-2.log`); iPhone verification pass 2 is clean: 20/20 interactions, no normal layout findings
and no overflow across 22 screens at the largest text size.
This is unrelated to approval of the new navigation architecture.

## Opus recommendation and parent objections

Opus proposes a native Show → Episode hierarchy, then addressable editing spans
under an episode, with native Back and a single persistent transport. This is a
strong candidate, not consensus.

- Preserve one-tap Fix/Praise while listening to the full episode. Prior user
  requirements already establish this; no new product question is needed.
- Inspecting a span must not silently seek, pause or bound whole-episode playback.
  Bounded playback belongs to an explicit Audition action with a visible end.
- A header segmented title can replace the visible episode title. Prototype its
  orientation tradeoff before assuming title, subtitle and modes all fit together.
- Verify transport stability during cancelled interactive Back, native toolbar
  projection, and timeline edge drags. Documentation is not runtime proof.
- Start with internal agent/device links carrying document and audio-revision
  identity. Multi-user public sharing is not an established current requirement.

## Primary guidance checked by the parent

Apple's current navigation-bars URL redirects to Toolbars. The fetched guidance
supports native Back/Close, useful location titles, deliberate command grouping,
minimal custom bar backgrounds, and careful use of limited iPhone toolbar space.
A tab bar serves top-level app sections and preserves each section's navigation
state; it is not a substitute for editing actions. These are platform constraints,
not a prescription for our episode workflow.

Sources fetched 2026-11-16:
- https://developer.apple.com/design/human-interface-guidelines/toolbars
- https://developer.apple.com/design/human-interface-guidelines/tab-bars

Exact feasibility: `vendor/exact/docs/contract-for-agents.md` around 2207–2343
(native headers) and 3365–3405 (root siblings, native tab accessories and Mac
projection). A native accessory above a tab bar needs the documented tabs hatch;
there is no direct Contract bottomAccessory word.

## Combined decision

Use the Show → Episode → Passage hierarchy with a stable inline episode title,
Listen/Arrange in a document strip, one continuous transport and explicit audition
return paused. Keep Fable's segmented-title alternative in the clickable study.
Adopt Opus's source-qualified span model without silently bounding playback on
inspection. Retain the mini transport during library browsing. Preserve build 7's
paused range-else-playhead marker rule; the audits' paused-focus suggestion is a
separate behavior change.

Fable's claim that every push pauses is too broad: Review and performance detail
already preserve playback; Takes, Library and Export explicitly pause. Its cited
round-1 overlap log is superseded by the clean round-2 native workbench verification.
The study checks local interaction semantics only; actual native Back cancellation,
transport layout, split projection and edge-drag behavior remain gated.
