//! Original-record boundaries for SDK-owned DSH, Hermes and Claude Code files.
use super::outbox::{record_usage, Outbox, UsageUpdates};
use super::policy::Delivery;
use crate::checkpoints::{InputStatePatch, SourceCheckpoint, StateStore};
use crate::flushers::{FlushError, OwnedBatchDelivery};
use crate::inputs::rest_support::HookPrefix;
use crate::normalization::agent_content_policy::strip_agent_message_content;
use crate::types::{AgentActivityEntry, AgentEventName};
use crate::utils::json_size::{serialize_bounded, BoundedJson};
use std::sync::{atomic::AtomicBool, Arc, Mutex};

// The manager's policy, masking and derived-event expansion must carry this
// ordinal with each row. It is overwritten on input and removed before encoding.
const RECORD_ORDINAL: &str = "agent.pilot.sdk.session_record";

pub(crate) fn leaf_heap_bytes(entry: &AgentActivityEntry) -> usize {
    // The reader estimates before attaching the ordinal; reserve the same
    // map entry overhead the hosted collector will count after attachment.
    entry
        .estimated_heap_bytes()
        .saturating_add(RECORD_ORDINAL.len() + 64)
}

pub(crate) struct SessionDelivery {
    input: &'static str,
    store: Arc<StateStore>,
    read: Mutex<ReadCycle>,
}

struct Boundary {
    advance: CursorAdvance,
    count: usize,
}

enum CursorAdvance {
    Session(Arc<str>, InputStatePatch),
    Hook(Arc<str>, Arc<str>, u64),
}

#[derive(Default)]
struct ReadCycle {
    initial: SourceCheckpoint,
    hook: Option<HookPrefix>,
    boundaries: Vec<Boundary>,
    applied: usize,
}

impl ReadCycle {
    fn prefix(&mut self, input: &str, through: usize) -> String {
        let mut resume = None;
        for mark in &mut self.boundaries[self.applied..=through] {
            match &mut mark.advance {
                CursorAdvance::Session(key, patch) => {
                    self.initial.apply(key, std::mem::take(patch));
                }
                CursorAdvance::Hook(file, identity, offset) => {
                    self.hook
                        .as_mut()
                        .expect("Hook prefix seed")
                        .advance(file, identity, *offset);
                    resume = Some(&**file);
                }
            }
        }
        if let (Some(hook), Some(resume)) = (&self.hook, resume) {
            self.initial.apply(input, hook.patch(resume));
        }
        self.applied = through + 1;
        self.initial.render()
    }
}

impl SessionDelivery {
    pub(crate) fn new(input: &'static str, store: Arc<StateStore>) -> Self {
        Self {
            input,
            store,
            read: Mutex::new(ReadCycle::default()),
        }
    }

    pub(super) fn begin(&self) {
        *self.read.lock().unwrap() = ReadCycle::default();
    }

    pub(crate) fn mark(&self, key: &Arc<str>, patch: InputStatePatch, count: usize) {
        debug_assert!(count > 0);
        let mut read = self.read.lock().unwrap();
        if read.boundaries.is_empty() {
            // Until the first emitted record, any already advanced offsets
            // are cursor-only and safe to include. Take no copy on idle polls.
            read.initial = self.store.source_checkpoint();
        }
        read.boundaries.push(Boundary {
            advance: CursorAdvance::Session(key.clone(), patch),
            count,
        });
    }

    pub(crate) fn mark_hook_file(
        &self,
        file: &str,
        identity: &str,
        offsets: Vec<u64>,
        seed: impl FnOnce() -> HookPrefix,
    ) {
        if offsets.is_empty() {
            return;
        }
        let mut read = self.read.lock().unwrap();
        if read.boundaries.is_empty() {
            read.initial = self.store.source_checkpoint();
            read.hook = Some(seed());
        }
        let file = Arc::<str>::from(file);
        let identity = Arc::<str>::from(identity);
        read.boundaries
            .extend(offsets.into_iter().map(|offset| Boundary {
                advance: CursorAdvance::Hook(file.clone(), identity.clone(), offset),
                count: 1,
            }));
    }

    // Attach at the reader, before either the hosted input's workspace gate
    // or the manager can remove rows; gaps in delivered ordinals are valid.
    pub(crate) fn mark_entries(
        &self,
        mut entries: &mut [AgentActivityEntry],
    ) -> anyhow::Result<()> {
        let read = self.read.lock().unwrap();
        for (ordinal, mark) in read.boundaries.iter().enumerate() {
            let Some((record, rest)) = entries.split_at_mut_checked(mark.count) else {
                anyhow::bail!("session activities do not match original record boundaries");
            };
            for entry in record {
                entry.extra.insert(RECORD_ORDINAL.into(), ordinal.into());
            }
            entries = rest;
        }
        anyhow::ensure!(
            entries.is_empty(),
            "session activity has no source boundary"
        );
        Ok(())
    }

    pub(super) async fn deliver(
        &self,
        queue: &Outbox,
        source: &str,
        cancelled: &AtomicBool,
        entries: Vec<AgentActivityEntry>,
    ) -> OwnedBatchDelivery {
        let mut accepted = (0usize, 0u64);
        let result = async {
            let mut read = std::mem::take(&mut *self.read.lock().unwrap());
            let options = queue.options.read().unwrap().clone();
            let capacity = admission_capacity(&options);
            let mut entries = entries.into_iter().peekable();
            let mut batch = PreparedBatch::default();
            let mut previous = None;
            while let Some(mut first) = entries.next() {
                let Some(index) = first
                    .extra
                    .remove(RECORD_ORDINAL)
                    .and_then(|value| value.as_u64().and_then(|n| usize::try_from(n).ok()))
                else {
                    anyhow::bail!("session activity has no source boundary");
                };
                anyhow::ensure!(
                    index < read.boundaries.len() && previous.is_none_or(|old| old < index),
                    "session activity boundaries are out of order"
                );
                let mut record = vec![first];
                while entries.peek().is_some_and(|entry| {
                    entry
                        .extra
                        .get(RECORD_ORDINAL)
                        .and_then(serde_json::Value::as_u64)
                        == Some(index as u64)
                }) {
                    let mut entry = entries.next().expect("peeked session activity");
                    entry.extra.remove(RECORD_ORDINAL);
                    record.push(entry);
                }
                if let Some(encoded) = self.encode_record(queue, &options, &mut record)? {
                    if batch.bytes + encoded.bytes > capacity {
                        let prefix =
                            read.prefix(self.input, previous.expect("nonempty admission prefix"));
                        queue
                            .accept_prefix(source, &prefix, &batch.rows, &batch.usage, cancelled)
                            .await?;
                        accepted.0 += batch.rows.len();
                        accepted.1 += batch.bytes as u64;
                        batch = PreparedBatch::default();
                    }
                    batch.bytes += encoded.bytes;
                    batch.rows.extend(encoded.rows);
                    for entry in &record {
                        record_usage(&mut batch.usage, entry);
                    }
                }
                previous = Some(index);
            }
            // The full snapshot also includes input-only rows, invalid records
            // and file cleanup beyond the last activity. Only the final
            // transaction may publish that progress or confirm its revision.
            queue
                .accept(source, &self.store, &batch.rows, &batch.usage, cancelled)
                .await?;
            accepted.0 += batch.rows.len();
            accepted.1 += batch.bytes as u64;
            Ok::<(), anyhow::Error>(())
        }
        .await;
        OwnedBatchDelivery {
            records: accepted.0,
            bytes: accepted.1,
            result: result
                .map_err(|error| FlushError::output_durability("SDK", &error.to_string())),
        }
    }

    fn encode_record(
        &self,
        queue: &Outbox,
        options: &Delivery,
        entries: &mut [AgentActivityEntry],
    ) -> serde_json::Result<Option<EncodedRecord>> {
        let capacity = admission_capacity(options);
        let multi = entries.len() > 1;
        let may_compact_content = self.input == "claude-code-log"
            || (self.input == "dsh-log" && is_dsh_model_record(entries));
        let mut limit = capacity;
        let mut compact_whole = false;
        let mut compacted = false;
        'retry: loop {
            let mut encoded = EncodedRecord::default();
            for entry in &mut *entries {
                let row_limit = options.max_event_bytes.min(limit);
                let mut row = serialize_bounded(entry, row_limit)?;
                // Keep a small request body if only its response is too large.
                if may_compact_content && matches!(row, BoundedJson::Oversize(_)) && !compact_whole
                {
                    strip_agent_message_content(entry);
                    compacted = true;
                    row = serialize_bounded(entry, row_limit)?;
                }
                match row {
                    BoundedJson::Encoded(bytes) => {
                        limit -= bytes.len();
                        encoded.bytes += bytes.len();
                        encoded.rows.push(bytes);
                    }
                    BoundedJson::Oversize(_) if may_compact_content && !compact_whole && multi => {
                        // Fitting rows can still exceed a whole queue as a
                        // group. Retry once without any of this record's bodies.
                        for event in &mut *entries {
                            strip_agent_message_content(event);
                        }
                        compact_whole = true;
                        compacted = true;
                        limit = capacity;
                        continue 'retry;
                    }
                    BoundedJson::Oversize(bytes) => {
                        queue.alarm("SDK_EVENT_OVERSIZE", &format!(
                            "{}: skipped a complete source record; row has {bytes} encoded bytes with {row_limit} available (max_event_bytes={}, cycle_capacity={capacity})",
                            self.input, options.max_event_bytes
                        ));
                        return Ok(None);
                    }
                }
            }
            if compacted {
                queue.alarm(
                    "SDK_EVENT_CONTENT_TRUNCATED",
                    &format!(
                        "{}: omitted oversized event content; metadata retained",
                        self.input
                    ),
                );
            }
            return Ok(Some(encoded));
        }
    }
}

fn admission_capacity(options: &Delivery) -> usize {
    options.queue_memory_bytes.min(options.queue_disk_bytes)
}

pub(crate) fn is_dsh_model_record(entries: &[AgentActivityEntry]) -> bool {
    !entries.is_empty()
        && entries.iter().all(|entry| {
            matches!(
                entry.event_name,
                Some(AgentEventName::LlmRequest | AgentEventName::LlmResponse)
            )
        })
}

#[derive(Default)]
struct EncodedRecord {
    rows: Vec<Vec<u8>>,
    bytes: usize,
}

#[derive(Default)]
struct PreparedBatch {
    rows: Vec<Vec<u8>>,
    usage: UsageUpdates,
    bytes: usize,
}
