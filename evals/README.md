# Coding-task evaluation baseline

This directory defines a small, reproducible local baseline for Pure's coding-agent loop. It is intentionally separate from provider calls: the same fixture and verification command can be run against different providers, prompt versions, or agent implementations without changing the scoring code.

## Run the control baseline

```bash
bun run eval:baseline
bun run eval:baseline -- --report evals/baseline.latest.json
```

The control baseline starts each task from its seeded buggy/incomplete files and runs the real Bun verification command without an agent. It should score `0` on every fixture; that is a fixture sanity check, not an agent-quality score. Use `--strict` when a real agent callback is wired and failed tasks should produce a non-zero exit code:

```bash
PURE_EVAL_API_KEY=... bun run eval:baseline -- --agent deepseek-openai --strict --report evals/model.latest.json
```

Provider/model/prompt/revision metadata can be supplied through `PURE_EVAL_MODEL`, `PURE_EVAL_PROMPT_VERSION`, `GIT_COMMIT`/`GITHUB_SHA`, and `PURE_EVAL_SEED`. Use `--agent deepseek-openai|deepseek-anthropic|qwen|glm|mock` (or `PURE_EVAL_AGENT`) to run the real CodingAgent executor; omit it for the control baseline. Set `PURE_EVAL_TRACE=evals/traces.jsonl` or pass `--trace evals/traces.jsonl` to persist local prompt traces. For custom OpenAI-compatible endpoints, pass `PURE_EVAL_BASE_URL` and optionally `PURE_EVAL_CONTEXT_WINDOW_TOKENS`, `PURE_EVAL_OUTPUT_RESERVE_TOKENS`, and `PURE_EVAL_SAFETY_MARGIN_TOKENS`.

`bun run eval:sanity` is the no-LLM CI gate over the same contract: it asserts the control run fails every fixture from its seed and the recorded golden solutions (`src/evaluation/codingTaskGoldenSolutions.ts`) pass every fixture. A failure there means the fixture suite itself regressed, independent of any provider.

A run where the provider was never reached is not a baseline. An unknown model code, a dead key, or an unreachable endpoint makes the engine end the turn with `interrupted: true`, and the executor raises on that (or on a fatal `Error` event) so the task is reported as `agent_error` instead of a plain failure. If every task comes back `agent_error`, `run-evals` refuses to write a report at all and exits `2` — otherwise a misconfigured provider would look like a model that tried and scored zero.

## Publish the baseline to the app

The evolution dashboard (Settings → 进化 → 评测基线) reads a snapshot rather than the raw reports:

```bash
bun run eval:snapshot
```

It folds every report in `evals/` into `src/shared/baselineSnapshotData.ts` — commit that file with the release. Only reports matching the current suite version are rowed; reports from older suites are listed as excluded, and the dashboard flags a snapshot whose suite no longer matches instead of presenting stale numbers as current. A unit test keeps the snapshot's suite version and `fixtureHash` in step with the live fixtures, so bumping the suite without regenerating fails `bun test`.

## Compare two runs

```bash
bun run eval:compare -- --baseline evals/glm-5.3-flash.v5.json --candidate evals/model.latest.json
```

Puts two suite reports side by side: per-task pass→fail / fail→pass transitions, aggregate deltas (pass@1, mean duration, cost), and a verdict (改善 / 退步 / 有增有减 / 无变化 / 不可比). It is an **observation, not a gate** — it exits `0` even on a regression; pass `--strict` to exit `1` when a run regresses with no fixes. Reports whose suite version, fixture hash, or held-out marker differ are refused as `incomparable` (exit `2`) rather than diffed into a false conclusion, and a control run (no provider) is flagged so "control 0/N vs agent N/N" is never read as a quality improvement. `--json <path>` writes the full comparison for tooling. No provider call, no key — it reads reports already on disk.

## Release notes

Every release entry in CHANGELOG.md carries an evaluation-baseline line. Run `bun run eval:notes` and paste its output under the new version heading: it re-measures the control and golden runs on the spot (so the numbers are never copied from an older release) and refuses to emit anything while the fixture sanity gate is red. The emitted `fixtureHash` ties the release to the exact suite state it was measured against. Once real-provider runs are recorded (see Baseline interpretation), add their scores to the same section.

## Same-model harness comparison

```bash
bun run eval:harness -- --out evals/harness-comparison.json
bun run eval:harness -- --provider deepseek-openai --model deepseek-v4-flash --tasks fix-take-top-off-by-one,add-normalize-slug,refactor-parse-port
```

`eval:harness` runs the same fixture set, verification commands, tool adapter, and model through two mechanism-reproducible arms:

- `pure`: the full `CodingAgent` / `Harness` path (assembled system prompt, failure ladder, context management, verification loop);
- `bare-loop`: a minimal request → execute tool → append result loop over the same `LLMAdapter` and tool schemas, with only a short generic system prompt.

Claude Code and Codex are listed as unavailable rather than mixed in as cross-model readings: their CLIs own their provider credentials/protocol, so they cannot guarantee the same model endpoint here. The report shows completion rate, mean turns, mean tool calls, mean/total tokens, and cache hit rate (with sample counts). Missing cache fields are shown as `—`, not `0%`, and the table is a set of observations—not a claim that one arm is "stronger". Without a working same-model provider endpoint the script exits with honest `agent_error` rows (or no readings), never fabricated numbers.

## Task protocol

`src/evaluation/codingTaskBaseline.ts` contains the versioned fixtures. Each task has:

- a stable id, category, difficulty, and natural-language user prompt;
- seeded files written into an isolated temporary workspace by default; even when `workspace` is supplied, each task gets a fresh `pure-eval-*` subdirectory;
- one or more executable verification commands with timeout and hashed output;
- an optional agent callback that receives the prompt and workspace path.

The built-in `scripts/run-evals.ts` can call `evaluateCodingTask()` through the real `CodingAgent` executor for supported providers, returning normalized token usage, tool-call count, and the Prompt observability trace id. A custom runner can supply its own `agent` callback with the same contract. The evaluator never trusts the model's text as a pass signal: `verificationPassed` is determined only by the verification commands, while `success`/`passAt1` additionally require an invoked agent to complete without error. A no-agent run is explicitly marked `control`, and an agent exception is marked `agent_error` rather than being reported as a pass.

Fixtures reject absolute and parent-traversal paths. Fixture preparation errors, verification spawn failures, and agent exceptions become structured `fixture_error`/failed results rather than aborting the entire suite. Use `--keep-workspaces` only when inspecting a run; otherwise isolated temporary workspaces are deleted after each task.

## Reported metrics

- `passAt1` and `successRate`: behavioral agent task success;
- per-task `status`, `agentCompleted`, and `verificationPassed` to distinguish agent failure from test failure;
- `meanScore`: currently binary task correctness, leaving room for partial rubrics;
- `meanDurationMs`: end-to-end task time including verification;
- `totalUsage` and `estimatedCostUsd`: provider-reported usage when the agent callback supplies it;
- `fixtureHash` and runtime/provider/model/prompt/revision metadata for comparison across runs;
- per-task verification status, duration, output length/hash, and optional trace id.

Reports deliberately contain hashes and metadata rather than source, prompts, command output, tool arguments, or secrets. For a real benchmark, run each task in a disposable workspace/container and record the suite version, fixture hash, provider, model, prompt version, git revision, seed, and runtime alongside the report.

## Prompt observability

Prompt assembly records are local and opt-in at the integration boundary. They store fragment ids, budget decisions, provider/model, lengths, and hashes—not raw system prompts, user prompts, tool arguments, verification output, or final answers. Harness run traces reuse the matching assembly trace id when one exists, then record event counts, tool durations, usage, verification statuses, and outcome. Set `PromptObservability({ enabled: false })` for a no-op collector; the default in-memory store is bounded. The evaluation CLI can opt into the versioned, corruption-tolerant JSONL sink with `PURE_EVAL_TRACE=...`.

## Baseline interpretation

This is a compact regression gate, not a replacement for SWE-bench/Terminal-Bench. It measures whether Pure can complete a few representative local tasks — bugfix, feature, refactor, multi-step, recovery, guardrail, long-context, repo-scale, and performance — under the exact verification commands. Expand the fixture set only when each new task has a deterministic behavioral check and a clear reason to exist.

The two `extreme` tiers exist because adding more tasks of the same kind stopped discriminating: a repo-scale fixture puts the relevant module among dozens of files and names none of them in the prompt, and the performance fixture enforces a *scaling ratio* rather than a wall-clock number, so a correct-but-quadratic solution cannot pass on any machine. Neither changes the determinism contract — control still fails from seed and the golden solution still passes.
