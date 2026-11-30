export const at = 1_798_000_000_000;
export const rootSession = 'fixture-root-session';
export const rootReq = 'fixture-root-request';
export const childSession = 'fixture-child-session';
export const childReq = 'fixture-child-request';
export const childFile = 'agent-child-file';
export const tool = 'fixture-parent-call';
export const workspace = '/fixtures/codebuddy-workspace';
const trace = '1'.repeat(32);
const ctx = { traceparent: `00-${trace}-${'2'.repeat(16)}-01` };

export const user = (id = rootReq, session = rootSession, ms = at) => ({
  type: 'message', role: 'user', id: `u-${id}`, timestamp: ms, sessionId: session, cwd: workspace, _meta: ctx,
  providerData: { conversationRequestId: id, startsNewUserRequest: session === rootSession,
    ...(session === rootSession ? {} : { rootRequestId: rootReq }) },
  content: [{ type: 'input_text', text: '<system-reminder data-origin="native">DO NOT EXPORT</system-reminder>' },
    { type: 'input_text', text: session === rootSession ? 'root probe prompt' : 'child probe prompt' }],
});

export const llm = (id: string, input: number, output: number, request = rootReq) => ({
  conversationRequestId: request, messageId: id, requestModelId: 'test-request-model', model: 'test-response-model',
  usage: { inputTokens: input, outputTokens: output, totalTokens: input + output, inputTokensDetails: [{ cached_tokens: 4 }] },
});

export const end = (request = rootReq, ms = at + 800, stopReason = 'end_turn') => ({
  type: 'acp-terminal-state', id: `end-${request}`, timestamp: ms, requestId: request, rootRequestId: request,
  stopReason, providerData: { acpTerminalState: true, skipRun: true }, _meta: ctx,
});

export const call = (id: string, name: string, timestamp: number, providerData = llm('step-1', 11, 3)) => ({
  type: 'function_call', id: `call-${id}`, timestamp, name, callId: id, arguments: '{"file":"fixture.txt"}', providerData,
});

export const result = (id: string, name: string, timestamp: number, providerData = llm('step-1', 11, 3)) => ({
  type: 'function_call_result', id: `result-${id}`, timestamp, name, callId: id, status: 'completed',
  output: { type: 'text', text: 'synthetic result' }, providerData,
});

export const answer = (id: string, timestamp: number, providerData = llm('step-2', 17, 5), text = 'root answer') => ({
  type: 'message', role: 'assistant', id, timestamp, status: 'completed', providerData,
  content: [{ type: 'output_text', text }],
});

export const attachedCallResult = {
  ...result(tool, 'Agent', at + 650),
  providerData: { ...llm('step-1', 11, 3), toolResult: { subAgent: {
    sessionId: childFile, lastId: 'child-answer', descriptor: { version: 1, sessionId: childFile, rootSessionId: rootSession,
      parentSessionId: rootSession, parentToolCallId: tool, conversationRequestId: childReq, rootRequestId: rootReq,
      role: 'scout', mode: 'attached', status: 'completed', createdAt: at + 110, updatedAt: at + 640, traceId: trace },
  } } },
};

export const rootRows = [user(), call(tool, 'Agent', at + 126), attachedCallResult, answer('root-answer', at + 775), end()];
export const childRows = [user(childReq, childSession, at + 120), call('read-id', 'Read', at + 310, llm('cs1', 5, 2, childReq)),
  result('read-id', 'Read', at + 420, llm('cs1', 5, 2, childReq)), answer('child-answer', at + 620, llm('cs2', 7, 3, childReq), 'child answer')];
export const jsonl = (rows: unknown[]) => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
