import { describe,it,expect } from 'vitest';
import { parseInteractions } from '../../../../assets/hooks/copilot/interaction-parser.mjs';
import { backgroundRead, conversation, overlappingTurns, toolConversation } from './hybrid-fixture.mjs';

describe('Copilot background results and step ownership', () => {
  it.each(['read_bash','read_powershell','read_agent'])('keeps injected %s as context in both modes', name => {
    const {events,spans} = backgroundRead(name);
    for (const native of [false,true]) {
      const batches = parseInteractions(events, native ? spans : [], {requireOtel:native});
      expect(batches).toHaveLength(1);
      const records = batches[0].records;
      expect(records.map(r => r['event.name'])).toEqual(['other','llm.request','llm.response','react.step']);
      const input = records[1]['gen_ai.input.messages_delta'];
      expect(input.map(m => m.role)).toEqual(['user','assistant','tool']);
      expect(input[1].parts[0]).toMatchObject({name,id:'injected'});
      expect(input[2].parts[0]).toMatchObject({id:'injected',response:{content:'background output'}});
      expect(records[2]['gen_ai.usage.total_tokens']).toBe(native ? 110 : undefined);
    }
  });

  it('leaves later background reads for the retry when a failed call has no transcript response', () => {
    const {events,spans} = backgroundRead();
    const [chat,root] = spans;
    const second = root.startTime[0];
    spans.push({
      ...chat, spanId:'failed-chat', status:{code:2},
      startTime:[second,200_000_000], endTime:[second,700_000_000],
      attributes:{
        ...root.attributes, 'gen_ai.operation.name':'chat', 'gen_ai.response.id':'failed-api',
        'gen_ai.request.model':chat.attributes['gen_ai.request.model'], 'error.type':'provider_error',
      },
    });
    const records = parseInteractions(events,spans,{requireOtel:true})[0].records;
    expect(records.filter(r => r['event.name'] === 'llm.request')).toMatchObject([
      {'gen_ai.request.id':'failed-api', 'gen_ai.input.messages_delta':[{role:'user'}]},
      {'gen_ai.request.id':'interaction-a-api', 'gen_ai.input.messages_delta':[
        {role:'assistant',parts:[{id:'injected',name:'read_bash'}]},
        {role:'tool',parts:[{id:'injected',response:{content:'background output'}}]},
      ]},
    ]);
  });

  it('keeps real reads and ambiguous messages, even when a notification is nearby', () => {
    for (const fields of [{model:'test'}, {apiCallId:'real'}, {content:'progress'}, {turnId:'0'}]) {
      const {events} = backgroundRead();
      Object.assign(events[4].data, fields);
      const records = parseInteractions(events)[0].records;
      expect(records.filter(r=>r['event.name']==='llm.response')).toHaveLength(2);
      expect(records.find(r=>r['event.name']==='tool.result')['gen_ai.tool.call.id']).toBe('injected');
    }
    const {events} = backgroundRead();
    events[3].data.kind.shellId = 'unrelated';
    expect(parseInteractions(events)[0].records.filter(r=>r['event.name']==='llm.response')).toHaveLength(2);
  });

  it('keeps failed notifications and independently timed native tool executions', () => {
    const {events,spans} = backgroundRead();
    events[6].data.success = false;
    const failed = parseInteractions(events)[0].records.find(r=>r['event.name']==='tool.result');
    expect(failed['gen_ai.tool.success']).toBe(false);
    events[6].data.success = true;
    spans.push({...spans[0],spanId:'native-tool',attributes:{
      'gen_ai.operation.name':'execute_tool','gen_ai.tool.call.id':'injected','gen_ai.conversation.id':'session-test',
    }});
    const native = parseInteractions(events,spans,{requireOtel:true})[0].records;
    expect(native.filter(r=>r['event.name']==='tool.result')).toHaveLength(1);
    expect(native.filter(r=>r['event.name']==='llm.response')).toHaveLength(1);
  });

  it('does not close the root on a child final message, turn end or abort', () => {
    const {events} = overlappingTurns();
    const partial = events.slice(0,7);
    expect(parseInteractions(partial)).toEqual([]);
    expect(parseInteractions([...partial, {...partial.at(-1),type:'abort'}])).toEqual([]);
    const records = parseInteractions(events)[0].records;
    expect(records.filter(r=>r['event.name']==='llm.response')).toHaveLength(3);
    expect(records.at(-1)['gen_ai.copilot.interaction.error']).toBeUndefined();
  });

  it('accepts child input at the same millisecond as turn_start without changing the root prompt', () => {
    const {events} = overlappingTurns();
    events.splice(4,0,{...events[4],type:'user.message',id:'child-prompt',data:{content:'child input'}});
    const batches = parseInteractions(events);
    expect(batches).toHaveLength(1);
    const records = batches[0].records;
    expect(records.filter(r=>r['event.name']==='other')).toHaveLength(1);
    const req = records.find(r=>r['gen_ai.request.id']==='child-api');
    expect(req['gen_ai.input.messages_delta']).toEqual([{role:'user',parts:[{type:'text',content:'child input'}]}]);
  });

  it('uses separate occurrences even when the same actor restarts turn zero', () => {
    const {events} = toolConversation();
    for (const e of events) if (e.data.turnId === '1') e.data.turnId = '0';
    const records = parseInteractions(events)[0].records;
    const reqs = records.filter(r=>r['event.name']==='llm.request');
    expect(reqs.map(r=>r.time_unix_nano)).toEqual([2,6].map(t=>String(Date.UTC(2026,8,1,0,0,t))+'000000'));
    expect(reqs[0]['gen_ai.step.id']).not.toBe(reqs[1]['gen_ai.step.id']);
    expect(records.find(r=>r['event.name']==='tool.call')['gen_ai.step.id']).toBe(reqs[0]['gen_ai.step.id']);
    expect(parseInteractions(events)[0].records.map(r=>r['event.id'])).toEqual(records.map(r=>r['event.id']));
  });
});
describe('Copilot native OTel / transcript contract',()=>{
 it('emits only newly observed request fragments and never copies inputs to the response',()=>{
  const f=toolConversation();
  const records=parseInteractions(f.events,f.spans,{requireOtel:true})[0].records;
  const requests=records.filter(r=>r['event.name']==='llm.request');
  expect(requests).toHaveLength(2);
  expect(requests[0]['gen_ai.input.messages_delta'].map(m=>m.role)).toEqual(['user']);
  expect(requests[1]['gen_ai.input.messages_delta'].map(m=>m.role)).toEqual(['assistant','tool']);
  expect(requests[1]['gen_ai.input.messages_delta'][1].parts[0].response).toEqual({content:'sample file contents'});
  for(const r of records.filter(r=>r['event.name'].startsWith('llm.'))){
   expect(r['gen_ai.input.messages']).toBeUndefined();
   if(r['event.name']==='llm.response')expect(r['gen_ai.input.messages_delta']).toBeUndefined();
  }
 });
 it('does not repeat previous interactions in a later request',()=>{
  const a=conversation(),b=conversation({interaction:'interaction-b',base:10});b.events[1].data.content='Next prompt.';
  const batches=parseInteractions([...a.events,...b.events.slice(1)],[...a.spans,...b.spans],{requireOtel:true});
  const request=batches[1].records.find(r=>r['event.name']==='llm.request');
  expect(request['gen_ai.input.messages_delta']).toEqual([{role:'user',parts:[{type:'text',content:'Next prompt.'}]}]);
 });
 it('separates repeated turn 0 by interaction and keeps real usage',()=>{
  const a=conversation(),b=conversation({interaction:'interaction-b',base:10});
  const batches=parseInteractions([...a.events,...b.events.slice(1)],[...a.spans,...b.spans],{requireOtel:true});
  expect(batches).toHaveLength(2);
  expect(new Set(batches.map(b=>b.records[0].trace_id)).size).toBe(2);
  for(const b of batches){const llm=b.records.find(r=>r['event.name']==='llm.response');expect(llm['gen_ai.usage.input_tokens']).toBe(100);expect(llm['gen_ai.usage.total_tokens']).toBe(110);expect(llm['gen_ai.session.id']).toBe('session-test');expect(b.records.filter(r=>r['gen_ai.turn.end'])).toHaveLength(1);}
 });
 it('waits for both the root and matching message/usage, regardless of arrival order',()=>{
  const {events,spans}=conversation();
  expect(parseInteractions(events,spans.slice(0,1),{requireOtel:true})).toEqual([]);
  expect(parseInteractions(events.filter(e=>e.type!=='assistant.message'),spans,{requireOtel:true})).toEqual([]);
  expect(parseInteractions(events,spans.slice(1),{requireOtel:true})).toEqual([]);
  expect(parseInteractions(events,spans,{requireOtel:true})).toHaveLength(1);
 });
 it('does not fabricate unavailable token fields',()=>{
  const {events}=conversation();const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');expect(llm['gen_ai.usage.input_tokens']).toBeUndefined();
 });
 it('marks absent usage explicitly so dashboards can tell unknown from zero',()=>{
  const {events}=conversation();const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.present']).toBe(false);
 });
 it('does not mark usage absent when any usage evidence exists (output-only intellij case)',()=>{
  const {events}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:events[2].timestamp,data:{usage:{accounting:{usageId:'interaction-a-api'},outputTokens:11}}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.output_tokens']).toBe(11);
  expect(llm['gen_ai.usage.input_tokens']).toBeUndefined();
  expect(llm['gen_ai.usage.present']).toBeUndefined();
 });
 it('preserves partial cache/reasoning usage and omits the absent marker',()=>{
  const {events}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:events[2].timestamp,data:{usage:{accounting:{usageId:'interaction-a-api'},cacheReadTokens:12,reasoningTokens:4}}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.cache_read.input_tokens']).toBe(12);
  expect(llm['gen_ai.usage.reasoning.output_tokens']).toBe(4);
  expect(llm['gen_ai.usage.input_tokens']).toBeUndefined();
  expect(llm['gen_ai.usage.output_tokens']).toBeUndefined();
  expect(llm['gen_ai.usage.present']).toBeUndefined();
 });
 it('treats a valid zero usage field as evidence and omits the absent marker',()=>{
  const {events}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:events[2].timestamp,data:{usage:{accounting:{usageId:'interaction-a-api'},cacheWriteTokens:0}}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.cache_creation.input_tokens']).toBe(0);
  expect(llm['gen_ai.usage.present']).toBeUndefined();
 });
 it('fills token usage from session.usage_record in transcript-only mode',()=>{
  const {events}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:events[2].timestamp,data:{apiCallIdFromUsageId:true,usage:{accounting:{usageId:'interaction-a-api'},inputTokens:17246,outputTokens:34,cacheReadTokens:896,cacheWriteTokens:0,reasoningTokens:5}}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.input_tokens']).toBe(17246);
  expect(llm['gen_ai.usage.output_tokens']).toBe(34);
  expect(llm['gen_ai.usage.total_tokens']).toBe(17280);
  expect(llm['gen_ai.usage.cache_read.input_tokens']).toBe(896);
  expect(llm['gen_ai.usage.cache_creation.input_tokens']).toBe(0);
  expect(llm['gen_ai.usage.reasoning.output_tokens']).toBe(5);
 });
 it('native span usage keeps priority; usage_record only fills missing keys',()=>{
  const {events,spans}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:events[2].timestamp,data:{usage:{accounting:{usageId:'interaction-a-api'},inputTokens:999,outputTokens:9,cacheWriteTokens:7}}});
  const llm=parseInteractions(events,spans,{requireOtel:true})[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.input_tokens']).toBe(100);
  expect(llm['gen_ai.usage.output_tokens']).toBe(10);
  expect(llm['gen_ai.usage.cache_read.input_tokens']).toBe(50);
  expect(llm['gen_ai.usage.cache_creation.input_tokens']).toBe(7);
  expect(llm['gen_ai.usage.total_tokens']).toBe(110);
 });
 it('an unmatched usage_record fabricates nothing',()=>{
  const {events}=conversation();
  events.splice(2,0,{type:'session.usage_record',id:'usage-x',timestamp:events[2].timestamp,data:{usage:{accounting:{usageId:'other-call'},inputTokens:500,outputTokens:5}}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.input_tokens']).toBeUndefined();
  expect(llm['gen_ai.usage.total_tokens']).toBeUndefined();
 });
 it('fills output_tokens from assistant.message when no usage_record exists (JetBrains 1.0.70)',()=>{
  const {events}=conversation();
  events[3].data.outputTokens=11; // assistant.message, phase=final_answer
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.output_tokens']).toBe(11);
  expect(llm['gen_ai.usage.input_tokens']).toBeUndefined();
  expect(llm['gen_ai.usage.total_tokens']).toBeUndefined();
 });
 it('message output_tokens takes the max across phases and never overrides stronger evidence',()=>{
  const {events}=conversation();
  events[3].data.outputTokens=3;
  // The second phase message arrives before turn_end closes the interaction;
  // upstream parser requires the closing turn_end to follow the final message.
  events.splice(4,0,{type:'assistant.message',id:'m-final',timestamp:events[4].timestamp,data:{interactionId:'interaction-a',turnId:'0',apiCallId:'interaction-a-api',messageId:'m-final',model:'qwen-test',content:'Done again.',toolRequests:[],phase:'final_answer',outputTokens:11}});
  const llm=parseInteractions(events)[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.output_tokens']).toBe(11);
 });
 it('span usage_record and message agree: message never overrides',()=>{
  const {events,spans}=conversation();
  events[3].data.outputTokens=999;
  const llm=parseInteractions(events,spans,{requireOtel:true})[0].records.find(r=>r['event.name']==='llm.response');
  expect(llm['gen_ai.usage.output_tokens']).toBe(10);
 });
 it('preserves every model in an independent shutdown summary',()=>{
  const {events,spans}=conversation();const models={one:{usage:{inputTokens:1}},two:{usage:{inputTokens:2}}};events.push({type:'session.shutdown',id:'shutdown-1',timestamp:'2026-09-01T00:00:09Z',data:{modelMetrics:models}});
  const b=parseInteractions(events,spans,{requireOtel:true});expect(b).toHaveLength(2);expect(b[1].records[0]['gen_ai.session.model_metrics']).toEqual(models);expect(b[1].records[0].trace_id).toBeUndefined();expect(b[0].records.every(r=>r['gen_ai.session.model_metrics']===undefined)).toBe(true);
 });
 it('uses native cancelled tool endpoint even without transcript completion',()=>{
  const {events,spans}=conversation({cancelled:true});events.splice(4,0,{type:'tool.execution_start',id:'tool-start',timestamp:'2026-09-01T00:00:03Z',data:{interactionId:'interaction-a',turnId:'0',toolCallId:'tool-a',toolName:'bash',arguments:{command:'sleep 5'}}});
  spans.push({type:'span',traceId:spans[0].traceId,spanId:'tool-span',startTime:spans[0].endTime,endTime:spans[1].endTime,status:{code:2},attributes:{'gen_ai.operation.name':'execute_tool','gen_ai.conversation.id':'session-test','gen_ai.tool.call.id':'tool-a','error.type':'cancelled'}});
  const records=parseInteractions(events,spans,{requireOtel:true})[0].records;const tool=records.find(r=>r['event.name']==='tool.result');expect(tool['gen_ai.tool.success']).toBe(false);expect(tool['error.type']).toBe('cancelled');expect(tool['gen_ai.tool.call.result']).toBeUndefined();
 });
 it('retains a provider failure with no assistant output or fabricated usage',()=>{
  const {events,spans}=conversation();
  spans[0].status={code:2};spans[0].attributes['error.type']='provider_error';
  for(const key of Object.keys(spans[0].attributes))if(key.startsWith('gen_ai.usage.'))delete spans[0].attributes[key];
  spans[1].status={code:2};spans[1].attributes['error.type']='provider_error';
  const batch=parseInteractions(events.filter(e=>e.type!=='assistant.message'),spans,{requireOtel:true});
  expect(batch).toHaveLength(1);const response=batch[0].records.find(r=>r['event.name']==='llm.response');
  expect(response['error.type']).toBe('provider_error');expect(response['gen_ai.usage.input_tokens']).toBeUndefined();expect(response['gen_ai.output.messages']).toBeUndefined();
 });

});

it('uses transcript ordering for skewed native clocks without changing span timing', () => {
 const f = toolConversation();
 const nativeStart = [Date.UTC(2026, 8, 1) / 1000, 0];
 for (const span of f.spans) { span.startTime = nativeStart; }
 const records = parseInteractions(f.events, f.spans, { requireOtel: true })[0].records;
 const requests = records.filter(r => r['event.name'] === 'llm.request');
 expect(requests).toHaveLength(2);
 expect(requests[0]['gen_ai.input.messages_delta'].map(m => m.role)).toEqual(['user']);
 expect(requests[1]['gen_ai.input.messages_delta'].map(m => m.role)).toEqual(['assistant', 'tool']);
 for (const request of requests) expect(request.time_unix_nano).toBe(String(BigInt(nativeStart[0]) * 1_000_000_000n));
});
