import { describe,it,expect } from 'vitest';
import { parseInteractions } from '../../../../assets/hooks/copilot/interaction-parser.mjs';
import { conversation, toolConversation } from './hybrid-fixture.mjs';
import { projectedInvocationAttributeKeys } from '../../../../assets/hooks/shared/invocation-attributes.mjs';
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
 it('attributes the full interaction to its first native clientTurnId, not steering or shutdown',()=>{
  const a=toolConversation(), b=conversation({interaction:'interaction-b',base:12});
  const capsule=attrs=>'b25cc1b3-264a-4433-a2e8-e5be447eebfe~pilot-v1~'
    +Buffer.from(JSON.stringify(attrs)).toString('base64url');
  const attrs={'memory.user_id':'tenant:a','memory.sampled':false};
  a.events[1].data.clientTurnId=capsule(attrs);
  a.events.splice(3,0,{type:'user.message',id:'steer',timestamp:'2026-09-01T00:00:02.5Z',
    data:{interactionId:'interaction-a',content:'Read the sample.',clientTurnId:capsule({'memory.user_id':'tenant:b'})}});
  const shutdown={type:'session.shutdown',id:'shutdown',timestamp:'2026-09-01T00:00:25Z',
    data:{modelMetrics:{model:{usage:{inputTokens:1}}}}};
  const [first,next,summary]=parseInteractions([...a.events,...b.events.slice(1),shutdown],
    [...a.spans,...b.spans],{requireOtel:true});
  expect(first.records.some(r=>r['event.name']==='tool.result')).toBe(true);
  for(const row of first.records){
   expect(row).toMatchObject(attrs);
   expect(projectedInvocationAttributeKeys(row)).toEqual(Object.keys(attrs));
  }
  for(const row of [...next.records,...summary.records]){
   expect(row['memory.user_id']).toBeUndefined();
   expect(projectedInvocationAttributeKeys(row)).toEqual([]);
  }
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
