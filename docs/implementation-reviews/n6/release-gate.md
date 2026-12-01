# N6 release acceptance

Status: **complete — AppDrop build 9 published**. This record supersedes earlier candidates' pending lists;
it does not treat old captures or incomplete native reports as final acceptance.

Current source manifest `.tools/n6-release-source.json`: SHA-256
`7737ef4831ac06cd8f630b972010bd2a39da822172140ee6c6d26470c0bed086`,
121 first-party files. The preceding `b626923d…` manifest differs only in the nested
numeric-keyboard test: it now waits for dismissal to settle before tapping Apply.
Shipping app, service and native modules are byte-identical between those two manifests.
Logs and result artifacts retain their actual fingerprints; none is relabelled.

## Recovery-review resolutions

Fable, Astra and Opus independently reviewed the whole cumulative recovery candidate.
Their final messages and `*-recovery.md` reports were read. Small final findings were
fixed directly, as required by the orchestration instructions; no additional review
cycle was opened just for them. All three cumulative reviews recur at N7's gate.

| Finding | Resolution and evidence |
| --- | --- |
| History-only missing audio has no Repair path | Episode menu, Actions and listening errors expose Repair. Native note/history fixtures restore a removed passage's recording while current episode audio is healthy. |
| Mid-session media loss leaves unavailable status stale | Save/preparation errors refresh availability. A live fixture removes cached audio, attempts an edit, repairs it and confirms unchanged gain/history/notes. |
| Missing archive permanently blocks cloud open | Only ENOENT unregisters the stale path, allowing cloud download; corruption is surfaced. Data tests cover open, activation and repair, with a friendly unavailable-backup message. |
| Wide addressed deletion retains a removed route focus | Wide focus follows selected; successful deletion returns to the episode without pushing another screen. Native cold-link deletion and final-passage fallback pass. |
| Modal sheet unmounts the wide workspace | Mount the last workspace route rather than the top route. Native Outline check sees its query and the score behind it; current open-sheet captures remain required. |
| Space hijacks focused controls; text undo untested | Global plain Space yields to focused controls. Mac checks actual Space on Undo/Redo buttons, text Space, native text Undo/Redo, and unchanged audio gain. |
| Repair abort/error feedback and credentials | Required current recordings are repaired first; failures name the recording and distinguish history. Successfully repaired files remain. Typed pairing credentials persist on candidate repair. |
| Package notice is wrong at exactly 1,000 | Notice states each package's capacity without claiming more changes exist. |

## Completed on this app source

- Data: 146 tests /1,524 assertions, no failures; TypeScript clean. Contract reports
  only the existing platform-color note. No SDK/vendor changes or feedback.
- Mac navigation/keyboard: four workflows pass on `b626923d…`; iPhone navigation:
  three pass, one Mac-only skip on the app-identical preceding candidate.
- Recovery: normal and history-only fixtures on both hosts, Mac in wide layout.
  Normal fixtures make three local recording GETs; history-only makes one. All state
  assertions and hatch checks pass, and project/review bytes remain unchanged.
- Numeric keyboard: real expanded number pad captured and inspected. The final
  nested Done/Apply test passes after waiting for dismissal; the earlier test failure
  remains recorded. A separate capture drive had an intentionally invalid end time,
  so Apply correctly stayed disabled; it is visual evidence, not a successful save.
- Sequential structural stress: small Mac control and large Mac pass. Each makes
  20 actual removals; wide stack depth stays three, history and undo/redo remain valid.
  Their artifacts retain `b626923d…`, the app-identical pre-test-only fingerprint.
- Final-manifest iPhone structural run: 20 removals, 471 states, 1,930 clips;
  final stack depth three, valid undo/redo and zero recorded failures. Full settlement
  median 4.28 s, maximum 4.72 s. The Mac large run measured 4.47 s median/5.12 s maximum;
  the 100-clip control measured 0.67 s median. These are host-observed end-to-end times.
- Final-manifest separate-workspace signed development Mac build passes. All 51
  copied studio files match before and after. It uses cached SDK/registry components,
  so it is not a claim of a fresh-machine bootstrap.
- Full final-manifest native suites: Mac 55 passed/one iPhone-only skip; iPhone
  55 passed/one Mac-only skip. Both entire logs and diagnostics were read.
- Sustained typing/editing: both hosts complete 84 real edits, retain 585 states,
  preserve final text/gain/take/position and pass undo/redo. Synthetic repeated source.
- Current wide Mac Arrange, candidate audition, addressed note, history and both
  sheets captured and inspected. Export's first image has a right-side capture defect;
  the inspected `export-sheet-visible-macos` recapture at 1100×780 fits completely.
  No blank sheet background was observed.
- Strict iPhone verification is clean in 993.4 seconds: 55 passed, zero failed,
  zero findings; all 57 largest-text screens fit and persisted work restores on
  relaunch. The entire report was read. The simulator reports minimized keyboard
  preference; expanded-keyboard visual evidence is the separate current native capture.
  Scaled wide test windows are not physical-phone contrast/target-size measurements.
- Four fresh-server delivery fixtures pass: Send and lost-reply recovery on each
  host, one workflow per fixture. All four reports and diagnostics were read.
- Current iPhone Arrange, active candidate, addressed note and history captures
  were inspected. They show native navigation and one shared transport.

The overall automation coordinator exits 1 because its already-loaded capture script
used the obsolete `export-panel` target. This is not a passed coordinator run. All
functional/strict/delivery steps had completed successfully; independent corrected
capture drivers completed Mac and iPhone, and the fully visible Export recapture was
inspected. `release-evidence.json` retains the original step statuses and this caveat.

## Publication and follow-through

[AppDrop build 9](https://appdrop.app/d/hc4mgcde3d), Audio Studio 0.1.0, 9.5 MB,
was rebuilt and published from the final manifest. The source fingerprint still matches
after publication. N7 providers/agents is now in progress; N8 and N9 remain planned.

The roughly four-second settlement at about 1,950 clips is disclosed N9 payload work,
not a claim of fast structural editing. Fixtures repeat bundled system-voice audio;
they do not prove live Fish/OpenAI/xAI quality, physical iPhone or acoustic latency.
Fish remains disconnected and zero provider credits have been spent.
