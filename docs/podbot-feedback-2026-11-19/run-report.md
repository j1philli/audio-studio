# Audio Studio first run, Nov 19, 2026 (America/Edmonton)
Server: audio-studio-trial v0.7.0, https://audio.j1philli.gg/mcp (streamable HTTP, Bearer AUDIO_STUDIO_AGENT_TOKEN). The client and raw outputs are in process/audio-studio-run/.

Scope: Josh asked at 12:04 PM MT to try Jace 2 in Audio Studio. A change of plan at ~12:06 PM MT limited this run to steps 1–2 (show and pronunciation load) plus read-only checks. **No prepare_episode, no generate_episode, no Fish spend.** The run waits for the reviewed Jace 2 script and the cap fix.

## Results
- **Show created:** "MTG Lore", id `a0310820-295b-41d8-9043-5890417ba740`, revision 1. It has one cast member: Narrator, provider fish, voice 6176f2a6031141c2a0764649b56ab644, language en, options {"model":"drama-3"}.
  - The only show there before was the "Signal & Sound" sample, which has empty voice IDs. Its 2-line sample draft episode is 24f54080-….
- **Pronunciations:** 172 of 172 saved, 0 failed. The show pronunciation revision is now 172.
  - 124 entries carry a respelling alternative, and all have chosen=null because only Josh can select one in the app.
  - 48 "pending" names were saved with no alternatives. Each has a meaning note explaining it is pending.
  - Beleren and Jolrael each have a second alternative, the official-audio reading (buh-LAIR-en and "unresolved…"), backed by Wizards recordings. Josh's by-ear call is the first alternative in each.
  - The 13 names in the Nov 13 official-audio report carry their transistor.fm and YouTube timestamp links as "recording" sources.
  - The stored payload is 122.6 KB, against a cap of 1 MiB and 500 entries.
- **Fish (read-only):** get_provider_capabilities works and returns the live Fish schemas. text_to_speech offers models s2.1-pro and drama-3, at 1 credit per UTF-8 byte. The sample episode shows remaining=10000.

## Weird or confusing (feedback for Josh)
1. **The 10,000-credit cap can't cover one episode.**
   - Fish charges 1 credit per UTF-8 byte. The stale Jace 2 .tts.txt alone is ~19 KB, so ~19k credits.
   - prepare_episode's "conservative reservation" is also about 3× the text. The 2-line, 162-byte sample reserved 508 credits.
   - So a ~19 KB script would reserve about 55–60k credits, and the cap needs to be well above that, or the reservation needs to be less conservative.
2. **Sources must be public HTTPS URLs.** file:// paths are rejected with "Use a public HTTPS source link."
   - Most of our evidence lives in internal files: the T3 mtglore.db, the pronunciation guide, engine.py and Josh's by-ear calls.
   - I cited https://mtglore.fm and spelled out in the title and excerpt that the records are internal and not public.
   - The studio needs a way to cite internal or owner evidence, such as a "speaker"/"internal" kind with no URL, or attached audio.
3. **Pending names can't really be stored.** An entry can have zero alternatives, which is how I saved the 48 pending names, but there is no "pending/needs research" status field.
4. **Idempotent replay didn't behave as described.** Re-sending the identical Ajani request with the same requestKey (but a different expectedRevision) returned "This research request already names different evidence." instead of replaying the original result.
   - Either the key's fingerprint includes expectedRevision, or something like `retrieved` is being compared.
   - After a lost reply we would need the original expectedRevision to recover, and the docs don't say that.
5. **One write per term, with a revision bump each time.** Loading 172 terms took 172 sequential calls (~2 min), and every call needs the latest revision. A bulk save tool would help.
6. **There's no way to pick the TTS model.**
   - save_show's cast has a free-form `options` object. It accepted {"model":"drama-3"} without validating it, and nothing documents whether generate_episode passes options through to Fish.
   - The default Fish model is s2.1-pro, so without a documented model field we can't be sure drama-3 is used, and our script tags assume drama-3 (`<slow>`, `<emphasis>` and free-text [directions]).
7. **No representation for ad breaks or music cues** in prepare_episode. It takes only "Speaker: line" text and one global `pause` (0–10 s).
   - There's no break/marker, chapter or music-bed concept.
   - Music only shows up as a separate Openverse CC0/BY import (find_music_sources and import_music_source), not our licensed library.
   - Mid-roll seams (~12:41, ~23:30) would have to be handled outside the studio, or as edit proposals afterward.
8. **No export or render-to-file tool** in the agent MCP. The final mix lives in sync versions and the published head, and only the owner can publish. It's unclear how a finished MP3 gets to Spreaker.
9. **Unclear whether show pronunciations are applied to the script automatically.** Nothing says that prepare_episode substitutes chosen respellings, so for now we still pre-apply respellings in the script text.
10. **There's no tool to read the remaining Fish cap** except via an episode's `remaining` field. The Fish get_credit_balance operation isn't mapped to an editor tool.
11. **Minor:** tool descriptions are UTF-8, but SSE responses carry no charset. Python's requests mis-decoded the curly quotes until I forced UTF-8.
12. **Not weird:** save_show worked with the agent token, so the scope allows creating shows.

## Next (when Josh/Dev say go)
- Wait for the reviewed Jace 2 script (writing pass + accuracy 0/0) and the cap fix. Do not use the v3.10 fallback.
- Josh picks pronunciations in the app.
- Then convert the script to "Narrator: …" lines and run prepare_episode, read the issues and the reservation, and generate only if the reservation fits within the cap.
