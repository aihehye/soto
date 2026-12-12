import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineLlmTrace } from '../../shared/types';

export interface LlmEvalDictationRecord {
  type: 'dictation';
  timestamp: string;
  historyId: string;
  appName: string;
  windowTitle: string;
  modelName: string;
  asrRaw: string;
  llmInput: string;
  llmRawOutput: string | null;
  llmOutput: string;
  finalPasted: string;
  status: string;
  latencyMs: number;
  bootWaitMs: number;
  e2eLatencyMs: number;
  shadowFilterReason: string | null;
  hexFallbackUsed: boolean;
  errorMessage?: string;
}

export interface LlmEvalUserEditRecord {
  type: 'user_edit';
  timestamp: string;
  historyId: string;
  appName: string;
  pastedText: string;
  userCorrectedText: string;
}

export type LlmEvalRecord = LlmEvalDictationRecord | LlmEvalUserEditRecord;

/**
 * Append-only JSONL telemetry logger for unfiltered local LLM testing.
 * Writes asynchronously (never blocks paste) to `<userData>/llm-eval.jsonl`
 * so `npm run llm:report` can analyze real diffs, latency, shadow-filter hits,
 * and post-paste manual corrections.
 */
export class LlmEvalLogger {
  readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();
  private dirReady = false;

  constructor(userDataDir: string, fileName = 'llm-eval.jsonl') {
    this.filePath = path.join(userDataDir, fileName);
  }

  logDictation(params: {
    historyId: string;
    appName: string;
    windowTitle: string;
    asrRaw: string;
    finalPasted: string;
    e2eLatencyMs: number;
    llmTrace: PipelineLlmTrace;
  }): void {
    const record: LlmEvalDictationRecord = {
      type: 'dictation',
      timestamp: new Date().toISOString(),
      historyId: params.historyId,
      appName: params.appName,
      windowTitle: params.windowTitle,
      modelName: params.llmTrace.modelName,
      asrRaw: params.asrRaw,
      llmInput: params.llmTrace.input,
      llmRawOutput: params.llmTrace.rawOutput,
      llmOutput: params.llmTrace.output,
      finalPasted: params.finalPasted,
      status: params.llmTrace.status,
      latencyMs: params.llmTrace.latencyMs,
      bootWaitMs: params.llmTrace.bootWaitMs,
      e2eLatencyMs: params.e2eLatencyMs,
      shadowFilterReason: params.llmTrace.shadowFilterReason,
      hexFallbackUsed: params.llmTrace.hexFallbackUsed,
      ...(params.llmTrace.errorMessage ? { errorMessage: params.llmTrace.errorMessage } : {}),
    };
    this.enqueue(record);
  }

  logUserEdit(params: {
    historyId: string;
    appName: string;
    pastedText: string;
    userCorrectedText: string;
  }): void {
    if (!params.userCorrectedText || params.userCorrectedText === params.pastedText) return;
    const record: LlmEvalUserEditRecord = {
      type: 'user_edit',
      timestamp: new Date().toISOString(),
      historyId: params.historyId,
      appName: params.appName,
      pastedText: params.pastedText,
      userCorrectedText: params.userCorrectedText,
    };
    this.enqueue(record);
  }

  flush(): Promise<void> {
    return this.writeChain;
  }

  private enqueue(record: LlmEvalRecord): void {
    const line = JSON.stringify(record) + '\n';
    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.dirReady) {
          await fs.mkdir(path.dirname(this.filePath), { recursive: true });
          this.dirReady = true;
        }
        await fs.appendFile(this.filePath, line, 'utf8');
      })
      .catch(() => {
        // Telemetry must never interrupt or crash dictation.
      });
  }
}
