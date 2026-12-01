# Audio Studio visual acceptance

18 November 2026. **The seven supplied portrait iPhone frames pass visual review.** The selected clip is identifiable with playback parked elsewhere. I found no release-blocking defect in the captured screens. Accessibility, landscape and wide Mac acceptance remain open.

## What the frames establish

- Library gives “Continue editing” and Shows distinct destinations. Within Signal & Sound, the recording and same-titled local draft sit under separate headings with distinct icons and status text. The Show capture predates the resource-label contrast correction. Current source applies the system label color there. [Library](library-ios.png) · [Show](show-ios.png) · [Show resources](../../../studio/app.contract#L3337)
- Maya’s third clip displays 0:11.756–0:17.166, her words and a mint waveform. Eli’s second clip displays 0:05.436–0:11.256, his words and a blue waveform while the episode scrubber reads 0:00. In both frames the clip tools and “Play this passage” are visible, and the main playback controls sit above the bottom edge. The short sample passage appears twice, in the fixed identity header and the Performance panel. [Clip 3](clip3-ios.png) · [Clip 2 at zero](clip2-at-zero-ios.png)
- Produce identifies Eli, offers “Open this clip,” and leads into generation, scripts, voices, music and recordings. Review highlights its own section, names the episode and explains the empty outbox. Idle Settings has readable action labels, Back, background work and device storage. The fresh Produce and Settings captures demonstrate the contrast correction on these surfaces. [Produce](produce-ios.png) · [Review](review-ios.png) · [Settings](settings-ios.png)

## Earlier findings checked in the frozen source

Episode section switches replace the peer entry. First visits to shared Settings and voice destinations push onto the invoking stack. Clip identity prefers the route clip, and the waveform checks that clip’s ID. The player belongs to the native route, beneath its flexible content. [Navigation](../../../studio/app.contract#L2387) · [Clip identity](../../../studio/app.contract#L994) · [Waveform](../../../studio/app.contract#L1915) · [Footer](../../../studio/app.contract#L4003)

Produce resolves the canonical audio row by source and show before opening a bound draft. Generate retains its progress panel. Background work excludes draft copies and offers an editor action when the addressed recording becomes ready. Late activation checks the request’s intent, native entry and URL before following it. These are source checks. The supplied images do not exercise the asynchronous transitions. [Draft binding](../../../studio/app.contract#L2950) · [Generate](../../../studio/app.contract#L3025) · [Work lookup](../../../studio/app.contract#L1048) · [Ready result](../../../studio/app.contract#L5120) · [Activation](activation-intent.md)

## Follow-up and evidence limits

- **Empty cloud-only show.** The toolbar disables New episode when there is no local show, but the empty-state button still calls the same creation action and returns “Show not found.” Apply the local-owner guard to both entries and give this empty state instructions that work without an existing episode. [Empty state](../../../studio/app.contract#L3343) · [Creation](../../../studio/app.ts#L664) · [Owner check](../../../studio/production.ts#L78)
- **Wide Mac resize.** Explicit Edit clip on a wide window still navigates to the episode root. Narrowing that window changes the presentation to the episode workspace, so the compact clip detail needs reopening. Capture this transition on the current build. [Edit action](../../../studio/app.contract#L2551) · [Inspector condition](../../../studio/app.contract#L3588)
- The evidence covers settled portrait geometry at the captured text size. VoiceOver traversal, largest accessibility text, landscape, keyboard/sheet transitions, interrupted Back, and current wide Mac geometry still need native evidence. The Mac and strict iPhone suite results were pending when this review closed.
