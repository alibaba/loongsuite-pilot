// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * Codex Hook entry point.
 *
 * Codex rollout transcripts are the single telemetry source of truth. Early
 * lifecycle hooks publish the effective CODEX_HOME so the transcript tailer
 * can discover task-scoped session roots; Stop remains a best-effort wakeup.
 * This process never parses a transcript, accumulates Hook events, or writes
 * telemetry JSONL.
 * Also records the Node-side duration of this run into the self-monitoring
 * spool file (shared/hook-metrics.mjs).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { decodePayload } from './shared/decode-payload.mjs';
import { logHookError } from './shared/error-logger.mjs';
import { loadWorkspacePolicy } from './shared/workspace-privacy.mjs';
import { recordUpstreamContextOnce } from './shared/upstream-context.mjs';
import {
  collectResourceAttributesFromEnv,
  parseSpanAttributesFromEnv,
} from './shared/resource-context.mjs';

const AGENT_ID = 'codex';
const RESOURCE_ATTRIBUTES = collectResourceAttributesFromEnv(process.env, { agentId: AGENT_ID });
const RESOURCE_ATTRIBUTE_FIELDS = Object.keys(RESOURCE_ATTRIBUTES).length > 0
  ? { resourceAttributes: RESOURCE_ATTRIBUTES }
  : {};

function pilotDataDir() {
  return process.env.LOONGSUITE_PILOT_DATA_DIR || path.join(os.homedir(), '.loongsuite-pilot');
}

function tryReadStdin(metadataOnly) {
  try {
    // decodePayload strips the BOM and repairs double-encoded UTF-8->GBK
    // Chinese text (this correction moved from the PS side into node).
    const input = decodePayload(fs.readFileSync(0)).trim();
    if (!input) return {};
    const value = JSON.parse(input);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    logHookError({
      agentId: AGENT_ID,
      stage: 'stdin_parse',
      errorType: 'STDIN_PARSE_ERROR',
      errorMessage: metadataOnly ? 'Invalid Codex Hook JSON' : (error instanceof Error ? error.message : String(error)),
    });
    return {};
  }
}

function safePathPart(value) {
  return path.basename(String(value)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown';
}

function sessionDirFromTranscriptPath(transcriptPath, codexHome) {
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
  const fileName = path.basename(transcriptPath);
  if (!fileName.startsWith('rollout-') || !fileName.endsWith('.jsonl')) return null;

  const dayDir = path.dirname(transcriptPath);
  const monthDir = path.dirname(dayDir);
  const yearDir = path.dirname(monthDir);
  const sessionDir = path.dirname(yearDir);
  if (
    !/^\d{4}$/.test(path.basename(yearDir))
    || !/^(0[1-9]|1[0-2])$/.test(path.basename(monthDir))
    || !/^(0[1-9]|[12]\d|3[01])$/.test(path.basename(dayDir))
    || path.basename(sessionDir) !== 'sessions'
  ) {
    return null;
  }

  const relative = path.relative(codexHome, sessionDir);
  const parts = relative.split(path.sep);
  const supportedLayout = relative === 'sessions'
    || (parts.length === 3 && parts[0] === 'u' && parts[1] && parts[2] === 'sessions');
  return supportedLayout ? sessionDir : null;
}

function writeAtomicJson(directory, fileName, payload, {
  writeStage,
  writeErrorType,
  cleanupStage,
  cleanupErrorType,
}) {
  const marker = path.join(directory, fileName);
  const temporary = path.join(directory, `.${fileName}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(payload), 'utf8');
    try {
      fs.renameSync(temporary, marker);
    } catch (renameError) {
      // Windows rename does not replace an existing destination. Hook events
      // may repeat for one session/turn, so remove the stale marker and retry.
      if (!['EEXIST', 'EPERM'].includes(renameError?.code)) throw renameError;
      fs.rmSync(marker, { force: true });
      fs.renameSync(temporary, marker);
    }
  } catch (error) {
    logHookError({
      agentId: AGENT_ID,
      stage: writeStage,
      errorType: writeErrorType,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    try { fs.unlinkSync(temporary); } catch (cleanupError) {
      logHookError({
        agentId: AGENT_ID,
        stage: cleanupStage,
        errorType: cleanupErrorType,
        errorMessage: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
  }
}

function writeTurnSpanContext(input) {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const turnId = typeof input.turn_id === 'string' ? input.turn_id : '';
  if (!sessionId || !turnId) return;

  const spanAttributes = parseSpanAttributesFromEnv(process.env, { agentId: AGENT_ID });
  if (Object.keys(spanAttributes).length === 0) return;

  const directory = path.join(pilotDataDir(), 'state', 'codex', 'transcript-span-contexts');
  const fileName = `${safePathPart(sessionId)}--${safePathPart(turnId)}.json`;
  writeAtomicJson(directory, fileName, {
    session_id: sessionId,
    turn_id: turnId,
    spanAttributes,
    received_at: new Date().toISOString(),
  }, {
    writeStage: 'span_context_write',
    writeErrorType: 'SPAN_CONTEXT_WRITE_ERROR',
    cleanupStage: 'span_context_cleanup',
    cleanupErrorType: 'SPAN_CONTEXT_CLEANUP_ERROR',
  });
}

function writeWakeupMarker(input, hookEvent, metadataOnly) {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  if (!sessionId) return;
  const configuredCodexHome = typeof process.env.CODEX_HOME === 'string'
    ? process.env.CODEX_HOME.trim()
    : '';
  const codexHome = path.resolve(configuredCodexHome || path.join(os.homedir(), '.codex'));
  const transcriptPath = typeof input.transcript_path === 'string' && input.transcript_path
    ? input.transcript_path
    : '';
  const sessionDir = sessionDirFromTranscriptPath(transcriptPath, codexHome)
    ?? path.join(codexHome, 'sessions');

  // Option 1 (env): on the first turn read TRACEPARENT and write a session-level
  // correlation record (fail-open, once per session).
  if (!metadataOnly) recordUpstreamContextOnce({ agentId: AGENT_ID, sessionId, dataDir: pilotDataDir() });

  const directory = path.join(pilotDataDir(), 'state', 'codex', 'transcript-wakeups');
  const marker = path.join(directory, `${safePathPart(sessionId)}.json`);
  let initialTurnId = '';
  let initialTranscriptPath = '';
  let recoveryTurnId = '';
  try {
    const existing = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (existing && typeof existing.initial_turn_id === 'string') {
      initialTurnId = existing.initial_turn_id;
      // A later Hook can name a different file in the same thread.
      if (typeof existing.initial_transcript_path === 'string') {
        initialTranscriptPath = existing.initial_transcript_path;
      }
    }
    if (existing && typeof existing.recovery_turn_id === 'string') {
      recoveryTurnId = existing.recovery_turn_id;
    }
  } catch {
    // The first Hook for a session has no existing marker.
  }
  if (
    !initialTurnId
    && !recoveryTurnId
    && (hookEvent === 'user-prompt-submit' || hookEvent === 'subagent-start')
    && typeof input.turn_id === 'string'
  ) {
    initialTurnId = input.turn_id;
    initialTranscriptPath = transcriptPath;
  }
  if (
    (hookEvent === 'stop' || hookEvent === 'subagent-stop')
    && typeof input.turn_id === 'string'
    && input.turn_id
  ) {
    // A terminal Hook proves this turn belongs to the rollout, but it may be a
    // later turn when the corresponding Start Hook was missed. Keep it as
    // recovery evidence rather than overwriting the exact initial anchor.
    recoveryTurnId = input.turn_id;
  }
  const payload = {
    session_id: sessionId,
    ...(typeof input.turn_id === 'string' && input.turn_id ? { turn_id: input.turn_id } : {}),
    ...(initialTurnId ? { initial_turn_id: initialTurnId } : {}),
    ...(initialTurnId && initialTranscriptPath ? { initial_transcript_path: initialTranscriptPath } : {}),
    ...(recoveryTurnId ? { recovery_turn_id: recoveryTurnId } : {}),
    ...(transcriptPath
      ? { transcript_path: transcriptPath }
      : {}),
    hook_event: hookEvent,
    codex_home: codexHome,
    session_dir: sessionDir,
    ...(metadataOnly ? {} : RESOURCE_ATTRIBUTE_FIELDS),
    received_at: new Date().toISOString(),
  };
  writeAtomicJson(directory, `${safePathPart(sessionId)}.json`, payload, {
    writeStage: 'wakeup_write',
    writeErrorType: 'WAKEUP_WRITE_ERROR',
    cleanupStage: 'wakeup_cleanup',
    cleanupErrorType: 'WAKEUP_CLEANUP_ERROR',
  });
}

function normalizedHookInput(input, subcommand) {
  if (subcommand !== 'subagent-start' && subcommand !== 'subagent-stop') return input;
  const childSessionId = typeof input.agent_id === 'string' ? input.agent_id : '';
  const childTranscriptPath = subcommand === 'subagent-stop'
    ? input.agent_transcript_path
    : input.transcript_path;
  return {
    ...input,
    session_id: childSessionId,
    ...(typeof childTranscriptPath === 'string' && childTranscriptPath
      ? { transcript_path: childTranscriptPath }
      : {}),
  };
}

async function main() {
  const subcommand = (process.argv[2] || '').trim();
  try {
    if (
      subcommand === 'session-start'
      || subcommand === 'user-prompt-submit'
      || subcommand === 'subagent-start'
      || subcommand === 'subagent-stop'
      || subcommand === 'stop'
    ) {
      // Even on config errors this Hook can wake the transcript collector
      // without storing free-form attributes or parser error excerpts.
      let metadataOnly = true;
      try { metadataOnly = loadWorkspacePolicy(pilotDataDir()).repositoryEnabled; } catch {}
      const input = normalizedHookInput(tryReadStdin(metadataOnly), subcommand);
      if (!metadataOnly && (
        subcommand === 'user-prompt-submit'
        || subcommand === 'subagent-start'
        || subcommand === 'subagent-stop'
        || subcommand === 'stop'
      )) {
        // Persist invocation attributes before publishing the wakeup so the
        // asynchronous transcript reader cannot observe the turn first.
        writeTurnSpanContext(input);
      }
      writeWakeupMarker(input, subcommand, metadataOnly);
    }
  } finally {
    process.stdout.write('{}\n');
    const durationMs = performance.now();
    // A failed metrics-module load must not break the wakeup, and its load
    // time is excluded from the measured business duration.
    try {
      const { recordHookTiming } = await import('./shared/hook-metrics.mjs');
      recordHookTiming({ agentId: AGENT_ID, hookEvent: subcommand, durationMs });
    } catch {}
  }
}

await main();
