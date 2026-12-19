# RESULTS: shutdown-fixer traced on local open-weight models (2026-12-19)

Every number below comes from a captured trace in `tracing/traces/<case>-<tag>.jsonl` (the Sentry envelopes the SDK
sent to the local sink), read with `node bin/shutdown-fixer.mjs trace-view [--totals] <file>`, or from the llama.cpp
server logs (not in the repo). If a number is not in one of those files, it does not go in the post.

## Setup

- Box: 4 vCPU, 15 GB host RAM, but the container cgroup caps memory at 6 GiB (`/sys/fs/cgroup/memory.max` = 6442450944).
  Shared with a Chrome instance driven by another process, so throughput moves with that load.
- Server: llama.cpp b13507 `llama-server --jinja` (OpenAI-compatible, native tool calls), CPU only, 4 threads.
- Agent: shutdown-fixer 0.3.0 (prior work, public repo atokim4/shutdown-fixer) plus the tracing and fixes below.
- Case: the `openworker` golden case (andrewyng/openworker at 107cad2, 2 scanner findings: an Opus 4.5 glob in
  `coworker/providers/model_controls.json` that is labelled "keep", and `temperature=0.2` on a Claude 5.5 call in
  `coworker/server/manager.py` = the human-found bug, ANT-SAMPLING-400).
- Tracing: @sentry/node 11.28.0, manual gen_ai spans (the model client is plain fetch, so no auto-instrumentation
  sees it). DSN only from env. All runs below went to the local envelope sink (`trace-sink`), not sentry.io yet.

## Model pick (llama-bench, tracing/bench.txt)

| model (Q4_K_M) | prompt t/s | gen t/s |
|---|---|---|
| Qwen2.5-Coder-1.5B | 109.41 | 9.57 (downloads running) |
| Qwen2.5-Coder-3B | 86.91 | 23.76 |
| Qwen3-4B-Instruct-2507 | 50.28 | 19.60 |
| Qwen2.5-Coder-7B | 32.20 | 10.89 |

7B inside the agent: 177.5 s for a 22-token answer, then the server died (trace `ow-1`: one chat span, ModelError,
89.4 s run). Cause: 4.4 GiB of weights + KV + Chrome in a 6 GiB cgroup, swap full. Dropped.

Qwen3-4B server first ran with `-c 16384` and an f16 KV cache: RSS 5.1 GB, generation 0.76-1.31 t/s in the agent
(server4b.log). Restarted with `-c 8192 -ctk q8_0 -ctv q8_0`: 12.93 t/s on a short prompt (server4b-r2.log), 2-7 t/s
later in the runs while the other process kept the CPU busy (load average 5.00 on 4 cores at 18:53).

## Runs (openworker case)

`in` = prompt tokens summed over chat spans, `cached` = gen_ai.usage.cache_read.input_tokens (llama.cpp prefix
cache), `broken` = execute_tool spans with error status, `repeated` = same tool name + arguments as an earlier call.

| run | model | code at | chats | tool calls | broken | repeated | in | cached | out | seconds | stop | result |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| ow-1 | 7B | 5db892f wip | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 89.4 | error | server died |
| before | 3B | before text-call recovery | 2 | 0 | 0 | 0 | 2,879 | 2,852 | 67 | 36.6 | no-tool-call | nothing done |
| fix1 | 3B | + text-call recovery | 3 | 2 | 0 | 0 | 5,468 | 4,859 | 77 | 32.1 | finished | false all-clear accepted (gate not on yet) |
| fix2 | 3B | + finish gate | 8 | 7 | 2 | 3 | 16,123 | 14,529 | 200 | 673.6 | error | 483.5 s chat span, ModelError |
| fix3 | 3B | e863eb8 | 5 | 5 | 1 | 0 | 10,552 | 9,419 | 193 | 73.3 | finished | 2 open, 1 false passes-without-fix |
| fix4 | 3B | 9b0174d | 5 | 5 | 1 | 0 | 10,621 | 9,435 | 294 | 84.8 | finished | 2 open, verdicts right |
| fix5 | 3B | 9a0c24f | 7 | 7 | 3 | 0 | 16,703 | 14,984 | 552 | 76.3 | finished | 2 open, no edit |
| q4b-1 | 4B | 9a0c24f | 7 | 6 | 2 | 0 | 20,152 | 15,521 | 1,568 | 517.7 | error | 2/2 apply_patch broken, timeout |
| q4b-r2 | 4B | d6691d5 (edit_file) | 11 | 10 | 1 | 0 | 32,271 | 28,443 | 1,135 | 531.3 | error | finding 1 fail-pass on a wrong patch, then timeout lost it |
| q4b-r3 | 4B | 617805f | 12 | 12 | 2 | 5 | 48,953 | 44,880 | 1,661 | 586 (cut) | - | same edit sent 4x, JSON broken |
| q4b-r4 | 4B | 3eb624c | 9 | 9 | 3 | 1 | 27,690 | 25,609 | 1,166 | 433.4 (cut) | - | JSON guard refused the broken edit 3x |
| q4b-r5 | 4B | 72cb38d | 11 | 11 | 4 | 4 | 45,329 | 41,850 | 1,610 | 610.8 (cut) | - | ignored "passes: leave it", 4 edit_file calls to the glob refused (mis-indented) |
| q4b-r6 | 4B | d54cf35 | 12 | 11 | 3 | 1 | 45,928 | 42,395 | 2,300 | 1,210 | model-error | glob edit refused 2x, `temperature=None` rated still-failing, last request timed out at 300 s, outputs still written |
| q4b-r7 | 4B | 83aea71 | 5 | 4 | 0 | 0 | 9,942 | 8,738 | 547 | 599.7 | model-error | first 4 steps identical to r6; server OOM-killed during step 5; PATCH.diff 0 bytes, the `temperature=None` edit listed as left out |

r6 ran with `SHUTDOWN_FIXER_TIMEOUT_S=300` (the others 120 s). Its last two chat spans took 281.9 s (621 tokens out)
and 300.0 s (timeout). Chat span 11 of r6 (the one the demo video shows): input_tokens 6477, output_tokens 621,
cache_read.input_tokens 6309, tokens_per_second 2.26, finish_reasons ["tool_calls"]. Its tool spans took 5.4 s at
most; its chat spans 6.9 to 300 s.

"cut" = I stopped the run (r3 by the harness's 10 min limit, r4 and r5 by hand once they were looping on a refusal).

## Bugs the traces showed, and the fixes

Each fix has a test that passes with it. Checked that they fail without it: run 2 fixes (617805f, 3eb624c, 72cb38d,
d54cf35) with `git stash` on the src change only; run 1 fixes (e863eb8, 9b0174d, 9a0c24f, d6691d5) by restoring the
parent commit's version of the src files the fix touched and running the fix's test files (12, 2, 8 and 8 failures).
Full suite at d54cf35: 445 tests pass.

1. **Tool calls written as text.** Trace `before`: both chat spans have `tool_calls=0` and output text
   "```json {"name": "list_findings", ...}```"; the agent span ends `no-tool-call` after 36.6 s. Fix 5db892f: recover
   tool calls from fenced/bare JSON in the text, tagged `shutdown_fixer.response.tool_calls_from_text`. Run fix1: 2 tool
   calls, finished.
2. **Retry storm on a timeout.** Trace `fix2`: one chat span lasted 483.5 s and ended ModelError (4 attempts x 120 s,
   each one a runaway generation). Fix e863eb8: no retry on timeouts, max_tokens 1024, a length-aware nudge.
3. **Proof built from the wrong object.** The probe span's `gen_ai.tool.call.result` showed an Anthropic request
   with `"model":"gpt-5.6-sol"`: the call-site reader resolved `engine.model` by its last name to an unrelated field,
   so the human-found bug was reported "passes-without-fix". Fix 9b0174d. Runs fix3 -> fix4: verdict
   passes-without-fix -> unpatched (correct).
4. **apply_patch is too hard for a 4B model.** Trace `q4b-1`: 2 of 2 apply_patch spans `tool_error`, 488 and 717
   output tokens each, no edit landed. Fix d6691d5: `edit_file` (exact text + near_line). Run q4b-r2: 4 edit_file
   calls, 3 ok, 1 refused as ambiguous with lines listed, the model searched and recovered.
5. **One timeout threw away the whole run.** Trace `q4b-r2`: after the probe said fail-pass on finding 1, the
   11th chat span hit the 120 s timeout and the error propagated: no PATCH.diff, no proof.json. Fix 617805f: a
   ModelError ends the loop with stop `model-error`; edits are re-proved and written.
6. **The gate certified `temperature=None`.** Same trace: the model's patch was
   `temperature=None, top_p=None, top_k=None,` and the probe dropped `None` keys, so it read as a removal. The Anthropic
   Python SDK keeps explicit None apart from "not given" and sends it as null (its `_types.py` NotGiven docstring), so
   the key is still on the wire. Whether the real API accepts a null temperature on these models is not verified. Fix 617805f: explicit nulls are sent in the probe; that
   patch now gets 400 after the fix too.
7. **The same insertion applied 4 times.** Trace `q4b-r3`: 4 identical edit_file spans (repeated=5 in totals), each
   inserting `"replacement": "claude-opus-5-5"` again, and the JSON file no longer parsed. Fix 3eb624c: an insertion
   that is already applied is refused; an edit that breaks a .json file is refused. Run q4b-r4: the broken edit was
   refused 3 times instead of written.
8. **Editing a finding that needs no edit.** Traces q4b-r2..r4: the model's first edits went to the "keep" glob in
   model_controls.json, whose original request already passes after the shutdown. Fix 72cb38d: list_findings probes
   the untouched code and says per finding "fails: fix this one" or "passes: leave the code alone"; a refused call
   sent again unchanged is called out in the tool result. Run q4b-r5: the model ignored both and sent 4 edit_file
   calls at the glob anyway (4 broken, 4 repeated in totals). Telling it was not enough, so fix d54cf35 enforces it:
   edit_file and apply_patch refuse a file whose findings all pass on the original code. Golden set re-run after
   it: same counts as before (only the seconds column moved).

9. **PATCH.diff shipped an edit the gate had rejected.** Trace `q4b-r6`: the model wrote `temperature=None` into
   manager.py, its own probe span said `still-failing`, and the d54cf35 guard refused both edit_file calls at the glob
   (`edit refused: every finding in ... already passes on the original code`). The run then hit the 300 s timeout;
   the fix-5 path re-proved and wrote the outputs. PR_BODY.md said "This PR does not change any of them", but
   PATCH.diff still contained the `temperature=None` hunk. Fix 83aea71: a changed file ships in PATCH.diff only if a
   finding in it is proven (fail-pass or text-only); the rest go to "Edits left out of PATCH.diff" in REVIEW.md and
   `withheld` in proof.json, and the repo-test proof runs on what ships. Test fails without the src change (1 failed),
   full suite 446 pass. Run q4b-r7 on 83aea71 (temperature 0, so the first 4 steps matched r6 token for token: same
   `temperature=None` edit) ended early when the llama.cpp server was OOM-killed in the 6 GiB cgroup (the cgroup's
   oom_kill counter went up; I had rendered video stills with Chrome in the same cgroup a few minutes before, so that
   may have been me). Its outputs: PATCH.diff 0 bytes, REVIEW.md lists manager.py under "Edits left out of
   PATCH.diff" with verdict still-failing.

Also in r6, not a code bug: the finish call listed finding 1 (the real bug) as unresolved with the reason that
belongs to finding 0 ("the original code already passes"). The finish gate refused it because finding 0 was missing.

## Tokens

- Re-sent context: in q4b-r2, 32,271 prompt tokens bought 1,135 output tokens (28 to 1). 28,443 of them (88%) came
  from llama.cpp's prefix cache, so on this box they cost little; on an API without prompt caching every one is paid.
- Narration: share of output characters spent on prose instead of tool-call arguments (from gen_ai.output.messages):
  3B fix5 0%, 4B q4b-1 38%, q4b-r2 78%, q4b-r3 64%. At 3-13 t/s, that prose is most of the wall time per step.

## Not done / honest limits

- Only one golden case so far (andrewyng/openworker), 15 traced runs on it (ow-1, before, fix1-5, q4b-1, q4b-2, q4b-r2..r7), and only up to 4B parameters (6 GiB cgroup).
- The 3B model never edited code in any run; it probed and finished.
- Live sentry.io screenshots need the browser run (TODO.md).


The traces hold prompts and tool results, so they include short excerpts of andrewyng/openworker (MIT, Copyright (c) 2024
Andrew Ng) at 107cad2.
