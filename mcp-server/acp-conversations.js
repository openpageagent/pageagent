'use strict';

const { describeOperation, toolTitle } = require('../ui/conversation-list-view');

const GENERATION_EVENTS = [
  'commentary_completed', 'tool_execution_started', 'tool_execution_completed',
  'tool_execution_failed', 'tool_execution_unknown', 'generation_completed',
  'generation_failed', 'generation_cancelled', 'generation_truncated', 'generation_blocked',
];

function contentText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(part => part && part.type === 'text').map(part => part.text || '').join('') : '';
}

// Only public progress and final output cross ACP, never reasoning,
// provider replay data, model credentials, or raw tool results.
function projectEvent(event) {
  const payload = event.payload || {};
  const output = { sequence: event.sequence, type: event.type, toolCallId: event.toolCallId };
  if (event.type === 'commentary_completed') output.text = contentText(payload.content);
  else if (event.type.startsWith('tool_execution_')) {
    const target = payload.canonicalUri || (typeof payload.requestTarget === 'string' ? payload.requestTarget : '');
    const method = payload.method || payload.name;
    output.title = describeOperation(method, payload.requestTarget || target) || toolTitle(method);
    if (target) output.rawInput = { method, uri: target };
    output.failed = event.type !== 'tool_execution_started' && (event.type !== 'tool_execution_completed'
      || !!(payload.result && payload.result.error) || Number(payload.result && payload.result.status && payload.result.status.code) >= 400);
    output.error = typeof payload.error === 'string' ? payload.error : '';
  } else {
    output.finalAnswer = contentText(payload.finalAnswer);
    output.reason = String(payload.reason || '');
    output.error = typeof payload.error === 'string' ? payload.error : String(payload.error && payload.error.message || '');
  }
  return output;
}

// Retain the paired connection's permissions and execution audit.
function createAcpConversations(mcp) {
  return async function invoke(input, signal) {
    const uri = '/conversations/' + encodeURIComponent(input.sessionId);
    function call(method, request) {
      signal.throwIfAborted();
      return mcp.callTool(method, request, signal);
    }
    let result;
    if (input.action === 'create') {
      const settings = await call('GET', { uri: '/agent-settings' });
      const assistantId = settings.defaultAssistantId;
      if (!assistantId) throw new Error('请在 Page Agent 中选择助手');
      const assistant = await call('GET', { uri: '/assistants/' + encodeURIComponent(assistantId) });
      const serviceId = assistant.modelServiceId || settings.defaultModelServiceId;
      if (!serviceId) throw new Error('请在 Page Agent 中为助手配置模型服务');
      await call('GET', { uri: '/model-services/' + encodeURIComponent(serviceId) });
      await call('POST', { uri: '/conversations', idempotencyKey: input.sessionId,
        body: { topicId: input.sessionId, assistantId, modelServiceId: serviceId,
          name: 'ACP · ' + String(assistant.name || 'Page Agent').slice(0, 280), makeActive: false } });
      result = { sessionId: input.sessionId, assistantName: assistant.name || 'Page Agent' };
    } else if (input.action === 'prompt') {
      result = await call('POST', { uri: uri + '/messages', idempotencyKey: input.requestId, body: { message: input.message } });
    } else if (input.action === 'events') {
      const page = await call('GET', { uri: uri + '/events', query: {
        generationId: input.generationId, afterSequence: input.afterSequence,
        limit: 100, includePayloads: true, types: GENERATION_EVENTS,
      } });
      result = {
        events: (page.events || []).map(projectEvent), hasMoreAfter: page.hasMoreAfter === true,
        activeGeneration: page.activeGeneration && { generationId: page.activeGeneration.generationId, state: page.activeGeneration.state },
      };
    } else if (input.action === 'cancel') {
      let generationId = input.generationId;
      if (!generationId) {
        // A lost start receipt is never retried. The dedicated ACP conversation
        // lets its owner find and cancel the possibly accepted generation.
        const page = await call('GET', { uri: uri + '/events', query: { limit: 1 } });
        generationId = page.activeGeneration && page.activeGeneration.generationId;
      }
      result = generationId ? await call('DELETE', { uri: uri + '/generations/' + encodeURIComponent(generationId) }) : { state: 'idle' };
    } else throw new Error('Unknown ACP action');
    return result;
  };
}

module.exports = { createAcpConversations };
