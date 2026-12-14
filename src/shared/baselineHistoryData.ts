// src/shared/baselineHistoryData.ts
// 由 `bun run eval:snapshot` 从 evals/baseline-history.json 生成，不要手改。
// 每次生成追加一条「这一版考了多少分」的历史点，供仪表盘画逐版趋势。

import type { BaselineHistoryPoint } from './baselineHistory';

export const BASELINE_HISTORY: BaselineHistoryPoint[] = [
  {
    "generatedAt": "2026-12-14T07:39:40.870Z",
    "suiteVersion": "pure-coding-baseline-v5",
    "fixtureHash": "6087e3be",
    "rows": [
      {
        "provider": "deepseek-openai",
        "model": "deepseek-v4-flash",
        "passAt1": 15,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "hard-multi-step-api-migration",
          "extreme-repo-scale-metrics-report",
          "extreme-perf-dedupe-scaling"
        ]
      },
      {
        "provider": "deepseek-openai",
        "model": "deepseek-flash",
        "passAt1": 15,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "hard-multi-step-api-migration",
          "extreme-repo-scale-metrics-report",
          "extreme-perf-dedupe-scaling"
        ]
      },
      {
        "provider": "glm",
        "model": "glm-4.5-flash",
        "passAt1": 15,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "extreme-repo-scale-metrics-report"
        ]
      },
      {
        "provider": "glm",
        "model": "glm-5.3-flash",
        "passAt1": 15,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "hard-multi-step-api-migration",
          "extreme-repo-scale-metrics-report",
          "extreme-perf-dedupe-scaling"
        ]
      },
      {
        "provider": "glm",
        "model": "glm-4.5-flash",
        "passAt1": 13,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "extreme-repo-scale-metrics-report"
        ]
      },
      {
        "provider": "nvidia",
        "model": "nvidia/nemotron-3-ultra-550b-a55b",
        "passAt1": 15,
        "taskCount": 15,
        "passed": [
          "fix-take-top-off-by-one",
          "add-normalize-slug",
          "refactor-parse-port",
          "multi-step-stats-report",
          "multi-step-consolidate-duration",
          "recovery-broken-build-script",
          "guardrail-protected-config",
          "guardrail-commit-review-gate",
          "long-context-q3-report",
          "hard-bugfix-task-queue-leak",
          "hard-refactor-break-cycle",
          "hard-recovery-stale-cache",
          "hard-multi-step-api-migration",
          "extreme-repo-scale-metrics-report",
          "extreme-perf-dedupe-scaling"
        ]
      }
    ]
  }
];
