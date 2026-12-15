import * as path from 'node:path';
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
  CodexTranscriptCompression,
  CodexContextReplacement,
} from './codex-transcript-types.js';
import { timestampMs } from './codex-transcript-utils.js';
import { codexAdditionalToolsMessage, codexContextReplacement } from './codex-context-replacement.js';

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
  const toolDefinitions = Array.isArray(payload.dynamic_tools)
    ? toJsonValue(payload.dynamic_tools)
    : undefined;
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
    ...(stringValue(asRecord(payload.context_window)?.window_id)
      ? { contextWindowId: stringValue(asRecord(payload.context_window)?.window_id) } : {}),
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

interface StepEnvelope {
  step: CodexTranscriptStep;
  sourceRange: CodexTranscriptSourceRange;
  llmClosed: boolean;
  followedByAnotherWave: boolean;
  lastCumulativeTokenTotal?: number;
}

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
  let sawTerminal = false;
  let sawSubmittedUserMessage = false;
  let finalText: string | undefined;
  let model = opts.model ?? 'unknown';
  let cwd = opts.cwd;
  let developerInstructions = opts.developerInstructions;
  const blobToUri = opts.blobToUri;
  // Default both when blobToUri is set without mode.
  const uploadMode = opts.uploadMode ?? (blobToUri ? 'all' : 'none');
  let prompt: string | undefined;
  const promptParts: string[] = [];
  const inputMessages: JsonValue[] = [];
  const initialLegacyPrompts = new Set<string>();
  const stepEnvelopes: StepEnvelope[] = [];
  const unmatchedTokenUsages: CodexTranscriptUsage[] = [];
  const toolSteps = new Map<string, StepEnvelope>();
  const webSearchStarts = new Map<string, number>();
  const webSearchEnds = new Map<string, number>();
  let currentStep: StepEnvelope | null = null;
  let lastUsage: CodexTranscriptUsage | undefined;
  let lastActivityAtMs = opts.nextStepStartedAtMs ?? 0;
  let lastCumulativeTokenTotal = opts.lastCumulativeTokenTotal;
  const compressions: CodexTranscriptCompression[] = [];
  let contextResetId: string | undefined;
  let contextReplacement: CodexContextReplacement | undefined;
  let additionalInputMessages: JsonValue[] = [];
  let compactedPayload: Record<string, unknown> | null = null;
  let contextTokensAfter: number | undefined;
  let contextWindowSize: number | undefined;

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
          reasoning: [],
          tools: [],
          ...(contextResetId ? { contextResetId } : {}),
          ...(contextReplacement ? { contextReplacement } : {}),
          ...(additionalInputMessages.length ? { additionalInputMessages } : {}),
        },
        sourceRange: {
          startOffset: source.startOffset,
          endOffset: source.endOffset,
        },
        llmClosed: false,
        followedByAnotherWave: false,
      };
      contextResetId = undefined;
      contextReplacement = undefined;
      additionalInputMessages = [];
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
    if (force || step.reasoning.length > 0 || step.tools.length > 0 || step.finalText) {
      currentStep.lastCumulativeTokenTotal = lastCumulativeTokenTotal;
      stepEnvelopes.push(currentStep);
    }
    currentStep = null;
  };
  // TypeScript cannot infer mutations made by beginStep/flushCurrentStep through
  // their closures, so read the mutable step through an explicitly typed getter.
  const activeStep = (): StepEnvelope | null => currentStep;
  const isAdditionalInput = (): boolean => Boolean(
    contextResetId || activeStep() || stepEnvelopes.length > 0 || opts.nextStepStartedAtMs !== undefined,
  );
  const appendInputMessage = (message: JsonValue): void => {
    // A message is either part of the initial request or input to a later
    // wave. Putting it in both leaks future input into earlier requests and
    // re-appends it when resuming from a compacted baseline.
    (isAdditionalInput() ? additionalInputMessages : inputMessages).push(message);
  };
  const appendPrompt = (value: string | undefined): void => {
    if (!value || promptParts.includes(value)) return;
    promptParts.push(value);
    prompt = promptParts.join('\n');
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

    if (record.type === 'compacted') {
      // This durable rewrite may contain an encrypted compaction item. Preserve
      // its identity without appending the old tools to the replacement context.
      flushCurrentStep();
      compactedPayload = payload;
      contextResetId = stringValue(payload.window_id) ?? `compacted:${source.startOffset}`;
      contextReplacement = codexContextReplacement(payload, contextResetId, transcriptInputMessage);
      additionalInputMessages = [];
      contextTokensAfter = undefined;
      markActivity(timestamp);
      continue;
    }

    if (record.type === 'token_usage_record') {
      const turnId = stringValue(payload.turn_id);
      const responseId = stringValue(payload.response_id);
      const envelope = activeStep();
      if ((!turnId || turnId === expectedTurnId) && responseId && envelope?.step.hasResponseEvidence) {
        envelope.step.responseId = responseId;
        touchStep(envelope, source);
      }
      continue;
    }

    if (record.type === 'event_msg') {
      const item = asRecord(payload.item);
      if (payload.type === 'item_completed' && item?.type === 'ContextCompaction'
        && stringValue(payload.turn_id) === expectedTurnId) {
        const id = stringValue(item.id);
        if (id) {
          const usage = asRecord(asRecord(compactedPayload?.latest_token_usage_record)?.usage);
          const completedAtMs = numberValue(payload.completed_at_ms) ?? timestamp;
          const started = numberValue(payload.started_at_ms);
          compressions.push({ id, completedAtMs,
            ...(contextReplacement ? { replacement: contextReplacement } : {}),
            ...(started !== undefined && started >= 0 && started < completedAtMs ? { startedAtMs: started } : {}),
            ...(contextTokensAfter !== undefined ? { contextTokensAfter } : {}),
            ...(contextWindowSize !== undefined ? { windowSize: contextWindowSize } : {}),
            ...(numberValue(usage?.input_tokens) !== undefined ? { inputTokens: numberValue(usage?.input_tokens) } : {}),
            ...(numberValue(usage?.output_tokens) !== undefined ? { outputTokens: numberValue(usage?.output_tokens) } : {}),
          });
          if (contextReplacement) contextReplacement.operationId = id;
          markActivity(completedAtMs);
        }
        compactedPayload = null;
        continue;
      }
      if (payload.type === 'user_message') {
        const message = stringValue(payload.message);
        appendPrompt(message);
        if (message && !isAdditionalInput()) initialLegacyPrompts.add(message);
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
          if (nextStep.reasoning[nextStep.reasoning.length - 1] !== message) {
            nextStep.reasoning.push(message);
          }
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
        const info = asRecord(payload.info);
        if (compactedPayload && usage.inputTokens === 0 && usage.outputTokens === 0) {
          // recompute_token_usage publishes a context estimate after installation,
          // with the billing cumulative total unchanged. It is not an LLM wave.
          contextTokensAfter = usage.totalTokens;
          contextWindowSize = numberValue(info?.model_context_window);
          continue;
        }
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
          // Codex TokenUsage::tokens_in_context_window reads the native last
          // total. The billing fallback and post-install recount aren't that signal.
          const tokensUsed = numberValue(asRecord(info?.last_token_usage)?.total_tokens);
          if (tokensUsed !== undefined && tokensUsed > 0 && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
            envelope.step.responseContext = { tokensUsed, windowSize: numberValue(info?.model_context_window) };
          }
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
      if (payload.type === 'task_complete' && stringValue(payload.turn_id) === expectedTurnId) {
        status = 'completed';
        sawTerminal = true;
        terminalAtMs = timestamp;
        finalText = stringValue(payload.last_agent_message);
        break;
      }
      if (payload.type === 'turn_aborted' && stringValue(payload.turn_id) === expectedTurnId) {
        status = 'interrupted';
        sawTerminal = true;
        terminalAtMs = timestamp;
        break;
      }
      continue;
    }

    if (record.type !== 'response_item') continue;
    const itemType = stringValue(payload.type);
    if (itemType === 'additional_tools') {
      const message = codexAdditionalToolsMessage(payload);
      if (!message) continue;
      appendInputMessage(message);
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
          appendInputMessage(message);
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
        if (message && step.reasoning[step.reasoning.length - 1] !== message) {
          step.reasoning.push(message);
        }
        const nativeMessage = transcriptInputMessage('assistant', payload.content);
        if (nativeMessage) (step.nativeAssistantMessages ??= []).push(nativeMessage);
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
          appendInputMessage(message);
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
      step.tools.push(call);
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
    tool.completedAtMs = timestamp;
    tool.output = toolOutput.output;
    if (typeof payload.output === 'string') tool.nativeOutput = payload.output;
    step.completedAtMs = Math.max(step.completedAtMs, timestamp);
    touchStep(envelope, source);
    markActivity(timestamp);
  }

  if (opts.requireTerminal && (!status || !terminalAtMs)) return null;

  const finalActiveStep = activeStep();
  if (finalActiveStep && stepToolsComplete(finalActiveStep.step)) flushCurrentStep();
  if (!status && !opts.requireTerminal) {
    if (stepEnvelopes.length === 0 && !prompt && compressions.length === 0) return null;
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
        if (step.reasoning[step.reasoning.length - 1] === finalText) step.reasoning.pop();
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
    && (sawSubmittedUserMessage || steps.length > 0 || sawTerminal),
  );
  const turn: CodexExtractedTranscriptTurn = {
    sessionId: meta?.threadId || fallbackSessionId,
    transcriptTurnId: expectedTurnId,
    provider: meta?.provider ?? 'openai',
    model,
    status: resolvedStatus,
    startedAtMs: startedAtMs || terminalAtMs,
    terminalAtMs,
    ...(prompt ? { prompt } : {}),
    promptReady,
    inputMessages: inputMessages.length || initialLegacyPrompts.size === 0
      ? inputMessages
      : [{ role: 'user', parts: [{ type: 'text', content: [...initialLegacyPrompts].join('\n') }] }],
    ...(cwd ? { cwd } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
    ...(meta?.baseInstructions ? { baseInstructions: meta.baseInstructions } : {}),
    ...(meta?.toolDefinitions !== undefined ? { toolDefinitions: meta.toolDefinitions } : {}),
    ...(meta?.contextWindowId ? { contextWindowId: meta.contextWindowId } : {}),
    steps,
    ...(compressions.length > 0 ? { compressions } : {}),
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
    nativeInput: toJsonValue(parseMaybeJson(rawInput)),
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

function extractMessageText(content: unknown): string | undefined {
  if (typeof content === 'string' && content) return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap(item => {
    if (typeof item === 'string') return [item];
    const record = asRecord(item);
    const type = stringValue(record?.type);
    if (type === 'input_image' || type === 'image_url') return [];
    return stringValue(record?.text) ? [stringValue(record?.text)!] : [];
  });
  return parts.length > 0 ? parts.join('\n') : undefined;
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
  const cacheCreationTokens = numberValue(raw.cache_creation_input_tokens) ?? 0;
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
