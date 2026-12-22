import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { queryReadonly } from '../../utils/node-sqlite.js';

/** A decimal is the actual turn debit; null is pending; undefined is unavailable. */
export async function readQoderTurnCredits(
  dbPath: string, sessionId: string, requestSetId: string,
  runtime?: InputRuntimeAccumulator | null,
): Promise<number | null | undefined> {
  try {
    // Both keys scope the query to the native turn. The request-set column
    // prevents attaching a previous charge after a reply was replaced.
    // The default plan can scan every assistant message in a long session.
    // Skip unsupported schemas rather than falling back to an unbounded scan.
    const rows = await queryReadonly<{ turn_credits: number }>(dbPath,
      `SELECT turn_credits FROM chat_session_messages INDEXED BY chat_session_messages_turn_sequence
       WHERE session_id = ? AND turn_id = ? AND turn_credits_request_set_id = ?
         AND role = 'assistant' AND status != 'streaming' AND turn_credits IS NOT NULL
       LIMIT 2`, [sessionId, requestSetId, requestSetId], runtime);
    if (rows.length === 0) return null;
    if (rows.length !== 1) return undefined;
    const amount = rows[0]!.turn_credits;
    return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
  } catch (error) {
    // Retry a busy/locked database within the same turn's deadline. Older
    // clients without this table, and runtimes without SQLite, settle normally.
    const errorCode = (error as { errcode?: number }).errcode;
    return errorCode !== undefined && [5, 6].includes(errorCode & 0xff) ? null : undefined;
  }
}
