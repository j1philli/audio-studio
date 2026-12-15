# Playback and scrubbing audit, 14 December 2026

The largest sources of jumps were competing updates to the playhead and
restarting playback at the end of a short take. Preview startup also repeated
work between planning, waveform loading and playback.

## Findings and changes

| Path | What could go wrong | Change |
| --- | --- | --- |
| Episode, retake, history and proposal sliders | A status query could return the old position tagged with the new seek. Some sliders sent a native seek on every move. | Display the drag position immediately. Hold playing audio after 120 ms and seek on release. Allow one control in flight and send the latest outstanding target. Poll after the matching control finishes. |
| Arrange ruler and keys | Pointer moves queued seeks and storage writes. A disappearing ruler could strand a drag. | Clamp to the visible window and episode, pause once and commit one seek on release. Clear drag state on a view change. Debounce saved positions, including seeks within the same five seconds. |
| Phone controls | Forward overlapped Mark by 5–6 points, and the Mark menu was only 24 points wide. | Reserve space for three 44-point controls and let the speaker label shorten first. |
| A/B comparison | Parking could read the old position just after a release. A completed take could put the next choice at its end. | Keep the latest requested position, align offsets to the line or its trailing context, and start at zero if the new position would be at the end. Restore the parked episode paused. |
| Take loading | Repeated library lookups, file opens and panel refreshes delayed the switch. | Validate against the resolved project and take. Reuse the plan for its document, owner and exact spec. Recheck local availability before playback. Keep the same passage visible during refresh. Reuse recording lengths and common open files. |
| Native playback | Stopping and restarting the audio device for each seek added latency. A forward skip on a short take could turn into Play from zero. | Replace queued samples at a render boundary, enforce the range end in the audio callback and require a fresh Play to restart. |
| System controls and handoff | A late acknowledgement could replay a prior headset skip. Another device's saved place could overwrite a newer local seek. | Acknowledge already applied commands without seeking again. Ignore incoming places during a drag or preview and discard replies superseded by a local action. |

## Verification and limits

- [App scenarios](../../studio/scrubbing.test.contract) exercise consecutive seeks, switching takes after a release, returning to the parked position and dragging a zoomed ruler.
- [Preparation tests](../../studio/tests/audition-owner.test.ts) count cache reads and check stale or missing audio. [Native tests](../../tools/audio-test/main.swift) check the actual samples, range boundaries, device starts, replay and rapid media commands.
- In a 60-clip Mac benchmark during playback, the median native seek fell from about 55 ms to 0.6 ms. Reconfiguring a mix with the same owner took 7–11 ms at the median, down from about 55 ms. These are local observations on warm files. A real retake switch also parks the episode, resolves the take and changes player ownership. The benchmark excludes those steps, the UI, hardware output latency and network time.
- The native suite prints a separate timing sample on a small synthetic mix. Run `EXACT_AGENT=1 sh tools/test_audio.sh --playback` to exercise the output device silently. The app scenarios use the bundled demo episode.
- A same-owner rebuild has roughly 140 ms of audio queued to cover preparation. A slower rebuild can still underrun, and a switch can repeat up to one render callback. Extremely fast direct native seeks can briefly exhaust the ring. The app commits one seek per drag to avoid that burst.
- An uncached recording still needs a download and potentially a sample-rate conversion. The first open of a new clip can still contend with the audio producer. On a physical phone, compare cold and warm takes, watch the underrun count across many clip boundaries and check the audible position over Bluetooth. Raising the playback buffer would also delay live volume changes.
