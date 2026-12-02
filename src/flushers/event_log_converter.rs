//! 将归一化事件转换为保留外部时间与标识的 GenAI Span。

use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::otlp_json_serializer::{
    nano_to_hr_time, ConvertOptions, ConvertResult, EventLogConverter, ReadableSpan,
};
use super::span_id_reservation::SpanIdReservations;
use crate::normalization::entry_to_object;
use crate::types::{AgentActivityEntry, AgentEventName};

#[derive(Default)]
pub struct GenAiEventLogConverter;

type StreamEmitter<'a> = dyn FnMut(Vec<ReadableSpan>, bool) -> Result<(), String> + 'a;

struct Pair<'a> {
    start: Option<&'a AgentActivityEntry>,
    end: Option<&'a AgentActivityEntry>,
    updates: Vec<&'a AgentActivityEntry>,
    kind: &'static str,
    key: String,
    step: String,
}

pub(crate) fn valid_id(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
        && value.bytes().any(|ch| ch != b'0')
}

fn stable_id(parts: &[&str], length: usize) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    hex::encode(hash.finalize())[..length].to_owned()
}

fn timestamp(record: &AgentActivityEntry) -> Result<i128, String> {
    record
        .time_unix_nano
        .parse::<u64>()
        .map(i128::from)
        .map_err(|_| format!("事件 {} 的 time_unix_nano 无效", record.event_id))
}

fn step_id(record: &AgentActivityEntry) -> String {
    record
        .step_id
        .clone()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| "step:1".into())
}

fn correlation(record: &AgentActivityEntry, tool: bool) -> Option<&str> {
    if tool {
        record
            .tool_call_exec_id
            .as_deref()
            .or(record.tool_call_id.as_deref())
    } else {
        record
            .response_id
            .as_deref()
            .or(record.request_id.as_deref())
    }
    .filter(|id| !id.is_empty())
}

impl EventLogConverter for GenAiEventLogConverter {
    fn convert_stream(
        &self,
        records: &[AgentActivityEntry],
        options: &ConvertOptions,
        emit: &mut dyn FnMut(Vec<ReadableSpan>, bool) -> Result<(), String>,
    ) -> Result<(), String> {
        convert_completed_stream(records, options, emit)
    }

    fn supports_streaming(&self) -> bool {
        true
    }
    fn convert(
        &self,
        records: &[AgentActivityEntry],
        options: &ConvertOptions,
    ) -> Result<ConvertResult, String> {
        if records.iter().any(|record| {
            matches!(record.agent_type.as_str(), "codex" | "claude-code")
                && record.get("gen_ai.agent.scope").and_then(Value::as_str) == Some("subagent")
        }) {
            return super::qwen_subagent_converter::convert_tool_subagents(records, options, self);
        }
        let mut result = ConvertResult::default();
        let mut groups: BTreeMap<String, Vec<&AgentActivityEntry>> = BTreeMap::new();
        let mut seen = HashSet::new();
        for record in records {
            if record.event_name == Some(AgentEventName::AgentInput) {
                continue;
            }
            if let Err(error) = timestamp(record) {
                if options.strict {
                    return Err(error);
                }
                result.warnings.push(error);
                continue;
            }
            let encoded = serde_json::to_string(record).map_err(|error| error.to_string())?;
            if !seen.insert(encoded) {
                continue;
            }
            let trace = record
                .trace_id
                .as_deref()
                .filter(|id| valid_id(id, 32))
                .unwrap_or("");
            let key = serde_json::to_string(&(
                &record.agent_type,
                &record.session_id,
                &record.turn_id,
                // OpenCode V2 supplies agent.id on model/tool events but not
                // on the surrounding turn events. Its turn identity is the
                // session/turn, not whether this optional field was present.
                if record.agent_type == "opencode" {
                    None
                } else {
                    record.agent_id.as_deref()
                },
                trace,
            ))
            .map_err(|error| error.to_string())?;
            groups.entry(key).or_default().push(record);
        }
        for (key, mut group) in groups {
            let source = group.clone();
            group.sort_by_key(|record| timestamp(record).unwrap_or(0));
            convert_group(&key, &group, &source, options, &mut result, &mut None)?;
        }
        let mut ids = HashSet::new();
        for span in &result.spans {
            if !ids.insert((&span.trace_id, &span.span_id)) {
                return Err(format!("同一批次存在重复 span_id：{}", span.span_id));
            }
        }
        result.trace_ids.sort();
        result.trace_ids.dedup();
        result.span_count = result.spans.len();
        Ok(result)
    }
}

/// Convert a completed turn while the bounded sink owns at most one leaf.
pub(super) fn convert_completed_stream(
    records: &[AgentActivityEntry],
    options: &ConvertOptions,
    emit: &mut dyn FnMut(Vec<ReadableSpan>, bool) -> Result<(), String>,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    let mut group = Vec::new();
    for record in records {
        let encoded = serde_json::to_vec(record).map_err(|error| error.to_string())?;
        if seen.insert(Sha256::digest(&encoded)) {
            group.push(record);
        }
    }
    let first = group.first().ok_or("empty turn stream")?;
    let trace = first
        .trace_id
        .as_deref()
        .filter(|id| valid_id(id, 32))
        .unwrap_or("");
    let key = serde_json::to_string(&(
        &first.agent_type,
        &first.session_id,
        &first.turn_id,
        if first.agent_type == "opencode" {
            None
        } else {
            first.agent_id.as_deref()
        },
        trace,
    ))
    .map_err(|error| error.to_string())?;
    let source = group.clone();
    group.sort_by_key(|record| timestamp(record).unwrap_or(0));
    convert_group(
        &key,
        &group,
        &source,
        options,
        &mut ConvertResult::default(),
        &mut Some(emit),
    )
}

fn convert_group(
    key: &str,
    records: &[&AgentActivityEntry],
    source: &[&AgentActivityEntry],
    options: &ConvertOptions,
    result: &mut ConvertResult,
    emit: &mut Option<&mut StreamEmitter<'_>>,
) -> Result<(), String> {
    let first = records[0];
    let is_dsh = first.agent_type == "dsh";
    let pairs = pair_events(records, &mut result.warnings);
    if pairs.is_empty()
        && !records
            .iter()
            .any(|record| record.input_messages.is_some() || record.input_messages_delta.is_some())
    {
        return Ok(());
    }
    let trace = first
        .trace_id
        .as_deref()
        .filter(|id| valid_id(id, 32))
        .map(str::to_owned)
        .unwrap_or_else(|| stable_id(&["trace", key], 32));
    let delegated_parent = super::qoder_turn_converter::delegated_parent(records, &trace);
    let entry_id = stable_id(&[&trace, key, "ENTRY"], 16);
    let agent_id = stable_id(&[&trace, key, "AGENT"], 16);
    let begin = timestamp(first)?;
    let end = timestamp(records[records.len() - 1])?;
    let name = first.agent_name.as_deref().unwrap_or(&first.agent_type);
    let mut root = make_span(
        &trace,
        &entry_id,
        "ENTRY",
        "enter_ai_application_system",
        begin,
        end,
    );
    root.parent_span_id = if first.agent_type == "claude-code"
        || super::qoder_turn_converter::is_qoder_transcript_agent(&first.agent_type)
    {
        // These native producers put local STEP IDs on LLM/TOOL rows.
        // Only the turn marker carries an explicitly linked upstream parent.
        super::qoder_turn_converter::entry_upstream_parent(records)
    } else {
        first.parent_span_id.clone().filter(|id| valid_id(id, 16))
    };
    root.attributes.extend(context_attributes(records, options));
    root.attributes.insert(
        "gen_ai.operation.name".into(),
        Value::String("enter".into()),
    );
    let first_request = source
        .iter()
        .position(|record| record.event_name == Some(AgentEventName::LlmRequest))
        .map(|index| index + 1)
        .unwrap_or(records.len());
    // DSH keeps injected plugin context on LLM requests. Its explicit
    // top-level user events alone define the ENTRY/AGENT human input.
    let pi_turn_input: Vec<_> = if first.agent_type == "pi-coding-agent"
        || first.get("gen_ai.framework").and_then(Value::as_str) == Some("pi-coding-agent")
    {
        records
            .iter()
            .copied()
            .filter(|record| {
                record.event_name == Some(AgentEventName::Other)
                    && record.step_id.is_none()
                    && (record.input_messages.is_some() || record.input_messages_delta.is_some())
            })
            .collect()
    } else {
        Vec::new()
    };
    // Hybrid Copilot has one explicit Other event per human prompt. Those
    // events are separate inputs, while LLM deltas below remain rolling context.
    // Treating them as full snapshots loses the earlier prompt and then appends
    // it again from the request delta.
    let copilot_turn_input: Vec<_> = if first.agent_type == "copilot"
        && records.iter().any(|record| {
            record.get("gen_ai.copilot.source").and_then(Value::as_str) == Some("hybrid-v2")
        }) {
        records
            .iter()
            .filter(|record| record.event_name == Some(AgentEventName::Other))
            .filter_map(|record| record.input_messages.as_ref().and_then(message_array))
            .flatten()
            .collect()
    } else {
        Vec::new()
    };
    let top_input = if !copilot_turn_input.is_empty() {
        Some(Value::Array(copilot_turn_input))
    } else if !pi_turn_input.is_empty() {
        // Pi emits one explicit turn-level user input independently of the
        // rolling full LLM context. Registered PI SDK identities use the same
        // protocol. Only this declaration defines ENTRY/AGENT input; LLM leaves
        // below still materialize their complete original context.
        materialize_input(&pi_turn_input)
    } else if first.agent_type == "openclaw" {
        // OpenClaw's before_agent_run is the human prompt. LLM full contexts
        // additionally contain host-injected messages and later tool history.
        let human_records: Vec<_> = records
            .iter()
            .copied()
            .filter(|r| r.event_name == Some(AgentEventName::Other))
            .collect();
        materialize_input(&human_records).or_else(|| materialize_input(&source[..first_request]))
    } else if is_dsh {
        let human_records: Vec<_> = records
            .iter()
            .copied()
            .filter(|record| record.event_name == Some(AgentEventName::Other))
            .collect();
        materialize_input(&human_records)
    } else {
        let human_records: Vec<_> = source
            .iter()
            .copied()
            .filter(|record| record.event_name == Some(AgentEventName::Other))
            .collect();
        materialize_input(&human_records).or_else(|| materialize_input(&source[..first_request]))
    };
    if let Some(input) = top_input {
        root.attributes.insert(
            "gen_ai.input.messages".into(),
            Value::String(input.to_string()),
        );
    }
    if let Some(output) = source
        .iter()
        .rev()
        .find_map(|record| record.output_messages.as_ref())
    {
        root.attributes
            .insert("gen_ai.output.messages".into(), attribute(output.clone()));
    }
    let mut agent = make_span(
        &trace,
        &agent_id,
        "AGENT",
        &format!("invoke_agent {name}"),
        begin,
        end,
    );
    agent.parent_span_id = Some(delegated_parent.unwrap_or(&entry_id).to_owned());
    agent.attributes.extend(root.attributes.clone());
    if let Some(conversation) = source
        .iter()
        .find_map(|record| {
            record
                .get("gen_ai.conversation.id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
        })
        .or_else(|| (!first.session_id.is_empty()).then_some(first.session_id.as_str()))
    {
        agent.attributes.insert(
            "gen_ai.conversation.id".into(),
            Value::String(conversation.into()),
        );
    }
    let mut responses = source
        .iter()
        .rev()
        .filter(|record| record.event_name == Some(AgentEventName::LlmResponse));
    let mut request_models = source
        .iter()
        .filter_map(|record| record.request_model.as_ref());
    for (key, value) in [
        (
            "gen_ai.request.model",
            request_models
                .clone()
                .find(|model| !model.is_empty() && model.as_str() != "unknown")
                .or_else(|| request_models.find(|model| !model.is_empty())),
        ),
        (
            "gen_ai.response.model",
            responses.clone().find_map(|r| r.response_model.as_ref()),
        ),
        (
            "gen_ai.response.id",
            responses.find_map(|r| r.response_id.as_ref()),
        ),
    ] {
        if let Some(value) = value {
            agent
                .attributes
                .insert(key.into(), Value::String(value.clone()));
        }
    }
    // The event-log SDK uses the first turn-level metadata on the agent and
    // model invocations. Producers may send it only on the first request.
    let mut llm_turn_metadata = Vec::new();
    for (key, value) in [
        (
            "gen_ai.system_instructions",
            records
                .iter()
                .find_map(|r| r.system_instructions.as_ref().filter(|v| !v.is_null())),
        ),
        (
            "gen_ai.tool.definitions",
            records
                .iter()
                .find_map(|r| r.tool_definitions.as_ref().filter(|v| !v.is_null())),
        ),
    ] {
        if let Some(value) = value {
            agent
                .attributes
                .insert(key.into(), attribute(value.clone()));
            if let Some(mut items) = message_array(value) {
                if key == "gen_ai.tool.definitions" {
                    items.retain(|item| item.get("name").is_some_and(Value::is_string));
                }
                if !items.is_empty() {
                    llm_turn_metadata.push((key, Value::String(Value::Array(items).to_string())));
                }
            }
        }
    }
    agent.attributes.insert(
        "gen_ai.operation.name".into(),
        Value::String("invoke_agent".into()),
    );
    agent
        .attributes
        .insert("gen_ai.span.kind".into(), Value::String("AGENT".into()));
    let copied: Vec<_> = records.iter().map(|record| (*record).clone()).collect();
    let mut tool_ids = SpanIdReservations::tool();
    let mut llm_ids = SpanIdReservations::llm();
    tool_ids.prepare(&copied);
    llm_ids.prepare(&copied);
    let mut steps: BTreeMap<String, ReadableSpan> = BTreeMap::new();
    let mut leaves = Vec::new();
    for (index, pair) in pairs.iter().enumerate() {
        let start = pair.start.or(pair.end).ok_or("事件对为空")?;
        let finish = pair.end.or(pair.start).ok_or("事件对为空")?;
        let start_time = timestamp(start)?;
        let end_time = timestamp(finish)?.max(start_time);
        let step_span_id = stable_id(&[&trace, key, "STEP", &pair.step], 16);
        let reserved = if pair.kind == "TOOL" {
            tool_ids.take(
                finish
                    .tool_call_id
                    .as_deref()
                    .or(start.tool_call_id.as_deref()),
            )
        } else {
            llm_ids.take(
                finish
                    .response_id
                    .as_deref()
                    .or(start.response_id.as_deref()),
            )
        };
        let id = reserved.unwrap_or_else(|| {
            stable_id(&[&trace, key, pair.kind, &pair.key, &index.to_string()], 16)
        });
        let leaf_name = if pair.kind == "TOOL" {
            format!(
                "execute_tool {}",
                finish
                    .tool_name
                    .as_deref()
                    .or(start.tool_name.as_deref())
                    .unwrap_or("unknown")
            )
        } else {
            format!(
                "chat {}",
                finish
                    .response_model
                    .as_deref()
                    .or(start.request_model.as_deref())
                    .unwrap_or("unknown")
            )
        };
        let mut leaf = make_span(&trace, &id, pair.kind, &leaf_name, start_time, end_time);
        leaf.kind = if pair.kind == "LLM" { 2 } else { 0 };
        leaf.parent_span_id = Some(step_span_id.clone());
        merge_attributes(&mut leaf.attributes, start, options);
        merge_attributes(&mut leaf.attributes, finish, options);
        for update in &pair.updates {
            let mut attributes = Map::new();
            merge_attributes(&mut attributes, update, options);
            for (key, value) in attributes {
                // OpenClaw 最终 llm_output 包含整轮用量，不能覆盖最后一次调用的用量。
                if key.starts_with("gen_ai.usage.")
                    && update.agent_type == "openclaw"
                    && update.get("agent.openclaw.hook").and_then(Value::as_str)
                        == Some("llm_output")
                {
                    continue;
                }
                leaf.attributes.insert(key, value);
            }
        }
        if pair.kind == "LLM" {
            if !start.session_id.is_empty() {
                leaf.attributes
                    .entry("gen_ai.conversation.id")
                    .or_insert_with(|| Value::String(start.session_id.clone()));
            }
            for (key, value) in &llm_turn_metadata {
                leaf.attributes.entry(*key).or_insert_with(|| value.clone());
            }
        } else {
            let tool_type = [start, finish]
                .into_iter()
                .chain(pair.updates.iter().copied())
                .find_map(|record| {
                    record
                        .get("gen_ai.tool.type")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
                .unwrap_or("function");
            leaf.attributes.insert(
                "gen_ai.tool.type".into(),
                Value::String(tool_type.to_owned()),
            );
            restore_skill_identity(&mut leaf.attributes, start, finish);
        }
        // The DSH adapter reports disjoint usage already folded into input
        // and output. Derive only the missing total from those evidenced
        // counts; cache and reasoning must not be added again.
        if is_dsh
            && pair.kind == "LLM"
            && !leaf.attributes.contains_key("gen_ai.usage.total_tokens")
        {
            let total = leaf
                .attributes
                .get("gen_ai.usage.input_tokens")
                .and_then(Value::as_i64)
                .zip(
                    leaf.attributes
                        .get("gen_ai.usage.output_tokens")
                        .and_then(Value::as_i64),
                )
                .and_then(|(input, output)| input.checked_add(output));
            if let Some(total) = total {
                leaf.attributes
                    .insert("gen_ai.usage.total_tokens".into(), Value::from(total));
            }
        }
        leaf.attributes
            .insert("gen_ai.span.kind".into(), Value::String(pair.kind.into()));
        leaf.attributes.insert(
            "gen_ai.operation.name".into(),
            Value::String(
                if pair.kind == "LLM" {
                    "chat"
                } else {
                    "execute_tool"
                }
                .into(),
            ),
        );
        if pair.start.is_none() || pair.end.is_none() {
            leaf.attributes.insert(
                "agent.pilot.collection.incomplete".into(),
                Value::Bool(true),
            );
        }
        if finish.error_type.is_some()
            || finish.error_message.is_some()
            || finish.tool_result_status.as_deref() == Some("failure")
            || finish
                .finish_reasons
                .as_ref()
                .is_some_and(|reasons| reasons.iter().any(|reason| reason == "error"))
        {
            leaf.status.insert("code".into(), Value::from(2));
            if let Some(message) = &finish.error_message {
                leaf.status
                    .insert("message".into(), Value::String(message.clone()));
            }
        }
        let round = steps.len() + 1;
        let step = steps.entry(pair.step.clone()).or_insert_with(|| {
            let mut span = make_span(
                &trace,
                &step_span_id,
                "STEP",
                "react step",
                start_time,
                end_time,
            );
            span.parent_span_id = Some(agent_id.clone());
            span.attributes
                .extend(context_attributes(&[start], options));
            span.attributes.insert(
                "gen_ai.operation.name".into(),
                Value::String("react".into()),
            );
            span.attributes
                .insert("gen_ai.step.id".into(), Value::String(pair.step.clone()));
            span.attributes
                .insert("gen_ai.react.round".into(), Value::from(round));
            span
        });
        extend_time(step, start_time, end_time);
        if pair.kind == "LLM" {
            if let Some(reason) = finish
                .finish_reasons
                .as_ref()
                .and_then(|reasons| reasons.first())
            {
                step.attributes.insert(
                    "gen_ai.react.finish_reason".into(),
                    Value::String(reason.clone()),
                );
            }
            let mut input_records: Vec<_> = records
                .iter()
                .copied()
                .take(
                    records
                        .iter()
                        .position(|record| std::ptr::eq(*record, start))
                        .map(|index| index + 1)
                        .unwrap_or(records.len()),
                )
                .collect();
            // Control prompts define the parent input. A model request's own
            // rolling context is independent and must not prepend that prompt.
            if input_records.iter().any(|record| {
                record.event_name == Some(AgentEventName::LlmRequest)
                    && (record.input_messages.is_some() || record.input_messages_delta.is_some())
            }) {
                input_records.retain(|record| record.event_name != Some(AgentEventName::Other));
            }
            let input = if first.agent_type == "openclaw"
                && start.event_name == Some(AgentEventName::LlmRequest)
            {
                openclaw_request_input(start, &input_records)
            } else {
                None
            };
            if let Some(input) = input.or_else(|| materialize_input(&input_records)) {
                leaf.attributes.insert(
                    "gen_ai.input.messages".into(),
                    Value::String(input.to_string()),
                );
            }
        }
        if let Some(emit) = emit {
            aggregate_usage(&mut root, std::slice::from_ref(&leaf));
            aggregate_usage(&mut agent, std::slice::from_ref(&leaf));
            let default_name = root
                .attributes
                .get("gen_ai.agent.name")
                .cloned()
                .unwrap_or_else(|| Value::String(name.to_owned()));
            if default_name.as_str().is_some_and(|name| !name.is_empty()) {
                leaf.attributes
                    .entry("gen_ai.agent.name")
                    .or_insert(default_name);
            }
            // Parents are temporary context for deterministic adapter remapping;
            // the sink exports only this leaf, and exports final parents last.
            emit(vec![root.clone(), agent.clone(), step.clone(), leaf], false)?;
        } else {
            leaves.push(leaf);
        }
    }
    aggregate_usage(&mut agent, &leaves);
    aggregate_usage(&mut root, &leaves);
    // SDK common agent identity is turn-scoped. Preserve explicit per-span
    // values, and resolve missing names within this group (never from a parent).
    let default_name = root
        .attributes
        .get("gen_ai.agent.name")
        .cloned()
        .unwrap_or_else(|| Value::String(name.to_string()));
    if default_name.as_str().is_some_and(|name| !name.is_empty()) {
        for span in std::iter::once(&mut root)
            .chain(std::iter::once(&mut agent))
            .chain(steps.values_mut())
            .chain(leaves.iter_mut())
        {
            span.attributes
                .entry("gen_ai.agent.name")
                .or_insert_with(|| default_name.clone());
        }
    }
    result.trace_ids.push(trace);
    if let Some(emit) = emit {
        let mut final_spans = Vec::new();
        if delegated_parent.is_none() {
            final_spans.push(root);
        }
        final_spans.push(agent);
        final_spans.extend(steps.into_values());
        emit(final_spans, true)?;
        return Ok(());
    }
    if delegated_parent.is_none() {
        result.spans.push(root);
    }
    result.spans.push(agent);
    result.spans.extend(steps.into_values());
    result.spans.extend(leaves);
    Ok(())
}

fn pair_events<'a>(
    records: &[&'a AgentActivityEntry],
    warnings: &mut Vec<String>,
) -> Vec<Pair<'a>> {
    let mut pairs: Vec<Pair<'a>> = Vec::new();
    for record in records {
        let (kind, ending) = match record.event_name {
            Some(AgentEventName::LlmRequest) => ("LLM", false),
            Some(AgentEventName::LlmResponse) => ("LLM", true),
            Some(AgentEventName::ToolCall) => ("TOOL", false),
            Some(AgentEventName::ToolResult) => ("TOOL", true),
            _ => continue,
        };
        let tool = kind == "TOOL";
        let step = step_id(record);
        let correlation = correlation(record, tool);
        let matched = if ending {
            pairs
                .iter()
                .rposition(|pair| {
                    pair.kind == kind
                        && pair.end.is_none()
                        && pair.step == step
                        && (correlation.is_none()
                            || pair.key.is_empty()
                            || correlation == Some(pair.key.as_str()))
                })
                .or_else(|| {
                    if tool || correlation.is_none() {
                        return None;
                    }
                    // request 与 response 可能分别只有 request.id 和 response.id；仅在同 STEP 唯一候选时配对。
                    let candidates: Vec<_> = pairs
                        .iter()
                        .enumerate()
                        .filter(|(_, pair)| {
                            pair.kind == kind && pair.end.is_none() && pair.step == step
                        })
                        .collect();
                    (candidates.len() == 1).then(|| candidates[0].0)
                })
        } else {
            None
        };
        if let Some(index) = matched {
            pairs[index].end = Some(record);
        } else if let Some(pair) = pairs.iter_mut().rev().find(|pair| {
            ending
                && correlation.is_some()
                && pair.kind == kind
                && pair.step == step
                && pair
                    .end
                    .is_some_and(|end| self::correlation(end, tool) == correlation)
        }) {
            pair.updates.push(record);
        } else {
            pairs.push(Pair {
                start: if ending { None } else { Some(record) },
                end: if ending { Some(record) } else { None },
                updates: Vec::new(),
                kind,
                step,
                key: correlation.unwrap_or("").to_owned(),
            });
        }
    }
    for pair in &pairs {
        if pair.kind == "TOOL" && pair.end.is_none() {
            let call_id = pair
                .start
                .and_then(|r| r.tool_call_id.as_deref())
                .filter(|id| !id.is_empty())
                .unwrap_or("?");
            warnings.push(format!(
                "Orphan tool.call (tool.call.id={call_id}): no matching tool.result in step"
            ));
        } else if pair.start.is_none() || pair.end.is_none() {
            warnings.push(format!("{} 事件对不完整：{}", pair.kind, pair.key));
        }
    }
    // 结束事件仍保留观测结果；无响应的开始事件不能伪造零时长叶 Span。
    pairs.retain(|pair| pair.end.is_some());
    pairs
}

fn make_span(
    trace: &str,
    id: &str,
    kind: &str,
    name: &str,
    start: i128,
    end: i128,
) -> ReadableSpan {
    let mut span = ReadableSpan::minimal(name, trace, id);
    span.start_time = nano_to_hr_time(start);
    span.end_time = nano_to_hr_time(end);
    span.duration = nano_to_hr_time(end - start);
    span.attributes
        .insert("gen_ai.span.kind".into(), Value::String(kind.into()));
    span
}

fn extend_time(span: &mut ReadableSpan, start: i128, end: i128) {
    let previous_start = span.start_time[0] as i128 * 1_000_000_000 + span.start_time[1] as i128;
    let previous_end = span.end_time[0] as i128 * 1_000_000_000 + span.end_time[1] as i128;
    span.start_time = nano_to_hr_time(previous_start.min(start));
    span.end_time = nano_to_hr_time(previous_end.max(end));
    span.duration = nano_to_hr_time(previous_end.max(end) - previous_start.min(start));
}

fn attribute(value: Value) -> Value {
    match &value {
        Value::Object(_) | Value::Null => Value::String(value.to_string()),
        Value::Array(items) if items.iter().any(|item| !item.is_string()) => {
            Value::String(value.to_string())
        }
        _ => value,
    }
}

fn merge_attributes(
    attributes: &mut Map<String, Value>,
    record: &AgentActivityEntry,
    options: &ConvertOptions,
) {
    // The event-log SDK exposes the canonical event user dimension on spans.
    if !record.user_id.is_empty() {
        attributes
            .entry("gen_ai.user.id")
            .or_insert_with(|| Value::String(record.user_id.clone()));
    }
    for (key, value) in entry_to_object(record) {
        if key.starts_with("gen_ai.")
            || key.starts_with("error.")
            || key == "tool.result.status"
            || options.passthrough_keys.contains(&key)
        {
            attributes.insert(key, attribute(value));
        }
    }
}

fn context_attributes(
    records: &[&AgentActivityEntry],
    options: &ConvertOptions,
) -> Map<String, Value> {
    let mut result = Map::new();
    for record in records {
        if !record.user_id.is_empty() {
            result
                .entry("gen_ai.user.id")
                .or_insert_with(|| Value::String(record.user_id.clone()));
        }
        for (key, value) in entry_to_object(record) {
            if key == "gen_ai.provider.name" {
                let provider = result.entry(key).or_insert_with(|| value.clone());
                if matches!(provider.as_str(), Some("" | "unknown"))
                    && value.as_str().is_some_and(|value| !value.is_empty())
                {
                    *provider = value;
                }
            } else if key.starts_with("gen_ai.agent.")
                || key.starts_with("gen_ai.subagent.")
                || key == "gen_ai.session.id"
                || key == "gen_ai.turn.id"
                || key == "gen_ai.user.id"
                || options.passthrough_keys.contains(&key)
            {
                result.insert(key, attribute(value));
            }
        }
    }
    result
}

fn skill_object(value: &Value) -> Option<Cow<'_, Map<String, Value>>> {
    match value {
        Value::Object(object) => Some(Cow::Borrowed(object)),
        Value::String(text) => serde_json::from_str(text).ok().map(Cow::Owned),
        _ => None,
    }
}

fn restore_skill_identity(
    attributes: &mut Map<String, Value>,
    start: &AgentActivityEntry,
    finish: &AgentActivityEntry,
) {
    const SKILL_TOOLS: &[&str] = &[
        "skill",
        "load_skill",
        "read_skill",
        "skill_view",
        "skill_manage",
    ];
    if start
        .tool_name
        .as_deref()
        .or(finish.tool_name.as_deref())
        .is_some_and(|name| {
            SKILL_TOOLS
                .iter()
                .any(|tool| tool.eq_ignore_ascii_case(name))
        })
    {
        let result = finish
            .tool_call_result
            .as_ref()
            .and_then(skill_object)
            .filter(|result| result.get("success").and_then(Value::as_bool) != Some(false));
        let arguments = start.tool_call_arguments.as_ref().and_then(skill_object);
        for data in result.iter().chain(arguments.iter()) {
            let text = |key| {
                data.get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
            };
            for (key, value) in [
                ("gen_ai.skill.name", text("skill").or_else(|| text("name"))),
                ("gen_ai.skill.id", text("id")),
            ] {
                if let Some(value) = value {
                    attributes
                        .entry(key)
                        .or_insert_with(|| Value::String(value.into()));
                }
            }
        }
    }
    if let Some(name) = attributes.get("gen_ai.skill.name").cloned() {
        attributes.entry("gen_ai.skill.id").or_insert(name);
    }
}

fn openclaw_request_input(
    request: &AgentActivityEntry,
    records: &[&AgentActivityEntry],
) -> Option<Value> {
    if let Some(full) = request.input_messages.as_ref().and_then(message_array) {
        return Some(Value::Array(full));
    }
    // The full snapshot belongs to that model call. Subsequent incremental
    // calls use the conversation deltas and carry system instructions separately.
    let deltas: Vec<_> = records
        .iter()
        .filter(|record| record.event_name == Some(AgentEventName::LlmRequest))
        .filter_map(|record| record.input_messages_delta.as_ref().and_then(message_array))
        .flatten()
        .collect();
    (!deltas.is_empty()).then_some(Value::Array(deltas))
}

fn materialize_input(records: &[&AgentActivityEntry]) -> Option<Value> {
    let mut messages = Vec::new();
    let mut present = false;
    let mut last_hash = None;
    for record in records {
        if let Some(full) = record.input_messages.as_ref().and_then(message_array) {
            messages = full;
            present = true;
            last_hash = record.input_messages_hash.as_deref();
        } else if let Some(delta) = record.input_messages_delta.as_ref().and_then(message_array) {
            present = true;
            if record.input_messages_hash.is_some()
                && record.input_messages_hash.as_deref() == last_hash
            {
                continue;
            }
            // 相邻 Hook 可能重复同一段上下文，只去掉已在末尾出现的前缀。
            let overlap = (0..=messages.len().min(delta.len()))
                .rev()
                .find(|&length| messages[messages.len() - length..] == delta[..length])
                .unwrap_or(0);
            messages.extend_from_slice(&delta[overlap..]);
            last_hash = record.input_messages_hash.as_deref();
        }
    }
    present.then_some(Value::Array(messages))
}

fn message_array(value: &Value) -> Option<Vec<Value>> {
    match value {
        Value::Array(items) => Some(items.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()?
            .as_array()
            .cloned(),
        _ => None,
    }
}

fn aggregate_usage(container: &mut ReadableSpan, leaves: &[ReadableSpan]) {
    for leaf in leaves.iter().filter(|span| {
        span.attributes
            .get("gen_ai.span.kind")
            .and_then(Value::as_str)
            == Some("LLM")
    }) {
        for (key, value) in &leaf.attributes {
            if key.starts_with("gen_ai.usage.") {
                if let Some(number) = value.as_i64() {
                    let previous = container
                        .attributes
                        .get(key)
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    container
                        .attributes
                        .insert(key.clone(), Value::from(previous.saturating_add(number)));
                } else if let Some(number) = value.as_f64() {
                    let previous = container
                        .attributes
                        .get(key)
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    container
                        .attributes
                        .insert(key.clone(), Value::from(previous + number));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(name: &str, time: &str) -> AgentActivityEntry {
        serde_json::from_value(json!({"event.name": name, "time_unix_nano": time,
            "gen_ai.session.id": "s", "gen_ai.turn.id": "t", "gen_ai.step.id": "s1",
            "gen_ai.agent.type": "codex", "trace_id": "0123456789abcdef0123456789abcdef",
            "gen_ai.response.id": "response", "span_id": "1234567890abcdef"}))
        .unwrap()
    }

    #[test]
    fn preserves_nanos_reserved_ids_and_hierarchy() {
        let start = event("llm.request", "1700000000000000001");
        let mut end = event("llm.response", "1700000000000000023");
        end.output_tokens = Some(42);
        let result = GenAiEventLogConverter
            .convert(&[start, end], &ConvertOptions::default())
            .unwrap();
        assert_eq!(result.spans.len(), 4);
        let llm = result.spans.last().unwrap();
        assert_eq!(llm.span_id, "1234567890abcdef");
        assert_eq!(llm.duration, [0, 22]);
        assert_eq!(llm.attributes["gen_ai.usage.output_tokens"], 42);
        let parents: HashSet<_> = result
            .spans
            .iter()
            .map(|span| span.span_id.clone())
            .collect();
        assert!(result
            .spans
            .iter()
            .skip(1)
            .all(|span| parents.contains(span.parent_span_id.as_ref().unwrap())));
        assert_eq!(result.spans[1].attributes["gen_ai.usage.output_tokens"], 42);
    }

    #[test]
    fn claude_entry_never_uses_a_leaf_step_as_its_upstream_parent() {
        let mut request = event("llm.request", "100");
        request.agent_type = "claude-code".into();
        request.parent_span_id = Some("1111111111111111".into());
        let mut response = request.clone();
        response.event_name = Some(AgentEventName::LlmResponse);
        response.time_unix_nano = "200".into();
        let mut marker = event("other", "90");
        marker.agent_type = request.agent_type.clone();
        marker.step_id = None;
        marker.parent_span_id = Some("2222222222222222".into());

        for (records, expected) in [
            (vec![request.clone(), response.clone()], None),
            (vec![marker, request, response], Some("2222222222222222")),
        ] {
            let result = GenAiEventLogConverter
                .convert(&records, &ConvertOptions::default())
                .unwrap();
            let of_kind = |kind| {
                result
                    .spans
                    .iter()
                    .find(|span| span.attributes["gen_ai.span.kind"] == kind)
                    .unwrap()
            };
            assert_eq!(of_kind("ENTRY").parent_span_id.as_deref(), expected);
            assert_eq!(
                of_kind("AGENT").parent_span_id.as_deref(),
                Some(of_kind("ENTRY").span_id.as_str())
            );
            assert_eq!(
                of_kind("LLM").parent_span_id.as_deref(),
                Some(of_kind("STEP").span_id.as_str())
            );
        }
    }

    #[test]
    fn canonical_container_operations_and_names_cannot_inherit_leaf_operation() {
        let mut start = event("llm.request", "100");
        start
            .extra
            .insert("gen_ai.operation.name".into(), json!("chat"));
        let result = GenAiEventLogConverter
            .convert(
                &[start, event("llm.response", "200")],
                &ConvertOptions {
                    passthrough_keys: vec!["gen_ai.operation.name".into()],
                    ..Default::default()
                },
            )
            .unwrap();
        for (kind, operation, name) in [
            ("ENTRY", "enter", "enter_ai_application_system"),
            ("AGENT", "invoke_agent", "invoke_agent codex"),
            ("STEP", "react", "react step"),
            ("LLM", "chat", "chat unknown"),
        ] {
            let span = result
                .spans
                .iter()
                .find(|s| s.attributes["gen_ai.span.kind"] == kind)
                .unwrap();
            assert_eq!(span.attributes["gen_ai.operation.name"], operation);
            assert_eq!(span.name, name);
        }
    }

    #[test]
    fn preserves_turn_llm_metadata_and_tool_types() {
        let system = json!([{"type":"text","content":"Read the test file"}]);
        let definitions = json!([{"type":"function","name":"read"}]);
        let mut first = event("llm.request", "100");
        first.system_instructions = Some(system.clone());
        first.tool_definitions = Some(definitions.clone());
        let mut records = vec![first, event("llm.response", "200")];
        for (kind, time) in [("llm.request", "300"), ("llm.response", "400")] {
            let mut row = event(kind, time);
            row.step_id = Some("s2".into());
            row.span_id = None;
            records.push(row);
        }
        for (turn, time, tool_type) in [("t", 500, None), ("other", 700, Some("extension"))] {
            let mut call = event("tool.call", &time.to_string());
            call.turn_id = Some(turn.into());
            call.tool_call_id = Some(turn.into());
            call.span_id = None;
            if let Some(tool_type) = tool_type {
                call.extra
                    .insert("gen_ai.tool.type".into(), json!(tool_type));
            }
            let mut result = call.clone();
            result.event_name = Some(AgentEventName::ToolResult);
            result.time_unix_nano = (time + 100).to_string();
            records.extend([call, result]);
        }
        for (kind, time) in [("llm.request", "910"), ("llm.response", "920")] {
            let mut row = event(kind, time);
            row.turn_id = Some("other".into());
            row.span_id = None;
            records.push(row);
        }
        let converted = GenAiEventLogConverter
            .convert(&records, &ConvertOptions::default())
            .unwrap();
        let mut matched_models = 0;
        let mut matched_tools = 0;
        for span in &converted.spans {
            let attrs = &span.attributes;
            let same_turn = attrs["gen_ai.turn.id"] == "t";
            match attrs["gen_ai.span.kind"].as_str() {
                Some("LLM") if same_turn => {
                    assert_eq!(attrs["gen_ai.tool.definitions"], definitions.to_string());
                    assert_eq!(attrs["gen_ai.system_instructions"], system.to_string());
                    matched_models += 1;
                }
                Some("LLM") => {
                    assert!(!attrs.contains_key("gen_ai.tool.definitions"));
                    assert!(!attrs.contains_key("gen_ai.system_instructions"));
                }
                Some("TOOL") => {
                    assert_eq!(
                        attrs["gen_ai.tool.type"],
                        if same_turn { "function" } else { "extension" }
                    );
                    matched_tools += 1;
                }
                Some("STEP") => assert_eq!(span.name, "react step"),
                _ => {}
            }
        }
        assert_eq!((matched_models, matched_tools), (2, 2));
    }

    #[test]
    fn preserves_conversation_models_provider_and_skill_identity() {
        let mut hook = event("other", "90");
        hook.request_model = Some("unknown".into());
        let mut request = event("llm.request", "100");
        request.request_model = Some("requested-model".into());
        request.provider_name = "test-provider".into();
        let mut response = event("llm.response", "200");
        response.response_model = Some("served-model".into());
        response.provider_name = "unknown".into();
        let mut call = event("tool.call", "300");
        call.tool_name = Some("Skill".into());
        call.tool_call_id = Some("skill-call".into());
        call.tool_call_arguments = Some(json!({"skill": "qw-app"}));
        call.span_id = None;
        let mut result = event("tool.result", "400");
        result.tool_name = call.tool_name.clone();
        result.tool_call_id = call.tool_call_id.clone();
        result.tool_call_result = Some(json!({"success": false, "name": "unreliable-result"}));
        result.span_id = None;
        let converted = GenAiEventLogConverter
            .convert(
                &[hook, request, response, call, result],
                &ConvertOptions::default(),
            )
            .unwrap();
        let attrs = |kind| {
            &converted
                .spans
                .iter()
                .find(|span| span.attributes["gen_ai.span.kind"] == kind)
                .unwrap()
                .attributes
        };
        assert_eq!(attrs("AGENT")["gen_ai.provider.name"], "test-provider");
        assert_eq!(attrs("AGENT")["gen_ai.request.model"], "requested-model");
        assert_eq!(attrs("AGENT")["gen_ai.response.model"], "served-model");
        assert_eq!(attrs("AGENT")["gen_ai.response.id"], "response");
        for kind in ["AGENT", "LLM"] {
            assert_eq!(attrs(kind)["gen_ai.conversation.id"], "s");
        }
        assert_eq!(attrs("TOOL")["gen_ai.skill.name"], "qw-app");
        assert_eq!(attrs("TOOL")["gen_ai.skill.id"], "qw-app");
    }

    #[test]
    fn openclaw_incremental_requests_do_not_repeat_snapshot_system_messages() {
        let system = json!({"role": "system", "parts": [{"type": "text", "content": "system"}]});
        let user = json!({"role": "user", "parts": [{"type": "text", "content": "user"}]});
        let tool = json!({"role": "tool", "parts": [{"type": "tool_call_response", "id": "read"}]});
        let mut first = event("llm.request", "100");
        let mut end = event("llm.response", "200");
        let mut next = event("llm.request", "300");
        let mut next_end = event("llm.response", "400");
        first.input_messages = Some(json!([system, user]));
        first.input_messages_delta = Some(json!([user]));
        next.input_messages_delta = Some(json!([tool]));
        for event in [&mut next, &mut next_end] {
            event.step_id = Some("s2".into());
            event.response_id = Some("second-response".into());
            event.span_id = None;
        }
        for event in [&mut first, &mut end, &mut next, &mut next_end] {
            event.agent_type = "openclaw".into();
        }
        let converted = GenAiEventLogConverter
            .convert(&[first, end, next, next_end], &ConvertOptions::default())
            .unwrap();
        let observed: Vec<_> = converted
            .spans
            .iter()
            .filter(|span| span.attributes["gen_ai.span.kind"] == "LLM")
            .map(|span| message_array(&span.attributes["gen_ai.input.messages"]).unwrap())
            .collect();
        assert_eq!(observed, vec![vec![system, user.clone()], vec![user, tool]]);
    }

    #[test]
    fn parallel_tool_calls_keep_distinct_execution_ids() {
        let mut records = Vec::new();
        for (index, name) in ["tool.call", "tool.call", "tool.result", "tool.result"]
            .iter()
            .enumerate()
        {
            let mut record = event(name, &(100 + index).to_string());
            record.span_id = None;
            record.tool_call_id = Some(format!("tool-{}", index % 2));
            records.push(record);
        }
        let result = GenAiEventLogConverter
            .convert(&records, &ConvertOptions::default())
            .unwrap();
        let tools: Vec<_> = result
            .spans
            .iter()
            .filter(|span| span.attributes["gen_ai.span.kind"] == "TOOL")
            .collect();
        assert_eq!(tools.len(), 2);
        assert_ne!(tools[0].span_id, tools[1].span_id);
        assert!(result.warnings.is_empty());
    }

    #[test]
    fn rejects_invalid_timestamps_in_strict_mode() {
        let record = event("llm.response", "not-a-timestamp");
        assert!(GenAiEventLogConverter
            .convert(
                &[record],
                &ConvertOptions {
                    strict: true,
                    ..Default::default()
                }
            )
            .is_err());
    }

    #[test]
    fn orphan_requests_do_not_fabricate_leaf_spans_but_keep_input() {
        let mut input = event("other", "99");
        input.input_messages_delta = Some(json!([{"role":"user", "content":"保留输入"}]));
        let result = GenAiEventLogConverter
            .convert(
                &[
                    input,
                    event("llm.request", "100"),
                    event("tool.call", "101"),
                ],
                &ConvertOptions::default(),
            )
            .unwrap();
        assert_eq!(result.spans.len(), 2);
        assert_eq!(result.spans[0].attributes["gen_ai.span.kind"], "ENTRY");
        assert_eq!(result.spans[1].attributes["gen_ai.span.kind"], "AGENT");
        assert!(result.spans[1].attributes["gen_ai.input.messages"]
            .as_str()
            .unwrap()
            .contains("保留输入"));
        assert_eq!(result.warnings.len(), 2);
    }

    #[test]
    fn cancelled_response_preserves_step_finish_reason() {
        let start = event("llm.request", "100");
        let mut end = event("llm.response", "200");
        end.finish_reasons = Some(vec!["cancelled".into()]);
        let result = GenAiEventLogConverter
            .convert(&[start, end], &ConvertOptions::default())
            .unwrap();
        assert!(result.warnings.is_empty());
        let step = result
            .spans
            .iter()
            .find(|span| span.attributes["gen_ai.span.kind"] == "STEP")
            .unwrap();
        assert_eq!(step.attributes["gen_ai.react.finish_reason"], "cancelled");
        assert_eq!(
            result.spans.last().unwrap().attributes["gen_ai.response.finish_reasons"],
            json!(["cancelled"])
        );
    }
}
