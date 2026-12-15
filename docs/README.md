# Documentation index

Docs here are of two kinds. **Current** documents describe the system as it is and are
kept up to date. **Historical records** are point-in-time reviews, plans and evidence:
they are kept for provenance and are not updated, so their file paths, line numbers and
"open" findings may be stale. When the two disagree, trust the code, then the current
documents.

## Current

| Document | What it covers |
|---|---|
| [`../README.md`](../README.md) | Product overview, development setup, running locally, deployment |
| [Music swaps](music-swap/README.md) | Replace a clip on live, hide or restore a library track, and roll out schema 17 |
| [`../VALIDATION.md`](../VALIDATION.md) | What has been verified, how, and the known limits |
| [`ui-audit/claude-2026-11-18/resolution.md`](ui-audit/claude-2026-11-18/resolution.md) | **Current UI record.** It covers the app's navigation and placement, the resolved findings, the remaining gaps and validation. |
| [`architecture-review/claude-2026-11-18/resolution.md`](architecture-review/claude-2026-11-18/resolution.md) | **Current architecture record.** It covers the stages and findings implemented, what remains or is in progress, and the decisions still with the owner. |
| [`architecture-review/claude-2026-11-18/`](architecture-review/claude-2026-11-18/) | The architecture reviews and staged plans behind that record: [service, security and repo hygiene](architecture-review/claude-2026-11-18/service-and-repo.md); [studio client](architecture-review/claude-2026-11-18/studio.md) |
| [`ui-audit/claude-2026-11-18/`](ui-audit/claude-2026-11-18/) | The UI pass behind that record. Reviews: [navigation](ui-audit/claude-2026-11-18/navigation.md), [layout](ui-audit/claude-2026-11-18/layout.md), [final review](ui-audit/claude-2026-11-18/final-review.md). Implementation records: `impl-u1`…`impl-u5`, `impl-pa`…`impl-pc`, `impl-tok-scopes`. |

## Historical records

| Location | What it is |
|---|---|
| [Playback and scrubbing audit](history/scrubbing-2026-12-14.md) | Jumping playheads, retake startup, native seek handling and remaining device checks |
| [`EXECUTION-ROADMAP.md`](EXECUTION-ROADMAP.md) | The N1–N9 roadmap (implemented) |
| [`N8-SYNC-PLAN.md`](N8-SYNC-PLAN.md), [`N8-IMPLEMENTATION-NOTES.md`](N8-IMPLEMENTATION-NOTES.md), [`N9-PRODUCTION-PLAN.md`](N9-PRODUCTION-PLAN.md) | Milestone plans and notes |
| [`implementation-reviews/n1` … `n9`](implementation-reviews/) | Per-milestone reviewer reports, gates and resolutions; [`n9/release-gate.md`](implementation-reviews/n9/release-gate.md) is the last release gate |
| [`history/OPUS-REVIEW.md`](history/OPUS-REVIEW.md) | Opus project review, 2026-11-16 |
| [`ui-audit/overhaul-2026-11-18/resolution.md`](ui-audit/overhaul-2026-11-18/resolution.md) | **Superseded.** The UI and navigation overhaul record (2026-11-18), replaced for the UI by the Claude UI pass resolution above. It still describes the Mac development archive that the root README links. |
| [`ui-audit/README.md`](ui-audit/README.md), [`ui-audit/ios-navigation-2026-11-16/`](ui-audit/ios-navigation-2026-11-16/) and reviewer files in `ui-audit/` | Earlier UI audits and navigation studies |
| `ui-audit/evidence/`, screenshots and video in `ui-audit/overhaul-2026-11-18/` | Screenshot and recording evidence (about 17 MB; see the LFS note in `../.gitattributes`) |

New point-in-time reviews belong in a dated folder (as `architecture-review/` does) or
under `history/`. Do not link docs into ignored paths such as `.tools/`; such links break
for anyone else.

## Tooling and checks

- `tools/check.sh` is the single check entry point; see "Development" in the root
  README.
- `studio/tests/contract-refs.test.ts` guards route names, `expect state` roots and
  `expect tree missing` testIds in the Contract files.
