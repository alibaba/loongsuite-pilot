// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import type { AgentActivityEntry } from '../../../src/types/events.js';

export declare function cursorCliPromptMatches(row: unknown, messages: unknown): boolean;

export declare function buildCursorCliTranscriptRecords(
  entries: readonly unknown[],
  sessionId: string,
  turnId: string,
  cwd: string | undefined,
  timeMs: number,
  runtimeConfig: object,
): AgentActivityEntry[];
