import * as path from 'node:path';
import { readCacheCreationTokens } from '../../../assets/hooks/codex/cache-usage.mjs';
import { MAX_MULTIMODAL_PARTS, type BlobToUriFn, type UriPart } from '../../multimodal/types.js';
import {
  multimodalUploadIncludesInput,
  type JsonValue,
  type MultimodalUploadMode,
} from '../../types/index.js';
import type {
  CodexPartialTurnExtraction,
  CodexExtractedTranscriptTurn,
  CodexTerminalStatus,
  CodexTranscriptMeta,
  CodexTranscriptSourceRecord,
  CodexTranscriptSourceRange,
  CodexTranscriptStep,
  CodexTranscriptTool,
  CodexTranscriptUsage,
} from './codex-transcript-types.js';
import { sessionTools } from './request-tools.js';
import { timestampMs } from './codex-transcript-utils.js';

// Desktop delegates work through a named output without a corresponding tool call.
function desktopPrompt(item: Record<string, unknown>, turnId: string): string | undefined {
  if (item.type !== 'function_call_output' || item.call_id != null || item.namespace !== 'codex_app'
    || (item.name !== 'create_thread' && item.name !== 'send_message_to_thread')
    || asRecord(item.internal_chat_message_metadata_passthrough)?.turn_id !== turnId
    || typeof item.output !== 'string') return;
  return /^<codex_delegation>\s*<source_thread_id>[^<]+<\/source_thread_id>\s*<input>([\s\S]+)<\/input>\s*<\/codex_delegation>$/
    .exec(item.output.trim())?.[1];
}

export function extractCodexTranscriptMeta(record: Record<string, unknown>): CodexTranscriptMeta | null {
  if (record.type !== 'session_meta') return null;
  const payload = asRecord(record.payload);
  if (!payload) return null;

  const threadId = stringValue(payload.id) ?? '';
  const source = asRecord(payload.source);
  const subagent = asRecord(source?.subagent);
  const threadSpawn = asRecord(subagent?.thread_spawn);
  const parentThreadId = stringValue(threadSpawn?.parent_thread_id);
  // First-party fork/resume lineage marker written at the top-level of the
  // session_meta payload. Present for both subagent spawns and Desktop
  // resume/fork, and is the most reliable trigger for "this file begins with a
  // copied ancestor-history prefix". Subagent copies also expose
  // parent_thread_id via thread_spawn; user resume/fork exposes only this.
  const forkedFromId = stringValue(payload.forked_from_id);
  const agentPath = stringValue(threadSpawn?.agent_path);
  const agentNickname = stringValue(threadSpawn?.agent_nickname);
  const agentRole = stringValue(threadSpawn?.agent_role);
  const rawThreadSource = stringValue(payload.thread_source);
  const threadSource: CodexTranscriptMeta['threadSource'] = rawThreadSource === 'subagent' || parentThreadId
    ? 'subagent'
    : rawThreadSource === 'user'
      ? 'user'
      : 'unknown';
  const rawDepth = numberValue(threadSpawn?.depth);
  const depth = rawDepth !== undefined && rawDepth >= 0
    ? Math.trunc(rawDepth)
    : threadSource === 'subagent' ? 1 : 0;
  const createdAtMs = timestampMs(payload, timestampMs(record, Number.NaN));
  const baseInstructions = readInstructionText(payload.base_instructions);
  const toolDefinitions = sessionTools(payload.dynamic_tools);
  return {
    threadId,
    rootSessionId: stringValue(payload.session_id) ?? threadId,
    threadSource,
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(forkedFromId ? { forkedFromId } : {}),
    depth,
    ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
    provider: stringValue(payload.model_provider) ?? 'openai',
    ...(baseInstructions ? { baseInstructions } : {}),
    ...(toolDefinitions !== undefined ? { toolDefinitions } : {}),
  };
}

export function extractCodexTerminalTurn(
  records: Record<string, unknown>[],
  meta: CodexTranscriptMeta | null,
  fallbackSessionId: string,
  expectedTurnId: string,
  opts: {
    blobToUri?: BlobToUriFn;
    uploadMode?: MultimodalUploadMode;
  } = {},
): CodexExtractedTranscriptTurn | null {
  return extractCodexTurn(toSourceRecords(records), meta, fallbackSessionId, expectedTurnId, {
    requireTerminal: true,
    blobToUri: opts.blobToUri,
    uploadMode: opts.uploadMode,
  })?.turn ?? null;
}

export function extractCodexPartialTurn(
  records: Record<string, unknown>[],
  meta: CodexTranscriptMeta | null,
  fallbackSessionId: string,
  expectedTurnId: string,
  opts: {
    startedAtMs?: number;
    nextStepStartedAtMs?: number;
    lastCumulativeTokenTotal?: number;
    model?: string;
    cwd?: string;
    developerInstructions?: string;
    blobToUri?: BlobToUriFn;
    uploadMode?: MultimodalUploadMode;
  } = {},
): CodexExtractedTranscriptTurn | null {
  return extractCodexTurn(toSourceRecords(records), meta, fallbackSessionId, expectedTurnId, {
    requireTerminal: false,
    startedAtMs: opts.startedAtMs,
    nextStepStartedAtMs: opts.nextStepStartedAtMs,
    lastCumulativeTokenTotal: opts.lastCumulativeTokenTotal,
    model: opts.model,
    cwd: opts.cwd,
    developerInstructions: opts.developerInstructions,
    blobToUri: opts.blobToUri,
    uploadMode: opts.uploadMode,
  })?.turn ?? null;
}

export function extractCodexPartialTurnWithBoundaries(
  records: CodexTranscriptSourceRecord[],
  meta: CodexTranscriptMeta | null,
  fallbackSessionId: string,
  expectedTurnId: string,
  opts: {
    startedAtMs?: number;
    nextStepStartedAtMs?: number;
    lastCumulativeTokenTotal?: number;
    model?: string;
    cwd?: string;
    developerInstructions?: string;
    blobToUri?: BlobToUriFn;
    uploadMode?: MultimodalUploadMode;
  } = {},
): CodexPartialTurnExtraction | null {
  return extractCodexTurn(records, meta, fallbackSessionId, expectedTurnId, {
    requireTerminal: false,
    startedAtMs: opts.startedAtMs,
    nextStepStartedAtMs: opts.nextStepStartedAtMs,
    lastCumulativeTokenTotal: opts.lastCumulativeTokenTotal,
    model: opts.model,
    cwd: opts.cwd,
    developerInstructions: opts.developerInstructions,
    blobToUri: opts.blobToUri,
    uploadMode: opts.uploadMode,
  });
}

function isAssistantUpdate(phase: unknown): boolean {
  return phase === 'commentary' || phase === 'partial_answer';
}

interface StepEnvelope {
  step: CodexTranscriptStep;
  sourceRange: CodexTranscriptSourceRange;
  llmClosed: boolean;
  followedByAnotherWave: boolean;
  lastCumulativeTokenTotal?: number;
}

// Keep transcript text and arbitrary diagnostic strings out of span attributes.
const ABORT_REASONS = new Set(['interrupted', 'replaced', 'review_ended', 'budget_limited', 'cancelled', 'timeout']);

function extractCodexTurn(
  records: CodexTranscriptSourceRecord[],
  meta: CodexTranscriptMeta | null,
  fallbackSessionId: string,
  expectedTurnId: string,
  opts: {
    requireTerminal: boolean;
    blobToUri?: BlobToUriFn;
    uploadMode?: MultimodalUploadMode;
    startedAtMs?: number;
    nextStepStartedAtMs?: number;
    lastCumulativeTokenTotal?: number;
    model?: string;
    cwd?: string;
    developerInstructions?: string;
  },
): CodexPartialTurnExtraction | null {
  let currentTurnId = opts.requireTerminal ? '' : expectedTurnId;
  let startedAtMs = opts.startedAtMs ?? 0;
  let terminalAtMs = 0;
  let status: CodexTerminalStatus | null = null;
  let abortReason: string | undefined;
  let terminalErrorType: CodexExtractedTranscriptTurn['terminalErrorType'];
  let sawTerminal = false;
  let sawSubmittedUserMessage = false;
  let finalText: string | undefined;
  let model = opts.model ?? 'unknown';
  let cwd = opts.cwd;
  let developerInstructions = opts.developerInstructions;
  const blobToUri = opts.blobToUri;
  // Default both when blobToUri is set without mode.
  const uploadMode = opts.uploadMode ?? (blobToUri ? 'all' : 'none');
  let submittedPrompt: string | undefined;
  let delegatedPrompt: string | undefined;
  const promptParts: string[] = [];
  const inputMessages: JsonValue[] = [];
  const stepEnvelopes: StepEnvelope[] = [];
  const unmatchedTokenUsages: CodexTranscriptUsage[] = [];
  const toolSteps = new Map<string, StepEnvelope>();
  const webSearchStarts = new Map<string, number>();
  const webSearchEnds = new Map<string, number>();
  let currentStep: StepEnvelope | null = null;
  let lastUsage: CodexTranscriptUsage | undefined;
  let lastActivityAtMs = opts.nextStepStartedAtMs ?? 0;
  let lastCumulativeTokenTotal = opts.lastCumulativeTokenTotal;

  const beginStep = (timestamp: number, source: CodexTranscriptSourceRecord): StepEnvelope => {
    if (!currentStep) {
      const previous = stepEnvelopes.at(-1);
      if (previous?.llmClosed) previous.followedByAnotherWave = true;
      currentStep = {
        step: {
          startedAtMs: timestamp,
          responseAtMs: timestamp,
          hasResponseEvidence: false,
          completedAtMs: timestamp,
          assistantParts: [],
          tools: [],
        },
        sourceRange: {
          startOffset: source.startOffset,
          endOffset: source.endOffset,
        },
        llmClosed: false,
        followedByAnotherWave: false,
      };
    }
    return currentStep;
  };

  const touchStep = (envelope: StepEnvelope, source: CodexTranscriptSourceRecord): void => {
    envelope.sourceRange.startOffset = Math.min(envelope.sourceRange.startOffset, source.startOffset);
    envelope.sourceRange.endOffset = Math.max(envelope.sourceRange.endOffset, source.endOffset);
  };

  const stepToolsComplete = (step: CodexTranscriptStep): boolean => (
    step.tools.length > 0 && step.tools.every(tool => tool.completedAtMs !== undefined)
  );

  const flushCurrentStep = (force = false): void => {
    if (!currentStep) return;
    const step = currentStep.step;
    if (force || step.assistantParts.length > 0 || step.tools.length > 0 || step.finalText) {
      currentStep.lastCumulativeTokenTotal = lastCumulativeTokenTotal;
      stepEnvelopes.push(currentStep);
    }
    currentStep = null;
  };
  // TypeScript cannot infer mutations made by beginStep/flushCurrentStep through
  // their closures, so read the mutable step through an explicitly typed getter.
  const activeStep = (): StepEnvelope | null => currentStep;
  // Include interleaved messages in the same checkpoint range as the
  // preceding step, even if its token count or tool result arrives later.
  const appendInput = (message: JsonValue, source: CodexTranscriptSourceRecord): void => {
    const previous = activeStep() ?? stepEnvelopes.at(-1);
    if (!previous) {
      inputMessages.push(message);
      return;
    }
    (previous.step.exchange ??= []).push({ input: message });
    touchStep(previous, source);
  };
  const appendPrompt = (value: string | undefined): void => {
    if (!value || promptParts.includes(value)) return;
    promptParts.push(value);
  };
  const markActivity = (timestamp: number): void => {
    if (timestamp > 0) lastActivityAtMs = timestamp;
  };

  for (const source of records) {
    const record = source.record;
    const payload = asRecord(record.payload);
    if (!payload) continue;
    const timestamp = timestampMs(record, Date.now());

    if (record.type === 'turn_context') {
      const turnId = stringValue(payload.turn_id);
      if (turnId !== expectedTurnId) continue;
      currentTurnId = turnId;
      startedAtMs ||= timestamp;
      markActivity(timestamp);
      model = stringValue(payload.model) ?? model;
      cwd = stringValue(payload.cwd) ?? cwd;
      developerInstructions = stringValue(payload.developer_instructions) ?? developerInstructions;
      continue;
    }

    if (record.type === 'event_msg' && payload.type === 'task_started') {
      const turnId = stringValue(payload.turn_id);
      if (turnId === expectedTurnId) {
        currentTurnId = turnId;
        startedAtMs ||= timestamp;
        markActivity(timestamp);
      }
      continue;
    }

    if (currentTurnId !== expectedTurnId) continue;

    if (record.type === 'token_usage_record') {
      const turnId = stringValue(payload.turn_id);
      const responseId = stringValue(payload.response_id);
      const envelope = activeStep();
      if ((!turnId || turnId === expectedTurnId) && responseId && envelope?.step.hasResponseEvidence) {
        envelope.step.verifiedResponse = envelope.step.verifiedResponse === undefined
          && !!meta?.threadId && payload.thread_id === meta.threadId && turnId === expectedTurnId
          && (payload.session_id == null || payload.session_id === meta.rootSessionId);
        envelope.step.responseId = responseId;
        touchStep(envelope, source);
      }
      continue;
    }

    if (record.type === 'event_msg') {
      if (payload.type === 'item_completed' && payload.turn_id === expectedTurnId) {
        const item = asRecord(payload.item);
        if (item?.type === 'UserMessage') submittedPrompt ??= extractMessageText(item.content, '');
        continue;
      }
      if (payload.type === 'user_message') {
        submittedPrompt ??= stringValue(payload.message);
        sawSubmittedUserMessage = true;
        markActivity(timestamp);
        continue;
      }
      if (payload.type === 'agent_message') {
        const active = activeStep();
        if (active && stepToolsComplete(active.step)) flushCurrentStep();
        const message = stringValue(payload.message);
        if (message) {
          const next = beginStep(lastActivityAtMs || timestamp, source);
          touchStep(next, source);
          const nextStep = next.step;
          nextStep.responseAtMs = timestamp;
          nextStep.hasResponseEvidence = true;
          appendAssistantPart(nextStep, message, payload.phase);
        }
        markActivity(timestamp);
        continue;
      }
      if (payload.type === 'web_search_start') {
        const callId = stringValue(payload.call_id);
        if (callId) webSearchStarts.set(callId, timestamp);
        const active = activeStep();
        if (active && stepToolsComplete(active.step)) flushCurrentStep();
        const next = beginStep(lastActivityAtMs || timestamp, source);
        touchStep(next, source);
        const nextStep = next.step;
        nextStep.responseAtMs = timestamp;
        nextStep.hasResponseEvidence = true;
        markActivity(timestamp);
        continue;
      }
      if (payload.type === 'web_search_end') {
        const callId = stringValue(payload.call_id);
        if (callId) {
          webSearchEnds.set(callId, timestamp);
          const envelope = toolSteps.get(callId);
          const step = envelope?.step;
          const tool = step?.tools.find(candidate => candidate.callId === callId);
          if (tool) {
            tool.completedAtMs = timestamp;
            step!.completedAtMs = Math.max(step!.completedAtMs, timestamp);
            touchStep(envelope!, source);
          }
        }
        continue;
      }
      if (payload.type === 'token_count') {
        const usage = extractLastTokenUsage(payload.info);
        if (!usage) continue;
        const cumulativeTokenTotal = extractCumulativeTokenTotal(payload.info);
        const repeatedSnapshot = cumulativeTokenTotal !== undefined
          && lastCumulativeTokenTotal !== undefined
          && cumulativeTokenTotal === lastCumulativeTokenTotal;
        const envelope = activeStep();
        if (envelope?.step.hasResponseEvidence) {
          if (repeatedSnapshot) {
            // A repeated cumulative total reports no new accounting for this wave, so it
            // is not an authoritative close. Keep the wave open: closing here would
            // strand the next fresh sample in unmatchedTokenUsages and emit 0 for a wave
            // that really did consume tokens.
            envelope.step.completedAtMs = Math.max(envelope.step.completedAtMs, timestamp);
            touchStep(envelope, source);
            lastUsage = usage;
            markActivity(timestamp);
            continue;
          }
          envelope.step.tokenUsage = usage;
          envelope.step.completedAtMs = Math.max(envelope.step.completedAtMs, timestamp);
          envelope.llmClosed = true;
          touchStep(envelope, source);
          lastUsage = usage;
          if (cumulativeTokenTotal !== undefined) lastCumulativeTokenTotal = cumulativeTokenTotal;
          markActivity(timestamp);
          flushCurrentStep();
        } else {
          if (!repeatedSnapshot && !sameUsage(lastUsage, usage)) {
            // Do not shift an unanchored sample onto a later response wave.
            unmatchedTokenUsages.push(usage);
          }
          lastUsage = usage;
          if (cumulativeTokenTotal !== undefined) lastCumulativeTokenTotal = cumulativeTokenTotal;
          markActivity(timestamp);
        }
        continue;
      }
      if ((payload.type === 'task_complete' || payload.type === 'turn_aborted')
        && stringValue(payload.turn_id) === expectedTurnId) {
        status = payload.type === 'turn_aborted' ? 'interrupted' : 'completed';
        sawTerminal = true;
        terminalAtMs = timestamp;
        if (status === 'completed') finalText = stringValue(payload.last_agent_message);
        else if (typeof payload.reason === 'string' && ABORT_REASONS.has(payload.reason)) abortReason = payload.reason;
        // Intermediate error events may be retried. An interruption alone says
        // nothing about who cancelled the turn or whether a request failed.
        const error = asRecord(payload.error);
        if (abortReason === 'timeout') terminalErrorType = 'codex.turn_timeout';
        else if (error?.message || error?.codex_error_info) terminalErrorType = 'codex.turn_failed';
        break;
      }
      continue;
    }

    if (record.type !== 'response_item') continue;
    const itemType = stringValue(payload.type);
    const delegated = desktopPrompt(payload, expectedTurnId);
    if (delegated) {
      delegatedPrompt ??= delegated;
      inputMessages.push({ role: 'user', parts: [{ type: 'text', content: delegated }] });
      markActivity(timestamp);
      continue;
    }
    if (itemType === 'agent_message' && meta?.threadSource === 'subagent') {
      const recipient = stringValue(payload.recipient);
      const communicationMeta = asRecord(payload.internal_chat_message_metadata_passthrough);
      const messageTurnId = stringValue(communicationMeta?.turn_id);
      // Codex represents the initial parent → child delegation as an internal
      // agent_message rather than a user_message. Treat it as the child turn's
      // input only when it targets this child and belongs to this turn; child →
      // parent completion messages in root rollouts must not become prompts.
      if (
        (!meta.agentPath || !recipient || recipient === meta.agentPath)
        && (!messageTurnId || messageTurnId === expectedTurnId)
      ) {
        const message = transcriptInputMessage('user', payload.content);
        if (message) {
          appendInput(message, source);
          appendPrompt(extractMessageText(payload.content));
          sawSubmittedUserMessage = true;
          markActivity(timestamp);
        }
      }
      continue;
    }
    if (itemType === 'message') {
      const role = stringValue(payload.role);
      if (role === 'assistant') {
        const active = activeStep();
        if (active && stepToolsComplete(active.step)) flushCurrentStep();
        const envelope = beginStep(lastActivityAtMs || timestamp, source);
        touchStep(envelope, source);
        const step = envelope.step;
        step.responseId ??= stringValue(payload.id);
        step.responseAtMs = timestamp;
        step.hasResponseEvidence = true;
        const message = extractMessageText(payload.content);
        if (message) {
          appendAssistantPart(step, message, payload.phase);
        }
      } else if (role) {
        // Input entry: user / non-assistant roles → gen_ai.input.messages
        const message = transcriptInputMessage(
          role,
          payload.content,
          multimodalUploadIncludesInput(uploadMode) ? blobToUri : undefined,
          timestamp,
          source.startOffset,
        );
        if (message) {
          appendInput(message, source);
          if (role === 'user') {
            appendPrompt(extractMessageText(payload.content));
          }
        }
        markActivity(timestamp);
      }
      continue;
    }

    if (itemType === 'reasoning') {
      const active = activeStep();
      if (active && stepToolsComplete(active.step)) flushCurrentStep();
      const envelope = beginStep(lastActivityAtMs || timestamp, source);
      touchStep(envelope, source);
      const step = envelope.step;
      step.responseId ??= stringValue(payload.id);
      step.responseAtMs = timestamp;
      step.hasResponseEvidence = true;
      markActivity(timestamp);
      continue;
    }

    const call = transcriptToolCall(itemType, payload, timestamp);
    if (call) {
      const active = activeStep();
      if (active && stepToolsComplete(active.step)) flushCurrentStep();
      if (call.name === 'web_search') {
        call.startedAtMs = webSearchStarts.get(call.callId) ?? (lastActivityAtMs || timestamp);
        call.completedAtMs = webSearchEnds.get(call.callId) ?? timestamp;
      }
      const envelope = beginStep(lastActivityAtMs || call.startedAtMs, source);
      touchStep(envelope, source);
      const step = envelope.step;
      step.responseId ??= stringValue(payload.id);
      if (call.name !== 'web_search') {
        step.responseAtMs = step.tools.length === 0
          ? call.startedAtMs
          : Math.min(step.responseAtMs, call.startedAtMs);
        step.hasResponseEvidence = true;
      } else if (!step.hasResponseEvidence) {
        step.responseAtMs = call.name === 'web_search'
          ? call.completedAtMs ?? call.startedAtMs
          : call.startedAtMs;
        step.hasResponseEvidence = true;
      }
      call.sourceOffset = source.startOffset;
      step.tools.push(call);
      const exchange = step.exchange ??= [];
      exchange.push({ call });
      if (call.completedAtMs !== undefined) exchange.push({ result: call });
      toolSteps.set(call.callId, envelope);
      markActivity(call.completedAtMs ?? timestamp);
      continue;
    }

    // tool result → gen_ai.tool.call.result
    const toolOutput = transcriptToolOutput(
      itemType,
      payload,
      multimodalUploadIncludesInput(uploadMode) ? blobToUri : undefined,
      timestamp,
      source.startOffset,
    );
    if (!toolOutput) continue;
    const envelope = toolSteps.get(toolOutput.callId);
    if (!envelope) continue;
    const step = envelope.step;
    const tool = step.tools.find(candidate => candidate.callId === toolOutput.callId);
    if (!tool) continue;
    if (tool.completedAtMs === undefined) (step.exchange ??= []).push({ result: tool });
    tool.completedAtMs = timestamp;
    tool.output = toolOutput.output;
    step.completedAtMs = Math.max(step.completedAtMs, timestamp);
    touchStep(envelope, source);
    markActivity(timestamp);
  }

  if (opts.requireTerminal && (!status || !terminalAtMs)) return null;

  // The rollout also labels injected context as user input. Keep it in the LLM history only.
  const prompt = submittedPrompt ?? delegatedPrompt ?? promptParts.join('\n');
  const finalActiveStep = activeStep();
  if (finalActiveStep && stepToolsComplete(finalActiveStep.step)) flushCurrentStep();
  if (!status && !opts.requireTerminal) {
    if (stepEnvelopes.length === 0 && !prompt) return null;
    terminalAtMs = lastActivityAtMs || startedAtMs || Date.now();
    status = 'completed';
  } else if (status === 'completed') {
    let terminalEnvelope = activeStep() ?? stepEnvelopes.at(-1) ?? null;
    if (!terminalEnvelope) {
      const terminalSource = records.at(-1) ?? {
        startOffset: 0,
        endOffset: 0,
        record: {},
      };
      terminalEnvelope = beginStep(lastActivityAtMs || startedAtMs || terminalAtMs, terminalSource);
      terminalEnvelope.step.responseAtMs = terminalAtMs;
    }
    if (terminalEnvelope) {
      const step = terminalEnvelope.step;
      if (finalText) {
        if (step.assistantParts.at(-1)?.content === finalText) step.assistantParts.pop();
        step.finalText = finalText;
      }
      step.completedAtMs = terminalAtMs;
      if (terminalEnvelope === activeStep()) flushCurrentStep(true);
    }
  } else if (activeStep()) {
    activeStep()!.step.completedAtMs = terminalAtMs;
    flushCurrentStep();
  }

  const resolvedStatus = status ?? 'completed';
  const steps = stepEnvelopes.map(envelope => envelope.step);
  const promptReady = Boolean(
    prompt
    && (submittedPrompt || sawSubmittedUserMessage || steps.length > 0 || sawTerminal),
  );
  const turn: CodexExtractedTranscriptTurn = {
    sessionId: meta?.threadId || fallbackSessionId,
    transcriptTurnId: expectedTurnId,
    provider: meta?.provider ?? 'openai',
    model,
    status: resolvedStatus,
    ...(abortReason ? { abortReason } : {}),
    ...(terminalErrorType ? { terminalErrorType } : {}),
    startedAtMs: startedAtMs || terminalAtMs,
    terminalAtMs,
    ...(prompt ? { prompt } : {}),
    promptReady,
    inputMessages,
    ...(cwd ? { cwd } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
    ...(meta?.baseInstructions ? { baseInstructions: meta.baseInstructions } : {}),
    ...(meta?.toolDefinitions !== undefined ? { toolDefinitions: meta.toolDefinitions } : {}),
    steps,
    unmatchedTokenUsages,
  };
  const committedEnvelopes = sawTerminal
    ? stepEnvelopes
    : leadingIncrementallyCommittableSteps(stepEnvelopes);
  const committedTail = committedEnvelopes.at(-1);
  return {
    turn,
    committedStepCount: committedEnvelopes.length,
    committedStepRanges: committedEnvelopes.map(envelope => ({ ...envelope.sourceRange })),
    consumedEndOffset: committedTail?.sourceRange.endOffset ?? records[0]?.startOffset ?? 0,
    ...(committedTail ? { nextStepStartedAtMs: committedTail.step.completedAtMs } : {}),
    ...(committedTail?.lastCumulativeTokenTotal !== undefined
      ? { lastCumulativeTokenTotal: committedTail.lastCumulativeTokenTotal }
      : {}),
  };
}

function leadingIncrementallyCommittableSteps(envelopes: StepEnvelope[]): StepEnvelope[] {
  const committed: StepEnvelope[] = [];
  for (const envelope of envelopes) {
    if (!envelope.llmClosed) break;
    const toolsComplete = envelope.step.tools.length > 0
      && envelope.step.tools.every(tool => tool.completedAtMs !== undefined);
    if (!toolsComplete && !envelope.followedByAnotherWave) break;
    committed.push(envelope);
  }
  return committed;
}

function toSourceRecords(records: Record<string, unknown>[]): CodexTranscriptSourceRecord[] {
  return records.map((record, index) => ({
    startOffset: index,
    endOffset: index + 1,
    record,
  }));
}

export function sessionIdFromTranscriptPath(filePath: string): string {
  const base = path.basename(filePath, '.jsonl');
  const match = base.match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/i);
  return match?.[1] ?? base;
}

function appendAssistantPart(step: CodexTranscriptStep, content: string, phase: unknown): void {
  const visible = isAssistantUpdate(phase);
  if (visible) {
    const exchange = step.exchange ??= [];
    const previous = exchange.at(-1);
    if (!previous || !('text' in previous) || previous.text !== content) exchange.push({ text: content });
  }
  // A legacy agent_message can mirror the same response_item without its phase.
  const last = step.assistantParts.at(-1);
  if (last?.content === content) {
    if (visible) last.type = 'text';
    return;
  }
  step.assistantParts.push({ type: visible ? 'text' : 'reasoning', content });
}

function transcriptToolCall(
  itemType: string | undefined,
  payload: Record<string, unknown>,
  timestamp: number,
): CodexTranscriptTool | null {
  if (itemType === 'web_search_call') {
    const callId = stringValue(payload.call_id) ?? stringValue(payload.id) ?? `web_search:${timestamp}`;
    return {
      callId,
      name: 'web_search',
      input: toJsonValue(parseMaybeJson(payload.action)),
      startedAtMs: timestamp,
      output: toJsonValue({
        ...(payload.status !== undefined ? { status: payload.status } : {}),
        ...(payload.action !== undefined ? { action: parseMaybeJson(payload.action) } : {}),
      }),
      completedAtMs: timestamp,
    };
  }
  if (itemType !== 'function_call' && itemType !== 'custom_tool_call' && itemType !== 'tool_search_call') return null;
  const callId = stringValue(payload.call_id) ?? stringValue(payload.id);
  if (!callId) return null;
  const name = stringValue(payload.name) ?? (itemType === 'tool_search_call' ? 'tool_search' : 'unknown');
  const rawInput = itemType === 'custom_tool_call' ? payload.input : payload.arguments;
  return {
    callId,
    name,
    input: normalizeToolInput(name, parseMaybeJson(rawInput)),
    startedAtMs: timestamp,
  };
}

function transcriptToolOutput(
  itemType: string | undefined,
  payload: Record<string, unknown>,
  blobToUri: BlobToUriFn | undefined,
  timestampMs: number,
  recordOffset?: number,
): { callId: string; output?: JsonValue } | null {
  if (itemType !== 'function_call_output' && itemType !== 'custom_tool_call_output' && itemType !== 'tool_search_output') return null;
  const callId = stringValue(payload.call_id) ?? stringValue(payload.id);
  if (!callId) return null;
  if (itemType === 'tool_search_output') {
    return {
      callId,
      output: toJsonValue({
        ...(payload.status !== undefined ? { status: payload.status } : {}),
        ...(payload.execution !== undefined ? { execution: payload.execution } : {}),
        ...(payload.tools !== undefined ? { tools: parseMaybeJson(payload.tools) } : {}),
      }),
    };
  }
  // Tool results may include input_image parts.
  if (Array.isArray(payload.output)) {
    const parts = extractMessageParts(payload.output, blobToUri, timestampMs, recordOffset);
    return { callId, output: parts as unknown as JsonValue };
  }
  return { callId, output: toJsonValue(parseMaybeJson(payload.output)) };
}

function normalizeToolInput(name: string, value: unknown): JsonValue | undefined {
  const input = toJsonValue(value);
  const record = asRecord(value);
  if (name === 'Bash' || name === 'exec_command') {
    const command = stringValue(record?.command) ?? stringValue(record?.cmd);
    if (!command) return input;
    return {
      command,
      ...(stringValue(record?.workdir) ? { workdir: stringValue(record?.workdir)! } : {}),
    };
  }
  if (name === 'apply_patch' && typeof value === 'string') return { command: value };
  return input;
}

type TranscriptMessagePart =
  | { type: 'text'; content: string }
  | UriPart;

/** Codex content blocks → GenAI parts (text + uri). */
export function transcriptInputMessage(
  role: string,
  content: unknown,
  blobToUri?: BlobToUriFn,
  timestampMs = 0,
  recordOffset?: number,
): JsonValue | null {
  const parts = extractMessageParts(content, blobToUri, timestampMs, recordOffset);
  return parts.length > 0 ? { role, parts } as unknown as JsonValue : null;
}

function extractMessageParts(
  content: unknown,
  blobToUri: BlobToUriFn | undefined,
  timestampMs: number,
  recordOffset?: number,
): TranscriptMessagePart[] {
  if (typeof content === 'string' && content) {
    return [{ type: 'text', content }];
  }
  if (!Array.isArray(content)) return [];

  const parts: TranscriptMessagePart[] = [];
  let multimodalCount = 0;
  let hasUriPart = false;
  for (let partIndex = 0; partIndex < content.length; partIndex++) {
    const item = content[partIndex];
    if (typeof item === 'string' && item) {
      parts.push({ type: 'text', content: item });
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    const type = stringValue(record.type);

    if (type === 'input_text' || type === 'text' || type === 'output_text') {
      const text = stringValue(record.text);
      if (text) parts.push({ type: 'text', content: text });
      continue;
    }

    if (type === 'input_image') {
      if (!blobToUri) continue;
      if (multimodalCount >= MAX_MULTIMODAL_PARTS) continue;
      // Only inline data URLs (Codex persists images as base64).
      // Local paths / remote URLs are intentionally ignored — never emit file://.
      const url = stringValue(record.image_url) ?? stringValue(record.url) ?? '';
      const dataMatch = url.match(/^data:([^;]+);base64,(.+)$/s);
      if (!dataMatch?.[2]) continue;
      const result = blobToUri({
        content: dataMatch[2],
        mime_type: dataMatch[1] || 'image/unknown',
        modality: 'image',
        time_unix_ms: Math.max(0, timestampMs),
        ...(typeof recordOffset === 'number' ? { reuseKey: `${recordOffset}:${partIndex}` } : {}),
      });
      if (!result) continue;
      multimodalCount++;
      hasUriPart = true;
      parts.push({
        type: 'uri',
        mime_type: result.mime_type,
        modality: 'image',
        uri: result.uri,
      });
    }
  }
  return hasUriPart ? collapseCodexImageWrappers(parts) : parts;
}

/**
 * Codex wraps each inline image as three content blocks:
 *   input_text `<image …>` + input_image + input_text `</image>`
 * After uri conversion, drop only that exact wrapper pair and keep the uri.
 * Non-matching text (user prompt, files-mentioned, malformed wrappers) is left alone.
 */
function collapseCodexImageWrappers(parts: TranscriptMessagePart[]): TranscriptMessagePart[] {
  const out: TranscriptMessagePart[] = [];
  let i = 0;
  while (i < parts.length) {
    const open = parts[i];
    const mid = parts[i + 1];
    const close = parts[i + 2];
    if (
      open?.type === 'text'
      && mid?.type === 'uri'
      && mid.modality === 'image'
      && close?.type === 'text'
      && isCodexImageOpenTag(open.content)
      && isCodexImageCloseTag(close.content)
    ) {
      out.push(mid);
      i += 3;
      continue;
    }
    out.push(open);
    i += 1;
  }
  return out;
}

function isCodexImageOpenTag(text: string): boolean {
  return /^<image\b[^>]*>\s*$/.test(text.trim());
}

function isCodexImageCloseTag(text: string): boolean {
  return /^<\/image>\s*$/.test(text.trim());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readInstructionText(value: unknown): string | undefined {
  const record = asRecord(value);
  return stringValue(record?.text) ?? stringValue(value);
}

function extractMessageText(content: unknown, separator = '\n'): string | undefined {
  if (typeof content === 'string' && content) return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap(item => {
    if (typeof item === 'string') return [item];
    const record = asRecord(item);
    const type = stringValue(record?.type);
    if (type === 'input_image' || type === 'image_url') return [];
    return stringValue(record?.text) ? [stringValue(record?.text)!] : [];
  });
  return parts.length > 0 ? parts.join(separator) : undefined;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) return value.flatMap(item => {
    const json = toJsonValue(item);
    return json === undefined ? [] : [json];
  });
  const record = asRecord(value);
  if (!record) return undefined;
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(record)) {
    const json = toJsonValue(item);
    if (json !== undefined) output[key] = json;
  }
  return output;
}

function extractLastTokenUsage(value: unknown): CodexTranscriptUsage | undefined {
  const info = asRecord(value);
  const raw = asRecord(info?.last_token_usage);
  if (!raw) return undefined;
  const inputTokens = numberValue(raw.input_tokens);
  const outputTokens = numberValue(raw.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedInputTokens = numberValue(raw.cached_input_tokens) ?? 0;
  const cacheCreationTokens = readCacheCreationTokens(raw);
  const totalTokens = numberValue(raw.total_tokens);
  const reasoningOutputTokens = numberValue(raw.reasoning_output_tokens);
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    totalTokens: totalTokens && totalTokens > 0 ? totalTokens : inputTokens + outputTokens,
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

function extractCumulativeTokenTotal(value: unknown): number | undefined {
  const info = asRecord(value);
  const totalUsage = asRecord(info?.total_token_usage);
  return numberValue(totalUsage?.total_tokens);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sameUsage(left: CodexTranscriptUsage | undefined, right: CodexTranscriptUsage): boolean {
  return left !== undefined
    && left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.cachedInputTokens === right.cachedInputTokens
    && left.cacheCreationTokens === right.cacheCreationTokens
    && left.reasoningOutputTokens === right.reasoningOutputTokens
    && left.totalTokens === right.totalTokens;
}

const MAX_HISTORY_MESSAGE_BYTES = 128 * 1024;

/** Rebuild only model-visible items. Event messages mirror response items. */
export function extractCodexHistory(
  records: CodexTranscriptSourceRecord[], names: ReadonlyMap<number, string>,
): JsonValue[] {
  const messages: JsonValue[] = [];
  const starts: number[] = [];
  let turn: string | undefined;
  let start: number | undefined;
  const append = (item: Record<string, unknown>, offset?: number): void => {
    const type = stringValue(item.type);
    const role = stringValue(item.role);
    if (type === 'message' && role) {
      const message = transcriptInputMessage(role, item.content);
      if (message) messages.push(message);
      return;
    }
    if (type === 'web_search_call') return;
    const call = transcriptToolCall(type, item, 0);
    if (call) {
      const name = offset === undefined ? call.name : names.get(offset) ?? call.name;
      const part = { type: 'tool_call', id: call.callId, name, arguments: call.input ?? null };
      const last = asRecord(messages.at(-1));
      if (last?.role === 'assistant' && Array.isArray(last.parts)) last.parts.push(part);
      else messages.push({ role: 'assistant', parts: [part] });
      return;
    }
    const result = transcriptToolOutput(type, item, undefined, 0);
    if (result) messages.push({ role: 'tool', parts: [{
      type: 'tool_call_response', id: result.callId, response: result.output ?? null,
    }] });
  };
  for (const { record, startOffset } of records) {
    const payload = asRecord(record.payload);
    if (!payload) continue;
    if (record.type === 'session_meta') return [];
    if (record.type === 'turn_context' || (record.type === 'event_msg' && payload.type === 'task_started')) {
      const id = stringValue(payload.turn_id);
      if (id && turn !== id) {
        start = messages.length;
        turn = id;
      }
    } else if (record.type === 'response_item') {
      const prompt = turn && desktopPrompt(payload, turn);
      if ((payload.role === 'user' || prompt) && start !== undefined) {
        starts.push(start);
        start = undefined;
      }
      if (prompt) messages.push({ role: 'user', parts: [{ type: 'text', content: prompt }] });
      else append(payload, startOffset);
    } else if (record.type === 'compacted') {
      messages.length = starts.length = 0;
      start = undefined;
      if (Array.isArray(payload.replacement_history)) {
        for (const item of payload.replacement_history) {
          const row = asRecord(item);
          if (row) append(row);
        }
      }
    } else if (record.type === 'event_msg' && payload.type === 'thread_rolled_back') {
      const count = payload.num_turns;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || count > starts.length) return [];
      messages.length = starts[starts.length - count]!;
      starts.length -= count;
      start = undefined;
    }
  }

  // Budget only visible messages. Keep whole turns so calls stay with their results.
  let bytes = 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(messages[i])) + 1;
    if (bytes > MAX_HISTORY_MESSAGE_BYTES) {
      return messages.slice(starts.find(offset => offset > i) ?? messages.length);
    }
  }
  return messages;
}
