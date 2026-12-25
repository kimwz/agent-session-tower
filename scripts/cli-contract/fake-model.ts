import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What a CLI asked the model: the tools it offered, the last prompt, and the tool results since then, oldest first. */
export interface ModelRequest { api: 'responses' | 'messages'; tools: string[]; prompt: string; results: string[]; body: Record<string, any> }
/** The model's next move: words, or one tool call (a string input is a Codex freeform tool's). */
export type Step = { text: string } | { tool: string; input: string | Record<string, unknown> };
export type Script = (request: ModelRequest) => Step;

export interface FakeModel {
  url: string;
  /** Every model request so far, and every other request the CLIs made (`METHOD path`). */
  asked: ModelRequest[];
  other: Set<string>;
  /** What answers the model requests from now on. A script that throws answers with an error the CLI reports. */
  script: Script;
  /** What went wrong in a script; the CLIs only show it as a failed request. */
  errors: string[];
  close(): Promise<void>;
}

type Json = Record<string, any>;
const texts = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : texts(part?.content)).join('') : '';

/** Codex names its tools in `tools`, or newer in an `additional_tools` message, grouped in namespaces. */
const codexTools = (tools: unknown): string[] => !Array.isArray(tools) ? [] : tools.flatMap((tool: Json) =>
  Array.isArray(tool.tools) ? codexTools(tool.tools) : [String(tool.name ?? tool.type)]);

function responsesRequest(body: Json): ModelRequest {
  const input: Json[] = Array.isArray(body.input) ? body.input : [];
  const asked = input.findLastIndex(item => item.type === 'message' && item.role === 'user');
  return { api: 'responses', body, prompt: texts(input[asked]?.content),
    tools: [...codexTools(body.tools), ...input.flatMap(item => item.type === 'additional_tools' ? codexTools(item.tools) : [])],
    results: input.slice(asked + 1).filter(item => /_call_output$/.test(item.type)).map(item => texts(item.output)) };
}

function messagesRequest(body: Json): ModelRequest {
  const messages: Json[] = body.messages ?? [];
  const isResult = (message: Json) => Array.isArray(message.content) && message.content.some((block: Json) => block.type === 'tool_result');
  const asked = messages.findLastIndex(message => message.role === 'user' && !isResult(message));
  return { api: 'messages', body, prompt: texts(messages[asked]?.content), tools: (body.tools ?? []).map((tool: Json) => String(tool.name)),
    results: messages.slice(asked + 1).flatMap(message => Array.isArray(message.content) ? message.content : [])
      .filter((block: Json) => block.type === 'tool_result').map((block: Json) => texts(block.content)) };
}

const stream = (response: ServerResponse, events: Json[]) => {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
};

/** One OpenAI Responses answer, as Codex reads it. */
function answerResponses(response: ServerResponse, step: Step, n: number): void {
  const item = 'text' in step ? { type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: step.text }] }
    : typeof step.input === 'string' ? { type: 'custom_tool_call', id: `ctc_${n}`, call_id: `call_${n}`, name: step.tool, input: step.input }
      : { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: step.tool, arguments: JSON.stringify(step.input) };
  stream(response, [
    { type: 'response.created', response: { id: `resp_${n}` } },
    { type: 'response.output_item.added', output_index: 0, item: 'text' in step ? { ...item, content: [] } : item },
    ...('text' in step ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: step.text }] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `resp_${n}`, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]);
}

/** One Anthropic Messages answer, as Claude Code reads it: streamed, or whole for the small requests it makes unstreamed. */
function answerMessages(response: ServerResponse, step: Step, n: number, body: Json): void {
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const message = { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage };
  const block = 'text' in step ? { type: 'text', text: step.text } : { type: 'tool_use', id: `toolu_${n}`, name: step.tool, input: step.input };
  const stop = 'text' in step ? 'end_turn' : 'tool_use';
  if (!body.stream) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ...message, content: [block], stop_reason: stop })); return; }
  stream(response, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: 'text' in step ? { type: 'text', text: '' } : { ...block, input: {} } },
    { type: 'content_block_delta', index: 0, delta: 'text' in step ? { type: 'text_delta', text: step.text } : { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

/** A model on 127.0.0.1 that both CLIs can talk to; it says what the current script tells it to. */
export async function startFakeModel(): Promise<FakeModel> {
  const model: Omit<FakeModel, 'url' | 'close'> = { asked: [], other: new Set(), errors: [], script: () => ({ text: 'No script is set.' }) };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const chunks: Buffer[] = [];
    try { for await (const chunk of request) chunks.push(chunk as Buffer); }
    catch { return; } // best-effort: the CLI ended while it was asking; the check sees that end itself.
    const responses = path.endsWith('/responses');
    if (request.method !== 'POST' || !responses && !path.endsWith('/messages')) {
      model.other.add(`${request.method} ${path}`);
      response.writeHead(404, { 'content-type': 'application/json' }); response.end('{}');
      return;
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const asked = responses ? responsesRequest(body) : messagesRequest(body);
      const n = model.asked.push(asked);
      const step = model.script(asked);
      if (responses) answerResponses(response, step, n); else answerMessages(response, step, n, body);
    } catch (error) {
      model.errors.push(error instanceof Error ? error.message : String(error));
      // A client error: neither CLI asks again.
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: model.errors.at(-1) } }));
    }
  });
  // The CLIs also use this address as their proxy: whatever they want from outside ends here.
  server.on('connect', (request, socket) => {
    model.other.add(`CONNECT ${request.url}`);
    // A CLI that ends drops these connections; node leaves their errors to this handler.
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return Object.assign(model, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) });
}
