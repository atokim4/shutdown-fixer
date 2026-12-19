# shutdown-fixer

A lot of API calls stop working between January and February 2027. OpenAI turns off `tts-1` on Jan 6, the GPT-4o and
GPT-4.1 families on Jan 14, `whisper-1` and the 4o transcribe models on Feb 26. Anthropic retires Claude Opus 4.5 on
Jan 22, and Claude 4.7 and later already answer 400 to a non-default `temperature`. Salesforce blocks the OAuth
username-password flow on Feb 20. Public Shopify apps need expiring offline tokens from Jan 1.

shutdown-fixer scans a repo for those calls, patches the ones it can patch safely, and checks every patch against a
local server that answers the way the vendor API will answer after the date. A fix only counts when the original
request fails there and the patched one passes. What it can't fix goes into a list for a person, with the reason.

It writes four files: `PATCH.diff` (only edits whose findings were proven; the rest are listed in REVIEW.md as left
out), `PR_BODY.md`, `REVIEW.md` (every request it sent and both answers) and `proof.json`.

## Try it

Node 22.12 or newer.

```sh
git clone https://github.com/atokim4/shutdown-fixer && cd shutdown-fixer
npm ci            # also fetches the four engine repos at pinned commits (see below)
npm run check     # typecheck + 446 tests

node bin/shutdown-fixer.mjs scan path/to/repo
node bin/shutdown-fixer.mjs fix path/to/repo --out /tmp/review --test "unit=npm test"
```

`fix` works on a temp copy. Your repo is never written to. On the small fixture in this repo:

```
$ node bin/shutdown-fixer.mjs fix test/fixtures/repos/node-app --out /tmp/x --test "unit=node --test"
2 findings, 1 files changed, 2 proven fail-pass, 0 text-only updates, 0 open.
repo tests: fail-pass
```

and the PR body it wrote, unedited:

> 2 call sites in this repo use models or endpoints that shut down on 2027-01-22. This PR changes 2 of them, and each
> change was checked against a local server that answers like the vendor API after the shutdown.
>
> | Where | Shuts down | Change | Post-shutdown API |
> |---|---|---|---|
> | `src/summarize.mjs:13` | 2027-01-22 | `claude-opus-4-5` -> `claude-opus-5-5` | 404 not_found_error before, 200 OK after |
> | `src/summarize.mjs:15` | 2027-01-22 | drop `temperature` | 400 invalid_request_error before, 200 OK after |
>
> Repo tests (`node --test`): exit 1 without the fix, exit 0 with it (fail-pass).

Other commands: `rules` prints the registry with its sources, `stub --port 8787` runs the post-shutdown server on its
own so you can point your own test suite at it (`OPENAI_BASE_URL=http://127.0.0.1:8787/v1`).

## How a fix gets proven

Two checks, both offline.

**Contract probe.** For each finding the tool rebuilds the request that the call site sends (model id, sampling
params, multipart fields, the OAuth grant) and posts it to the stub twice: once from the original file, once from the
patched one. The stub knows the dated rules:

| Rule | What the stub does after the date |
|---|---|
| retired OpenAI / Claude model id | 404 `model_not_found` / `not_found_error` |
| `temperature`, `top_p`, `top_k` on Claude 4.7+ | 400 `invalid_request_error` |
| `verbose_json` / `timestamp_granularities` on gpt-transcribe | 400 |
| `language` without `languages[]` on gpt-transcribe | 200, but the hint is dropped and the probe sees it |
| fable / nova / onyx on a Realtime session | 400 |
| `/v1/audio/translations` | 404 |
| Salesforce `grant_type=password` | 400 `invalid_grant` "authentication failure" |
| Salesforce client credentials on login.salesforce.com | 400 `invalid_grant` (it only works on My Domain) |

The Salesforce probe asks the sf-auth-cutover parser which login flow sits at the call site and which host the code
talks to. That caught a half-fix in our own codemod: it swaps `grant_type` to `client_credentials` but keeps the
`login.salesforce.com` URL, and the probe reports it as `still-failing` instead of passing it. Wiring the codemod in
also turned up a second bug in it: when `oauth2` was built somewhere else, it rewrote the `login()` call and then gave
up on the `Connection`, leaving half a patch. That one is fixed upstream (sf-auth-cutover 9dc8c19, with a
fail-without/pass-with test) and the adapter still drops a file's patch if the codemod gives up on any finding in it.

**Repo tests.** With `--test`, the repo's own test command runs in a throwaway copy with fake keys and the SDK base
URLs pointed at the stub: once without the patch, once with it. No shell, a scrubbed environment, proxies pointed at
a closed port, a process-group kill on timeout. That is best-effort isolation, not a container.

Each finding ends as one of: `fail-pass`, `still-failing`, `unpatched`, `passes-without-fix`, `not-probeable`,
`text-only`.

## How well it works

I hand-checked six open-source retirement PRs before writing this tool (fail-without/pass-with on each project's own
test suite) and found real gaps in all six. The golden set re-runs the tool on those PR heads, pinned by SHA, fresh
clones every time, and labels every finding by hand: `breaks` (reaches a request that fails), `stale` (retiring, but
in a catalog, docs or a test), `keep` (has to stay, like a price table) or `wrong`.

`npm run golden`, 2026-12-19:

| | Human findings caught | Findings | Precision | Actionable | Harmful edits |
|---|---|---|---|---|---|
| v0.1.0, untuned | 4/9 | 709 | 73% | 16% | 132 |
| 0.2.0 | 4/9 | 508 | 97% | 23% | 3 |
| 0.3.0 | 4/9 | 503 | 97% | 23% | 3 |

Inside the registry's scope it catches 4 of 7. The misses are listed with reasons in
[golden/RESULTS.md](golden/RESULTS.md): three are bugs no scanner can see (an error mapped to a retryable 500, a URL
built without `/v1`, an array flattened into one multipart field), and three pass the old value through a variable or
a params map.

The 0.2.0 row is tuned on those six repos, so I also ran it once on three retirement PRs it had never seen, at their
base commits, scoring it against what each author actually changed (`npm run golden:heldout`):

| | Author's fixes caught (in scope) | Findings | Precision | Actionable | Harmful edits |
|---|---|---|---|---|---|
| 0.2.0, held-out | 4/4 | 92 | 67% | 42% | 19 |
| 0.3.0, after reading those results | 3/4 | 55 | 87% | 55% | 0 |

The first row is the honest held-out number. In one sample repo the PR moved one agent off `gpt-4o-mini` and the tool
found 8 more live `gpt-4o`/`gpt-4o-mini` defaults in the other samples. All 19 harmful edits were in one Rust voice
gateway that *serves* an OpenAI-compatible API: `whisper-1` and `nova` there are names its own clients send, and the
tool tried to swap them.

0.3.0 learns that as a general rule: if a repo registers its own `/v1/audio/*` or `/v1/chat/completions` routes, alias
ids as catalog entries and voice lists are inbound and keep their text; the gateway's own upstream default still gets
a fix. It also reads `eq_ignore_ascii_case`, Rust match arms, `case` labels, assertions and cost functions as checks.
The second row was built after seeing the first, so it is not a held-out score anymore, and it cost one catch: the
only line that matched the router fix was the gateway's alias check, which is now correctly left alone. The branches
the author really removed are `==` checks, which the tool demotes on purpose. Details in
[golden/heldout/RESULTS.md](golden/heldout/RESULTS.md).

Other limits worth knowing:

- Most findings on the golden set do get a fail-pass probe (368 of 503), but those are the easy ones: literal ids and
  params. Only 2 of the 9 human findings are proven that way, because the hard bugs pass the value through a
  variable, a settings object or an error path, which the probe can't rebuild.
- The SOAP `login()` fault body for Summer '27 is not published; the stub's body is a guess and the rule says so.
- The agent loop runs against any OpenAI-compatible chat endpoint, but everything above was measured with the
  deterministic fixer, which only applies the detectors' own edits. Live-model runs are in the tracing section below.

## Running the agent with a model

```sh
export SHUTDOWN_FIXER_API_KEY=...        # or NEBIUS_API_KEY
export SHUTDOWN_FIXER_MODEL=...          # any model with tool calling
# SHUTDOWN_FIXER_BASE_URL defaults to Nebius Token Factory (https://api.tokenfactory.nebius.com/v1/)
# SHUTDOWN_FIXER_TIMEOUT_S=300 for slow local models (default 120 s per request; timeouts are not retried)
node bin/shutdown-fixer.mjs fix path/to/repo --out /tmp/review --model env --test "unit=npm test"
```

The model gets nine tools, each checked by a zod schema before it runs: `list_findings`, `read_file`, `search`,
`apply_patch` (unified diff, applied strictly, paths kept inside the copy), `edit_file` (exact search and replace, with
`near_line` when the text appears more than once), `start_stub_server`, `probe`, `run_tests` (only commands you passed
with `--test`, by name) and `finish`. A step, tool-call and token budget stops it. Whatever
the model claims, the report is built from a fresh re-probe of every finding on a new stub.

## Tracing with Sentry

Set `SENTRY_DSN` and every `fix` run becomes one trace: `shutdown_fixer.fix` > `gen_ai.invoke_agent` > one
`gen_ai.chat` span per model request (input, output and cached tokens, finish reason, messages) and one
`gen_ai.execute_tool` span per tool call (arguments, result, error status with `error.type` when the call was
refused). The spans are written by hand in `src/telemetry/sentry.ts` because the model client is plain fetch.
`SHUTDOWN_FIXER_TRACE_CONTENT=0` keeps prompts and tool payloads out.

No account needed to look at them locally:

```sh
node bin/shutdown-fixer.mjs trace-sink --port 9000 --out traces.jsonl &
SENTRY_DSN=http://public@127.0.0.1:9000/1 node bin/shutdown-fixer.mjs fix path/to/repo --out /tmp/review --model env
node bin/shutdown-fixer.mjs trace-view traces.jsonl            # span tree
node bin/shutdown-fixer.mjs trace-view --totals traces.jsonl   # tokens, cache hits, broken and repeated tool calls
```

Running it against Qwen2.5-Coder-3B and Qwen3-4B on llama.cpp (CPU, 6 GiB) turned up 9 bugs in the agent and its
tools: tool calls written as text, a timeout retried for 483 s, a probe that read another object's `model`, unified
diffs a 4B model can't write, a timeout that discarded proven work, `temperature=None` passing the gate, an insertion
applied four times, edits to lines that needed none, and a PATCH.diff that still carried an edit the gate had
rejected. Each fix has a test that fails without it. Every run, number and fix is in
[tracing/RESULTS.md](tracing/RESULTS.md), with the captured envelopes in `tracing/traces/` (read them with
`trace-view`).

## What's inside

```
src/registry   dated rules, each with the vendor page it came from, the day it was read, and a quote
src/detect     own detectors + adapters over the engines, merge, reuse-context pass (price tables, prefix checks)
src/stubs      post-shutdown OpenAI / Anthropic stub, Salesforce stub, Node HTTP server
src/proof      call-site reader, contract probes (incl. Salesforce), sandboxed test runner
src/patch      Myers diff, strict unified-diff apply, workspace guards
src/agent      OpenAI-compatible client, tool loop with budgets, deterministic fixer
src/report     PR_BODY.md and REVIEW.md
src/golden     scorer and runner for both sets
```

The heavy detection lives in four of my earlier repos, used as libraries and pinned by commit in
`engines.lock.json`: [llm-migration-studio](https://github.com/atokim4/llm-migration-studio) (model and parameter
scanner), [sf-auth-cutover](https://github.com/atokim4/sf-auth-cutover) (Salesforce login detector, codemod and stub),
[shopify-token-codemod](https://github.com/atokim4/shopify-token-codemod) and
[speech-bridge](https://github.com/atokim4/speech-bridge) (voice facts). `npm ci` clones them into `engines/` and
refuses a checkout whose HEAD moved.

## Adding a rule

Add an entry to `src/registry/rules.ts` with the shutdown date, the ids, the replacement, whether a plain swap is
enough, and a source quote from the vendor's page. If the stub should reject it, teach `src/stubs/llm.ts`. Then run
`npm run golden` and `npm run golden:heldout`: both fail on any unlabeled finding, so a new rule can't quietly add
noise.

## License

MIT
