(function attachOffloadedConversationDetails(root, factory) {
  'use strict';
  var commonJs = typeof module === 'object' && module.exports;
  var api = factory(commonJs ? require('../resources/protocol') : root.AgentResourceProtocol,
    commonJs ? require('./tool-result-projection') : root.AgentToolResultProjection,
    commonJs ? require('./conversation-summary') : root.ConversationSummary,
    commonJs ? require('../knowledge/knowledge-search') : root.KnowledgeSearch);
  if (commonJs) module.exports = api;
  else root.AgentOffloadedConversationDetails = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (arp, projection, summary, knowledge) {
  'use strict';

  var ROLES = Object.freeze({
    user_message_appended: 'user', steering_message_appended: 'user', interaction_resolved: 'user',
    model_response_completed: 'assistant', interaction_requested: 'assistant', summary_committed: 'summary',
    tool_execution_completed: 'tool', tool_execution_failed: 'tool', tool_execution_unknown: 'tool',
  });
  var PAGE_CHARS = 8000;
  var PART_CHARS = 1024;

  function invalid(message) { throw arp.arpError('INVALID_REQUEST', message, { performed: 'no' }); }
  function missing() { throw arp.arpError('RESOURCE_NOT_FOUND', '未找到可用的对话记录或字段', { performed: 'no' }); }
  function branchLimits(metadata, branchId, through) {
    var limits = new Map();
    var branches = metadata.lineage && metadata.lineage.branches || [];
    while (branchId && !limits.has(branchId)) {
      limits.set(branchId, through);
      var branch = branches.find(function (item) { return item.branchId === branchId; });
      if (!branch) break;
      through = Math.min(through, branch.forkSequence);
      branchId = branch.parentBranchId;
    }
    return limits;
  }
  function branchEvents(events, metadata) {
    var branch = metadata.activeGeneration && metadata.activeGeneration.branchId || metadata.lineage && metadata.lineage.branchId || 'main';
    var limits = branchLimits(metadata, branch, metadata.lastSequence);
    return events.filter(function (event) {
      return event.conversationId === metadata.conversationId && event.sequence <= limits.get(event.branchId || 'main');
    });
  }
  function validCheckpoint(checkpoint, metadata) {
    return !!(checkpoint && checkpoint.checkpointId && checkpoint.checkpointId === metadata.latestCheckpointId
      && checkpoint.conversationId === metadata.conversationId && Number.isSafeInteger(checkpoint.throughSequence)
      && checkpoint.throughSequence > 0 && checkpoint.throughSequence <= metadata.lastSequence
      && (checkpoint.offloadedSequences === undefined || Array.isArray(checkpoint.offloadedSequences))
      && (checkpoint.offloadedSummarySequences === undefined || Array.isArray(checkpoint.offloadedSummarySequences))
      && arp.validateJsonSchema(summary.SUMMARY_JSON_SCHEMA, checkpoint.summary).valid);
  }
  function visible(payload) {
    return payload && !payload.hidden && !payload.sensitive && !/^(?:internal|hidden|private|redacted)$/.test(payload.visibility);
  }
  function roleFor(scope, event) { return scope.summaries.has(event.sequence) ? 'summary' : ROLES[event.type]; }
  function modelSummary(value) {
    if (!value || !arp.validateJsonSchema(summary.SUMMARY_JSON_SCHEMA, value).valid || JSON.stringify(value).length > 2048) return null;
    var normalized = summary.normalizeSummary(projection.visibleValue(value));
    if (JSON.stringify(normalized).length > 2048) return null;
    return normalized.objective && Object.keys(normalized).some(function (key) {
      return key !== 'objective' && key !== 'resourceRefs' && normalized[key].length;
    }) ? normalized : null;
  }
  function select(scope, event) {
    var payload = event.payload || {};
    var primary = payload.result && payload.result.primary;
    if (event.type !== 'tool_execution_completed' || payload.name !== 'POST' || payload.canonicalUri !== projection.OFFLOADS_URI
        || !primary || primary.type !== 'ConversationOffloadReceipt' || !primary.data || !Array.isArray(primary.data.records)) return;
    var data = primary.data;
    var requestId = payload.result.requestId;
    if (requestId && scope.commits.has(requestId)) return;
    var changes = data.records.filter(function (record) { return record && record.changed === true; });
    if (!changes.length || changes.some(function (record) {
      return !(record.sequence < event.sequence) || !scope.candidates.has(record.sequence);
    })) return;
    if (data.action === 'summarize') {
      if (!modelSummary(data.summary)) return;
      scope.summaries.set(event.sequence, 'model');
      scope.candidates.add(event.sequence);
    } else if (data.action !== 'offload') return;
    changes.forEach(function (record) {
      scope.candidates.delete(record.sequence);
      scope.selected.add(record.sequence);
    });
    if (requestId) scope.commits.set(requestId, event.sequence);
    scope.revision = event.sequence;
  }
  function createScope(events, units, automatic, checkpoint, metadata) {
    var committed = validCheckpoint(checkpoint, metadata) && events.find(function (event) {
      return event.type === 'summary_committed' && event.sequence > checkpoint.throughSequence && event.payload
        && event.payload.checkpointId === checkpoint.checkpointId && event.payload.throughSequence === checkpoint.throughSequence;
    });
    var scope = {
      through: metadata.lastSequence, revision: 0, checkpointId: committed ? checkpoint.checkpointId : '',
      automatic: automatic, selected: new Set(), candidates: new Set(), summarized: new Set(), summaries: new Map(),
      checkpointSequence: committed ? committed.sequence : 0, commits: new Map(),
    };
    var covered = new Set(committed ? checkpoint.offloadedSequences || summary.coveredSequences(units, checkpoint) : []);
    units.forEach(function (unit) {
      if (!unit.atomicComplete) return;
      unit.sourceEvents.forEach(function (event) {
        var payload = event.payload;
        var role = ROLES[event.type];
        if (!role || !visible(payload)) return;
        if (committed && unit.endSequence <= checkpoint.throughSequence && covered.has(event.sequence)
            && !summary.retainedUnit(unit, checkpoint)) scope.summarized.add(event.sequence);
        if (scope.automatic.has(event.sequence)) return;
        var query = role === 'tool' && ['GET', 'OPTIONS'].includes(payload.name) && event.toolCallId
          && projection.detailTargetAllowed(payload.canonicalUri) && event.type !== 'tool_execution_unknown' && payload.performed !== 'unknown';
        if (query || event.type === 'model_response_completed' && unit.messages.length === 1 && payload.finishReason === 'stop' && messageText(event)) {
          scope.candidates.add(event.sequence);
        }
      });
    });
    var retired = new Set(committed ? checkpoint.offloadedSummarySequences || [] : []);
    events.forEach(function (event) {
      if (event.type === 'summary_committed' && committed && event.sequence <= committed.sequence && event.payload && event.payload.checkpointId) {
        var id = event.payload.checkpointId;
        if (!checkpoint.offloadedSummarySequences && event.sequence < committed.sequence) retired.add(event.sequence);
        scope.summaries.set(event.sequence, id);
        scope.candidates.add(event.sequence);
      }
      select(scope, event);
    });
    scope.summaries.forEach(function (kind, sequence) {
      if (retired.has(sequence) && sequence !== scope.checkpointSequence) scope.summarized.add(sequence);
      if (kind !== 'model' && sequence !== scope.checkpointSequence) scope.candidates.delete(sequence);
    });
    scope.summarized.forEach(function (sequence) { scope.candidates.delete(sequence); });
    if (scope.selected.size) units.forEach(function (unit) {
      if (unit.kind !== 'assistant_tool_group') return;
      var resultIndex = 0;
      unit.sourceEvents.forEach(function (event) {
        if (event.type === 'tool_call_planned') return;
        var message = unit.messages[resultIndex++];
        if (event.payload && event.payload.canonicalUri === projection.OFFLOADS_URI && event.payload.name === 'POST') {
          var original = scope.commits.get(event.payload.result && event.payload.result.requestId);
          if (original && original !== event.sequence && message && message.content) {
            if (message.content.summarySequence) message.content.summarySequence = original;
            message.content.replayed = true;
          }
        }
        if (scope.summaries.get(event.sequence) === 'model') {
          if (scope.candidates.has(event.sequence)) {
            if (!unit.topicSummaries) unit.topicSummaries = [];
            unit.topicSummaries.push({ sequence: event.sequence, summary: event.payload.result.primary.data.summary });
          }
          return;
        }
        if (!scope.selected.has(event.sequence)) return;
        if (message.role === 'tool') message.content = projection.projectEventContent(event, message.resourceCall, scope);
        else {
          unit.offloadedAnswer = true;
          message.content = JSON.stringify({ offloaded: true, detail: { method: 'GET', uri: projection.detailUri(event.sequence, 'assistant') } });
          delete message.providerReplay;
        }
      });
    });
    return scope;
  }
  function messageText(event) {
    var payload = event.payload || {};
    if (event.type === 'interaction_requested') return payload.prompt;
    if (event.type === 'interaction_resolved') return projection.visibleValue(payload.answer);
    var message = ROLES[event.type] === 'user' ? payload.message || payload : payload;
    if (!visible(message)) return '';
    var content = message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(function (part) {
      if (typeof part === 'string') return part;
      return visible(part) && /^(?:text|input_text|output_text)$/.test(part.type) && typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
  }
  function field(value, pointer) {
    if (!pointer) return value;
    if (pointer[0] !== '/' || /~(?![01])/.test(pointer)) invalid('path 必须是 JSON Pointer');
    return pointer.slice(1).split('/').reduce(function (node, component) {
      var key = component.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, key)
          || Array.isArray(node) && !/^(?:0|[1-9]\d*)$/.test(key)) missing();
      return node[key];
    }, value);
  }
  function boundary(text, index) {
    return index > 0 && /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(index)) ? index - 1 : index;
  }
  function grepFor(query) {
    if (query.q === undefined) {
      if (['fixedStrings', 'caseSensitive', 'context', 'before', 'after'].some(function (key) { return query[key] !== undefined; })) invalid('grep 参数需要 q');
      return null;
    }
    try { return knowledge.createGrep(Object.assign({}, query, { query: query.q })); }
    catch (error) { invalid(error.message); }
  }
  function* fragments(text, position, grep) {
    if (!grep) {
      if (position > text.length || position !== boundary(text, position)) invalid('偏移超出原文或落在字符内部');
      do {
        var end = boundary(text, Math.min(text.length, position + PART_CHARS));
        yield { position: position, item: { offset: position, length: text.length, text: text.slice(position, end) } };
        position = end;
      } while (position < text.length);
      return;
    }
    for (var hit of grep.matchingLines(text, position)) {
      var firstLine = Math.max(0, hit.index - grep.beforeContext);
      var lastLine = Math.min(hit.lines.length - 1, hit.index + grep.afterContext);
      var from = hit.offset;
      var to = from + hit.lines[hit.index].length;
      for (var prior = hit.index; prior > firstLine; prior--) from -= hit.lines[prior - 1].length + (text.charAt(from - 2) === '\r' ? 2 : 1);
      for (var next = hit.index; next < lastLine; next++) to += hit.lines[next + 1].length + (text.charAt(to) === '\r' ? 2 : 1);
      var match = boundary(text, hit.matchOffset);
      var start = boundary(text, Math.max(from, Math.min(match - 128, to - PART_CHARS)));
      var stop = boundary(text, Math.min(to, start + PART_CHARS));
      var item = { line: hit.index + 1, matchOffset: match, offset: start, length: text.length, text: text.slice(start, stop) };
      if (start !== from || stop !== to) item.contextRange = { offset: from, end: to };
      yield { position: hit.index + 1, item: item };
    }
  }
  async function current(options) {
    var lease = options.lease;
    var journal = options.journal;
    var topic = lease.conversationId;
    await lease.assertActive();
    var metadata = await journal.getMetadata(topic);
    var branch = lease.branchId || 'main';
    if (!metadata || metadata.deleted || !metadata.activeGeneration || metadata.activeGeneration.generationId !== lease.generationId
        || (metadata.activeGeneration.branchId || 'main') !== branch) missing();
    var scope = options.scope;
    if (!scope || (metadata.latestCheckpointId || '') !== scope.checkpointId) missing();
    while (scope.through < metadata.lastSequence) {
      var pending = await journal.queryEvents(topic, { afterSequence: scope.through, types: ['tool_execution_completed'], limit: 48 });
      for (var source of branchEvents(pending.events, metadata)) {
        if (source.payloadRef) source = await options.materializer.materializeEvent(source, { view: 'runtime' });
        select(scope, source);
      }
      scope.through = pending.hasMoreAfter ? pending.cursors.afterSequence : metadata.lastSequence;
    }
    return metadata;
  }
  async function authorized(options, event) {
    return visible(event.payload) && (roleFor(options.scope, event) !== 'tool' || await options.canReadTool(event));
  }
  function offloaded(scope, sequence) {
    return scope.automatic.has(sequence) || scope.selected.has(sequence) || scope.summarized.has(sequence);
  }
  async function selectable(options, metadata, sequence, repeat) {
    if (!options.scope.candidates.has(sequence) && !(repeat && options.scope.selected.has(sequence))) return null;
    var batch = await options.journal.queryEvents(options.lease.conversationId, { afterSequence: sequence - 1, limit: 1 });
    var source = branchEvents(batch.events, metadata)[0];
    if (!source || source.sequence !== sequence || options.modelRequestId && source.modelRequestId === options.modelRequestId) return null;
    var event = await options.materializer.materializeEvent(source, { view: 'runtime' });
    return await authorized(options, event) ? event : null;
  }
  async function candidates(options, query) {
    var metadata = await current(options);
    var items = [];
    var limit = query.limit || 8;
    var before = query.beforeSequence || Infinity;
    var sequences = Array.from(options.scope.candidates).sort(function (left, right) { return right - left; });
    var nextBeforeSequence = null;
    for (var sequence of sequences) {
      if (sequence >= before) continue;
      var event = await selectable(options, metadata, sequence, false);
      if (!event) continue;
      var payload = event.payload;
      var row = { sequence: sequence, role: roleFor(options.scope, event), at: event.at };
      if (row.role === 'tool') {
        row.method = payload.name;
        row.outcome = event.type.slice('tool_execution_'.length);
        row.uri = projection.visibleText(payload.canonicalUri.length <= 192 ? payload.canonicalUri : payload.routeTemplate || '');
        if (event.toolCallId.length <= 160) row.toolCallId = projection.visibleText(event.toolCallId);
      } else if (row.role === 'summary') row.source = options.scope.summaries.get(sequence) === 'model' ? 'model' : 'system';
      else row.chars = messageText(event).length;
      if (items.length && (items.length >= limit || JSON.stringify(items).length + JSON.stringify(row).length > PAGE_CHARS)) {
        nextBeforeSequence = items.at(-1).sequence;
        break;
      }
      items.push(row);
    }
    await options.lease.assertActive();
    return { items: items, nextBeforeSequence: nextBeforeSequence };
  }
  async function offload(options, input) {
    var metadata = await current(options);
    if (!Array.isArray(input.sequences) || !input.sequences.length || input.sequences.length > 20) invalid('一次只选择 1–20 条记录');
    if (input.action === 'offload' && input.summary !== undefined) invalid('单纯卸载不能附带摘要');
    var replacement = input.action === 'summarize' && modelSummary(input.summary);
    if (input.action === 'summarize' && !replacement) invalid('请为本批提供符合契约的有效摘要，保留必要约束和事实');
    var records = [];
    for (var sequence of new Set(input.sequences)) {
      if (!Number.isSafeInteger(sequence)) invalid('无效的卸载序号');
      var event = await selectable(options, metadata, sequence, true);
      if (!event) missing();
      records.push({ sequence: sequence, changed: !options.scope.selected.has(sequence), detail: { method: 'GET', uri: projection.detailUri(sequence, roleFor(options.scope, event)) } });
    }
    await options.lease.assertActive();
    var receipt = { action: input.action, records: records, note: '已卸载的对话详情按当前权限只读；不得为取数重跑。' };
    if (!records.some(function (item) { return item.changed; })) {
      receipt.unchanged = true;
      receipt.note = '所选记录已卸载，本次没有改变话题内容或生成新摘要。';
    } else if (replacement) {
      if (records.some(function (item) { return !item.changed; })) invalid('摘要只允许选择仍在活动上下文中的记录');
      receipt.summary = replacement;
    }
    return receipt;
  }
  async function read(options, query) {
    var metadata = await current(options);
    var lease = options.lease;
    var topic = lease.conversationId;
    var branch = lease.branchId || 'main';
    var scope = options.scope;
    var grep = grepFor(query);
    if (query.sequence !== undefined && !Number.isSafeInteger(query.sequence)) invalid('无效的详情序号');
    if (query.path && !query.sequence) invalid('按字段读取需要指定 sequence');
    if (query.offset !== undefined && (!query.sequence || query.q || !Number.isSafeInteger(query.offset))) invalid('offset 仅适用于指定 sequence 的原文读取');
    var through = metadata.lastSequence;
    var first = query.sequence || 1;
    var offset = query.offset || 0;
    var limit = query.limit || 8;
    var criteria = Object.assign({}, query);
    delete criteria.cursor;
    async function cursorFor(sequence, position) {
      var location = [through, sequence, position].join(':');
      var hash = await arp.sha256([topic, metadata.createdAt, branch, scope.checkpointId, scope.revision, criteria, location]);
      return location + ':' + hash.slice(7);
    }
    if (query.cursor !== undefined) {
      var parts = /^(\d+):(\d+):(\d+):[a-f0-9]{64}$/.exec(query.cursor);
      if (!parts) invalid('无效的详情游标');
      through = Number(parts[1]);
      first = Number(parts[2]);
      offset = Number(parts[3]);
      if (![through, first, offset].every(Number.isSafeInteger) || through > metadata.lastSequence || first < 1 || first > through
          || query.sequence && first !== query.sequence || query.cursor !== await cursorFor(first, offset)) invalid('卸载范围或查询条件已变，请重新查询');
    }
    var limits = branchLimits(metadata, branch, through);
    var types = Object.keys(ROLES).filter(function (type) {
      return !query.role || query.role === ROLES[type] || query.role === 'summary' && type === 'tool_execution_completed';
    });
    var items = [];
    var used = 0;
    var found = false;
    async function page(sequence, position) {
      await lease.assertActive();
      return { mode: grep ? 'grep' : 'read', trust: 'data-only', items: items, hasMore: !!sequence,
        nextCursor: sequence ? await cursorFor(sequence, position) : null };
    }
    var after = first - 1;
    var last = Math.min(through, query.sequence || through);
    while (after < last) {
      var batch = await options.journal.queryEvents(topic, { afterSequence: after, limit: query.sequence ? 1 : 48, types: types });
      if (!batch.events.length) break;
      for (var source of batch.events) {
        after = source.sequence;
        if (after > last) break;
        if (source.conversationId !== topic || !(after <= limits.get(source.branchId || 'main')) || !types.includes(source.type) || !offloaded(scope, after)) continue;
        var role = roleFor(scope, source);
        if (query.role && query.role !== role) continue;
        var event = await options.materializer.materializeEvent(source, { view: 'runtime' });
        var payload = event.payload || {};
        if (!await authorized(options, event)) continue;
        var row = { sequence: after, role: role, at: event.at };
        row.detailUri = projection.detailUri(after, row.role);
        if (query.path) row.path = query.path;
        var value;
        if (role === 'summary') {
          var id = scope.summaries.get(after);
          if (id === 'model') value = modelSummary(payload.result.primary.data.summary);
          else {
            var checkpoint = await options.journal.getCheckpoint(topic, id);
            if (!checkpoint || checkpoint.conversationId !== topic || checkpoint.checkpointId !== id
                || checkpoint.throughSequence !== payload.throughSequence || !arp.validateJsonSchema(summary.SUMMARY_JSON_SCHEMA, checkpoint.summary).valid) continue;
            value = projection.visibleValue(checkpoint.summary);
          }
          if (!value) continue;
          row.source = id === 'model' ? 'model' : 'system';
        } else if (row.role === 'tool') {
          row.method = payload.name;
          row.uri = payload.canonicalUri && payload.canonicalUri.length <= 192 ? projection.visibleText(payload.canonicalUri) : payload.routeTemplate;
          row.performed = payload.performed;
          row.outcome = event.type.slice('tool_execution_'.length);
          value = !query.sequence && !grep ? '' : projection.visibleValue(projection.businessResult(event));
        } else {
          value = messageText(event);
          if (value === undefined || value === null || value === '') continue;
          value = projection.visibleText(typeof value === 'string' ? value : JSON.stringify(value));
        }
        found = true;
        value = field(value, query.path);
        var text = typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value);
        var position = first === after ? offset : 0;
        for (var part of fragments(text, position, grep)) {
          var item = Object.assign({}, row, part.item);
          var size = JSON.stringify(item).length + 1;
          if (size > PAGE_CHARS) invalid('详情定位信息过大');
          if (items.length >= limit || used + size > PAGE_CHARS) return page(after, part.position);
          items.push(item);
          used += size;
        }
      }
      if (!batch.hasMoreAfter) break;
    }
    if (query.sequence && !found) missing();
    return page();
  }

  return Object.freeze({ read: read, candidates: candidates, offload: offload, branchEvents: branchEvents, createScope: createScope });
});
