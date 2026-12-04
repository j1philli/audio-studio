# MTG Lore Fish pronunciation dictionary

Created Thursday, December 3, 2026, 1:41 PM America/Edmonton (from Fish timestamps 2026-12-03T19:41:53Z create, 19:41:55Z publish).

Josh approved building this dictionary and having Dev add support in Audio Studio. This file is the handoff: IDs, rules, sources, and limits. No episode was changed, and no Fish TTS credits were spent.

## IDs to send on every Fish request

- Dictionary name: **MTG Lore**
- Dictionary id: `5fc5fd398b0943cba3a0b9f7244dd666`
- Published version id (v1): `3edd6300ea474c89a765b7257e88b392`
- Rule count: 23 phoneme rules, no alias rules
- Preview voice / model on the Fish side: unset (this version was not previewed)

Attach it on TTS like this, with the real version id, not `latest` or `V1`:

```json
"pronunciation_dictionary": [
  {
    "id": "5fc5fd398b0943cba3a0b9f7244dd666",
    "version": "3edd6300ea474c89a765b7257e88b392"
  }
]
```

If a dictionary or version id cannot be resolved, Fish skips it and still returns audio. A successful file does not prove the dictionary was applied.

## Voice this should be previewed with later

The show narrator (Audio Studio show `a0310820-295b-41d8-9043-5890417ba740`, MTG Lore):

- Cast name: Narrator
- Fish voice id / `reference_id`: `6176f2a6031141c2a0764649b56ab644`
- Model: `drama-3`
- Language: `en`

## Preview

**Not previewed.** Fish's documented dictionary API has create, update, version, list, and get. Rule preview lives in the Fish web app and is a TTS playback. There is no documented free preview endpoint. Playing a rule on drama-3, or calling `POST /v1/tts` with these rules, would spend credits. Per the "spend nothing" constraint, preview was skipped.

Josh (or Dev, after wiring) can preview in the Fish web app at the pronunciation dictionary page, with drama-3 and voice `6176f2a6031141c2a0764649b56ab644`, then listen before using this version in an episode. Previewing a rule does not publish a new version. If IPA sounds off, a later version can switch those values to CMU Arpabet (equivalents are in the table below). Drama-3 accepts both; other models accept CMU only.

Docs:

- https://docs.fish.audio/developer-guide/core-features/fine-grained-control/pronunciation-dictionaries
- https://docs.fish.audio/developer-guide/core-features/fine-grained-control/english
- https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech

## How Audio Studio should use it

Scripts stay in canonical spellings. At generate / retake / quote time, send the dictionary id and this version id on every Fish call.

For names this dictionary covers, **skip the text respell swap** so Fish still sees `Teferi`, not `Tehfairee`. If the swap is still on while Dev is wiring this, v1 also includes the current show typography as extra keys (Tehfairee, zhalFEER, and so on) pointing at the same phonemes, so the rules still match.

Possessives such as `Teferi's` are covered by substring match on the base key (`Teferi` is replaced, `'s` is left). Keys are literal substrings, not whole words, which is why `Zhalfirin` and `Zhalfirins` have their own longer keys (T1 has "Zhalfirins"; T2/T3 have "Zhalfirin"). At the same start position, the longest key wins.

Do not add alias rules. Changing rules means publishing a new version with the complete list and then pointing Audio Studio at the new version id. Requests pinned to this version keep these 23 rules.

## Rule table (published v1)

Values stored in Fish are IPA (drama-3). CMU Arpabet is recorded here only as a fallback if a later preview prefers it or a non-drama-3 model is used.

| Key | IPA value (published) | CMU fallback (not published) | Intended reading | Source / notes | Status |
| --- | --- | --- | --- | --- | --- |
| Teferi | tɛˈfɛɹi | T EH0 F EH1 R IY0 | teh-FAIR-ee | Show chosen pick `Tehfairee`; settled alt teh-FAIR-ee | Settled |
| Zhalfir | ʒɑlˈfɪɹ | ZH AA0 L F IH1 R | zhal-FEER | Show chosen pick `zhalFEER`; MTG Wiki citing Wizards "Speak the Word, the Word Is All of Us" (2007). Fable's zal-FEER rejected | Settled |
| Zhalfirin | ʒɑlˈfɪɹɪn | ZH AA0 L F IH1 R IH0 N | zhal-FEER-in | Derived from the Zhalfir stem so the shorter key does not clip this adjective (used in T2/T3) | Derived, listen when previewed |
| Zhalfirins | ʒɑlˈfɪɹɪnz | ZH AA0 L F IH1 R IH0 N Z | zhal-FEER-ins | Same, for the T1 plural | Derived, listen when previewed |
| Jamuraa | dʒəˈmʊɹə | JH AH0 M UH1 R AH0 | juh-MOOR-uh | Show chosen pick `juhMOORuh`; official-audio report: schwa–MOOR/MUR–schwa | Settled |
| Kaervek | ˈkɛɹvɛk | K EH1 R V EH0 K | KAIR-vek | Show chosen pick `KAIRvek`. Starts with "Kaer" as in *care*, not "Kie" | Settled |
| Subira | suˈbɪɹə | S UW0 B IH1 R AH0 | soo-BEER-uh | Show chosen pick `sooBEERuh`; Josh: ends in "ah" | Settled |
| Akosa | ɑˈkoʊsə | AA0 K OW1 S AH0 | ah-KOH-suh | Show chosen pick `ahKOHsuh`; Josh: plain s, no sh | Settled |
| Jhoira | ˈdʒɔɪɹə | JH OY1 R AH0 | JOY-ruh | Show chosen pick `JOYruh` | Settled |
| Jeska | ˈdʒɛskə | JH EH1 S K AH0 | JESS-kuh | Josh, Dec 3 2026: JESS-kuh, not "Jessica". Matches the settled show alt `JES-kuh` / engine.py. The Dec 1 show pick is still plain `Jeska` | Use Josh's Dec 3 direction |
| Ugin | ˈuːɡɪn | UW1 G IH0 N | OO-gin | Show chosen pick `OO-gin` (hard g), Josh Nov 23 | Settled |
| Serra | ˈsɛɹə | S EH1 R AH0 | SAIR-uh | Josh, Dec 3 2026: SAIR-uh (to stop "sarah"). The Dec 1 show pick is still plain `Serra`; no official audio in the show DB | Use Josh's Dec 3 direction; no official audio on file |
| Maket | ˈmɑkɛt | M AA1 K EH0 T | MAH-ket | Josh working form, Dec 3 2026. Show pick is still plain `Maket`, marked "no official audio checked". mtg.wiki has no pronunciation. **Unverified** | Provisional, flag for Josh |
| Sewa | ˈseɪwɑ | S EY1 W AA0 | SAY-wah | Josh working form, Dec 3 2026. Show pick is still plain `Sewa`, marked "no official audio checked". No official pronunciation found. **Unverified** | Provisional, flag for Josh |
| Tehfairee | tɛˈfɛɹi | T EH0 F EH1 R IY0 | teh-FAIR-ee | Current show typography, same sounds as Teferi | Transitional |
| zhalFEER | ʒɑlˈfɪɹ | ZH AA0 L F IH1 R | zhal-FEER | Current show typography | Transitional |
| juhMOORuh | dʒəˈmʊɹə | JH AH0 M UH1 R AH0 | juh-MOOR-uh | Current show typography | Transitional |
| KAIRvek | ˈkɛɹvɛk | K EH1 R V EH0 K | KAIR-vek | Current show typography | Transitional |
| sooBEERuh | suˈbɪɹə | S UW0 B IH1 R AH0 | soo-BEER-uh | Current show typography | Transitional |
| ahKOHsuh | ɑˈkoʊsə | AA0 K OW1 S AH0 | ah-KOH-suh | Current show typography | Transitional |
| JOYruh | ˈdʒɔɪɹə | JH OY1 R AH0 | JOY-ruh | Current show typography | Transitional |
| OO-gin | ˈuːɡɪn | UW1 G IH0 N | OO-gin | Current show typography (chosen pick) | Transitional |
| OOgin | ˈuːɡɪn | UW1 G IH0 N | OO-gin | Alternate show typography, same sounds | Transitional |

All rules are `type: phoneme` and `case_sensitive: false`.

## Names left out (no invented picks)

These were requested, but the show pick is still the plain spelling with "no official audio checked," and Josh did not give a reading. They are **not** in v1:

| Name | Show pick | Why omitted |
| --- | --- | --- |
| Orestes | Orestes (plain, agent pick Dec 1) | No researched pronunciation, no official audio, no Josh reading |
| Aranzhur | Aranzhur (plain, agent pick Dec 1) | Same |
| Sedgemoor | Sedgemoor (plain, agent pick Dec 1) | Same |

Add them in a later version once Josh or official audio settles a form.

## Other notes

- Jeska and Serra: the published phonemes follow Josh's Dec 3 direction, not the Dec 1 plain-spelling show picks. The show DB was not changed.
- Maket and Sewa are in v1 only as Josh's working forms. They should be ear-checked, and pulled or revised if they are wrong.
- A phoneme dictionary pins the sounds. It will not remove every bit of drama-3 delivery variance.
- Creating and publishing the dictionary is a metadata call. It did not generate audio and should not have used TTS credits.
- API used: `POST /v1/pronunciation-dictionaries`, then `POST /v1/pronunciation-dictionaries/{id}/versions` with `expected_latest_version_id: null`.
