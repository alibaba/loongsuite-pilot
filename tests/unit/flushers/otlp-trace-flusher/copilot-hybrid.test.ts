import { describe,it,expect } from 'vitest';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { parseInteractions } from '../../../../assets/hooks/copilot/interaction-parser.mjs';
import { backgroundRead, conversation, overlappingTurns, toolConversation } from '../../hooks/copilot/hybrid-fixture.mjs';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

describe('Copilot hybrid final spans',()=>{
 it('does not export a notification as a chat and uses each actor’s real clock',async()=>{
  for (const f of [backgroundRead(),overlappingTurns()]) {
   const captured:ReadableSpan[]=[];
   const flusher=new OtlpTraceFlusher({enabled:true,protocol:'http/protobuf',serviceName:'test',endpoints:[{name:'test',endpoint:'http://localhost:4318'}]},undefined,()=>({export:(spans,cb)=>{captured.push(...spans);cb({code:0});},shutdown:async()=>{}}));
   await flusher.sendBatch(parseInteractions(f.events)[0].records);
   await flusher.shutdown();
   const llms=captured.filter(s=>s.attributes['gen_ai.span.kind']==='LLM');
   const steps=captured.filter(s=>s.attributes['gen_ai.span.kind']==='STEP');
   const messages=f.events.filter(e=>e.type==='assistant.message' && e.data.apiCallId);
   expect(llms).toHaveLength(messages.length);
   expect(steps).toHaveLength(messages.length);
   expect(new Set(llms.map(s=>s.parentSpanId)).size).toBe(messages.length);
   for(const message of messages){
    const start=f.events.find(e=>e.type==='assistant.turn_start' && e.agentId===message.agentId && e.data.turnId===message.data.turnId)!;
    const llm=llms.find(s=>s.attributes['gen_ai.response.id']===message.data.apiCallId)!;
    expect(llm.startTime[0]*1000+llm.startTime[1]/1e6).toBe(Date.parse(start.timestamp));
    expect(llm.endTime[0]*1000+llm.endTime[1]/1e6).toBe(Date.parse(message.timestamp));
   }
   const tools=captured.filter(s=>s.attributes['gen_ai.span.kind']==='TOOL');
   if (messages.length===1) {
    expect(tools).toHaveLength(0);
    expect(llms[0].attributes['gen_ai.input.messages']).toContain('background output');
   } else {
    expect(tools).toHaveLength(1);
    expect(tools[0].parentSpanId).toBe(llms.find(s=>s.attributes['gen_ai.response.id']==='interaction-a-api')!.parentSpanId);
   }
  }
 });
 it('reconstructs within-interaction LLM input from deltas while preserving roots, tool results and tokens',async()=>{
  const f=toolConversation();const captured:ReadableSpan[]=[];
  const flusher=new OtlpTraceFlusher({enabled:true,protocol:'http/protobuf',serviceName:'test',endpoints:[{name:'test',endpoint:'http://localhost:4318'}]},undefined,()=>({export:(spans,cb)=>{captured.push(...spans);cb({code:0});},shutdown:async()=>{}}));
  await flusher.sendBatch(parseInteractions(f.events,f.spans,{requireOtel:true})[0].records);await flusher.shutdown();
  expect(new Set(captured.map(s=>s.spanContext().traceId)).size).toBe(1);
  const llms=captured.filter(s=>s.attributes['gen_ai.span.kind']==='LLM').sort((a,b)=>a.startTime[0]-b.startTime[0]);
  expect(llms).toHaveLength(2);
  expect(JSON.parse(String(llms[0].attributes['gen_ai.input.messages'])).map((m:any)=>m.role)).toEqual(['user']);
  expect(JSON.parse(String(llms[1].attributes['gen_ai.input.messages'])).map((m:any)=>m.role)).toEqual(['user','assistant','tool']);
  for(const root of captured.filter(s=>['ENTRY','AGENT'].includes(String(s.attributes['gen_ai.span.kind'])))){
   expect(JSON.parse(String(root.attributes['gen_ai.input.messages']))).toEqual([{role:'user',parts:[{type:'text',content:'Read the sample.'}]}]);
  }
  const agent=captured.find(s=>s.attributes['gen_ai.span.kind']==='AGENT')!;
  expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(200);
  expect(captured.filter(s=>s.attributes['gen_ai.span.kind']==='TOOL')).toHaveLength(1);
 });
 it('exports separate traces, exact LLM/AGENT usage and no summary trace',async()=>{
  const captured:ReadableSpan[]=[];
  const flusher=new OtlpTraceFlusher({enabled:true,protocol:'http/protobuf',serviceName:'test',endpoints:[{name:'test',endpoint:'http://localhost:4318'}]},undefined,()=>({export:(spans,cb)=>{captured.push(...spans);cb({code:0});},shutdown:async()=>{}}));
  const a=conversation(),b=conversation({interaction:'interaction-b',base:10});
  b.events[1].data.content='Second prompt.';
  const records=parseInteractions([...a.events,...b.events.slice(1),{type:'session.shutdown',id:'summary',timestamp:'2026-09-01T00:00:30Z',data:{modelMetrics:{}}}],[...a.spans,...b.spans],{requireOtel:true}).flatMap(b=>b.records);
  await flusher.sendBatch(records.map(r=>({...r,'gen_ai.copilot.telemetry.source':'native-otel'})));await flusher.shutdown();
  expect(new Set(captured.map(s=>s.spanContext().traceId)).size).toBe(2);
  const llms=captured.filter(s=>s.attributes['gen_ai.span.kind']==='LLM');expect(llms).toHaveLength(2);
  for(const s of llms){expect(s.attributes['gen_ai.usage.input_tokens']).toBe(100);expect(s.attributes['gen_ai.usage.output_tokens']).toBe(10);expect(s.duration[0]+s.duration[1]/1e9).toBeGreaterThan(0);}
  for(const root of captured.filter(s=>['ENTRY','AGENT'].includes(String(s.attributes['gen_ai.span.kind'])))){
   expect(root.attributes['gen_ai.copilot.telemetry.source']).toBe('native-otel');
   expect(JSON.parse(String(root.attributes['gen_ai.input.messages']))).toEqual([{role:'user',parts:[{type:'text',content: root.spanContext().traceId===records.find(r=>r['gen_ai.copilot.interaction.id']==='interaction-b')!.trace_id ? 'Second prompt.' : 'Read the sample.'}]}]);
  }
  const agents=captured.filter(s=>s.attributes['gen_ai.span.kind']==='AGENT');expect(agents).toHaveLength(2);for(const s of agents)expect(s.attributes['gen_ai.usage.input_tokens']).toBe(100);
 });
 it('keeps the absent-usage marker on its own LLM span only and passes through the join key',async()=>{
  const captured:ReadableSpan[]=[];
  const flusher=new OtlpTraceFlusher({enabled:true,protocol:'http/protobuf',serviceName:'test',endpoints:[{name:'test',endpoint:'http://localhost:4318'}]},undefined,()=>({export:(spans,cb)=>{captured.push(...spans);cb({code:0});},shutdown:async()=>{}}));
  const f=toolConversation();
  // Call A (interaction-a-api) has engine usage evidence; call B (second-api) has none.
  f.events.splice(2,0,{type:'session.usage_record',id:'usage-1',timestamp:f.events[2].timestamp,data:{usage:{accounting:{usageId:'interaction-a-api'},inputTokens:17246,outputTokens:34}}});
  const records=parseInteractions(f.events).flatMap(b=>b.records).map(r=>({...r,'gen_ai.copilot.session_id':'session-test','gen_ai.copilot.telemetry.source':'transcript-only'}));
  const responses=records.filter(r=>r['event.name']==='llm.response');
  expect(responses.map(r=>r['gen_ai.response.id'])).toEqual(['interaction-a-api','second-api']);
  expect(responses[0]['gen_ai.usage.present']).toBeUndefined();
  expect(responses[1]['gen_ai.usage.present']).toBe(false);
  await flusher.sendBatch(records);await flusher.shutdown();
  const llmSpans=captured.filter(s=>s.attributes['gen_ai.span.kind']==='LLM');
  const callA=llmSpans.find(s=>s.attributes['gen_ai.response.id']==='interaction-a-api')!;
  const callB=llmSpans.find(s=>s.attributes['gen_ai.response.id']==='second-api')!;
  expect(callA.attributes['gen_ai.usage.input_tokens']).toBe(17246);
  expect(callA.attributes['gen_ai.usage.output_tokens']).toBe(34);
  expect(callA.attributes['gen_ai.usage.present']).toBeUndefined();
  expect(callB.attributes['gen_ai.usage.present']).toBe(false);
  expect(callB.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  // The per-response marker must never be hoisted onto ENTRY/AGENT/STEP by passthrough.
  const nonLlm=captured.filter(s=>['ENTRY','AGENT','STEP'].includes(String(s.attributes['gen_ai.span.kind'])));
  expect(nonLlm.length).toBeGreaterThan(0);
  for(const span of nonLlm) expect(span.attributes['gen_ai.usage.present']).toBeUndefined();
  const roots=captured.filter(s=>['ENTRY','AGENT'].includes(String(s.attributes['gen_ai.span.kind'])));
  for(const root of roots) expect(root.attributes['gen_ai.copilot.session_id']).toBe('session-test');
  for(const span of captured) expect(span.attributes['gen_ai.copilot.telemetry.source']).toBe('transcript-only');
 });
 it('preserves ordered current-interaction prompts under the current always-collect contract',async()=>{
  const f=conversation();f.events.splice(2,0,{type:'user.message',id:'follow-up',timestamp:'2026-09-01T00:00:01.500Z',data:{interactionId:'interaction-a',content:'Also explain it.'}});
  const records=parseInteractions(f.events,f.spans,{requireOtel:true}).flatMap(b=>b.records);
  {
   const captured:ReadableSpan[]=[];
   const flusher=new OtlpTraceFlusher({enabled:true,protocol:'http/protobuf',serviceName:'test',endpoints:[{name:'test',endpoint:'http://localhost:4318'}]},undefined,()=>({export:(spans,cb)=>{captured.push(...spans);cb({code:0});},shutdown:async()=>{}}));
   await flusher.sendBatch(records);await flusher.shutdown();
   const roots=captured.filter(s=>['ENTRY','AGENT'].includes(String(s.attributes['gen_ai.span.kind'])));expect(roots).toHaveLength(2);
   for(const root of roots){
    expect(JSON.parse(String(root.attributes['gen_ai.input.messages'])).map((m:any)=>m.parts[0].content)).toEqual(['Read the sample.','Also explain it.']);
   }
   expect(captured.filter(s=>s.attributes['gen_ai.span.kind']==='STEP')).toHaveLength(1);
  }
 });

});
