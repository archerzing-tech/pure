// src/adapter/node/toolContext.ts
// 拆出的 file/command/web/download 处理器只依赖这个上下文接口，不再把整份
// NodeToolAdapter 当参数透传（P4-1）；字段口径与适配器原实现一致。

import type { ToolResult } from '../../shared/types';
import type { SummarizeForExtract } from '../../shared/webExtract';
import type { WorkspaceSnapshotBatch } from '../../shared/workspaceSnapshot';
import type { DownloadController, DownloadProgress } from '../../shared/downloadHub';
import type { TypeDiagnosticsService } from './typeDiagnostics';

export interface NodeToolContext {
  workspace: string;
  workspaceGiven: boolean;
  homeDir: string;
  commandTimeout: number;
  maxFileSize: number;
  location: string;
  readonly summarizeForExtract: SummarizeForExtract | undefined;
  readPaths: Set<string>;
  sessionSourceEnv: Record<string, string>;
  typeDiagnostics: TypeDiagnosticsService;
  resolve(filePath: string): Promise<string>;
  fail(toolCall: null, start: number, error: string, fallbackToolName?: string): ToolResult;
  okResult(toolName: string, result: string, start: number): ToolResult;
  captureWriteBatch(toolName: string, paths: string[]): Promise<WorkspaceSnapshotBatch>;
  tryFinishWriteBatch(batch: WorkspaceSnapshotBatch, changedPaths: string[]): Promise<boolean>;
  getRangeBuffer(url: string, start: number, end: number, signal?: AbortSignal, proxy?: string): Promise<Buffer>;
  downloadChunked(url: string, outPath: string, total: number, connections: number, controller: DownloadController, emit: (p: Partial<DownloadProgress>) => void, filename: string, proxy?: string): Promise<number>;
  downloadChain(url: string, outPath: string, opts: { connections: number; resume: boolean; controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; via?: string; error?: string; expected?: number }>;
}
