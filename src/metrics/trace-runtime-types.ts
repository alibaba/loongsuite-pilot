export type CodexRecoveryPhase = 'restore' | 'convert' | 'export';
type CodexMemorySamples = Partial<Record<
  `codex_${CodexRecoveryPhase}_${'rss' | 'heap'}_max_bytes`, number
>>;

/** Process-lifetime totals. Removal means leaving the pending buffer, not GC. */
export interface TraceRuntimeCounters extends CodexMemorySamples {
  removed_buffers_total: number;
  removed_logical_bytes_total: number;
  removed_unmeasured_records_total: number;
  converter_calls_total: number;
  converter_duration_ms_total: number;
  converter_failed_total: number;
  /** Codex journal planning time and logical JSONL bytes, not heap usage. */
  codex_restore_ms_total?: number;
  codex_deferred_bytes_total?: number;
  codex_batch_fallback_total?: number;
  codex_recovery_records_total?: number;
  codex_export_ms_total?: number;
  codex_largest_restore_step_bytes?: number;
}

/** A periodic view of existing buffers only; no events or spans are retained. */
export interface TraceRuntimeSnapshot extends TraceRuntimeCounters {
  agent_type: string;
  pending_buffers: number;
  /** Durable Codex resident payload gauges (not RSS); spills remain pending. */
  resident_records?: number;
  resident_payload_bytes?: number;
  spilled_buffers?: number;
  spilled_records?: number;
  codex_quarantined_turns?: number;
  codex_quarantined_bytes?: number;
  codex_evicted_turns_total?: number;
  codex_evicted_bytes_total?: number;
  codex_eviction_reason?: string;
  pending_records: number;
  pending_logical_bytes: number;
  pending_unmeasured_records: number;
  largest_buffer_logical_bytes: number;
  largest_buffer_records: number;
  largest_buffer_age_ms: number;
  largest_buffer_turn_id?: string;
  largest_buffer_session_id?: string;
  oldest_buffer_age_ms: number;
}
