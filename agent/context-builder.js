// Per-provider-request context governance over the canonical conversation Journal.
(function attachContextBuilder(root, factory) {
  'use strict';
  var commonJs = typeof module === 'object' && module.exports;
  var nodeCrypto = null;
  var deps = commonJs ? {
    prompt: require('./agent-prompt'),
    capability: require('./capability-policy'),
    arp: require('../resources/protocol'),
    summary: require('./conversation-summary'),
    offloadedDetails: require('./offloaded-conversation-details'),
    projection: require('./tool-result-projection'),
    providerUtilities: require('./providers/provider-utils'),
    modelSettings: require('../settings/model-settings'),
    materializer: require('../background/conversation-journal-materializer'),
  } : {
    prompt: root.AgentPrompt,
    capability: root.CapabilityPolicy,
    arp: root.AgentResourceProtocol,
    summary: root.ConversationSummary,
    offloadedDetails: root.AgentOffloadedConversationDetails,
    projection: root.AgentToolResultProjection,
    providerUtilities: root.BrowserProviderUtilities,
    modelSettings: root.ModelSettings,
    materializer: root.ConversationJournalMaterializer,
  };
  if (commonJs) {
    try { nodeCrypto = require('node:crypto'); } catch (_) { nodeCrypto = null; }
  }
  var api = factory(root, deps, nodeCrypto);
  if (commonJs) module.exports = api;
  else root.ContextBuilder = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, deps, nodeCrypto) {
  'use strict';

  var API_VERSION = 1;
  var HIGH_WATER_RATIO = 0.90;
  var EFFECTIVE_WINDOW_RATIO = 0.95;
  var MAX_SUMMARY_PASSES = 8;
  var LOW_WATER_RATIO = 0.65;
  var OVERFLOW_LOW_WATER_RATIO = 0.60;
  var SAFETY_RATIO = 0.02;
  var MIN_SAFETY_TOKENS = 512;
  var DEFAULT_CONTEXT_WINDOW = 1000000;
  var DEFAULT_OUTPUT_TOKENS = 4096;
  var PROVIDER_ENVELOPE_TOKENS = 128;
  var IMAGE_TOKENS = 1024;

  if (!deps.projection || typeof deps.projection.projectEventContent !== 'function') {
    throw new Error('AgentToolResultProjection must load before ContextBuilder');
  }

  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function text(value) { return String(value === undefined || value === null ? '' : value).trim(); }
  function stable(value, seen) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    seen = seen || [];
    if (seen.indexOf(value) !== -1) throw new TypeError('Context values cannot contain cycles');
    seen.push(value);
    var output;
    if (Array.isArray(value)) output = value.map(function (item) { return stable(item, seen); });
    else {
      output = {};
      Object.keys(value).sort().forEach(function (key) { output[key] = stable(value[key], seen); });
    }
    seen.pop();
    return output;
  }
  function stableStringify(value) { return JSON.stringify(stable(value)); }
  function imageCount(value, seen) {
    if (!value || typeof value !== 'object') return 0;
    seen = seen || [];
    if (seen.indexOf(value) !== -1) return 0;
    seen.push(value);
    var count = value.type === 'image' || value.type === 'input_image' || value.type === 'image_url'
      || typeof value.artifactUri === 'string' && value.artifactUri.indexOf('/image-artifacts/') === 0 ? 1 : 0;
    if (Array.isArray(value)) value.forEach(function (item) { count += imageCount(item, seen); });
    else Object.keys(value).forEach(function (key) { count += imageCount(value[key], seen); });
    seen.pop();
    return count;
  }
  function defaultEstimate(value, bucket, segments) {
    var bytes = new TextEncoder().encode(JSON.stringify(value)).length;
    var images = bucket === 'summarySource' ? 0 : imageCount(value);
    if (segments) {
      segments.bytes += bytes - (segments.bytes ? 1 : 0);
      segments.images += images;
      bytes = segments.bytes;
      images = segments.images;
    }
    return Math.max(1, Math.ceil(bytes / 4) + images * IMAGE_TOKENS);
  }
  function hex(bytes) { return Array.prototype.map.call(bytes, function (value) { return value.toString(16).padStart(2, '0'); }).join(''); }
  async function sha256(value, cryptoApi) {
    var serialized = typeof value === 'string' ? value : stableStringify(value);
    if (nodeCrypto && nodeCrypto.createHash) return 'sha256:' + nodeCrypto.createHash('sha256').update(serialized).digest('hex');
    cryptoApi = cryptoApi || root && root.crypto;
    if (!cryptoApi || !cryptoApi.subtle || typeof TextEncoder !== 'function') throw new Error('SHA-256 is required by ContextBuilder');
    var digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
    return 'sha256:' + hex(new Uint8Array(digest));
  }
  function contextError(code, message, details) {
    var error = new Error(message || code);
    error.name = 'ContextBuilderError';
    error.code = code;
    error.details = details || {};
    return error;
  }
  function buildSummaryProviderRequest(input) {
    input = input || {};
    var model = input.model || {};
    var request = Object.assign({}, clone(input.baseRequest || {}), {
      purpose: 'context_summary',
      logicalRequestId: text(input.logicalRequestId),
      modelRequestId: text(input.modelRequestId),
      serviceId: text(model.serviceId),
      model: text(model.resolvedSummaryModel),
      modelOverride: text(model.resolvedSummaryModel),
      system: deps.summary.SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: JSON.stringify(input.source || {}) }],
      tools: [],
      responseFormat: {
        type: 'json_schema', name: 'conversation_summary',
        schema: clone(deps.summary.SUMMARY_JSON_SCHEMA), strict: true,
      },
      signal: input.signal,
      contextTrace: clone(input.contextTrace || input.baseRequest && input.baseRequest.contextTrace || {}),
    });
    if (!request.logicalRequestId || !request.modelRequestId || !request.serviceId || !request.model) {
      throw contextError('INVALID_SUMMARY_REQUEST', 'Summary Provider request identity and model are required');
    }
    return request;
  }
  function terminalToolEvent(type) {
    return /^(?:tool_execution_completed|tool_execution_failed|tool_execution_unknown|tool_call_deferred)$/.test(type);
  }
  function normalizedCall(call, planned, index) {
    call = call || {};
    planned = planned || {};
    var payload = planned.payload || {};
    var id = text(call.id || call.toolCallId || planned.toolCallId) || 'tool_call_' + index;
    return {
      id: id,
      name: text(call.name || payload.name),
      arguments: clone(call.arguments || call.input || payload.arguments || {}),
    };
  }

  function buildAtomicUnits(events, input, offloaded) {
    input = input || {};
    offloaded = offloaded || { automatic: new Set(), selected: new Set(), decisions: new Map() };
    events = (Array.isArray(events) ? events : []).slice().sort(function (a, b) { return a.sequence - b.sequence; });
    var plannedByRequest = Object.create(null);
    var terminalByCall = Object.create(null);
    var interactionResolution = Object.create(null);
    events.forEach(function (event) {
      if (offloaded.decisions && event.type === 'model_request_started') {
        var state = event.payload && event.payload.promptState;
        if (state && Array.isArray(state.toolOffloads)) state.toolOffloads.forEach(function (decision) {
          if (decision && Number.isSafeInteger(decision.sequence) && decision.sequence < event.sequence
              && (decision.auto && decision.auto.version === 1 || decision.legacy === true)) offloaded.decisions.set(decision.sequence, decision);
        });
      }
      if (event.type === 'tool_call_planned') {
        var requestKey = text(event.modelRequestId);
        if (!plannedByRequest[requestKey]) plannedByRequest[requestKey] = [];
        plannedByRequest[requestKey].push(event);
      }
      if (terminalToolEvent(event.type)) {
        if (!terminalByCall[event.toolCallId]) terminalByCall[event.toolCallId] = [];
        terminalByCall[event.toolCallId].push(event);
      }
      if (event.type === 'interaction_resolved') interactionResolution[event.interactionId] = event;
    });
    Object.keys(plannedByRequest).forEach(function (key) {
      plannedByRequest[key].sort(function (a, b) { return a.sequence - b.sequence; });
    });
    var consumed = Object.create(null);
    var units = [];
    events.forEach(function (event) {
      if (consumed[event.sequence]) return;
      if (event.type === 'user_message_appended' || event.type === 'steering_message_appended') {
        var message = event.payload && (event.payload.message || event.payload) || {};
        var content = clone(message.content === undefined ? message : message.content);
        var images = (Array.isArray(message.attachments) ? message.attachments : []).filter(function (attachment) {
          return attachment && attachment.kind === 'image'
            && /^\/image-artifacts\/[A-Za-z0-9._~-]+$/.test(String(attachment.artifactUri || ''));
        }).flatMap(function (attachment) {
          return [{ type: 'text', text: attachment.name || '图片' }, {
            type: 'image', artifactUri: attachment.artifactUri, mimeType: attachment.mimeType,
            alt: attachment.name, width: attachment.width, height: attachment.height,
            byteLength: attachment.size,
          }];
        });
        if (images.length) content = (Array.isArray(content) ? content : [{ type: 'text', text: String(content || '') }]).concat(images);
        units.push({
          kind: event.type === 'steering_message_appended' ? 'steering' : 'user',
          startSequence: event.sequence,
          endSequence: event.sequence,
          turnId: event.turnId,
          generationId: event.generationId,
          atomicComplete: true,
          messages: [{ role: 'user', content: content }],
          sourceEvents: [event],
        });
        consumed[event.sequence] = true;
        return;
      }
      if (event.type === 'model_request_started') {
        var promptMessages = event.payload && event.payload.promptMessages;
        if (Array.isArray(promptMessages) && promptMessages.length) {
          units.push({
            kind: 'model_context',
            startSequence: event.sequence,
            endSequence: event.sequence,
            turnId: event.turnId,
            generationId: event.generationId,
            modelRequestId: event.modelRequestId,
            atomicComplete: true,
            messages: clone(promptMessages),
            sourceEvents: [event],
          });
          consumed[event.sequence] = true;
        }
        return;
      }
      if (event.type === 'model_response_completed') {
        var payload = event.payload || {};
        var planned = plannedByRequest[text(event.modelRequestId)] || [];
        var rawCalls = Array.isArray(payload.calls) ? payload.calls : [];
        var count = Math.max(rawCalls.length, planned.length);
        var calls = [];
        var sourceEvents = [event];
        var messages = [];
        var endSequence = event.sequence;
        var atomicComplete = true;
        var inFlight = false;
        for (var index = 0; index < count; index += 1) {
          var plannedEvent = planned[index];
          var call = deps.projection.projectGovernanceCall(normalizedCall(rawCalls[index], plannedEvent, index));
          if (!call.id && plannedEvent) call.id = plannedEvent.toolCallId;
          calls.push(call);
          if (plannedEvent) {
            consumed[plannedEvent.sequence] = true;
            sourceEvents.push(plannedEvent);
            endSequence = Math.max(endSequence, plannedEvent.sequence);
          }
        }
        messages.push({
          role: 'assistant',
          content: clone(payload.content === undefined ? '' : payload.content),
          calls: calls,
          providerReplay: clone(payload.providerReplay || { version: 1, apiStyle: 'journal', serviceId: '', model: '', blocks: [] }),
        });
        if (Array.isArray(messages[0].providerReplay.blocks)) {
          messages[0].providerReplay.blocks = messages[0].providerReplay.blocks.map(deps.projection.projectGovernanceCall);
        }
        calls.forEach(function (call, index) {
          var plannedEvent = planned[index];
          var canonicalId = plannedEvent && plannedEvent.toolCallId || call.id;
          call.id = canonicalId;
          var result = (terminalByCall[canonicalId] || []).find(function (candidate) {
            return !consumed[candidate.sequence] && candidate.sequence > event.sequence
              && (!candidate.modelRequestId || candidate.modelRequestId === event.modelRequestId)
              && (!candidate.generationId || candidate.generationId === event.generationId);
          });
          if (!result) {
            atomicComplete = false;
            inFlight = events.some(function (candidate) {
              return candidate.toolCallId === canonicalId && candidate.type === 'tool_execution_started';
            });
            return;
          }
          consumed[result.sequence] = true;
          sourceEvents.push(result);
          endSequence = Math.max(endSequence, result.sequence);
          var toolMessage = {
            role: 'tool',
            toolCallId: canonicalId,
            resourceCall: { name: call.name, arguments: call.arguments },
            content: deps.projection.projectEventContent(result, call, offloaded),
          };
          var target = result.payload && (result.payload.routeTemplate || result.payload.canonicalUri);
          if (offloaded.pending && result.sequence > offloaded.through && !offloaded.decisions.has(result.sequence)
              && target !== deps.projection.OFFLOADED_DETAILS_URI && target !== deps.projection.OFFLOADS_URI) {
            offloaded.pending.set(toolMessage, result);
          }
          messages.push(toolMessage);
        });
        units.push({
          kind: 'assistant_tool_group',
          startSequence: event.sequence,
          endSequence: endSequence,
          turnId: event.turnId,
          generationId: event.generationId,
          modelRequestId: event.modelRequestId,
          atomicComplete: atomicComplete,
          inFlight: inFlight,
          messages: messages,
          sourceEvents: sourceEvents,
        });
        consumed[event.sequence] = true;
        return;
      }
      if (event.type === 'interaction_requested') {
        var resolved = interactionResolution[event.interactionId];
        if (resolved) consumed[resolved.sequence] = true;
        units.push({
          kind: 'interaction',
          startSequence: event.sequence,
          endSequence: resolved ? resolved.sequence : event.sequence,
          turnId: event.turnId,
          generationId: event.generationId,
          atomicComplete: !!resolved,
          unresolvedInteraction: !resolved,
          messages: resolved ? [{
            role: 'user',
            content: JSON.stringify({
              interaction: event.payload && event.payload.prompt,
              answer: resolved.payload && resolved.payload.answer,
            }),
          }] : [],
          sourceEvents: resolved ? [event, resolved] : [event],
        });
        consumed[event.sequence] = true;
      }
    });
    units.sort(function (a, b) { return a.startSequence - b.startSequence; });
    return units;
  }

  function compactMcpResult(message, mcpContent, additions) {
    var call = message.resourceCall || {};
    var args = call.arguments || {};
    if (!/^(GET|OPTIONS)$/.test(call.name) || args.responseMode === 'full') return message.content;
    var uri = text(args.uri).split('?')[0];
    var toolDefinition = /^\/mcp-servers\/[^/]+\/tools(?:\/[^/]+)?$/.test(uri)
      || call.name === 'OPTIONS' && /^\/mcp-servers\/[^/]+\/tools\/[^/]+\/calls$/.test(uri);
    if (!toolDefinition && !/^\/knowledge(?:\/|$)/.test(uri)) return message.content;
    var content = message.content;
    if (!content || typeof content !== 'object' || Array.isArray(content) || content.ok === false) return content;
    if (content.auto && content.detail && content.auto.version === 1) return content;
    var hasSharedContent = false;
    function visit(value, pointer, enabled) {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        value.forEach(function (item, index) { visit(item, pointer + '/' + index, enabled); });
        return;
      }
      enabled = enabled || value.sourceKind === 'mcp' || value.source && value.source.kind === 'mcp';
      Object.keys(value).forEach(function (key) {
        var fieldPointer = pointer + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1');
        if (enabled && /^(summary|description|content|inputSchema|outputSchema|lines|before|after)$/.test(key)) {
          var serialized = stableStringify(value[key]);
          if (!serialized) return;
          var previous = mcpContent.seen.get(serialized);
          var location = { resultId: message.toolCallId, jsonPointer: fieldPointer };
          var reference = { sameContentAs: previous || location };
          if (JSON.stringify(reference).length >= serialized.length) return;
          hasSharedContent = true;
          if (previous) {
            value[key] = reference;
            mcpContent.hasReferences = true;
          } else {
            mcpContent.seen.set(serialized, location);
            if (additions) additions.push(serialized);
          }
          return;
        }
        visit(value[key], fieldPointer, enabled);
      });
    }
    visit(content, '', toolDefinition);
    // Provider adapters may rename tool-call IDs; this in-content label survives.
    if (hasSharedContent) content.contextResultId = message.toolCallId;
    return content;
  }

  function compactToolProjection(messages, mcpContent, offset) {
    mcpContent = mcpContent || { seen: new Map(), hasReferences: false };
    return messages.map(function (message, index) {
      if (message.role !== 'tool') return clone(message);
      var event = mcpContent.pending && mcpContent.pending.get(message);
      var additions = event ? [] : null;
      var output = {
        role: 'tool',
        toolCallId: message.toolCallId,
        content: compactMcpResult(clone(message), mcpContent, additions),
      };
      if (event) mcpContent.results.push({ index: offset + index, event: event, source: message, additions: additions });
      return output;
    });
  }

  function create(options) {
    options = options || {};
    var journal = options.journal;
    if (!journal || typeof journal.getMetadata !== 'function' || typeof journal.getAllEvents !== 'function') throw new TypeError('ContextBuilder requires a Journal');
    var prompt = options.prompt || deps.prompt;
    if (!prompt || typeof prompt.buildPrompt !== 'function') throw new TypeError('ContextBuilder requires AgentPrompt.buildPrompt');
    var capabilityPolicy = options.capabilityPolicy || deps.capability && deps.capability.create();
    if (!capabilityPolicy || typeof capabilityPolicy.evaluate !== 'function') throw new TypeError('ContextBuilder requires CapabilityPolicy');
    var resourceRegistry = options.resourceRegistry || null;
    var resourceContext = clone(options.resourceContext || {});
    if (resourceRegistry && (!deps.arp || typeof deps.arp.createActiveCapabilityGuidance !== 'function')) {
      throw new TypeError('ContextBuilder requires active capability guidance support');
    }
    var summaryPipeline = options.summaryPipeline || null;
    var tokenizer = options.tokenizer || {};
    var resolveRuntimeContext = typeof options.resolveRuntimeContext === 'function'
      ? options.resolveRuntimeContext
      : async function () { return {}; };
    var journalMaterializer = options.journalMaterializer
      || deps.materializer && deps.materializer.create({ journal: journal });
    if (!journalMaterializer || typeof journalMaterializer.materializeEvents !== 'function') {
      throw new TypeError('ContextBuilder requires ConversationJournalMaterializer');
    }
    var resolveRecordingContext = typeof options.resolveRecordingContext === 'function'
      ? options.resolveRecordingContext : async function () { return { recordings: [] }; };
    var materializeResourceResults = typeof options.materializeResourceResults === 'function'
      ? options.materializeResourceResults : async function (events) { return events; };
    var clock = typeof options.clock === 'function' ? options.clock : Date.now;
    var nextId = 0;
    var idGenerator = typeof options.idGenerator === 'function'
      ? options.idGenerator
      : function (prefix) { nextId += 1; return prefix + '_' + Number(clock()).toString(36) + '_' + nextId.toString(36); };
    var cryptoApi = options.crypto || root && root.crypto;
    var calibrations = Object.create(null);
    var latchedPolicy = null;
    var latchedTools = null;

    function rawEstimate(value, bucket, service) {
      var estimate = typeof tokenizer.estimate === 'function' ? Number(tokenizer.estimate(value, { bucket: bucket, service: service })) : defaultEstimate(value, bucket);
      if (!Number.isFinite(estimate) || estimate < 0) estimate = defaultEstimate(value, bucket);
      return estimate;
    }
    function calibrated(raw, service) {
      var key = text(service && (service.id || service.serviceId)) + ':' + text(service && service.model);
      var factor = calibrations[key] || 1;
      return Math.max(0, Math.ceil(raw * factor));
    }
    function estimate(value, bucket, service) {
      return calibrated(rawEstimate(value, bucket, service), service);
    }
    function recordUsageCalibration(input) {
      input = input || {};
      var estimated = Number(input.estimatedInputTokens);
      var actual = Number(input.actualInputTokens);
      if (!(estimated > 0) || !(actual > 0)) return null;
      var key = text(input.serviceId) + ':' + text(input.model);
      var ratio = Math.max(1, Math.min(2.5, actual / estimated));
      calibrations[key] = calibrations[key] ? calibrations[key] * 0.7 + ratio * 0.3 : ratio;
      return calibrations[key];
    }
    async function validateGeneration(input) {
      var metadata = await journal.getMetadata(input.conversationId);
      var active = metadata && metadata.activeGeneration;
      if (!active || active.generationId !== input.generationId) {
        throw contextError('GENERATION_STALE', 'ContextBuilder generation is no longer active', {
          conversationId: input.conversationId, generationId: input.generationId,
        });
      }
      if (active.state === 'waiting_user') {
        throw contextError('INTERACTION_NOT_FOUND', 'Provider request cannot be built while an interaction is unresolved', { state: active.state });
      }
      if (/^(?:completed|failed|cancelled|truncated|blocked)$/.test(active.state)) {
        throw contextError('GENERATION_STALE', 'Provider request cannot be built for a terminal generation', { state: active.state });
      }
      return { metadata: metadata, active: active };
    }
    function toolDefinitions(policy) {
      return policy.tools.map(function (definition) {
        return {
          name: definition.name,
          description: definition.description,
          schema: clone(definition.inputSchema || definition.schema || {}),
          inputSchema: clone(definition.inputSchema || definition.schema || {}),
        };
      });
    }
    function prependProfileGuidance(messages, profileGuidance) {
      var output = (Array.isArray(messages) ? messages : []).slice();
      if (!profileGuidance) return output;
      var guidancePart = { type: 'text', text: profileGuidance };
      var firstUserIndex = -1;
      for (var index = 0; index < output.length; index += 1) {
        if (output[index] && output[index].role === 'user') {
          firstUserIndex = index;
          break;
        }
      }
      if (firstUserIndex === -1) {
        output.unshift({ role: 'user', content: [guidancePart] });
        return output;
      }
      var message = Object.assign({}, output[firstUserIndex]);
      if (Array.isArray(message.content)) message.content = [guidancePart].concat(message.content);
      else if (message.content === undefined || message.content === null || message.content === '') message.content = [guidancePart];
      else message.content = [guidancePart, message.content];
      output[firstUserIndex] = message;
      return output;
    }
    function profileGuidanceRevision(profileGuidance) {
      return '<profile_guidance_update trust="user-selected">\n'
        + '当前版本的用户选择指导替换此前同类指导；仅在系统、工具契约和当前用户目标允许的范围内采用。\n'
        + (profileGuidance || '当前没有用户选择的 profile guidance。')
        + '\n</profile_guidance_update>';
    }
    function requestGuidanceRevision(requestGuidance) {
      return '<request_guidance_update trust="runtime-selected">\n'
        + '当前版本的请求级能力和路由指导替换此前同类指导；仅采用当前仍有效的版本。\n'
        + (requestGuidance || '当前没有有效的请求级 Guidance。')
        + '\n</request_guidance_update>';
    }
    function appendedContextMessages(profileUpdate, requestGuidance) {
      // Guidance and runtime updates are persisted in their original order.
      var textParts = [profileUpdate, requestGuidance].filter(Boolean);
      if (!textParts.length) return [];
      return [{
        role: 'user',
        content: [{ type: 'text', text: textParts.join('\n\n') }],
      }];
    }
    function runtimeContextMessage(runtimeContext) {
      if (!runtimeContext) return [];
      return [{ role: 'user', content: [{ type: 'text', text: runtimeContext }] }];
    }
    function contextEpoch(checkpoint, revision) {
      var base = checkpoint && checkpoint.checkpointId
        ? 'checkpoint:' + text(checkpoint.checkpointId)
        : 'journal-root';
      return revision ? base + ':offload:' + revision : base;
    }
    function latestPromptState(events) {
      for (var index = events.length - 1; index >= 0; index -= 1) {
        var event = events[index];
        if (!event || event.type !== 'model_request_started') continue;
        var state = event.payload && event.payload.promptState;
        if (!state || state.schemaVersion !== 3) return null;
        return Object.assign({}, state, { modelRequestId: event.modelRequestId, sequence: event.sequence });
      }
      return null;
    }
    function measuredPrefix(events, previous, service) {
      if (!previous || !previous.modelRequestId) return null;
      var response = events.findLast(function (event) {
        return event.type === 'model_response_completed' && event.modelRequestId === previous.modelRequestId;
      });
      var payload = response && response.payload || {};
      var meta = payload.rawMeta || {};
      var usage = payload.usage;
      if (!usage || usage.estimated === true || meta.serviceId !== (service.id || service.serviceId)
          || meta.requestedModel !== service.model || meta.apiStyle !== (service.protocol || service.apiStyle)) return null;
      var measured = Number(usage.inputTokens) + Number(usage.cacheReadTokens || 0) + Number(usage.cacheWriteTokens || 0);
      if (!Number.isSafeInteger(measured) || measured <= 0) return null;
      return {
        modelRequestId: previous.modelRequestId,
        messageCount: previous.messageCount,
        measuredInputTokens: measured,
        addedTokens: 0,
      };
    }
    function budgetMessages(input, messages, mcpContent, budget) {
      var prefix = budget.prefix;
      var start = prefix ? prefix.messageCount : 0;
      if (!mcpContent.results.length) {
        if (prefix && start < messages.length) prefix.addedTokens = estimate(messages.slice(start), 'messages', input.service);
        return estimate(messages, 'messages', input.service);
      }
      var prefixEstimate = start ? estimate(messages.slice(0, start), 'messages', input.service) : 0;
      var used = prefix ? prefix.measuredInputTokens : budget.fixedTokens;
      var segments = { bytes: 0, images: 0 };
      var added = 0;
      var rebuildReferences = false;
      function countBefore(end) {
        if (end <= start) return;
        var segment = messages.slice(start, end);
        if (typeof tokenizer.estimate === 'function') added += estimate(segment, 'messages', input.service);
        else added = calibrated(defaultEstimate(segment, 'messages', segments), input.service);
        start = end;
      }
      function resultTokens(content) { return estimate(content, 'toolResult', input.service); }
      mcpContent.results.forEach(function (entry, index, entries) {
        var position = entry.index + budget.shift;
        countBefore(position);
        var message = messages[position];
        if (rebuildReferences && message.content && message.content.contextResultId === message.toolCallId) {
          entry.additions = [];
          message.content = compactMcpResult(clone(entry.source), mcpContent, entry.additions);
        }
        var remaining = Math.max(0, budget.capacity - used - added);
        var selected = deps.projection.automaticOffload(entry.event, entry.source, message.content,
          budget.capacity, remaining, resultTokens, budget.canQuery);
        var sequence = entry.event.sequence;
        input.toolDecisions.set(sequence, selected && selected.decision);
        if (!selected) return;
        message.content = entry.source.content = selected.content;
        budget.scope.automatic.add(sequence);
        budget.scope.candidates.delete(sequence);
        if (!entry.additions.length) return;
        if (!rebuildReferences) {
          entries.slice(index + 1).forEach(function (later) {
            later.additions.forEach(function (key) { mcpContent.seen.delete(key); });
          });
          rebuildReferences = true;
        }
        entry.additions.forEach(function (key) { mcpContent.seen.delete(key); });
      });
      countBefore(messages.length);
      if (prefix) prefix.addedTokens = added;
      return prefixEstimate + added;
    }
    function budgetNumbers(input, service, summary) {
      var configuredWindow = Number(input.budgets && input.budgets.maxContextTokens) || DEFAULT_CONTEXT_WINDOW;
      var providerWindow = Number(service.maxContextTokens) || configuredWindow;
      var summaryWindow = summary && Number(service.summaryMaxContextTokens);
      var mainWindow = Math.min(configuredWindow, providerWindow);
      var contextWindow = summaryWindow && service.model !== input.service.model
        ? summaryWindow : Math.min(mainWindow, summaryWindow || mainWindow);
      if (service.contextWindow > 0) contextWindow = Math.min(contextWindow, service.contextWindow);
      var effectiveWindow = Math.floor(contextWindow * EFFECTIVE_WINDOW_RATIO);
      var configuredOutput = Number(input.budgets && input.budgets.maxOutputTokens) || DEFAULT_OUTPUT_TOKENS;
      var providerVariant = input.providerCacheVariant || {};
      var protocol = text(providerVariant.protocol || service.protocol).toLowerCase();
      var floor = summary ? providerVariant.summaryAnthropicMaxTokensFloor : providerVariant.anthropicMaxTokensFloor;
      var minimumOutput = protocol === 'anthropic' ? Math.max(1, Math.floor(Number(floor) || 0)) : 1;
      var effectiveOutput = Math.max(configuredOutput, minimumOutput);
      var outputTokenLimit = protocol === 'anthropic' ? effectiveOutput : undefined;
      var localReserve = summary && Number(service.summaryMaxOutputTokens);
      var outputReserve = Math.max(outputTokenLimit || 0, localReserve || effectiveOutput);
      var safety = Math.max(MIN_SAFETY_TOKENS, Math.floor(contextWindow * SAFETY_RATIO), contextWindow - effectiveWindow - outputReserve);
      var inputLimit = Math.max(0, contextWindow - outputReserve - safety);
      var compactLimit = deps.modelSettings.autoCompactTokenLimit(contextWindow, service.autoCompactTokenLimit);
      return {
        contextWindow: contextWindow,
        effectiveWindow: effectiveWindow,
        autoCompactTokenLimit: Math.min(inputLimit, compactLimit),
        minimumOutputTokens: minimumOutput,
        thinkingBudgetTokens: summary && providerVariant.summaryThinkingBudgetTokens || undefined,
        outputTokenLimit: outputTokenLimit,
        effectiveMaxOutputTokens: effectiveOutput,
        outputReserve: outputReserve,
        providerSafetyReserve: safety,
        inputLimit: inputLimit,
      };
    }
    function remainingBudgets(input, active) {
      var budgets = input.budgets || {};
      var counters = active.counters || {};
      var remaining = {
        modelRequests: Math.max(0, Number(budgets.maxModelRequests) - Number(counters.modelRequestCount || 0)),
        iterations: Math.max(0, Number(budgets.maxIterations) - Number(counters.loopIterationCount || 0)),
        toolCalls: Math.max(0, Number(budgets.maxToolCalls) - Number(counters.toolCallCount || 0)),
      };
      if (Number(budgets.maxWallTimeMs) > 0) {
        remaining.wallTimeMs = Math.max(0, Number(budgets.maxWallTimeMs) - (Number(clock()) - Number(active.startedAt || counters.startedAt || clock())));
      }
      return remaining;
    }
    function incompleteUnits(units, throughSequence) {
      return units.filter(function (unit) { return unit.endSequence > throughSequence && unit.atomicComplete === false; });
    }
    function toolContract(input) {
      if (!latchedPolicy) {
        // ContextBuilder is generation-scoped. Latch the Provider-visible tool
        // contract once; execution budgets remain authoritative at dispatch.
        latchedPolicy = capabilityPolicy.evaluate({
          surface: input.surface,
          generationState: 'running',
          remainingToolCalls: Number(input.budgets && input.budgets.maxToolCalls) > 0
            ? Number.MAX_SAFE_INTEGER : 0,
          allowedToolNames: input.allowedToolNames,
          scheduleGrant: input.scheduleGrant,
        });
        latchedTools = toolDefinitions(latchedPolicy);
      }
      return { policy: latchedPolicy, tools: clone(latchedTools) };
    }
    async function verifyAppendOnlyPrefix(messages, previous, epoch, cacheEpochHash) {
      if (!previous || text(previous.contextEpoch) !== epoch
          || previous.cacheEpochHash && text(previous.cacheEpochHash) !== text(cacheEpochHash)) return false;
      var count = Math.max(0, Math.floor(Number(previous.messageCount) || 0));
      var expectedHash = text(previous.messagesHash);
      if (!count || !expectedHash || count > messages.length) {
        throw contextError('PROMPT_PREFIX_CHANGED', 'The previous Provider prompt is not a prefix of the next request', {
          contextEpoch: epoch,
          previousMessageCount: count,
          currentMessageCount: messages.length,
        });
      }
      var actualHash = await sha256(messages.slice(0, count), cryptoApi);
      if (actualHash !== expectedHash) {
        throw contextError('PROMPT_PREFIX_CHANGED', 'The previous Provider prompt changed before the next request', {
          contextEpoch: epoch,
          previousMessageCount: count,
          expectedHash: expectedHash,
          actualHash: actualHash,
        });
      }
      return true;
    }
    async function restoreLegacyOffloads(events, previous, decisions) {
      if (!previous || Array.isArray(previous.toolOffloads)) return;
      var cursor = events.findLastIndex(function (event) { return event.sequence === previous.sequence; });
      var source = events[cursor];
      if (!source) return;
      var snapshot = source.payloadRef ? await journalMaterializer.materializeEvent(source) : source;
      var request = snapshot.payload && snapshot.payload.request;
      if (!request || !Array.isArray(request.messages)) return;
      for (var index = request.messages.length - 1; index >= 0; index--) {
        var message = request.messages[index];
        if (message.role !== 'tool') continue;
        while (cursor > 0 && !terminalToolEvent(events[cursor - 1].type)) cursor--;
        if (!cursor) break;
        var result = events[--cursor];
        if (result.toolCallId !== message.toolCallId) continue;
        var receipt = message.content;
        if (Array.isArray(receipt) && receipt[0] && receipt[0].type === 'text' && /^\{"ok":/.test(receipt[0].text)) {
          try { receipt = JSON.parse(receipt[0].text); } catch (_) { continue; }
        }
        if (!receipt || !receipt.detail || !receipt.facts || !/^performed 仅表示副作用/.test(receipt.note)) continue;
        if (receipt.detail.available !== false && (receipt.detail.method !== 'GET'
            || receipt.detail.uri !== deps.projection.detailUri(result.sequence, 'tool') || !Number.isSafeInteger(receipt.detail.chars))) continue;
        decisions.set(result.sequence, { sequence: result.sequence, legacy: true, legacyChars: receipt.detail.chars });
      }
    }
    async function projectedUnits(events, input, checkpoint, metadata, journalEvents) {
      var previous = latestPromptState(events);
      var fresh = input.toolDecisions || new Map();
      if (!fresh.size) await restoreLegacyOffloads(journalEvents, previous, fresh);
      var offloaded = {
        automatic: new Set(), selected: new Set(), decisions: new Map(fresh), pending: new WeakMap(),
        through: Math.max(previous && previous.sequence || 0, checkpoint && checkpoint.throughSequence || 0),
      };
      var units = buildAtomicUnits(events, input, offloaded);
      var scope = deps.offloadedDetails.createScope(events, units, offloaded.automatic, checkpoint, metadata);
      var retired = scope.selected.has(scope.checkpointSequence);
      if (scope.summaries.size) units.forEach(function (unit) {
        if (unit.kind === 'model_context') unit.messages.forEach(function (message) {
          deps.prompt.projectActiveSummaries(message, !retired && unit.startSequence > scope.checkpointSequence, scope.candidates);
        });
      });
      return { units: units, offloadScope: scope, pending: offloaded.pending, previousPromptState: previous };
    }
    async function restoreOffloadScope(lease) {
      await lease.assertActive();
      var metadata = await journal.getMetadata(lease.conversationId);
      var events = deps.offloadedDetails.branchEvents(await journal.getAllEvents(lease.conversationId), metadata);
      var checkpoint = await journal.getActiveCheckpoint(lease.conversationId);
      var restored = await projectedUnits(await journalMaterializer.materializeEvents(events, { view: 'runtime' }), {}, checkpoint, metadata, events);
      await lease.assertActive();
      options.setOffloadScope(restored.offloadScope);
    }
    async function assemble(input, flags) {
      flags = flags || {};
      if (input.lease && typeof input.lease.assertActive === 'function') {
        if (input.lease.conversationId !== input.conversationId || input.lease.generationId !== input.generationId) {
          throw contextError('GENERATION_STALE', 'ContextBuilder input does not match its generation lease');
        }
        await input.lease.assertActive();
      }
      var generation = await validateGeneration(input);
      if (!input.service || !text(input.service.model)) throw contextError('SERVICE_NOT_FOUND', 'Resolved Model Service is required by ContextBuilder');
      var journalEvents = flags.preview ? flags.preview.events
        : deps.offloadedDetails.branchEvents(await journal.getAllEvents(input.conversationId), generation.metadata);
      var events = flags.preview ? flags.preview.projectionEvents
        : await materializeResourceResults(await journalMaterializer.materializeEvents(journalEvents, { view: 'runtime' }));
      var checkpoint = flags.checkpoint || await journal.getActiveCheckpoint(input.conversationId);
      if (checkpoint && checkpoint.throughSequence > generation.metadata.lastSequence) {
        throw contextError('CHECKPOINT_INVALID', 'SummaryCheckpoint points beyond the Journal');
      }
      var projected = flags.preview || await projectedUnits(events, input, checkpoint, generation.metadata, journalEvents);
      var units = projected.units;
      var offloadScope = projected.offloadScope;
      var generationSteeringEvents = events.filter(function (event) {
        return event && event.type === 'steering_message_appended'
          && event.generationId === input.generationId;
      }).sort(function (left, right) {
        return Number(left.sequence || 0) - Number(right.sequence || 0);
      });
      var throughSequence = checkpoint && checkpoint.throughSequence || 0;
      var incomplete = incompleteUnits(units, throughSequence);
      if (incomplete.length) {
        throw contextError('INCOMPLETE_TOOL_CAUSAL_CHAIN', 'Journal contains an incomplete tool or interaction atomic unit', {
          units: incomplete.map(function (unit) { return { kind: unit.kind, startSequence: unit.startSequence, endSequence: unit.endSequence, inFlight: unit.inFlight }; }),
        });
      }
      var tailUnits = units.filter(function (unit) {
        return unit.endSequence > throughSequence || deps.summary.retainedUnit(unit, checkpoint);
      });
      // The Provider sees one Journal-ordered stream. Re-bucketing by turn and
      // concatenating later can reorder a prefix during recovery or steering.
      var mcpContent = { seen: new Map(), hasReferences: false, pending: projected.pending, results: [] };
      var tailMessages = [];
      var currentUnits = [], historyUnits = [];
      var currentMessages = [], historyMessages = [];
      tailUnits.forEach(function (unit) {
        var current = unit.turnId === input.turnId;
        var messages = compactToolProjection(unit.messages, mcpContent, tailMessages.length);
        tailMessages.push(...messages);
        (current ? currentUnits : historyUnits).push(unit);
        (current ? currentMessages : historyMessages).push(...messages);
      });
      var remaining = remainingBudgets(input, generation.active);
      var dynamic = await resolveRuntimeContext({
        conversationId: input.conversationId,
        generationId: input.generationId,
        turnId: input.turnId,
        surface: clone(input.surface),
        entry: clone(input.entry),
        currentResource: input.entry && input.entry.currentResource || '/',
        events: events,
        checkpoint: checkpoint,
      });
      dynamic = dynamic || {};
      var recordingContext = await resolveRecordingContext({
        conversationId: input.conversationId,
        generationId: input.generationId,
        turnId: input.turnId,
        events: events,
        checkpoint: checkpoint,
      });
      recordingContext = recordingContext && Array.isArray(recordingContext.recordings)
        ? recordingContext : { recordings: [] };
      var contract = toolContract(input);
      var policy = contract.policy;
      var tools = contract.tools;
      var pageUrl = '';
      if (root.PageAgentApps && input.surface && input.surface.type === 'page' && root.chrome && root.chrome.tabs) {
        var pageTab = await root.chrome.tabs.get(input.surface.tabId).catch(function () { return null; });
        pageUrl = pageTab && pageTab.url || '';
      }
      var applicationContext = root.PageAgentApps && input.conversationId
        ? await root.PageAgentApps.conversationContext(input.conversationId, pageUrl) : null;
      var pluginContext = root.PageAgentPlugins && input.conversationId ? root.PageAgentPlugins.list().filter(function (plugin) {
        return plugin.conversationId === input.conversationId;
      }).map(function (plugin) {
        return { uri: '/plugins/' + plugin.id, name: plugin.name, source: plugin.source, state: plugin.state, revision: plugin.revision };
      }) : [];
      var currentResource = applicationContext && applicationContext.page && applicationContext.appId
        ? '/apps/' + applicationContext.appId
        : dynamic.currentResource || input.entry && input.entry.currentResource || '/';
      var promptInput = {
        applicationContext: applicationContext,
        pluginContext: pluginContext,
        hasMcpContentReferences: mcpContent.hasReferences,
        hasUserImages: tailMessages.some(function (message) {
          return message.role === 'user' && Array.isArray(message.content)
            && message.content.some(function (part) { return part && part.type === 'image'; });
        }),
        surface: input.surface,
        entry: Object.assign({}, input.entry || {}, { currentResource: currentResource }),
        currentResource: currentResource,
        conversationSummary: checkpoint && (flags.preview || !offloadScope.selected.has(offloadScope.checkpointSequence)) ? clone(checkpoint.summary) : null,
        summarySequence: flags.preview ? null : offloadScope.checkpointSequence,
        committedSummary: !flags.preview && !!offloadScope.checkpointSequence,
        topicSummaries: tailUnits.flatMap(function (unit) { return unit.topicSummaries || []; }),
        representation: dynamic.representation === undefined ? input.representation : dynamic.representation,
        assistantPrompt: dynamic.assistantPrompt,
        selectedSkills: dynamic.selectedSkills || input.selectedSkills,
        selectedMcpContext: dynamic.selectedMcpContext || input.selectedMcpContext,
        localTargets: dynamic.localTargets,
        selectedLocalTarget: dynamic.selectedLocalTarget,
        selectedResourceWarnings: dynamic.selectedResourceWarnings || input.selectedResourceWarnings,
        currentTime: Number(clock()),
        recovery: dynamic.recovery || input.recovery,
        remainingBudgets: remaining,
        recordingContext: recordingContext.recordings.length ? recordingContext : null,
      };
      var capabilityGuidance = resourceRegistry
        ? deps.arp.createActiveCapabilityGuidance(resourceRegistry, {
          exposedToolNames: policy.exposedToolNames,
          permissionScope: resourceContext.permissionScope,
          allowedRouteMethods: resourceContext.allowedRouteMethods,
          context: Object.assign({}, resourceContext, {
            discloseOffloadedDetails: promptInput.committedSummary,
            discloseOffloads: (offloadScope.candidates.size > 0 || !!offloadScope.revision) && policy.exposedToolNames.includes('GET') && policy.exposedToolNames.includes('POST'),
          }),
          currentResource: promptInput.currentResource,
          representation: promptInput.representation,
          additionalResourceUris: (Array.isArray(dynamic.additionalResourceUris)
            ? dynamic.additionalResourceUris : []).concat(recordingContext.recordings.map(function (recording) {
            return recording && recording.recordingUri;
          }).filter(Boolean), promptInput.applicationContext && !promptInput.applicationContext.unavailable
            && promptInput.applicationContext.appId ? ['/apps/' + promptInput.applicationContext.appId] : [],
            pluginContext.map(function (plugin) { return plugin.uri; })),
        })
        : { schemaVersion: 1, contracts: [], text: '' };
      var epoch = contextEpoch(checkpoint, offloadScope.revision);
      var previousPromptState = projected.previousPromptState;
      var samePromptEpoch = !!(previousPromptState && text(previousPromptState.contextEpoch).replace(/:offload:\d+$/, '') === contextEpoch(checkpoint));
      // Start each user turn/generation and each compacted context with a full
      // snapshot. Within the turn, preserve prior input and append field updates.
      var previousRuntimeContext = samePromptEpoch
        && text(previousPromptState.generationId) === text(input.generationId)
        && text(previousPromptState.turnId) === text(input.turnId)
        ? previousPromptState.runtimeContextState : null;
      var composedPrompt = prompt.buildPrompt(Object.assign({}, promptInput, {
        canOffloadDetails: policy.exposedToolNames.includes('OPTIONS') && (capabilityGuidance.routeCatalog || []).some(function (route) {
          return route.template === deps.projection.OFFLOADS_URI && route.methods.includes('GET') && route.methods.includes('POST');
        }),
        canReadOffloadedDetails: (capabilityGuidance.routeCatalog || []).some(function (route) {
          return route.template === deps.projection.OFFLOADED_DETAILS_URI && route.methods.includes('GET');
        }),
        capabilityGuidance: capabilityGuidance.text,
        previousRuntimeContext: previousRuntimeContext,
      }));
      var profileGuidance = composedPrompt.profileGuidance;
      var requestGuidance = composedPrompt.requestGuidance;
      var runtimeContext = composedPrompt.runtimeContext;
      var systemCore = composedPrompt.systemCore;
      var activeRuntimeGuidance = composedPrompt.activeRuntimeGuidance;
      var systemPrompt = composedPrompt.system;
      var profileGuidanceHash = await sha256(profileGuidance, cryptoApi);
      var requestGuidanceHash = await sha256(requestGuidance, cryptoApi);
      var profileGuidanceChanged = samePromptEpoch
        && text(previousPromptState.profileGuidanceHash) !== profileGuidanceHash;
      var prefixProfileGuidance = profileGuidance;
      if (samePromptEpoch && typeof previousPromptState.prefixProfileGuidanceText === 'string') {
        prefixProfileGuidance = previousPromptState.prefixProfileGuidanceText;
      } else if (profileGuidanceChanged && typeof previousPromptState.profileGuidanceText === 'string') {
        // Compatibility with a prompt state written before the prefix field.
        prefixProfileGuidance = previousPromptState.profileGuidanceText;
      }
      // A stable profile stays before the first user message. If it changes,
      // preserve the old prefix and append a latest-version update instead of
      // rewriting the first message and destroying the cacheable prefix.
      var currentPromptMessages = prependProfileGuidance(
        tailMessages,
        prefixProfileGuidance
      );
      var appendedProfileGuidance = profileGuidanceChanged
        ? profileGuidanceRevision(profileGuidance) : '';
      var requestGuidanceChanged = samePromptEpoch
        && text(previousPromptState.requestGuidanceHash) !== requestGuidanceHash;
      var appendedRequestGuidance = !samePromptEpoch
        ? requestGuidance : requestGuidanceChanged ? requestGuidanceRevision(requestGuidance) : '';
      var contextAppendMessages = appendedContextMessages(
        appendedProfileGuidance,
        appendedRequestGuidance
      ).concat(runtimeContextMessage(runtimeContext));
      var budget = budgetNumbers(input, input.service);
      if (!budget.inputLimit) throw contextError('OUTPUT_BUDGET_INVALID', '输出预留和安全余量已占满主模型窗口', budget);
      var appendedRecordingContext = composedPrompt.runtimeContextFields
        ? composedPrompt.runtimeContextFields.recordingContext : promptInput.recordingContext;
      var recordingContextTokens = appendedRecordingContext
        ? estimate(appendedRecordingContext, 'recordingContext', input.service) : 0;
      var combinedRuntimeTokens = estimate(runtimeContext, 'runtimeContext', input.service);
      var profileGuidanceTokens = appendedProfileGuidance
        ? estimate(appendedProfileGuidance, 'profileGuidance', input.service) : 0;
      var requestGuidanceTokens = appendedRequestGuidance
        ? estimate(appendedRequestGuidance, 'requestGuidance', input.service) : 0;
      var cacheProviderVariant = clone(input.providerCacheVariant || {
        protocol: input.service && input.service.protocol,
        serviceId: input.service && (input.service.id || input.service.serviceId),
        model: input.service && input.service.model,
        endpoint: input.service && input.service.baseUrl,
      });
      if (!cacheProviderVariant || typeof cacheProviderVariant !== 'object' || Array.isArray(cacheProviderVariant)) {
        cacheProviderVariant = {};
      }
      if (!text(cacheProviderVariant.endpoint)) cacheProviderVariant.endpoint = text(input.service && input.service.baseUrl);
      // Per-request generation controls do not identify a reusable prompt
      // prefix. Keep them out of cacheEpochHash even when a Provider or compat
      // adapter maps them to a different wire representation.
      delete cacheProviderVariant.maxTokens;
      delete cacheProviderVariant.anthropicMaxTokensFloor;
      delete cacheProviderVariant.summaryAnthropicMaxTokensFloor;
      delete cacheProviderVariant.summaryThinkingBudgetTokens;
      delete cacheProviderVariant.effectiveMaxOutputTokens;
      delete cacheProviderVariant.reasoningEffort;
      delete cacheProviderVariant.temperature;
      delete cacheProviderVariant.topP;
      delete cacheProviderVariant.compatTarget;
      var toolSchemaHash = await sha256(tools, cryptoApi);
      var systemPromptHash = await sha256(systemPrompt, cryptoApi);
      var cachePrefixMessages = currentPromptMessages.concat(contextAppendMessages);
      // This key describes only the stable cache prefix. Mutable profile and
      // request guidance deliberately stay out of it because their revisions
      // are appended to the conversation and must not invalidate that prefix.
      var cacheEpochHash = await sha256({
        schemaVersion: 2,
        conversationId: input.conversationId,
        contextEpoch: epoch,
        promptVersion: composedPrompt.promptVersion,
        systemPromptHash: systemPromptHash,
        toolSchemaHash: toolSchemaHash,
        provider: cacheProviderVariant,
      }, cryptoApi);
      // Cache routing belongs to the conversation, including after resume or
      // compaction. The provider checks the actual prefix; epoch changes must
      // not move an otherwise reusable conversation to a different cache route.
      var promptCacheKey = await deps.providerUtilities.promptCacheKey(input.conversationId, cryptoApi);
      var appendOnlyPrefixVerified = await verifyAppendOnlyPrefix(
        cachePrefixMessages,
        previousPromptState,
        epoch,
        cacheEpochHash
      );
      var prefixUsage = appendOnlyPrefixVerified && measuredPrefix(events, previousPromptState, input.service);
      var systemTokens = estimate(systemCore, 'system', input.service);
      var schemaTokens = estimate(tools, 'toolSchemas', input.service);
      var envelopeTokens = Math.max(PROVIDER_ENVELOPE_TOKENS, estimate({ model: input.service.model, purpose: 'main' }, 'providerEnvelope', input.service));
      var providerMessageTokens = budgetMessages(input, cachePrefixMessages, mcpContent, {
        prefix: prefixUsage, fixedTokens: systemTokens + schemaTokens + envelopeTokens,
        capacity: budget.inputLimit, scope: offloadScope, shift: currentPromptMessages.length - tailMessages.length,
        canQuery: policy.exposedToolNames.includes('OPTIONS') && resourceContext.offloadCapable,
      });
      var buckets = {
        system: systemTokens,
        activeRuntimeGuidance: appendedRequestGuidance && activeRuntimeGuidance
          ? estimate(activeRuntimeGuidance, 'activeRuntimeGuidance', input.service) : 0,
        capabilityGuidance: appendedRequestGuidance && capabilityGuidance.text
          ? estimate(capabilityGuidance.text, 'capabilityGuidance', input.service) : 0,
        toolSchemas: schemaTokens,
        profileGuidance: profileGuidanceTokens,
        requestGuidance: requestGuidanceTokens,
        messages: providerMessageTokens,
        runtimeContext: Math.max(0, combinedRuntimeTokens - recordingContextTokens),
        recordingContext: recordingContextTokens,
        recentHistory: estimate(historyMessages, 'recentHistory', input.service),
        currentTurn: estimate(currentMessages, 'currentTurn', input.service),
        providerEnvelope: envelopeTokens,
        outputReserve: budget.outputReserve,
        safetyReserve: budget.providerSafetyReserve,
      };
      // Budget the exact Provider-visible message projection. The cache may
      // make part of it cheaper at billing time, but it does not remove those
      // tokens from the model context window or from semantic attention.
      var projectedTokens = buckets.system + buckets.toolSchemas + buckets.messages;
      var factor = calibrations[text(input.service.id || input.service.serviceId) + ':' + text(input.service.model)] || 1;
      var inputTokens = prefixUsage ? prefixUsage.measuredInputTokens + prefixUsage.addedTokens : projectedTokens + buckets.providerEnvelope;
      var mandatoryTokens = inputTokens;
      var trace = {
        schemaVersion: 1,
        reason: input.reason || 'initial',
        conversationId: input.conversationId,
        generationId: input.generationId,
        turnId: input.turnId,
        steeringRevision: generationSteeringEvents.length,
        steeringThroughSequence: generationSteeringEvents.length
          ? Math.max(0, Number(generationSteeringEvents[generationSteeringEvents.length - 1].sequence) || 0)
          : 0,
        interruptRevision: Math.max(0, Math.floor(Number(generation.active.interruptRevision) || 0)),
        promptVersion: composedPrompt.promptVersion,
        responseLanguage: composedPrompt.responseLanguage,
        profileGuidanceHash: profileGuidanceHash,
        requestGuidanceHash: requestGuidanceHash,
        contextEpoch: epoch,
        runtimeContext: clone(runtimeContext),
        cacheEpochHash: cacheEpochHash,
        promptCacheKey: promptCacheKey,
        systemPromptHash: systemPromptHash,
        appendOnlyPrefixVerified: appendOnlyPrefixVerified,
        toolSchemaHash: toolSchemaHash,
        capabilityGuidanceHash: await sha256(capabilityGuidance.text, cryptoApi),
        activeCapabilityContracts: capabilityGuidance.contracts.map(function (contract) {
          return { method: contract.method, href: contract.href, routeTemplate: contract.routeTemplate };
        }),
        linkedCapabilityOperations: (capabilityGuidance.linkedOperations || []).map(function (operation) {
          return { method: operation.method, href: operation.href, relation: operation.relation };
        }),
        checkpointId: checkpoint && checkpoint.checkpointId || null,
        throughSequence: throughSequence,
        tailStartSequence: tailUnits[0] && tailUnits[0].startSequence || null,
        tailEndSequence: tailUnits.at(-1) && tailUnits.at(-1).endSequence || null,
        contextWindow: budget.contextWindow,
        effectiveWindow: budget.effectiveWindow,
        inputLimit: budget.inputLimit,
        autoCompactTokenLimit: budget.autoCompactTokenLimit,
        highWaterRatio: budget.inputLimit ? budget.autoCompactTokenLimit / budget.inputLimit : 0,
        lowWaterRatio: LOW_WATER_RATIO,
        overflowLowWaterRatio: OVERFLOW_LOW_WATER_RATIO,
        buckets: buckets,
        inputTokens: inputTokens,
        rawEstimatedInputTokens: Math.ceil(projectedTokens / factor) + buckets.providerEnvelope,
        prefixUsage: prefixUsage || null,
        mandatoryTokens: mandatoryTokens,
        exposedToolNames: policy.exposedToolNames.slice(),
        registeredToolNames: policy.registeredToolNames.slice(),
        estimated: typeof tokenizer.estimate !== 'function',
        recordingContext: {
          handleCount: recordingContext.recordings.length,
          selectedRangeCount: recordingContext.recordings.reduce(function (total, recording) {
            return total + (Array.isArray(recording.selectedRanges) ? recording.selectedRanges.length : 0);
          }, 0),
          estimatedTokens: recordingContextTokens,
        },
      };
      var summaryModel = deps.summary.resolveSummaryModel(input.service);
      trace.summaryProvider = {
        serviceId: summaryModel.serviceId,
        resolvedSummaryModel: summaryModel.resolvedSummaryModel,
        fallbackToMainModel: summaryModel.fallbackToMainModel,
      };
      if (input.lease && typeof input.lease.assertActive === 'function') await input.lease.assertActive();
      return {
        generation: generation,
        events: journalEvents,
        projectionEvents: events,
        offloadScope: offloadScope,
        previousPromptState: previousPromptState,
        units: units,
        tailUnits: tailUnits,
        currentUnits: currentUnits,
        historyUnits: historyUnits,
        checkpoint: checkpoint,
        policy: policy,
        tools: tools,
        systemCore: systemCore,
        activeRuntimeGuidance: activeRuntimeGuidance,
        capabilityGuidance: capabilityGuidance,
        systemPrompt: systemPrompt,
        profileGuidance: profileGuidance,
        runtimeContext: runtimeContext,
        runtimeContextState: clone(composedPrompt.runtimeContextState),
        prefixProfileGuidance: prefixProfileGuidance,
        baseMessages: currentPromptMessages,
        tailMessages: tailMessages,
        historyMessages: historyMessages,
        currentMessages: currentMessages,
        contextAppendMessages: contextAppendMessages,
        contextEpoch: epoch,
        promptCacheKey: promptCacheKey,
        budget: budget,
        trace: trace,
      };
    }

    async function budgetFailure(input, assembled, code, message, trace) {
      if (input.lease && typeof input.lease.append === 'function') {
        await input.lease.append({
          type: 'summary_failed', modelRequestId: idGenerator('summary_preflight'),
          payload: {
            stage: 'budget', attempt: 0, logicalRequestId: idGenerator('summary_logical'),
            errorCode: code, error: message, contextTrace: trace,
            serviceId: trace.serviceId, resolvedSummaryModel: trace.resolvedSummaryModel,
            throughSequence: trace.throughSequence, oldCheckpointId: assembled.trace.checkpointId,
          },
        });
      }
      throw contextError(code, message, trace);
    }
    async function maybeSummarize(input, assembled, targetRatio, force, pass) {
      if (!summaryPipeline || typeof summaryPipeline.advance !== 'function') return null;
      if (assembled.generation.active.summaryCircuitOpen) throw contextError('SUMMARY_CIRCUIT_OPEN', 'Summary circuit breaker is open for this generation');
      var summaryModel = deps.summary.resolveSummaryModel(input.service);
      var service = Object.assign({}, input.service, { model: summaryModel.resolvedSummaryModel });
      var budget = budgetNumbers(input, service, true);
      var previousThrough = assembled.trace.throughSequence;
      var boundaries = deps.summary.completePrefixes(assembled.units, previousThrough);
      var trace = {
        purpose: 'context_summary',
        conversationId: input.conversationId,
        generationId: input.generationId,
        turnId: input.turnId,
        serviceId: summaryModel.serviceId,
        resolvedSummaryModel: summaryModel.resolvedSummaryModel,
        fallbackToMainModel: summaryModel.fallbackToMainModel,
        pass: pass,
        targetRatio: targetRatio,
        forced: force === true,
        previousThroughSequence: previousThrough,
        mainInputTokens: assembled.trace.inputTokens,
        mainInputLimit: assembled.budget.inputLimit,
        autoCompactTokenLimit: assembled.budget.autoCompactTokenLimit,
        contextWindow: budget.contextWindow,
        effectiveWindow: budget.effectiveWindow,
        inputLimit: budget.inputLimit,
        summaryMaxOutputTokens: service.summaryMaxOutputTokens || undefined,
        minimumOutputTokens: budget.minimumOutputTokens,
        thinkingBudgetTokens: budget.thinkingBudgetTokens,
        outputReserve: budget.outputReserve,
        outputTokenLimit: budget.outputTokenLimit,
        estimated: true,
      };
      if (!boundaries.length) {
        if (assembled.trace.inputTokens <= assembled.budget.inputLimit && !force) return null;
        return budgetFailure(input, assembled, 'SUMMARY_BOUNDARY_UNAVAILABLE', 'No new complete assistant or tool group is available', trace);
      }
      if (!budget.inputLimit) return budgetFailure(input, assembled, 'SUMMARY_OUTPUT_BUDGET_INVALID',
        '摘要输出预留和安全余量已占满摘要模型窗口', trace);
      var logicalRequestId = idGenerator('summary_logical');
      var request = budget.outputTokenLimit ? { maxOutputTokens: budget.effectiveMaxOutputTokens } : {};
      var base = buildSummaryProviderRequest({
        logicalRequestId: logicalRequestId, modelRequestId: 'preflight', model: summaryModel, baseRequest: request,
      });
      var buckets = {
        system: estimate(base.system, 'summarySystem', service),
        responseSchema: service.protocol === 'anthropic' ? 0 : estimate(base.responseFormat, 'summarySchema', service),
        providerEnvelope: Math.max(PROVIDER_ENVELOPE_TOKENS, estimate({
          model: base.model, messages: base.messages, tools: base.tools, stream: true,
        }, 'providerEnvelope', service)),
        outputReserve: budget.outputReserve,
        safetyReserve: budget.providerSafetyReserve,
      };
      var fixedTokens = buckets.system + buckets.responseSchema + buckets.providerEnvelope;
      var low = 0;
      var high = boundaries.length - 1;
      var index = high;
      var best = null;
      while (low <= high) {
        var boundary = boundaries[index];
        var prepared = await deps.summary.prepareSource(assembled.projectionEvents, assembled.units, assembled.checkpoint, boundary, cryptoApi, assembled.offloadScope);
        var sourceTokens = estimate(prepared.source, 'summarySource', service);
        var candidate = Object.assign({}, trace, {
          throughSequence: boundary.throughSequence,
          completeGroupCount: index + 1,
          buckets: Object.assign({}, buckets, { source: sourceTokens }),
          inputTokens: fixedTokens + sourceTokens,
        });
        if (candidate.inputTokens <= budget.inputLimit) {
          best = { boundary: boundary, prepared: prepared, trace: candidate };
          low = index + 1;
        } else {
          if (index === 0) return budgetFailure(input, assembled, 'SUMMARY_ATOMIC_GROUP_TOO_LARGE',
            'The oldest complete group with the previous summary and output reserve exceeds the summary model window', candidate);
          high = index - 1;
        }
        index = Math.floor((low + high) / 2);
      }
      var remaining = remainingBudgets(input, assembled.generation.active);
      if (remaining.wallTimeMs === 0) return budgetFailure(input, assembled, 'SUMMARY_TIME_BUDGET_EXHAUSTED', 'No generation time remains for summary', best.trace);
      return summaryPipeline.advance({
        lease: input.lease,
        service: input.service,
        previousCheckpoint: assembled.checkpoint,
        boundary: best.boundary,
        prepared: best.prepared,
        events: assembled.projectionEvents,
        logicalRequestId: logicalRequestId,
        checkProgress: async function (checkpoint) {
          var preview = await assemble(input, { checkpoint: checkpoint, preview: assembled });
          return preview.trace.inputTokens < assembled.trace.inputTokens;
        },
        deadline: remaining.wallTimeMs === undefined ? undefined : Number(clock()) + remaining.wallTimeMs,
        contextTrace: best.trace,
        request: request,
      });
    }

    async function compact(input, assembled, force) {
      var targetRatio = input.reason === 'overflow_retry' ? OVERFLOW_LOW_WATER_RATIO : LOW_WATER_RATIO;
      var target = Math.min(Math.floor(assembled.budget.inputLimit * targetRatio), assembled.budget.autoCompactTokenLimit - 1);
      for (var pass = 1; pass <= MAX_SUMMARY_PASSES; pass += 1) {
        var before = assembled.trace;
        var result;
        try {
          result = await maybeSummarize(input, assembled, targetRatio, force && pass === 1, pass);
        } catch (error) {
          if (error && (error.code === 'GENERATION_STALE' || error.code === 'SERVICE_WORKER_TERMINATED'
              || error.retryable === false || input.lease && input.lease.signal && input.lease.signal.aborted)) throw error;
          if (input.reason === 'force_summary') throw error;
          assembled.trace.summaryFailure = error && /^SUMMARY_/.test(error.code)
            ? { code: error.code, message: error.message } : { code: 'SUMMARY_FAILED', message: 'Summary could not be prepared' };
          break;
        }
        if (!result) break;
        assembled = await assemble(input);
        if (assembled.trace.throughSequence <= before.throughSequence || assembled.trace.inputTokens >= before.inputTokens) {
          assembled.trace.summaryFailure = { code: 'SUMMARY_NO_PROGRESS', message: 'Summary did not reduce the active context' };
          break;
        }
        if (assembled.trace.inputTokens <= target) break;
        if (pass === MAX_SUMMARY_PASSES) assembled.trace.summaryFailure = { code: 'SUMMARY_PASS_LIMIT', message: 'Summary pass limit reached' };
      }
      return assembled;
    }

    async function build(input) {
      input = Object.assign({}, input, { toolDecisions: new Map() });
      if (!input.conversationId || !input.generationId || !input.turnId) throw new TypeError('ContextBuilder.build requires conversationId, generationId, and turnId');
      var assembled = await assemble(input);
      // The total includes compressible history; exhaust the allowed summary
      // path before rejecting a request that exceeds the input limit.
      var force = input.forceSummary === true || input.reason === 'overflow_retry';
      var initialThrough = assembled.trace.throughSequence;
      var disabled = input.preferences && input.preferences.contextCompression === 'off';
      if (force || !disabled && assembled.trace.inputTokens >= assembled.budget.autoCompactTokenLimit) {
        assembled = await compact(input, assembled, force);
      }
      if (assembled.trace.inputTokens > assembled.budget.inputLimit || force && assembled.trace.throughSequence <= initialThrough) {
        throw contextError('CONTEXT_EXHAUSTED', 'Context remains above the governed input limit after allowed compression', assembled.trace);
      }
      var modelRequestId = input.modelRequestId || idGenerator('model_request');
      if (typeof options.setOffloadScope === 'function') options.setOffloadScope(assembled.offloadScope);
      var requestMessages = assembled.baseMessages.concat(assembled.contextAppendMessages);
      // Verify the complete prior input, including every persisted runtime update.
      var promptState = {
        schemaVersion: 3,
        toolOffloads: Array.from(input.toolDecisions.values()).filter(Boolean),
        generationId: input.generationId,
        turnId: input.turnId,
        contextEpoch: assembled.contextEpoch,
        messageCount: requestMessages.length,
        messagesHash: await sha256(requestMessages, cryptoApi),
        runtimeContextState: clone(assembled.runtimeContextState),
        systemPromptHash: assembled.trace.systemPromptHash,
        toolSchemaHash: assembled.trace.toolSchemaHash,
        cacheEpochHash: assembled.trace.cacheEpochHash,
        profileGuidanceHash: assembled.trace.profileGuidanceHash,
        profileGuidanceText: assembled.profileGuidance,
        prefixProfileGuidanceText: assembled.prefixProfileGuidance,
        requestGuidanceHash: assembled.trace.requestGuidanceHash,
      };
      var request = {
        purpose: 'main',
        logicalRequestId: input.logicalRequestId || idGenerator('logical_request'),
        modelRequestId: modelRequestId,
        conversationId: input.conversationId,
        generationId: input.generationId,
        turnId: input.turnId,
        serviceId: text(input.service.id || input.service.serviceId),
        model: text(input.service.model),
        system: assembled.systemPrompt,
        messages: requestMessages,
        tools: assembled.tools,
        sessionId: input.conversationId,
        promptCacheKey: assembled.promptCacheKey,
        maxOutputTokens: assembled.budget.effectiveMaxOutputTokens,
        signal: input.lease && input.lease.signal,
        contextTrace: assembled.trace,
      };
      return {
        request: request,
        trace: assembled.trace,
        capabilityPolicy: assembled.policy,
        checkpoint: assembled.checkpoint,
        atomicUnits: assembled.units,
        contextAppendMessages: clone(assembled.contextAppendMessages),
        promptState: promptState,
      };
    }

    async function forceSummary(input) {
      input = Object.assign({}, input, { reason: 'force_summary', toolDecisions: new Map() });
      var assembled = await assemble(input);
      var result = await compact(input, assembled, true);
      if (result.trace.throughSequence <= assembled.trace.throughSequence) throw contextError('SUMMARY_BOUNDARY_UNAVAILABLE', 'No earlier complete prefix is available to summarize');
      return {
        checkpointId: result.checkpoint.checkpointId,
        throughSequence: result.checkpoint.throughSequence,
        previousInputTokens: assembled.trace.inputTokens,
        checkpoint: result.checkpoint,
      };
    }

    return Object.freeze({
      API_VERSION: API_VERSION,
      build: build,
      forceSummary: forceSummary,
      restoreOffloadScope: restoreOffloadScope,
      recordUsageCalibration: recordUsageCalibration,
      buildAtomicUnits: buildAtomicUnits,
    });
  }

  return Object.freeze({
    API_VERSION: API_VERSION,
    HIGH_WATER_RATIO: HIGH_WATER_RATIO,
    LOW_WATER_RATIO: LOW_WATER_RATIO,
    OVERFLOW_LOW_WATER_RATIO: OVERFLOW_LOW_WATER_RATIO,
    MIN_SAFETY_TOKENS: MIN_SAFETY_TOKENS,
    buildAtomicUnits: buildAtomicUnits,
    compactToolProjection: compactToolProjection,
    buildSummaryProviderRequest: buildSummaryProviderRequest,
    create: create,
  });
});
