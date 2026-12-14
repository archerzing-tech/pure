// src/shared/baselineHistoryData.ts
// 由 `bun run eval:snapshot` 从 evals/baseline-history.json 生成，不要手改。
// 每次生成追加一条「这一版考了多少分」的历史点，供仪表盘画逐版趋势。

import type { BaselineHistoryPoint } from './baselineHistory';

export const BASELINE_HISTORY: BaselineHistoryPoint[] = [
  {
    "generatedAt": "2026-12-14T07:24:16.828Z",
    "suiteVersion": "pure-coding-baseline-v5",
    "fixtureHash": "6087e3be",
    "rows": [
      {
        "provider": "deepseek-openai",
        "model": "deepseek-v4-flash",
        "passAt1": 15,
        "taskCount": 15
      },
      {
        "provider": "deepseek-openai",
        "model": "deepseek-flash",
        "passAt1": 15,
        "taskCount": 15
      },
      {
        "provider": "glm",
        "model": "glm-4.5-flash",
        "passAt1": 15,
        "taskCount": 15
      },
      {
        "provider": "glm",
        "model": "glm-5.3-flash",
        "passAt1": 15,
        "taskCount": 15
      },
      {
        "provider": "glm",
        "model": "glm-4.5-flash",
        "passAt1": 13,
        "taskCount": 15
      },
      {
        "provider": "nvidia",
        "model": "nvidia/nemotron-3-ultra-550b-a55b",
        "passAt1": 15,
        "taskCount": 15
      }
    ]
  }
];
