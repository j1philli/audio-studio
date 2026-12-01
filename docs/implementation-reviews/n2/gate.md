# N2 continuous listening gate

One episode transport now lives outside every route. It names the current episode,
remains available in Shows/drafts/takes/Connection, and reserves measured space beneath
native route content. Passage/take browsing and opening Export no longer pause the
episode. Locate keeps Listen/Arrange, focus and range; paused score returns restore
its reading anchor. All N1 current-source recovery/guard checks remain applicable.

## Checked before review

- Native `continuity.test.contract`: passes on Mac and iPhone. Play → passage → Review
  → Shows → current episode keeps playback running and the transport available.
- Actual UIKit simulator, iPhone 18 Pro / iOS 27.2, normal embedded app:
  - At passage “Maya · 0:00”, start playback, pan from (2,260) by (55,0) over 1200ms.
    The same passage remains open, position reaches 0:18, Play is labeled Pause.
  - Stop/restart, pan from (2,260) by (360,0) over 700ms. Native title returns to
    “The first listen”, position is 0:08, Play remains labeled Pause.
  - AX contains one Toolbar / global-transport and one Play/Pause control in both.
  - This proves settled cancelled/completed return behavior, not a frame-by-frame
    animation-jitter or physical-device latency claim. No audio edits or sends made.
- Native signal/playback executable `tools/test_audio.sh --playback`: passes,
  including advancing playback, exact held sample position, exact range end,
  gain/mute/solo without graph replacement, stale gain refusal and zero underruns
  in this short hardware run.
- Normalization cache now serializes first publication across live/export queues.
  Twelve simultaneous first-use Mix constructors pass and retain every source frame.
- Fresh native captures: `docs/ui-audit/evidence/navigation-n2-{iphone,mac}.png`.
- The full main native suites are being rerun after this central shell change.

Logs are in `.tools/navigation-n2-*`. No provider calls or credits.

## Remaining scope

N3 unifies passage controls/context/local arrangement. N4 replaces the existing
separate preview audio element with one explicit audition owner and exact parked
return; this gate checks continuous **episode** playback, not completed audition
semantics. N5 adds addressed review/history/receipts and task sheets. N6 finishes the
wide Mac composition, menus and broad accessibility/large-project release checks.
Provider/agent/cloud/pronunciation/music work remains on the execution roadmap.

The user explicitly said pre-GA backward compatibility does not matter. Do not make
historical migrations or legacy routes release gates. Current data integrity matters.

## Regression follow-up during review

The Mac main suite passed all 23 workflows. iPhone passed 22; the inline precise
range button was covered by the numeric keyboard. Added a native keyboard Done
accessory (`blur()`), and the common test now commits its field with Return before
pressing Set range. This is ordinary keyboard dismissal, not weaker assertions.
The dedicated cold-link test has moved under `studio/tools/` so default discovery
does not run it without its required --url. All default suites still include the
continuity test. The affected iPhone check is being rerun.
