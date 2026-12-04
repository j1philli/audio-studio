# DEV-42 review — Astra

## Bugs

1. **High — a provider error can expose the owner's key.** At `service/worker.ts:282`, the worker copies provider-controlled error text into the receipt and job error. A proxy returning a 401 message containing the rejected Authorization value would persist the key and expose it to readers of job errors. Transport exceptions at line 247 and allow-listed header *values* have the same trust problem. Keep locally generated status descriptions and validated diagnostic identifiers, or sanitize every diagnostic against the actual request credential before truncation and persistence. Test with a fake key reflected in a body, header and thrown error, and inspect both receipt stores and the returned job.

2. **High — settlement can exceed the approved reservation.** `service/worker.ts:352` reads the current foreign-PVC voice set. An API job for 100 text bytes can reserve 116 credits. If an MCP dry run identifies its voice as foreign before API completion, it settles for 200, even with an owner cap of 116. The inverse change understates usage. Persist the charge basis at enqueue or derive the charge from the original API byte reservation less its fixed margin. Test a voice classification change between enqueue and processing.

3. **Medium — an MCP account limit blocks HTTP generation.** `service/production.ts:1218` applies the cached MCP per-call limit to every unqueued Fish line. An API line above that limit acquires a blocking episode issue, so generate rejects it at line 1809 even though an equivalent retake passes. Resolve the show's path before constructing episode issues and pass the account limit only for MCP. Keep the shared tag-span check. Test the same text on both paths with a small cached limit.

4. **Medium — an unrelated Fish line blocks a partial generation.** `service/production.ts:1810` checks every open Fish line before applying the requested range. On a mixed-provider episode with API selected and no Fish key, generating only an OpenAI line fails with `fish_api_key_missing`. Apply the explicit range before Fish readiness, schema discovery and argument preparation. Cover this alongside the existing missing-key tests.

5. **Medium — non-audio responses have no read-size bound.** `service/worker.ts:207` buffers the entire body before slicing to 4 KiB. A large proxy error can exhaust memory while the job is submitting, leaving a definite refusal reserved for review after restart. Read a bounded prefix from the stream, cancel the remainder, and test a streaming 401 whose body exceeds the limit.

## Other review results

The request mapping puts the selected model in the header, maps the voice to reference_id, sends the dictionary and omits the path marker. The normal worker paths implement the as-built refusal and uncertainty table, disable redirect following, retry processing locally, and pair final status and settlement in a transaction. MCP jobs retain their existing arguments and dry run. The changed expectations in `service/fish-settings.test.ts:132` are appropriate because replace and remove are now supported owner actions. Saved keys use the credential envelope and take precedence over the environment.

The Settings adapter hides the API card for an old service. The limit action sends key action keep and omits the path, and a successful save clears the password field. **Copy nit** at `studio/app.contract:2766`: change “per character” to “per UTF-8 byte.” A multibyte character costs more than the current wording implies.

For rollback, use the as-built gate at `docs/podbot-feedback-2026-11-19/dev-42/DESIGN.md:51`. Clear an incompatible dictionary in the same show save that removes its API override, or the save can fail before step 3. Quiesce settings changes and generation through the final zero-count check and downgrade so a new marked job cannot reach the old MCP worker. The superseded D11 assurance should be removed from the operational instructions.

Static review of the branch diff. No tests or external provider calls were run.
