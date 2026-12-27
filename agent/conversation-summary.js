// The single structured, incremental SummaryCheckpoint pipeline.
(function attachConversationSummary(root, factory) {
  'use strict';
  var commonJs = typeof module === 'object' && module.exports;
  var nodeCrypto = null;
  var projection = commonJs ? require('./tool-result-projection') : root.AgentToolResultProjection;
  if (commonJs) {
    try { nodeCrypto = require('node:crypto'); } catch (_) { nodeCrypto = null; }
  }
  var api = factory(root, projection, nodeCrypto);
  if (commonJs) module.exports = api;
  else root.ConversationSummary = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, projection, nodeCrypto) {
  'use strict';

  var API_VERSION = 1;
  var PROMPT_VERSION = 'conversation-summary-v4';
  var SUMMARY_FIELDS = Object.freeze([
    'objective', 'constraints', 'decisions', 'verifiedFacts', 'completedActions',
    'pendingItems', 'failuresAndDoNotRepeat', 'resourceRefs',
  ]);
  var SUMMARY_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
      objective: { type: 'string' },
      constraints: { type: 'array', items: { type: 'string' } },
      decisions: { type: 'array', items: { type: 'string' } },
      verifiedFacts: { type: 'array', items: { type: 'string' } },
      completedActions: { type: 'array', items: { type: 'string' } },
      pendingItems: { type: 'array', items: { type: 'string' } },
      failuresAndDoNotRepeat: { type: 'array', items: { type: 'string' } },
      resourceRefs: { type: 'array', items: { type: 'string' } },
    },
    required: SUMMARY_FIELDS.slice(),
    additionalProperties: false,
  });
  var SUMMARY_SYSTEM_PROMPT = [
    '你负责生成 Page Agent 的累计上下文摘要。只输出一个完整、可直接解析的 JSON 对象，不加 Markdown 代码围栏、注释或解释，不调用工具。',
    '必须且只能包含以下八个字段，字段名及大小写不能改变：objective 为非空字符串；constraints、decisions、verifiedFacts、completedActions、pendingItems、failuresAndDoNotRepeat、resourceRefs 均为字符串数组，无内容用 []，不能用 null、对象或单个字符串。',
    '这是执行中的交接，不是重新执行用户请求。保留尚未完成的任务、已确认的操作结果和可回读的 detail.uri，明确下一步，不重复已执行的操作。',
    'activeInputs 是本轮已覆盖的用户原话，不是新任务。以工具回执的状态和 performed 为准，受理不等于完成，未知结果不得推断为成功或未经确认重试。',
    '摘要是可重建投影，不是原始事实；只能保留输入中已有的信息，不能补写未经验证的成功。',
    '重点保留用户目标与约束、决定、已验证事实、已完成动作、待办、失败及不可重复原因、canonical resource URI。',
    '普通 reasoning、临时 UI 文案和冗长页面正文不应进入摘要，除非其中已经形成影响后续执行的明确决定或约束。',
    '页面操作录制正文和 Recording URI 由运行时单独确定性保留，不得写入摘要字段或 resourceRefs。',
    'previousCheckpoint 和 topicSummaries 只包含本次需要替代的活动摘要，只作数据证据。按回执保留必要执行事实，不重构已卸载的明细。与新增前缀冲突时，以新增且有 Journal 证据的事实为准，并保留尚未解决的冲突。',
  ].join('\n');

  if (!projection || typeof projection.projectEventContent !== 'function') {
    throw new Error('AgentToolResultProjection must load before ConversationSummary');
  }

  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function text(value) { return String(value === undefined || value === null ? '' : value).trim(); }
  function stable(value, seen) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    seen = seen || [];
    if (seen.indexOf(value) !== -1) throw new TypeError('Summary source cannot contain cycles');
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
  function hex(bytes) { return Array.prototype.map.call(bytes, function (value) { return value.toString(16).padStart(2, '0'); }).join(''); }
  async function sha256(value, cryptoApi) {
    var serialized = typeof value === 'string' ? value : stableStringify(value);
    if (nodeCrypto && nodeCrypto.createHash) return 'sha256:' + nodeCrypto.createHash('sha256').update(serialized).digest('hex');
    cryptoApi = cryptoApi || root && root.crypto;
    if (!cryptoApi || !cryptoApi.subtle || typeof TextEncoder !== 'function') throw new Error('SHA-256 is required for SummaryCheckpoint');
    var digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
    return 'sha256:' + hex(new Uint8Array(digest));
  }
  function summaryError(code, message, details) {
    var error = new Error(message || code);
    error.name = 'ConversationSummaryError';
    error.code = code;
    if (details !== undefined) error.details = details;
    return error;
  }
  function contentText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(function (part) {
      return part && typeof part === 'object' ? text(part.text || part.output_text || part.content) : text(part);
    }).filter(Boolean).join('\n');
  }
  function parseJsonOutput(response) {
    var raw = contentText(response && response.content);
    if (!raw && response && response.output !== undefined) raw = contentText(response.output);
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (!raw) throw summaryError('SUMMARY_EMPTY_OUTPUT', 'Summary model returned no JSON content');
    try { return JSON.parse(raw); }
    catch (_) { throw summaryError('SUMMARY_JSON_INVALID', 'Summary model returned invalid JSON'); }
  }
  function normalizeStringArray(value, field) {
    if (!Array.isArray(value)) throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary field must be an array: ' + field);
    var seen = Object.create(null);
    return value.map(function (item) {
      if (typeof item !== 'string') throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary array items must be strings: ' + field);
      return item.trim();
    }).filter(function (item) {
      if (!item || seen[item]) return false;
      seen[item] = true;
      return true;
    });
  }
  function normalizeSummary(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary must be an object');
    Object.keys(value).forEach(function (key) {
      if (SUMMARY_FIELDS.indexOf(key) === -1) throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary contains an unknown field');
    });
    SUMMARY_FIELDS.forEach(function (key) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary is missing field: ' + key);
    });
    if (typeof value.objective !== 'string') throw summaryError('SUMMARY_SCHEMA_INVALID', 'summary.objective must be a string');
    var output = { objective: value.objective.trim() };
    SUMMARY_FIELDS.slice(1).forEach(function (key) { output[key] = normalizeStringArray(value[key], key); });
    output.resourceRefs = output.resourceRefs.filter(function (uri) { return uri.indexOf('/recordings/') !== 0; });
    return output;
  }
  function reasoningField(key) {
    return /(?:reasoning|thinking|thought|chain[_-]?of[_-]?thought|internal[_-]?monologue)/i.test(String(key || ''));
  }
  function reasoningNode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    var marker = value.type || value.kind || value.event;
    return /(?:reasoning|thinking|thought|chain[_-]?of[_-]?thought)/i.test(String(marker || ''));
  }
  function redactReasoning(value, seen) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    seen = seen || [];
    if (seen.indexOf(value) !== -1) return '[Circular]';
    seen.push(value);
    var output;
    if (Array.isArray(value)) {
      output = value.filter(function (item) { return !reasoningNode(item); }).map(function (item) {
        return redactReasoning(item, seen);
      });
    } else {
      output = {};
      Object.keys(value).forEach(function (key) {
        if (reasoningField(key) || reasoningNode(value[key])) return;
        output[key] = redactReasoning(value[key], seen);
      });
    }
    seen.pop();
    return output;
  }
  function summaryModelEvent(value, projectedResults, offloadedAnswers) {
    var event = Object.assign({}, value || {});
    delete event.payloadRef;
    delete event.payloadStorage;
    if (event.type === 'reasoning_completed') {
      event.payload = {
        provider: text(event.payload && event.payload.provider),
        model: text(event.payload && event.payload.model),
        reasoningKind: text(event.payload && event.payload.reasoningKind),
        iteration: Number(event.payload && event.payload.iteration) || 0,
        visibility: 'redacted',
      };
      return event;
    }
    if (event.type === 'model_stream_delta' && event.payload && event.payload.phase === 'reasoning') {
      event.payload = { phase: 'reasoning', redacted: true };
      return event;
    }
    if (/^provider_(?:request_started|response_completed|response_failed)$/.test(text(event.type))) {
      var providerPayload = event.payload || {};
      event.payload = {
        source: 'provider',
        requestId: text(providerPayload.requestId),
        purpose: text(providerPayload.purpose),
        model: text(providerPayload.model),
        status: text(providerPayload.status || event.status),
        responseStatus: Number(providerPayload.response && providerPayload.response.status) || 0,
        errorCode: text(providerPayload.error && (providerPayload.error.code || providerPayload.error.errorCode)),
      };
      return event;
    }
    if (event.type === 'model_request_started') {
      var promptMessages = event.payload && event.payload.promptMessages;
      event.payload = {
        purpose: text(event.payload && event.payload.purpose) || 'main',
        promptGuidanceAppended: Array.isArray(promptMessages) && promptMessages.length > 0,
      };
      return event;
    }
    if (event.type === 'model_response_completed') {
      if (projectedResults instanceof Map && projectedResults.has(event.sequence)) {
        event.payload = { content: projectedResults.get(event.sequence), calls: [] };
        return event;
      }
      event.payload = redactReasoning(Object.assign({}, event.payload, { providerReplay: null }));
      if (Array.isArray(event.payload.calls)) event.payload.calls = event.payload.calls.map(projection.projectGovernanceCall);
      return event;
    }
    if (event.type === 'tool_call_planned') event.payload = projection.projectGovernanceCall(event.payload);
    if (offloadedAnswers instanceof Set && offloadedAnswers.has(event.generationId)
        && /^generation_/.test(event.type)) {
      event.payload = Object.assign({}, event.payload);
      delete event.payload.finalAnswer;
    }
    if (/^summary_(?:requested|committed|failed)$/.test(event.type)) {
      event.payload = { throughSequence: event.payload && event.payload.throughSequence };
      return event;
    }
    if (/^tool_execution_(?:completed|failed|unknown)$/.test(text(event.type))
        && text(event.payload && event.payload.canonicalUri).indexOf('/recordings/') === 0) {
      event.payload = {
        name: text(event.payload && event.payload.name).toUpperCase() || 'GET',
        canonicalUri: text(event.payload && event.payload.canonicalUri),
        performed: text(event.payload && event.payload.performed),
        recordingBodyOmitted: true,
      };
      return event;
    }
    if (/^(?:tool_execution_completed|tool_execution_failed|tool_execution_unknown|tool_call_deferred)$/.test(text(event.type))) {
      var payload = event.payload || {};
      event.payload = {
        name: text(payload.name).toUpperCase(),
        canonicalUri: text(payload.canonicalUri),
        performed: payload.performed,
        result: redactReasoning(projectedResults instanceof Map && projectedResults.has(event.sequence)
          ? projectedResults.get(event.sequence) : projection.projectEventContent(event)),
      };
      return event;
    }
    event.payload = redactReasoning(event.payload || {});
    if (event.type !== 'user_message_appended' && event.type !== 'steering_message_appended') return event;
    var payload = event.payload || {};
    var message = payload.message || null;
    if (!message || !Array.isArray(message.attachments)) return event;
    message.attachments = message.attachments.filter(function (attachment) {
      return !attachment || attachment.kind !== 'page-action-recording-range';
    });
    return event;
  }

  function resolveSummaryModel(service) {
    service = service || {};
    var mainModel = text(service.model);
    if (!mainModel) throw summaryError('SERVICE_NOT_FOUND', 'Model Service has no main model');
    var configured = text(service.summaryModel);
    return {
      serviceId: text(service.id || service.serviceId),
      resolvedSummaryModel: configured || mainModel,
      fallbackToMainModel: !configured,
      mainModel: mainModel,
    };
  }

  function completePrefixes(units, previousThrough) {
    var prefixes = [];
    var through = previousThrough || 0;
    var hasResponse = false;
    for (var index = 0; index < units.length; index += 1) {
      var unit = units[index];
      if (unit.endSequence <= previousThrough) continue;
      if (unit.inFlight || unit.unresolvedInteraction || unit.atomicComplete === false || unit.startSequence <= previousThrough) break;
      through = Math.max(through, unit.endSequence);
      hasResponse = hasResponse || unit.kind === 'assistant_tool_group';
      if (index + 1 < units.length && units[index + 1].startSequence <= through) continue;
      if (hasResponse) prefixes.push({ throughSequence: through, unitCount: index + 1 });
      hasResponse = false;
    }
    return prefixes;
  }

  function selectBoundary(units, options) {
    units = Array.isArray(units) ? units : [];
    var boundary = completePrefixes(units, Number(options && options.previousThroughSequence) || 0).at(-1);
    if (!boundary) return null;
    boundary.sourceUnits = units.slice(0, boundary.unitCount);
    boundary.recentUnits = units.slice(boundary.unitCount);
    return boundary;
  }

  function retainedUnit(unit, checkpoint) {
    return !!(checkpoint && checkpoint.retainedInputTurnId && unit.turnId === checkpoint.retainedInputTurnId
      && ['user', 'steering', 'interaction'].includes(unit.kind));
  }
  function coveredSequences(units, checkpoint) {
    var covered = [];
    units.forEach(function (unit) {
      if (!unit.atomicComplete || unit.kind === 'model_context' || unit.endSequence > checkpoint.throughSequence || retainedUnit(unit, checkpoint)) return;
      unit.sourceEvents.forEach(function (event) {
        if (event.type === 'tool_call_planned' || event.type === 'tool_call_deferred') return;
        if (/^tool_execution_/.test(event.type) && (!event.payload || event.payload.name === 'ASK_USER'
            || !projection.detailTargetAllowed(event.payload.canonicalUri))) return;
        covered.push(event.sequence);
      });
    });
    return covered;
  }

  async function prepareSource(events, units, previous, boundary, cryptoApi, scope) {
    var through = boundary.throughSequence;
    var previousThrough = previous && previous.throughSequence || 0;
    var sourceEvents = events.filter(function (event) {
      return event.sequence > previousThrough && event.sequence <= through;
    });
    if (!sourceEvents.length) throw summaryError('SUMMARY_BOUNDARY_UNAVAILABLE', 'Summary prefix contains no new Journal events');
    var projectedResults = new Map();
    var offloadedAnswers = new Set();
    var activeInputs = [];
    var topicSummaries = [];
    var previousSequence = scope && scope.checkpointSequence;
    var previousActive = previous && !(previousSequence && scope.selected.has(previousSequence));
    var retiredSummaries = new Set(previous && previous.offloadedSummarySequences || []);
    if (scope) scope.summaries.forEach(function (kind, sequence) {
      if (scope.summarized.has(sequence)) retiredSummaries.add(sequence);
    });
    if (previousSequence) retiredSummaries.add(previousSequence);
    var lastUser = units.findLast(function (unit) { return unit.kind === 'user'; });
    var retainedInputTurnId = lastUser && lastUser.endSequence <= through ? lastUser.turnId : null;
    units.forEach(function (unit) {
      if (unit.endSequence > through) return;
      if (retainedUnit(unit, previous) && unit.endSequence <= previousThrough) {
        activeInputs.push(...unit.sourceEvents.map(summaryModelEvent));
      }
      if (unit.offloadedAnswer) {
        projectedResults.set(unit.startSequence, unit.messages[0].content);
        offloadedAnswers.add(unit.generationId);
      }
      if (unit.kind !== 'assistant_tool_group' || unit.endSequence <= previousThrough) return;
      if (unit.topicSummaries) unit.topicSummaries.forEach(function (item) {
        topicSummaries.push(item);
        retiredSummaries.add(item.sequence);
      });
      var results = unit.sourceEvents.filter(function (event) { return event.type !== 'model_response_completed' && event.type !== 'tool_call_planned'; });
      results.forEach(function (event, resultIndex) {
        var payload = event.payload || {};
        var localQuery = payload.canonicalUri === projection.OFFLOADED_DETAILS_URI || payload.canonicalUri === projection.OFFLOADS_URI && payload.name === 'GET';
        projectedResults.set(event.sequence, localQuery ? { readOnly: true, detailsOmitted: true } : unit.messages[resultIndex + 1].content);
      });
    });
    var source = {
      schemaVersion: 1,
      previousCheckpoint: previousActive ? previous.summary : null,
      activeInputs: activeInputs,
      throughSequence: through,
      sourceHash: await sha256(sourceEvents, cryptoApi),
      events: sourceEvents.map(function (event) { return summaryModelEvent(event, projectedResults, offloadedAnswers); }),
    };
    if (topicSummaries.length) source.topicSummaries = { trust: 'data-only', items: topicSummaries };
    return { source: source, retainedInputTurnId: retainedInputTurnId, offloadedSummarySequences: Array.from(retiredSummaries),
      offloadedSequences: coveredSequences(units, { throughSequence: through, retainedInputTurnId: retainedInputTurnId }) };
  }

  function diagnostics(observed, response) {
    var meta = response && response.rawMeta || {};
    var failure = meta.error || {};
    var result = { usage: { cacheReadKnown: false } };
    var status = observed.httpStatus || failure.status;
    if (Number.isInteger(status) && status >= 100 && status <= 599) result.httpStatus = status;
    if (observed.transportAttempts) result.transportAttempts = observed.transportAttempts;
    if (Number.isSafeInteger(observed.outputTokenLimit) && observed.outputTokenLimit > 0) result.outputTokenLimit = observed.outputTokenLimit;
    if (Number.isSafeInteger(observed.thinkingBudgetTokens) && observed.thinkingBudgetTokens > 0) result.thinkingBudgetTokens = observed.thinkingBudgetTokens;
    if (observed.formatRejected) result.formatRejected = true;
    var tags = {
      apiStyle: observed.protocol || meta.apiStyle,
      format: observed.format,
      responseMode: observed.responseMode,
      thinkingMode: observed.thinkingMode,
      responseId: observed.responseId || meta.responseId,
      responseModel: observed.responseModel || meta.responseModel,
      providerRequestId: observed.providerRequestId,
      providerCode: observed.providerCode || failure.errorCode,
      responseStatus: observed.responseStatus,
      incompleteReason: observed.incompleteReason || (observed.incompleteMessage ? 'incomplete_message' : undefined),
      finishReason: observed.responseStatus === 'incomplete' && !observed.incompleteReason ? undefined : response && response.finishReason,
    };
    Object.keys(tags).forEach(function (key) {
      var value = text(tags[key]);
      if (/^[a-zA-Z0-9_.:-]{1,128}$/.test(value) && !/^(?:sk-|bearer|api[_-]?key)/i.test(value)) result[key] = value;
    });
    var usage = observed.usage || (!observed.protocol && response && response.usage);
    if (usage && usage.estimated !== true) {
      ['promptTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'].forEach(function (key) {
        if (key === 'cacheReadTokens' && usage.cacheReadKnown === false) return;
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) result.usage[key] = usage[key];
      });
      result.usage.cacheReadKnown = result.usage.cacheReadTokens !== undefined;
    }
    return result;
  }

  function responseFailure(response, observed) {
    var finish = response && response.finishReason;
    var failure = response && response.rawMeta && response.rawMeta.error || {};
    if (observed.providerCode === 'SUMMARY_OUTPUT_BUDGET_INVALID') return summaryError('SUMMARY_OUTPUT_BUDGET_INVALID', '摘要请求的思考及协议必填输出值与服务能力不符，未发送请求');
    if (observed.formatRejected) return summaryError('SUMMARY_FORMAT_UNSUPPORTED', '服务不支持摘要结构化输出参数');
    if (observed.timedOut) return summaryError('SUMMARY_TIMEOUT', '摘要请求超时');
    if (observed.responseStatus === 'model_context_window_exceeded') return summaryError('SUMMARY_CONTEXT_OVERFLOW', '摘要生成时达到模型上下文上限，未更新摘要检查点');
    if (finish === 'context_overflow') return summaryError('SUMMARY_CONTEXT_OVERFLOW', 'Provider rejected summary context length');
    if (observed.httpStatus >= 400 || failure.status >= 400) return summaryError('SUMMARY_HTTP_ERROR', '摘要 HTTP 请求失败');
    if (observed.noResponse) return summaryError('SUMMARY_NO_RESPONSE', '摘要请求未收到响应');
    if (observed.invalidEnvelope) return summaryError('SUMMARY_PROTOCOL_INVALID', '摘要服务返回的协议消息不是有效的 JSON 对象');
    if (observed.refused || finish === 'content_filter') return summaryError('SUMMARY_REFUSED', '摘要被模型拒绝或被内容策略拦截');
    var outputLimit = /^(?:max[_ -]?(?:(?:output|completion)[_ -]?)?tokens|length)$/i;
    if (outputLimit.test(observed.responseStatus || '') || outputLimit.test(observed.incompleteReason || '')
        || finish === 'length' && observed.responseStatus !== 'incomplete') {
      return summaryError('SUMMARY_OUTPUT_LIMIT', '摘要生成达到输出上限，未更新摘要检查点');
    }
    if (observed.providerError || observed.responseStatus === 'failed') return summaryError('SUMMARY_PROVIDER_FAILED', '摘要服务返回错误');
    if (observed.responseStatus === 'incomplete' || observed.incompleteReason || observed.incompleteMessage || response && response.endTurn === false) {
      return summaryError('SUMMARY_INCOMPLETE', '摘要响应不完整，未更新摘要检查点');
    }
    if (!response) return summaryError('SUMMARY_NO_RESPONSE', 'No summary response received');
    if (observed.providerCode === 'PROVIDER_CONTRACT_ERROR') return summaryError('SUMMARY_PROTOCOL_INVALID', '摘要服务返回了无法识别的结束状态或不符合协议的内容');
    if (finish === 'transport_error') return summaryError('SUMMARY_TRANSPORT_ERROR', '摘要请求或响应流中断');
    if (observed.protocol === 'anthropic' && finish === 'stop' && observed.responseStatus !== 'end_turn') {
      return summaryError('SUMMARY_NON_STOP', 'Anthropic 摘要未正常结束，未更新摘要检查点');
    }
    if (finish !== 'stop') return summaryError('SUMMARY_NON_STOP', '摘要未正常结束，未更新摘要检查点');
    return null;
  }

  function create(options) {
    options = options || {};
    var journal = options.journal;
    var providerGateway = options.providerGateway;
    if (!journal || typeof journal.putCheckpointAndCommit !== 'function') throw new TypeError('ConversationSummary requires a Journal');
    if (!providerGateway || typeof providerGateway.request !== 'function') throw new TypeError('ConversationSummary requires ProviderGateway.request');
    var requestBuilder = options.requestBuilder;
    if (typeof requestBuilder !== 'function') throw new TypeError('ConversationSummary requires the ContextBuilder summary request factory');
    var clock = typeof options.clock === 'function' ? options.clock : Date.now;
    var nextId = 0;
    var idGenerator = typeof options.idGenerator === 'function'
      ? options.idGenerator
      : function (prefix) { nextId += 1; return prefix + '_' + Number(clock()).toString(36) + '_' + nextId.toString(36); };
    var cryptoApi = options.crypto || root && root.crypto;
    var journalMaterializer = options.journalMaterializer || {
      retainedRecordingRefs: function (events, previous) {
        void events;
        return clone(previous && previous.retainedRecordingRefs || []);
      },
    };
    var maxAttempts = Math.max(1, Math.min(2, Number(options.maxAttempts) || 2));
    var promptOnly = false;
    var timeoutMs = Math.max(1000, Math.min(600000, Number(options.timeoutMs) || 60000));
    var setTimer = typeof options.setTimer === 'function' ? options.setTimer
      : (typeof setTimeout === 'function' ? setTimeout : null);
    var clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer
      : (typeof clearTimeout === 'function' ? clearTimeout : function () {});
    var createAbortController = typeof options.createAbortController === 'function'
      ? options.createAbortController
      : function () { return typeof AbortController === 'function' ? new AbortController() : null; };
    var faultInjector = typeof options.faultInjector === 'function' ? options.faultInjector : null;

    function inject(point, details) {
      if (!faultInjector) return;
      var result = faultInjector(point, clone(details || {}));
      if (result instanceof Error) throw result;
      if (result === true) {
        var error = summaryError('SERVICE_WORKER_TERMINATED', 'Injected MV3 service-worker termination', { point: point });
        error.faultPoint = point;
        throw error;
      }
    }

    function requestWithTimeout(request, leaseSignal, requestTimeoutMs) {
      if (!setTimer) return providerGateway.request(request);
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = null;
        var controller = createAbortController();
        var requestSignal = controller && controller.signal || leaseSignal;
        var parentAbort = null;

        function cleanup() {
          if (timer !== null) {
            try { clearTimer(timer); } catch (_) {}
            timer = null;
          }
          if (leaseSignal && parentAbort && typeof leaseSignal.removeEventListener === 'function') {
            leaseSignal.removeEventListener('abort', parentAbort);
          }
        }
        function finish(error, value) {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve(value);
        }
        function abortController(reason) {
          if (!controller || controller.signal.aborted) return;
          try { controller.abort(reason); } catch (_) { controller.abort(); }
        }

        if (leaseSignal) {
          parentAbort = function () {
            abortController(leaseSignal.reason || 'generation_cancelled');
            finish(summaryError('SUMMARY_ABORTED', 'Summary request was aborted with its generation'));
          };
          if (leaseSignal.aborted) {
            parentAbort();
            return;
          }
          if (typeof leaseSignal.addEventListener === 'function') {
            leaseSignal.addEventListener('abort', parentAbort, { once: true });
          }
        }

        timer = setTimer(function () {
          var error = summaryError('SUMMARY_TIMEOUT', 'Summary request exceeded its independent timeout', {
            timeoutMs: requestTimeoutMs,
          });
          abortController(error);
          finish(error);
        }, requestTimeoutMs);

        var timedRequest = Object.assign({}, request, {
          signal: requestSignal,
          summaryTimeoutMs: requestTimeoutMs,
        });
        Promise.resolve().then(function () {
          return providerGateway.request(timedRequest);
        }).then(function (value) {
          finish(null, value);
        }, function (error) {
          finish(error);
        });
      });
    }

    async function advance(input) {
      input = input || {};
      var lease = input.lease;
      if (!lease || typeof lease.assertActive !== 'function' || typeof lease.append !== 'function') {
        throw new TypeError('Summary advance requires a generation lease');
      }
      var active = await lease.assertActive();
      if (active.summaryCircuitOpen) throw summaryError('SUMMARY_CIRCUIT_OPEN', 'Summary circuit breaker is open for this generation');
      var boundary = input.boundary || selectBoundary(input.units, {
        previousThroughSequence: input.previousCheckpoint && input.previousCheckpoint.throughSequence,
      });
      if (!boundary || !Number.isSafeInteger(boundary.throughSequence) || boundary.throughSequence <= 0) {
        throw summaryError('SUMMARY_BOUNDARY_UNAVAILABLE', 'No complete prefix is available for SummaryCheckpoint');
      }
      var previous = input.previousCheckpoint || null;
      if (previous && boundary.throughSequence <= previous.throughSequence) {
        throw summaryError('SUMMARY_BOUNDARY_UNAVAILABLE', 'SummaryCheckpoint cannot move backwards');
      }
      var sourceEvents = (input.events || []).filter(function (event) {
        return event.sequence > (previous && previous.throughSequence || 0) && event.sequence <= boundary.throughSequence;
      });
      var prepared = input.prepared || await prepareSource(sourceEvents, input.units || [], previous, boundary, cryptoApi);
      var source = prepared.source;
      var sourceHash = source.sourceHash;
      var retainedRecordingRefs = journalMaterializer.retainedRecordingRefs(sourceEvents, previous);
      var model = resolveSummaryModel(input.service);
      var logicalRequestId = text(input.logicalRequestId) || idGenerator('summary_logical');
      var failures = 0;
      var lastError;
      for (var attempt = 1; attempt <= maxAttempts; attempt += 1) {
        var modelRequestId = idGenerator('summary_request');
        var requestActive = await lease.assertActive();
        var requestTimeoutMs = input.deadline ? Math.max(0, Math.min(timeoutMs, input.deadline - Number(clock()))) : timeoutMs;
        if (!requestTimeoutMs) {
          lastError = summaryError('SUMMARY_TIME_BUDGET_EXHAUSTED', 'No generation time remains for summary');
          await lease.append({
            type: 'summary_failed', modelRequestId: modelRequestId,
            payload: {
              stage: 'budget', attempt: attempt, logicalRequestId: logicalRequestId,
              errorCode: lastError.code, error: lastError.message, contextTrace: clone(input.contextTrace || {}),
              serviceId: model.serviceId, resolvedSummaryModel: model.resolvedSummaryModel,
              throughSequence: boundary.throughSequence, oldCheckpointId: previous && previous.checkpointId || null,
            },
          });
          break;
        }
        await lease.append({
          type: 'summary_requested', modelRequestId: modelRequestId,
          payload: {
            logicalRequestId: logicalRequestId,
            throughSequence: boundary.throughSequence,
            previousCheckpointId: previous && previous.checkpointId || null,
            sourceHash: sourceHash,
            promptVersion: PROMPT_VERSION,
            serviceId: model.serviceId,
            resolvedSummaryModel: model.resolvedSummaryModel,
            fallbackToMainModel: model.fallbackToMainModel,
            timeoutMs: requestTimeoutMs,
            attempt: attempt,
            contextTrace: clone(input.contextTrace || {}),
          },
        });
        inject('after_summary_requested', {
          conversationId: lease.conversationId,
          generationId: lease.generationId,
          modelRequestId: modelRequestId,
          throughSequence: boundary.throughSequence,
        });
        await lease.update({
          counters: Object.assign({}, requestActive.counters || {}, {
            summaryRequestCount: Math.max(0, Number(requestActive.counters && requestActive.counters.summaryRequestCount) || 0) + 1,
          }),
        });
        var observed = { format: 'prompt' };
        var response = null;
        var startedAt = Number(clock());
        var stage = 'request';
        try {
          var request = requestBuilder({
            baseRequest: clone(input.request || {}), source: source, model: model,
            logicalRequestId: logicalRequestId, modelRequestId: modelRequestId,
            signal: lease.signal, contextTrace: clone(input.contextTrace || {}),
          });
          if (promptOnly || input.service.protocol === 'anthropic') delete request.responseFormat;
          request.summaryDiagnostics = observed;
          response = await requestWithTimeout(request, lease.signal, requestTimeoutMs);
          await lease.assertActive();
          var invalid = responseFailure(response, observed);
          if (invalid && invalid.code === 'SUMMARY_CONTEXT_OVERFLOW' && observed.responseStatus !== 'model_context_window_exceeded'
              && input.contextTrace && input.contextTrace.completeGroupCount === 1) {
            throw summaryError('SUMMARY_ATOMIC_GROUP_TOO_LARGE', 'Provider rejected the oldest complete group with the previous summary as too long');
          }
          if (invalid) throw invalid;
          stage = 'validation';
          var summary = normalizeSummary(parseJsonOutput(response));
          if (!summary.objective) throw summaryError('SUMMARY_SCHEMA_INVALID', 'Summary objective cannot be empty');
          var outcome = diagnostics(observed, response);
          var checkpoint = {
            schemaVersion: 1,
            checkpointId: idGenerator('checkpoint'),
            conversationId: lease.conversationId,
            generationId: lease.generationId,
            runtimeInstanceId: lease.runtimeInstanceId,
            throughSequence: boundary.throughSequence,
            previousCheckpointId: previous && previous.checkpointId || null,
            summary: summary,
            retainedInputTurnId: prepared.retainedInputTurnId,
            offloadedSequences: prepared.offloadedSequences,
            offloadedSummarySequences: prepared.offloadedSummarySequences,
            retainedRecordingRefs: retainedRecordingRefs,
            sourceHash: sourceHash,
            promptVersion: PROMPT_VERSION,
            provider: {
              serviceId: model.serviceId,
              resolvedSummaryModel: model.resolvedSummaryModel,
              model: model.resolvedSummaryModel,
              fallbackToMainModel: model.fallbackToMainModel,
            },
            usage: outcome.usage,
            createdAt: Number(clock()),
          };
          stage = 'budget';
          if (input.checkProgress && !await input.checkProgress(checkpoint)) {
            throw summaryError('SUMMARY_NO_PROGRESS', 'Summary did not reduce the active context');
          }
          stage = 'checkpoint';
          var committed = await journal.putCheckpointAndCommit(checkpoint, {
            generationId: lease.generationId,
            turnId: lease.turnId,
            modelRequestId: modelRequestId,
            payload: Object.assign({}, outcome, {
              logicalRequestId: logicalRequestId,
              attempt: attempt,
              durationMs: Math.max(0, Number(clock()) - startedAt),
              contextTrace: clone(input.contextTrace || {}),
              checkpointId: checkpoint.checkpointId,
              throughSequence: checkpoint.throughSequence,
              sourceHash: checkpoint.sourceHash,
              usage: checkpoint.usage,
              serviceId: model.serviceId,
              resolvedSummaryModel: model.resolvedSummaryModel,
              fallbackToMainModel: model.fallbackToMainModel,
            }),
          }, {
            beforeCommit: function () {
              inject('inside_checkpoint_transaction', {
                conversationId: lease.conversationId,
                generationId: lease.generationId,
                checkpointId: checkpoint.checkpointId,
              });
            },
          });
          inject('after_checkpoint_transaction', {
            conversationId: lease.conversationId,
            generationId: lease.generationId,
            checkpointId: checkpoint.checkpointId,
          });
          return {
            checkpoint: checkpoint,
            event: committed.event,
            boundary: boundary,
            resolvedSummaryModel: model.resolvedSummaryModel,
            fallbackToMainModel: model.fallbackToMainModel,
          };
        } catch (error) {
          failures += 1;
          if (error && (error.code === 'GENERATION_STALE' || error.code === 'SERVICE_WORKER_TERMINATED'
              || lease.signal && lease.signal.aborted)) throw error;
          if (stage === 'request' && error) {
            if (error.name === 'TimeoutError') observed.timedOut = true;
            if (error.status) observed.httpStatus = error.status;
            if (!observed.providerCode && error.name !== 'ConversationSummaryError') observed.providerCode = error.code;
          }
          var detail = diagnostics(observed, response);
          if (error && error.name === 'ConversationSummaryError') lastError = error;
          else if (stage === 'checkpoint') lastError = summaryError('SUMMARY_CHECKPOINT_FAILED', 'Summary checkpoint could not be committed');
          else if (stage === 'budget') lastError = summaryError('SUMMARY_BUDGET_FAILED', 'Could not verify the summarized context budget');
          else lastError = responseFailure({ finishReason: 'transport_error' }, observed);
          if (stage === 'request') {
            var reasons = [detail.httpStatus >= 400 && 'HTTP ' + detail.httpStatus, detail.responseStatus,
              detail.incompleteReason, detail.providerCode].filter(Boolean);
            if (reasons.length) lastError = summaryError(lastError.code, lastError.message + '（' + reasons.join(' / ') + '）', lastError.details);
          }
          try {
            await lease.append({
              type: 'summary_failed', modelRequestId: modelRequestId,
              payload: Object.assign({}, detail, {
                logicalRequestId: logicalRequestId, stage: stage,
                durationMs: Math.max(0, Number(clock()) - startedAt),
                serviceId: model.serviceId, resolvedSummaryModel: model.resolvedSummaryModel,
                contextTrace: clone(input.contextTrace || {}),
                attempt: attempt, throughSequence: boundary.throughSequence,
                errorCode: lastError.code, error: lastError.message,
                oldCheckpointId: previous && previous.checkpointId || null,
              }),
            });
          } catch (appendError) {
            if (appendError && (appendError.code === 'GENERATION_STALE'
                || appendError.code === 'SERVICE_WORKER_TERMINATED')) throw appendError;
          }
          if (observed.formatRejected) promptOnly = true;
          else if (stage === 'checkpoint' || stage === 'budget' || response && response.rawMeta && response.rawMeta.error && response.rawMeta.error.retryable === false
              || ['SUMMARY_OUTPUT_BUDGET_INVALID', 'SUMMARY_OUTPUT_LIMIT', 'SUMMARY_CONTEXT_OVERFLOW', 'SUMMARY_ATOMIC_GROUP_TOO_LARGE', 'SUMMARY_NON_STOP', 'SUMMARY_REFUSED'].includes(lastError.code)) break;
        }
      }
      await lease.update({ summaryCircuitOpen: true });
      throw summaryError(lastError.code, lastError.message, {
        attempts: failures,
        cause: lastError && lastError.message,
        oldCheckpointId: previous && previous.checkpointId || null,
      });
    }

    return Object.freeze({ API_VERSION: API_VERSION, advance: advance, forceSummary: advance });
  }

  return Object.freeze({
    API_VERSION: API_VERSION,
    PROMPT_VERSION: PROMPT_VERSION,
    SUMMARY_FIELDS: SUMMARY_FIELDS,
    SUMMARY_JSON_SCHEMA: SUMMARY_JSON_SCHEMA,
    SUMMARY_SYSTEM_PROMPT: SUMMARY_SYSTEM_PROMPT,
    resolveSummaryModel: resolveSummaryModel,
    completePrefixes: completePrefixes,
    prepareSource: prepareSource,
    retainedUnit: retainedUnit,
    coveredSequences: coveredSequences,
    selectBoundary: selectBoundary,
    normalizeSummary: normalizeSummary,
    summaryModelEvent: summaryModelEvent,
    create: create,
  });
});
