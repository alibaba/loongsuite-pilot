// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import type { CodexRecoveryPhase, TraceRuntimeCounters } from '../metrics/trace-runtime-types.js';
import type { EventLogRecord } from '@loongsuite/otel-util-genai';
import type { AgentActivityEntry } from '../types/index.js';

// Keep the metadata used for ordering, orphan checks, ID reservations and
// enrichment. The original JSONL is already durable. Never make a second spool.
const PAYLOAD = [
  'gen_ai.input.messages', 'gen_ai.input.messages_delta',
  'gen_ai.output.messages', 'gen_ai.output.messages_delta',
  'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result',
  'gen_ai.system_instructions', 'gen_ai.tool.definitions', 'gen_ai.llm.reasoning.text',
] as const;
const READ_AHEAD = 256 * 1024;
interface Location { offset: number; size: number; digest?: string }

/** One completed Codex turn, released after the last destination finishes.
 * Index line positions in the existing policy pass. A late tool result may
 * belong to any earlier step, so replaying by sequential batches isn't safe. */
export class CodexTurnReader {
  private readonly locations = new Map<string, Location>();
  private readonly source?: ReturnType<typeof createHash>;
  private readonly nextSample = { restore: 0, convert: 0, export: 0 };
  private handle?: Promise<fs.FileHandle>;
  private cache?: { offset: number; data: Buffer };
  private readonly names = new Set<string>();
  compatible = true;
  allRequestsHaveFullInput = true;
  deferredBytes = 0;
  maxStepBytes = 0;

  constructor(
    private readonly file: string,
    multiTarget: boolean,
    private readonly prepare?: (entries: AgentActivityEntry[]) => AgentActivityEntry[],
  ) {
    this.source = multiTarget ? createHash('sha256') : undefined;
  }

  // Process-wide high water samples, not allocations attributable to one
  // turn. Only spilled Codex turns pay for these calls, at most 4 Hz/phase.
  sample(phase: CodexRecoveryPhase, counters?: TraceRuntimeCounters): void {
    if (!counters) return;
    const now = performance.now();
    if (now < this.nextSample[phase]) return;
    this.nextSample[phase] = now + 250;
    const { rss, heapUsed } = process.memoryUsage();
    const r = `codex_${phase}_rss_max_bytes` as const;
    const h = `codex_${phase}_heap_max_bytes` as const;
    counters[r] = Math.max(counters[r] ?? 0, rss);
    counters[h] = Math.max(counters[h] ?? 0, heapUsed);
  }

  locate(id: string, offset: number, size: number): void {
    this.locations.set(id, { offset, size });
  }

  project(entry: AgentActivityEntry, json: string): AgentActivityEntry {
    // Receipt identity must include the original, policy-filtered payload.
    this.source?.update(json).update('\n');
    const name = entry['event.name'];
    this.names.add(name);
    if (name === 'llm.request' || name === 'gen_ai.model.request') {
      const full = entry['gen_ai.input.messages'];
      this.allRequestsHaveFullInput &&= Array.isArray(full) && full.some(item =>
        !!item && typeof item === 'object' && !Array.isArray(item) && typeof item.role === 'string');
    }
    if (name === 'other' || name === 'agent.input') return entry;
    const loc = this.locations.get(entry['event.id']);
    if (!loc) { this.compatible = false; return entry; }
    const copy = { ...entry };
    for (const key of PAYLOAD) {
      if (copy[key] == null) continue;
      // Keep property presence for selection of turn-wide metadata, without
      // retaining a copy of the same instructions/history for every request.
      copy[key] = undefined;
      if (!loc.digest) {
        loc.digest = createHash('sha256').update(json).digest('hex');
        this.deferredBytes += loc.size;
      }
    }
    return copy;
  }

  canReplay(): boolean {
    // Alias matching in prepareTraceEvents compares full semantic content.
    return this.compatible && !(
      (this.names.has('gen_ai.model.request') && this.names.has('llm.request')) ||
      (this.names.has('gen_ai.model.response') && this.names.has('llm.response')) ||
      (this.names.has('gen_ai.tool.call') && this.names.has('tool.call')) ||
      (this.names.has('gen_ai.tool.result') && this.names.has('tool.result'))
    );
  }

  fingerprint(): string | undefined { return this.source?.digest('hex'); }

  async restore(records: EventLogRecord[]): Promise<EventLogRecord[]> {
    const out: EventLogRecord[] = [];
    let bytes = 0;
    for (const record of records) {
      const loc = this.locations.get(String(record['event.id']));
      if (!loc?.digest) { out.push(record); continue; }
      const line = await this.read(loc);
      // The digest was taken AFTER applying workspace, content and masking
      // policies. Identical bytes are already approved. Reapply the policy to
      // older/unmasked bytes and never restore a different representation.
      const raw: AgentActivityEntry = JSON.parse(line.toString('utf8'));
      let payload = raw;
      if (createHash('sha256').update(line).digest('hex') !== loc.digest) {
        const prepared = this.prepare ? this.prepare([raw]) : [raw];
        if (prepared.length !== 1 || createHash('sha256').update(JSON.stringify(prepared[0])).digest('hex') !== loc.digest) {
          throw new Error('Codex journal or replay policy changed during conversion');
        }
        payload = prepared[0];
      }
      const copy = { ...record };
      for (const key of PAYLOAD) {
        if (Object.hasOwn(record, key) && record[key] === undefined) copy[key] = payload[key];
      }
      out.push(copy);
      bytes += loc.size;
    }
    this.maxStepBytes = Math.max(this.maxStepBytes, bytes);
    return out;
  }

  private async read({ offset, size }: Location): Promise<Buffer> {
    let page = this.cache;
    if (!page || offset < page.offset || offset + size > page.offset + page.data.length) {
      const fd = await (this.handle ??= fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW));
      const data = Buffer.allocUnsafe(Math.max(READ_AHEAD, size));
      let used = 0;
      while (used < size) {
        const { bytesRead } = await fd.read(data, used, data.length - used, offset + used);
        if (!bytesRead) throw new Error('Truncated Codex journal during conversion');
        used += bytesRead;
      }
      page = { offset, data: data.subarray(0, used) };
      if (size <= READ_AHEAD) this.cache = page;
    }
    return page.data.subarray(offset - page.offset, offset - page.offset + size);
  }

  async close(): Promise<void> {
    this.cache = undefined;
    if (this.handle) {
      const handle = this.handle;
      this.handle = undefined;
      await (await handle).close();
    }
  }
}
