'use strict';

// One ACP connection owns its sessions; execution uses the existing paired client.
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createAcpConversations } = require('./acp-conversations');
const { version: VERSION } = require('./package.json');

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'truncated', 'blocked']);

class RpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}
const invalid = message => new RpcError(-32602, message);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function promptText(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 128) throw invalid('prompt must contain 1–128 content blocks');
  const text = parts.map(part => {
    if (!record(part)) throw invalid('Invalid prompt content block');
    if (part.type === 'text' && typeof part.text === 'string') return part.text;
    if (part.type === 'resource' && record(part.resource) && typeof part.resource.uri === 'string' && typeof part.resource.text === 'string') {
      return part.resource.uri + '\n' + part.resource.text;
    }
    if (part.type === 'resource_link' && typeof part.uri === 'string') {
      return [part.name, part.uri, part.description].filter(value => typeof value === 'string' && value).join('\n');
    }
    throw invalid('Page Agent ACP currently accepts text, text resources and resource links; binary content is unsupported');
  }).join('\n\n');
  if (!text.trim() || text.length > 200000) throw invalid('Prompt must contain 1–200000 characters');
  return text;
}

function createAcpAgent(mcp, send, log) {
  const sessions = new Map();
  const pending = new Set();
  const requestIds = new Set();
  const lifetime = new AbortController();
  const conversations = createAcpConversations(mcp);
  let initialized = false, closing = false, creating = 0, warnedMcp = false, closePromise;

  async function call(session, action, fields = {}) {
    try {
      return await conversations({ action, sessionId: session.id, ...fields },
        AbortSignal.any([lifetime.signal, AbortSignal.timeout(35000)]));
    } catch (error) {
      throw new RpcError(-32000, error.message || 'Page Agent request failed', {
        reason: error.code, performed: error.performed || 'unknown', details: error.details,
      });
    }
  }
  function sessionFor(params) {
    const session = sessions.get(params.sessionId);
    if (!session) throw new RpcError(-32002, 'Unknown ACP session');
    return session;
  }
  function update(session, value) {
    return send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update: value } });
  }
  async function textUpdate(session, text) {
    for (let offset = 0; offset < text.length; offset += 16000) {
      await update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(offset, offset + 16000) } });
    }
  }
  async function createSession(params) {
    if (typeof params.cwd !== 'string' || !(path.posix.isAbsolute(params.cwd) || path.win32.isAbsolute(params.cwd))
      || params.cwd.includes('\0') || params.cwd.length > 16000) {
      throw invalid('cwd must be an absolute path');
    }
    if (!Array.isArray(params.mcpServers)) throw invalid('mcpServers must be an array');
    if (params.systemPrompt != null || params.additionalDirectories && params.additionalDirectories.length) {
      throw invalid('System prompt overrides and additional directories are unsupported');
    }
    if (sessions.size + creating >= 64) throw new RpcError(-32000, 'ACP session capacity reached; reconnect to release sessions');
    if (params.mcpServers.length && !warnedMcp) {
      warnedMcp = true;
      log('客户端附带的 MCP 服务器不会接入；任务使用 Page Agent 已配置的能力。');
    }
    creating++;
    try {
      if (closing) throw new RpcError(-32000, 'ACP connection is closing');
      const session = { id: 'acp_' + randomUUID(), cwd: params.cwd, turn: null, firstPrompt: true };
      const created = await call(session, 'create');
      if (closing) throw new RpcError(-32000, 'ACP connection is closing');
      sessions.set(session.id, session);
      return { sessionId: session.id, models: {
        currentModelId: 'page-agent', availableModels: [{ modelId: 'page-agent', name: created.assistantName || 'Page Agent' }],
      } };
    } finally { creating--; }
  }

  function cancelTurn(session) {
    const turn = session.turn;
    if (!turn || turn.terminal) return Promise.resolve();
    turn.cancelRequested = true;
    turn.wake.abort();
    // The start receipt may still be in flight. prompt() observes the flag as
    // soon as it receives the generation ID and sends the actual cancellation.
    if (!turn.generationId) return Promise.resolve();
    if (!turn.cancelPromise) {
      turn.cancelPromise = call(session, 'cancel', { generationId: turn.generationId });
      turn.cancelPromise.catch(error => { turn.cancelError = error; });
    }
    return turn.cancelPromise;
  }
  async function toolEvent(session, turn, event) {
    if (!event.toolCallId) return;
    const started = event.type === 'tool_execution_started';
    const known = turn.tools.has(event.toolCallId);
    const status = started ? 'in_progress' : event.failed ? 'failed' : 'completed';
    await update(session, {
      sessionUpdate: known ? 'tool_call_update' : 'tool_call', toolCallId: event.toolCallId,
      title: event.title || 'Page Agent', kind: 'other', status,
      ...(event.rawInput ? { rawInput: event.rawInput } : {}),
      ...(event.error ? { content: [{ type: 'content', content: { type: 'text', text: event.error } }] } : {}),
    });
    turn.tools.set(event.toolCallId, status);
  }
  async function finishTools(session, turn) {
    for (const [toolCallId, status] of turn.tools) {
      if (status !== 'in_progress') continue;
      await update(session, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
      turn.tools.set(toolCallId, 'failed');
    }
  }
  async function prompt(params) {
    const session = sessionFor(params);
    if (session.turn) throw new RpcError(-32000, 'This ACP session already has an active prompt');
    let message = promptText(params.prompt);
    if (session.firstPrompt) message = 'ACP 客户端工作目录（任务上下文）：' + session.cwd + '\n\n' + message;
    if (message.length > 200000) throw invalid('Prompt including workspace context exceeds 200000 characters');
    const turn = { generationId: '', cancelRequested: false, terminal: false, wake: new AbortController(), tools: new Map() };
    session.turn = turn;
    try {
      const started = await call(session, 'prompt', { message, requestId: randomUUID() });
      if (typeof started.generationId !== 'string' || !started.generationId) throw new RpcError(-32000, 'Page Agent did not return a generation ID');
      turn.generationId = started.generationId;
      session.firstPrompt = false;
      let afterSequence = 0, missingTerminal = 0;
      while (true) {
        lifetime.signal.throwIfAborted();
        if (turn.cancelRequested || closing) await cancelTurn(session);
        if (turn.cancelError) throw turn.cancelError;
        const page = await call(session, 'events', { generationId: turn.generationId, afterSequence });
        if (!Array.isArray(page.events)) throw new RpcError(-32000, 'Invalid Page Agent event page');
        const previousSequence = afterSequence;
        for (const event of page.events) {
          if (!Number.isSafeInteger(event.sequence) || event.sequence <= afterSequence) throw new RpcError(-32000, 'Invalid Page Agent event cursor');
          afterSequence = event.sequence;
          if (event.type === 'commentary_completed' && event.text) await textUpdate(session, event.text + '\n\n');
          else if (event.type.startsWith('tool_execution_')) await toolEvent(session, turn, event);
          else if (event.type.startsWith('generation_') && TERMINAL.has(event.type.slice(11))) {
            turn.terminal = true;
            await finishTools(session, turn);
            if (event.finalAnswer) await textUpdate(session, event.finalAnswer);
            const state = event.type.slice(11);
            if (state === 'failed') throw new RpcError(-32000, event.error || event.reason || 'Page Agent generation failed');
            if (state === 'blocked' && !event.finalAnswer) await textUpdate(session, event.error || event.reason || 'Page Agent 无法继续执行此任务');
            return { stopReason: state === 'completed' ? 'end_turn' : state === 'cancelled' ? 'cancelled'
              : state === 'blocked' ? 'refusal' : /OUTPUT_TRUNCATED|max_tokens/i.test(event.reason) ? 'max_tokens' : 'max_turn_requests' };
          }
        }
        if (page.hasMoreAfter) {
          if (afterSequence === previousSequence) throw new RpcError(-32000, 'Page Agent event pagination made no progress');
          continue;
        }
        const active = page.activeGeneration;
        if (!active || active.generationId !== turn.generationId) throw new RpcError(-32000, 'Page Agent generation is no longer active');
        if (active.state === 'waiting_user') throw new RpcError(-32000, '当前 ACP 适配不支持执行中提问；本轮将取消，请在 Page Agent 中重新发起任务');
        // Events and metadata are read separately: completion may race one poll.
        missingTerminal = TERMINAL.has(active.state) ? missingTerminal + 1 : 0;
        if (missingTerminal > 1) throw new RpcError(-32000, 'Page Agent terminal event is missing');
        turn.wake = new AbortController();
        await delay(750, undefined, { signal: turn.wake.signal }).catch(error => {
          if (error.name !== 'AbortError') throw error;
        });
      }
    } catch (error) {
      if (!turn.terminal) {
        try {
          await call(session, 'cancel', turn.generationId ? { generationId: turn.generationId } : {});
        } catch (_) { log('取消未确认，请在 Page Agent 检查对话 ' + session.id); }
        await finishTools(session, turn).catch(() => {});
      }
      if (error instanceof RpcError) error.data = { ...error.data, sessionId: session.id, generationId: turn.generationId || undefined };
      throw error;
    } finally { session.turn = null; }
  }

  async function dispatch(method, params) {
    if (!record(params)) throw invalid('params must be an object');
    if (method === 'initialize') {
      if (initialized) throw new RpcError(-32600, 'ACP connection is already initialized');
      if (!Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1) throw invalid('Invalid protocolVersion');
      initialized = true;
      return {
        protocolVersion: 1, agentInfo: { name: 'page-agent', title: 'Page Agent', version: VERSION },
        agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: true, image: false, audio: false },
          mcpCapabilities: { http: false, sse: false } },
        authMethods: [],
      };
    }
    if (!initialized) throw new RpcError(-32000, 'Call initialize before creating sessions');
    if (method === 'session/new') return createSession(params);
    if (method === 'session/prompt') return prompt(params);
    if (method === 'session/cancel') { await cancelTurn(sessionFor(params)); return {}; }
    if (method === 'session/set_model') {
      sessionFor(params);
      if (params.modelId !== 'page-agent') throw invalid('Only modelId "page-agent" is available; configure the model in Page Agent');
      return {};
    }
    throw new RpcError(-32601, 'Method not found: ' + method);
  }

  async function receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch (_) { await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    const hasId = record(message) && Object.hasOwn(message, 'id');
    const validId = hasId && (typeof message.id === 'string' || Number.isSafeInteger(message.id));
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || hasId && !validId) {
      await send({ jsonrpc: '2.0', id: validId ? message.id : null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    // Only cancellation is a client notification. Never execute a prompt whose
    // caller omitted its request ID, since it cannot receive a completion.
    if (!hasId && message.method !== 'session/cancel') return;
    if (validId && requestIds.has(message.id)) {
      await send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Request ID is already in flight' } });
      return;
    }
    if (validId) requestIds.add(message.id);
    try {
      if (closing) throw new RpcError(-32000, 'ACP connection is closing');
      if (pending.size >= 64 && message.method !== 'session/cancel') throw new RpcError(-32000, 'Too many concurrent ACP requests');
      const result = await dispatch(message.method, message.params || {});
      if (hasId) await send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      const body = { code: error instanceof RpcError ? error.code : -32603, message: error.message || 'Internal error',
        ...(error instanceof RpcError && error.data ? { data: error.data } : {}) };
      if (hasId) await send({ jsonrpc: '2.0', id: message.id, error: body });
      else log(body.message);
    } finally { if (validId) requestIds.delete(message.id); }
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    const deadline = setTimeout(() => {
      for (const session of sessions.values()) if (session.turn && !session.turn.terminal) log('退出时取消未确认，请检查对话 ' + session.id);
      lifetime.abort(new Error('ACP connection closed'));
    }, 5000);
    for (const session of sessions.values()) cancelTurn(session).catch(error => log(error.message));
    closePromise = Promise.allSettled([...pending]).finally(() => {
      clearTimeout(deadline);
      lifetime.abort(new Error('ACP connection closed'));
      sessions.clear();
    });
    return closePromise;
  }
  return {
    receive(line) {
      if (closing) return Promise.resolve();
      const operation = receive(line);
      pending.add(operation);
      return operation.finally(() => pending.delete(operation));
    },
    close,
  };
}

module.exports = { createAcpAgent };
