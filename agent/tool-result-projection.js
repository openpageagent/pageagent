// One model-facing projection for durable tool results. ARP envelopes remain
// canonical runtime facts; Provider context and Conversation UI consume this view.
(function attachAgentToolResultProjection(root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AgentToolResultProjection = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var API_VERSION = 1;
  var TERMINAL_TYPES = Object.freeze({
    tool_execution_completed: true,
    tool_execution_failed: true,
    tool_execution_unknown: true,
    tool_call_deferred: true,
  });
  var IMAGE_URI = /^\/image-artifacts\/[A-Za-z0-9._~-]{1,240}$/;
  var OFFLOADED_DETAILS_URI = '/current/offloaded';
  var OFFLOADS_URI = '/current/offloads';
  var OFFLOAD_POLICY = 'OPTIONS ' + OFFLOADED_DETAILS_URI;
  var OFFLOAD_GUIDANCE = Object.freeze([
    '自动卸载 v1：C=主请求扣除输出与安全预留后的输入容量，R=该结果前剩余，T=正常可见结果估算 token。同批按入窗顺序扣实际采用的内容。',
    '先判大结果黑名单：T>R/10 卸载；否则 R/C>=60% 直返，低于 60% 时所有工具再判 T>R²/(6C)。严格大于，回执不省 token 则直返。详情和话题治理自身不递归卸载。',
    '黑名单按方法和路由匹配，不代表授权。GET：/runs 列表/详情/report/debug-snapshot、应用运行；知识与技能多条目录/grep/正文/资源；流程（不含校验）、节点、流程组、脚本、计划、页面源、URL 触发器、助手的集合和实体；节点和内置工具目录；配置分区/备份、会话 events/search/export。',
    'GET 还包括应用能力/依赖/源码/数据，插件定义/贡献/编写说明/源文件，浏览器标签/下载列表、分页页面观测、JavaScript 结果、CDP 命令结果，录制 events/search，MCP 调用记录/工具定义和连接日志/客户端/工具列表。',
    '其他：返回上述完整实体和应用数据的写入，回显 input 的流程/脚本运行，CDP 命令及页面 JavaScript，本地 read/grep/bash/剪贴板读/窗口列表，批量或变长内置工具，插件动态能力与资源，客户端工具调用和 ARP 转发，目录/匹配和 MCP、应用、插件、流程、技能 OPTIONS，含当前对象或上游响应的错误。异步受理不等于已取到结果。',
  ]);

  function hasOwn(value, key) { return !!(value && Object.prototype.hasOwnProperty.call(value, key)); }
  function isRecord(value) { return !!(value && typeof value === 'object' && !Array.isArray(value)); }
  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function text(value) { return String(value === undefined || value === null ? '' : value).trim(); }
  function assignDefined(target, key, value) {
    if (value !== undefined && value !== null) target[key] = clone(value);
    return target;
  }
  function isArpResponse(value) {
    return !!(isRecord(value) && value.protocol === 'arp/1' && isRecord(value.status));
  }
  function normalizedProjection(value, response) {
    value = isRecord(value) ? value : {};
    var type = text(value.type);
    if (!type) {
      var resourceType = text(response && response.primary && response.primary.type);
      type = resourceType === 'Knowledge' || resourceType === 'SkillInstructions' || resourceType === 'SkillResource'
        ? 'field' : 'data';
      if (type === 'field') value = Object.assign({ field: 'content' }, value);
    }
    if (type !== 'data' && type !== 'field' && type !== 'capabilities' && type !== 'full') type = 'data';
    return {
      type: type,
      field: text(value.field),
      includeEtag: value.includeEtag === true,
      includeLinks: value.includeLinks === true,
      includeIncluded: value.includeIncluded === true,
      appSearchVersion: value.appSearchVersion === 1 ? 1 : 0,
    };
  }
  function compactRepresentation(value) {
    if (!isRecord(value)) return clone(value);
    var output = { data: clone(value.data) };
    if (value.etag !== undefined) output.etag = String(value.etag);
    return output;
  }
  function embeddedReceipt(value) {
    return isRecord(value) && (isRecord(value.actionReceipt) || isRecord(value.receipt)
      || hasOwn(value, 'performed') && (hasOwn(value, 'verification') || hasOwn(value, 'verificationStatus')));
  }
  function successReceipt(value) {
    if (!isRecord(value)) return clone(value);
    var output = clone(value);
    if (text(output.performed) !== 'unknown') delete output.idempotencyKey;
    return output;
  }
  function meaningfulSuccessReceipt(value, result, code) {
    var receipt = successReceipt(value);
    if (!isRecord(receipt)) return receipt;
    if (code === 202 || result === undefined || result === null) return receipt;
    var performed = text(receipt.performed).toLowerCase();
    if (performed === 'no' || performed === 'unknown') return receipt;
    var state = text(receipt.state).toLowerCase();
    var extra = Object.keys(receipt).filter(function (key) {
      return key !== 'performed' && key !== 'state';
    });
    if (extra.length || state && state !== 'succeeded' && state !== 'completed') return receipt;
    return null;
  }
  function boundedValue(value, maximum) {
    if (value === undefined || value === null) return value;
    try {
      if (JSON.stringify(value).length <= maximum) return clone(value);
    } catch (_) {}
    return { omitted: true, reason: 'model_projection_size_limit' };
  }
  function compactTargetState(value) {
    if (!isRecord(value)) return clone(value);
    var output = {};
    ['frameId', 'nodeName', 'tag', 'role', 'name', 'text'].forEach(function (key) {
      if (typeof value[key] === 'string' && value[key]) output[key] = value[key].slice(0, 800);
    });
    if (isRecord(value.attributes)) {
      var attributes = {};
      ['id', 'class', 'href', 'name', 'type', 'role', 'aria-label', 'title'].forEach(function (key) {
        if (typeof value.attributes[key] === 'string' && value.attributes[key]) attributes[key] = value.attributes[key].slice(0, 1000);
      });
      if (Object.keys(attributes).length) output.attributes = attributes;
    }
    ['bounds', 'locator'].forEach(function (key) {
      if (isRecord(value[key])) output[key] = clone(value[key]);
    });
    ['visible', 'inViewport', 'occluded', 'enabled', 'editable', 'checked', 'selected', 'expanded'].forEach(function (key) {
      if (value[key] !== undefined && value[key] !== null) output[key] = value[key];
    });
    if (value.value !== undefined && value.value !== null) output.value = typeof value.value === 'string' ? value.value.slice(0, 800) : clone(value.value);
    return output;
  }
  function compactVerification(value) {
    if (!isRecord(value)) return clone(value);
    var output = {};
    ['status', 'performed', 'conditionMet', 'reason'].forEach(function (key) { assignDefined(output, key, value[key]); });
    if (Array.isArray(value.signals)) output.signals = value.signals.slice(0, 24).map(String);
    if (Array.isArray(value.evidence)) {
      output.evidence = value.evidence.slice(0, 12).map(function (evidence) {
        if (!isRecord(evidence)) return boundedValue(evidence, 2000);
        if (evidence.kind === 'action_facts') {
          var commands = Array.isArray(evidence.commands) ? evidence.commands.map(String) : [];
          return { kind: 'action_facts', commandCount: commands.length, commands: Array.from(new Set(commands)).slice(0, 24) };
        }
        if (evidence.kind === 'target_state') {
          return { kind: 'target_state', before: compactTargetState(evidence.before), after: compactTargetState(evidence.after) };
        }
        return boundedValue(evidence, 4000);
      });
    }
    return output;
  }
  function compactActionFacts(value) {
    if (!isRecord(value)) return undefined;
    var output = {};
    ['actionId', 'tabId', 'kind', 'dispatched', 'transportInterrupted', 'actualCoordinates'].forEach(function (key) {
      assignDefined(output, key, value[key]);
    });
    if (value.target !== undefined) output.target = boundedValue(value.target, 4000);
    if (value.failure !== undefined) output.failure = boundedValue(value.failure, 4000);
    if (Array.isArray(value.commands)) {
      var methods = value.commands.map(function (command) { return text(command && command.method); }).filter(Boolean);
      output.commandCount = methods.length;
      output.commandMethods = Array.from(new Set(methods)).slice(0, 24);
    }
    if (Array.isArray(value.warnings) && value.warnings.length) {
      output.warnings = value.warnings.slice(0, 24).map(function (warning) { return boundedValue(warning, 2000); });
    }
    return output;
  }
  function compactInteractionData(value) {
    if (!isRecord(value)) return clone(value);
    var output = {};
    ['id', 'actionId', 'kind', 'status', 'performed', 'conditionMet', 'locator', 'targetTabId', 'targetDisposition',
      'targetUrl', 'targetActive', 'startedAt', 'completedAt', 'durationMs'].forEach(function (key) {
      assignDefined(output, key, value[key]);
    });
    ['newNavigationTarget', 'navigation'].forEach(function (key) {
      if (value[key] !== undefined) output[key] = boundedValue(value[key], 8000);
    });
    if (value.result !== undefined) output.result = boundedValue(value.result, 8000);
    if (value.verification !== undefined) output.verification = compactVerification(value.verification);
    var actionFacts = compactActionFacts(value.actionFacts);
    if (actionFacts && Object.keys(actionFacts).length) output.actionFacts = actionFacts;
    if (Array.isArray(value.warnings) && value.warnings.length) {
      output.warnings = value.warnings.slice(0, 24).map(function (warning) { return boundedValue(warning, 2000); });
    }
    ['visualEvidence', 'modelContent'].forEach(function (key) {
      if (value[key] !== undefined) output[key] = boundedValue(value[key], 12000);
    });
    return output;
  }
  function errorProjection(response) {
    var error = clone(response.error || { code: 'RESOURCE_REQUEST_FAILED', message: '资源请求失败' });
    if (error && error.current !== undefined && error.current !== null) {
      error.current = compactRepresentation(error.current);
    }
    var output = {
      ok: false,
      error: error,
    };
    if (response.receipt) output.receipt = clone(response.receipt);
    if (Array.isArray(response.warnings) && response.warnings.length) output.warnings = clone(response.warnings);
    return output;
  }

  function projectArpResponse(response, projection, resourceCall) {
    if (!isArpResponse(response)) {
      if (isRecord(response) && response.kind === 'recording-projection-ref' && hasOwn(response, 'modelSnapshot')) {
        return clone(response.modelSnapshot);
      }
      return clone(response);
    }
    var args = isRecord(resourceCall && resourceCall.arguments) ? resourceCall.arguments : {};
    var descriptor = normalizedProjection(projection, response);
    if (args.responseMode === 'full' || descriptor.type === 'full') return clone(response);
    if (response.error) return errorProjection(response);

    var code = Number(response.status && response.status.code) || 0;
    if (code === 304) return { notModified: true };
    var primary = isRecord(response.primary) ? response.primary : null;
    var data = primary ? primary.data : undefined;
    var result;
    if (descriptor.type === 'capabilities') result = clone(response.capabilities || {});
    else if (descriptor.type === 'field') result = isRecord(data) && descriptor.field ? clone(data[descriptor.field]) : undefined;
    else if (primary && /(?:Interaction|PageWait)$/.test(text(primary.type))) result = compactInteractionData(data);
    else result = clone(data);
    if (descriptor.type === 'field' && descriptor.field === 'content' && primary && primary.type === 'Knowledge'
        && isRecord(data) && data.sourceKind === 'mcp' && /^mcp-http:/.test(text(data.source && data.source.key))) {
      // Keep the connection binding separate from reusable tool documentation.
      result = { id: data.id, source: clone(data.source), content: result };
    }
    if (descriptor.appSearchVersion === 1 && descriptor.type === 'data' && primary && /^(?:AppCodeField|AppSourceFile)$/.test(text(primary.type))
        && isRecord(result) && result.mode === 'grep' && Array.isArray(result.matches)) {
      // The API keeps its compatibility fields; the model receives each line
      // once, with match positions and revision information unchanged.
      var compactMatches = [];
      var remainingChars = 12000;
      var projectionTruncated = false;
      for (var match of result.matches) {
        if (isRecord(match) && Array.isArray(match.lines)) {
          delete match.content;
          delete match.before;
          delete match.after;
        }
        var size = JSON.stringify(match).length;
        if (size > remainingChars && isRecord(match) && Array.isArray(match.lines) && match.lines.length > 1) {
          match.lines = match.lines.filter(function (line) { return line.line === match.line; });
          match.contextTruncated = true;
          projectionTruncated = true;
          size = JSON.stringify(match).length;
        }
        if (size > remainingChars) { projectionTruncated = true; break; }
        compactMatches.push(match);
        remainingChars -= size;
      }
      result.matches = compactMatches;
      if (projectionTruncated) {
        result.truncated = true;
        result.returnedMatches = compactMatches.length;
        result.hint = '搜索输出已限制大小；请缩小 q，或按匹配行号读取所需源码和上下文。';
      }
    }

    var metadata = {};
    if (code === 202) metadata.accepted = true;
    if (code === 204) metadata.noContent = true;
    if (descriptor.includeEtag && primary && primary.etag !== undefined) metadata.etag = String(primary.etag);
    if (descriptor.includeLinks && primary && Array.isArray(primary.links) && primary.links.length) metadata.links = clone(primary.links);
    if (descriptor.includeIncluded && Array.isArray(response.included) && response.included.length) {
      metadata.included = response.included.map(compactRepresentation);
    }
    if (response.receipt && (!embeddedReceipt(result) || code === 202)) {
      var receipt = meaningfulSuccessReceipt(response.receipt, result, code);
      if (receipt !== null && receipt !== undefined) metadata.receipt = receipt;
    }
    if (Array.isArray(response.warnings) && response.warnings.length) metadata.warnings = clone(response.warnings);
    var metadataKeys = Object.keys(metadata);
    if (!metadataKeys.length) return result === undefined ? null : result;
    if (result !== undefined && result !== null) metadata = Object.assign({ result: result }, metadata);
    return metadata;
  }

  function failureDetail(payload) {
    var detail = {};
    if (payload.details !== undefined && payload.details !== null
        && (!isRecord(payload.details) || Object.keys(payload.details).length)) {
      assignDefined(detail, 'details', payload.details);
    }
    if (payload.current !== undefined && payload.current !== null) detail.current = compactRepresentation(payload.current);
    assignDefined(detail, 'lastKnownStage', payload.lastKnownStage);
    if (Number(payload.reconciliationAttempts) > 0) {
      detail.reconciliationAttempts = Math.floor(Number(payload.reconciliationAttempts));
    }
    if (payload.recovered === true) detail.recovered = true;
    return Object.keys(detail).length ? detail : undefined;
  }
  function projectTerminalEvent(event, resourceCall) {
    event = event || {};
    var payload = isRecord(event.payload) ? event.payload : {};
    if (event.type === 'tool_execution_completed') {
      var completed = hasOwn(payload, 'result') ? payload.result : payload;
      return projectArpResponse(completed, payload.modelProjection, resourceCall);
    }
    if (event.type === 'tool_execution_unknown') {
      var unknown = {
        ok: false,
        error: {
          code: text(payload.errorCode) || 'SIDE_EFFECT_UNKNOWN',
          message: text(payload.error || payload.reason) || '无法核实工具是否产生了副作用',
        },
        performed: 'unknown',
      };
      assignDefined(unknown, 'receipt', payload.receipt);
      if (Array.isArray(payload.warnings) && payload.warnings.length) unknown.warnings = clone(payload.warnings);
      if (hasOwn(payload, 'result')) unknown.result = projectArpResponse(payload.result, payload.modelProjection, resourceCall);
      assignDefined(unknown, 'detail', failureDetail(payload));
      return unknown;
    }
    if (event.type === 'tool_call_deferred') {
      var deferred = {
        ok: false,
        error: {
          code: text(payload.errorCode) || 'TOOL_CALL_DEFERRED',
          message: text(payload.reason || payload.error) || '工具调用未执行',
        },
        performed: 'no',
      };
      assignDefined(deferred, 'detail', failureDetail(payload));
      return deferred;
    }
    var failed = {
      ok: false,
      error: {
        code: text(payload.errorCode) || 'TOOL_EXECUTION_FAILED',
        message: text(payload.error || payload.reason) || '工具执行失败',
        retryable: payload.retryable === true,
      },
      performed: text(payload.performed) || 'no',
    };
    assignDefined(failed, 'receipt', payload.receipt);
    if (Array.isArray(payload.warnings) && payload.warnings.length) failed.warnings = clone(payload.warnings);
    assignDefined(failed, 'detail', failureDetail(payload));
    return failed;
  }

  function normalizeImagePart(value) {
    if (!isRecord(value) || value.type !== 'image' || !IMAGE_URI.test(text(value.artifactUri))) return null;
    var output = { type: 'image', artifactUri: text(value.artifactUri) };
    ['mimeType', 'detail', 'alt', 'representation', 'sourceKind', 'acquisitionSource'].forEach(function (key) {
      if (typeof value[key] === 'string' && value[key].trim()) output[key] = value[key].trim();
    });
    ['width', 'height', 'byteLength'].forEach(function (key) {
      var number = Number(value[key]);
      if (Number.isFinite(number) && number >= 0) output[key] = Math.floor(number);
    });
    return output;
  }
  function modelImages(value) {
    var found = [];
    var seen = [];
    function visit(item, depth) {
      if (!item || typeof item !== 'object' || depth > 8 || seen.indexOf(item) !== -1) return;
      seen.push(item);
      if (Array.isArray(item.modelContent)) item.modelContent.forEach(function (part) {
        var normalized = normalizeImagePart(part);
        if (normalized) found.push(normalized);
      });
      if (Array.isArray(item)) item.forEach(function (child) { visit(child, depth + 1); });
      else Object.keys(item).forEach(function (key) {
        if (key !== 'modelContent') visit(item[key], depth + 1);
      });
    }
    visit(value, 0);
    var unique = Object.create(null);
    return found.filter(function (part) {
      if (unique[part.artifactUri]) return false;
      unique[part.artifactUri] = true;
      return true;
    }).slice(0, 4);
  }
  function toolResultContent(result) {
    var images = modelImages(result);
    if (!images.length) return clone(result);
    var serialized;
    try {
      serialized = JSON.stringify(result === undefined ? null : result, function (key, value) {
        return key === 'modelContent' ? undefined : value;
      });
    } catch (_) {
      serialized = JSON.stringify({ error: 'tool_result_serialization_failed' });
    }
    return [{ type: 'text', text: serialized }].concat(images);
  }
  function visibleText(value) {
    return value
      .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[REDACTED]')
      .replace(/\b(?:set-cookie|cookie|authorization)\s*:\s*[^\r\n]+/gi, '[REDACTED]')
      .replace(/\b(?:Bearer|Basic)\s+[\w+./=~-]+|\bsk-[a-zA-Z0-9_-]{16,}/gi, '[REDACTED]')
      .replace(/(["']?\b(?:api[-_]?key|authorization|cookie|password|passphrase|secret|(?:access[-_]?|refresh[-_]?)?token)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/gi, '$1[REDACTED]');
  }
  function visibleValue(value) {
    if (typeof value === 'string') return visibleText(value);
    if (Array.isArray(value)) return value.map(visibleValue);
    if (!isRecord(value)) return value;
    var kind = value.type || value.kind;
    if (value.sensitive === true || value.hidden === true || /^(?:internal|hidden|private|redacted)$/.test(value.visibility)
        || typeof kind === 'string' && /^(?:reasoning|thinking|thought|redacted_thinking|system|developer)$/i.test(kind)
        || typeof value.role === 'string' && /^(?:system|developer)$/i.test(value.role)) return '[REDACTED]';
    var output = Object.create(null);
    Object.keys(value).forEach(function (key) {
      var name = key.replace(/[-_]/g, '');
      if (/^(?:proto|prototype|constructor|trace|rawMeta|providerReplay|providerRequest|providerResponse|rawRequest|rawResponse|requestSnapshot|promptMessages|promptState|systemPrompt|system|reasoning.*|thinking.*|chainOfThought|encryptedContent|payloadRef|payloadStorage)$/i.test(name)) return;
      if (/^(?:credentials?|authorization|headers|headersText|cookies?|setCookie|password|passphrase|privateKey|secret(?:s|Key|AccessKey)?|clientSecret|apiKey|(?:access|refresh|session|bearer|auth)?token)$/i.test(name)) return;
      if (key === 'modelContent' && Array.isArray(value[key])) {
        output[key] = value[key].map(normalizeImagePart).filter(Boolean).map(visibleValue);
        return;
      }
      output[key] = visibleValue(value[key]);
    });
    return output;
  }
  function businessResult(event) {
    var payload = event.payload || {};
    var descriptor = payload.modelProjection || {};
    if (payload.result && payload.result.kind === 'recording-projection-ref') {
      payload = Object.assign({}, payload, { result: payload.result.modelSnapshot });
      event = Object.assign({}, event, { payload: payload });
    }
    if (descriptor.type === 'full') {
      var content = descriptor.contentProjection || normalizedProjection(null, payload.result);
      if (/^\/local\/connections\/[^/]+\/(?:environment|workspaces\/[^/]+\/disk)$/.test(payload.canonicalUri)) {
        content = { type: 'field', field: 'description' };
      }
      var response = payload.result;
      if (event.type === 'tool_execution_completed' && isArpResponse(response)) {
        var envelope = { protocol: response.protocol, status: response.status };
        if (response.primary) {
          var data = projectArpResponse({ protocol: response.protocol, status: response.status, primary: response.primary },
            Object.assign({}, content, { includeEtag: false, includeLinks: false, includeIncluded: false }));
          envelope.primary = Object.assign({}, response.primary, { data: data });
        }
        if (response.receipt) envelope.receipt = successReceipt(response.receipt);
        if (response.warnings) envelope.warnings = response.warnings;
        return visibleValue(envelope);
      }
      payload = Object.assign({}, payload, { modelProjection: Object.assign({}, content, { includeEtag: true }) });
      event = Object.assign({}, event, { payload: payload });
    }
    var value = projectTerminalEvent(event);
    if (payload.name === 'OPTIONS' && event.type === 'tool_execution_completed') return value;
    return visibleValue(value);
  }
  function detailUri(sequence, role) { return OFFLOADED_DETAILS_URI + '?sequence=' + sequence + '&role=' + role; }
  function detailTargetAllowed(uri) {
    return !!uri && uri !== OFFLOADED_DETAILS_URI && uri !== OFFLOADS_URI && uri !== '/config/backup'
      && !/^\/(?:conversations|image-artifacts)(?:\/|$)/.test(uri);
  }
  function largeResultGroup(event, call) {
    var payload = event.payload || {};
    var method = payload.name || call.name;
    var route = payload.routeTemplate || payload.canonicalUri || '';
    var result = payload.result || {};
    var primary = result.primary || {};
    var data = primary.data || {};
    if (payload.current || payload.details && payload.details.response) return 'error_snapshot';
    if (payload.modelProjection && payload.modelProjection.pluginResource || /^\/plugin-[^/]+\/capabilities\/[^/]+$/.test(route)) return 'plugin';
    if (method === 'OPTIONS') {
      return result.capabilities && (result.capabilities.layer !== 'resource' || /^\/(?:mcp-servers|apps|plugins|flows|skills)(?:\/|$)/.test(route)) ? 'contracts' : '';
    }
    if (method === 'GET') {
      if (/^\/(?:runs(?:\/[^/]+(?:\/(?:report|debug-snapshot))?)?|apps\/[^/]+\/runs\/[^/]+)$/.test(route)) return 'runs';
      if (/^\/browser\/(?:tabs|downloads|cdp-sessions\/[^/]+\/commands\/[^/]+)$/.test(route)
          || /^\/page\/(?:current|element|media)$/.test(route) && (data.hasMore || data.truncated)
          || /^\/page\/interactions\/[^/]+$/.test(route) && primary.type === 'JavaScriptExecution') return 'browser';
      if (/^\/recordings\/[^/]+$/.test(route)) {
        var query = new URLSearchParams(text(payload.requestTarget).split('?')[1]);
        if (/^(?:events|search)$/.test(query.get('view'))) return 'recording';
      }
      if (/^\/(?:config\/(?:\{section\}|backup)|conversations\/[^/]+\/(?:events|search|export))$/.test(route)) return 'snapshot';
      if (/^\/(?:node-types(?:\/[^/]+)?|utilities|plugins\/(?:contributions|authoring))$/.test(route)) return 'catalog';
      if (/^\/apps\/(?:capabilities|dependency|[^/]+\/(?:published|draft)(?:\/[^/]+|\/files\/[^/]+)?)$/.test(route) && !(data.field === 'files' && !data.fileName)
          || /^\/plugins\/[^/]+(?:\/files\/[^/]+)?$/.test(route)) return 'source';
      if (/^\/(?:mcp-calls(?:\/[^/]+)?|mcp-servers\/[^/]+\/tools(?:\/[^/]+)?|connections\/[^/]+\/(?:logs|clients(?:\/[^/]+\/tools)?))$/.test(route)) return 'remote';
      if (route === '/knowledge' && (data.mode === 'grep' || data.matches && data.matches.length > 1)
          || (route === '/knowledge' || route === '/skills') && data.items && data.items.length > 1
          || /^\/skills\/[^/]+\/(?:instructions|resources(?:\/[^/]+)?)$/.test(route)) return 'documents';
    }
    if (method === 'POST') {
      if (/^\/(?:flows|scripts)\/[^/]+\/runs$/.test(route) && hasOwn(data, 'input')) return 'runs';
      if (route === '/page/javascript-executions' || /^\/browser\/cdp-sessions\/[^/]+\/commands$/.test(route)) return 'browser';
      if (/^\/connections\/[^/]+\/clients\/[^/]+\/(?:arp|tools\/[^/]+\/calls)$/.test(route)) return 'remote';
      var body = call.arguments && call.arguments.body || {};
      if (/^\/local\/connections\/[^/]+\/workspaces\/[^/]+\/(?:read|grep|bash)$/.test(route)
          || /^\/local\/connections\/[^/]+\/desktop\/clipboard$/.test(route) && body.action === 'read'
          || /^\/local\/connections\/[^/]+\/desktop\/window$/.test(route) && body.action === 'list') return 'local';
      if (/^\/utilities\/[^/]+\/[^/]+$/.test(route) && (body.options && (body.options.multiple || body.options.count > 1)
          || /^\/utilities\/(?:json|code|serialize|diffs|regex|text|string-inspect|variable-conversion|random-string|lorem-ipsum|markdown|ascii|time)\//.test(route)
          || /\/(?:encode|decode|convert|escape|unescape|encrypt|decrypt)$/.test(route))) return 'utility';
    }
    if (/^(?:GET|POST|PUT|PATCH)$/.test(method)) {
      if (/^\/(?:flows|flow-groups|scripts|schedules|pages|url-triggers|assistants)(?:\/[^/]+)?$/.test(route) && primary.type !== 'FlowValidation'
          || /^\/flows\/[^/]+\/nodes(?:\/[^/]+)?$/.test(route)) return 'entity';
      if (/^\/(?:knowledge|skills)\/[^/]+$/.test(route) || method === 'POST' && /^\/(?:knowledge|skills)$/.test(route)) return 'documents';
      if (/^\/apps\/[^/]+\/data\/[^/]+$/.test(route)) return 'app_data';
    }
    return '';
  }
  function smallFacts(value, keys, limit) {
    var facts = {};
    if (!isRecord(value)) return facts;
    keys.forEach(function (key) {
      var item = value[key];
      if (typeof item !== 'boolean' && typeof item !== 'number' && typeof item !== 'string') return;
      var size = JSON.stringify(item).length;
      if (size > 512 || size > limit) return;
      facts[key] = item;
      limit -= size;
    });
    return facts;
  }
  function resultReceipt(event, value, size, selected, minimal) {
    var payload = event.payload || {};
    var response = isArpResponse(payload.result) ? payload.result : {};
    var primary = response.primary || {};
    var receipt = visibleValue(payload.receipt || response.receipt || {});
    var full = value && value.protocol === 'arp/1' && value.primary && payload.modelProjection && payload.modelProjection.type === 'full';
    var wrapped = isRecord(value) && hasOwn(value, 'result') && ['etag', 'accepted', 'warnings', 'receipt', 'links'].some(function (key) { return hasOwn(value, key); });
    var data = full ? value.primary.data : wrapped ? value.result : value;
    var output = {
      ok: event.type === 'tool_execution_completed',
      performed: payload.performed || receipt.performed || 'unknown',
      detail: { method: 'GET', uri: detailUri(event.sequence, 'tool'), chars: size, dataPath: full ? '/primary/data' : wrapped ? '/result' : '' },
      note: 'performed 仅表示副作用，accepted 仅表示受理。不可为取数重跑或重查原对象。',
    };
    if (!detailTargetAllowed(payload.canonicalUri) || payload.modelProjection && payload.modelProjection.detailUnavailable
        || payload.errorCode === 'FORBIDDEN' || payload.errorCode === 'CAPABILITY_UNAVAILABLE' || payload.hidden || payload.sensitive) {
      output.detail = { available: false, reason: 'restricted_resource' };
    } else output.detail.scope = '已卸载的对话详情，按当前权限只读原执行快照';
    if (payload.name === 'GET' || payload.name === 'OPTIONS') output.readOnly = true;
    if (response.status) output.statusCode = response.status.code;
    if (output.statusCode === 202) output.accepted = true;
    Object.assign(output, smallFacts(primary, ['etag', 'type'], 640));
    output.receipt = smallFacts(receipt, ['state', 'performed', 'operationUri', 'retryAfterMs', 'verificationStatus'], 1024);
    if (output.performed === 'unknown') Object.assign(output.receipt, smallFacts(receipt, ['idempotencyKey'], 300));
    if (value && value.error) output.error = smallFacts(value.error, selected || minimal ? ['code', 'retryable'] : ['code', 'retryable', 'message'], 600);
    if (value && value.detail && value.detail.current) Object.assign(output, smallFacts(value.detail.current, ['etag'], 512));
    if (selected || minimal) {
      if (minimal) output.facts = smallFacts(data, ['id', 'runId', 'status', 'state', 'revision', 'version', 'saved', 'exitCode'], 512);
      var selectedWarnings = value && value.warnings || data && data.warnings;
      if (Array.isArray(selectedWarnings) && selectedWarnings.length) output.warningCount = selectedWarnings.length;
      return output;
    }
    var warnings = value && value.warnings || data && data.warnings;
    if (Array.isArray(warnings) && warnings.length) {
      output.warningCount = warnings.length;
      if (JSON.stringify(warnings).length <= 768) output.warnings = warnings;
      else output.warningCodes = warnings.map(function (warning) { return warning && warning.code; })
        .filter(function (code) { return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code); }).slice(0, 8);
    }
    var keys = ['id', 'runId', 'flowId', 'nodeId', 'appId', 'actionId', 'sessionId', 'tabId', 'version', 'revision', 'status', 'state', 'ok', 'performed', 'saved', 'exitCode', 'total', 'hasMore', 'nextCursor', 'nextStart', 'nextLine', 'nextColumn'];
    output.facts = smallFacts(data, keys, 1600);
    if (isRecord(data)) {
      output.fields = Object.keys(data).filter(function (key) { return /^[\w.-]{1,64}$/.test(key); }).slice(0, 12);
      if (isRecord(data.execution)) output.execution = smallFacts(data.execution, ['outcome', 'exitCode', 'termination', 'signal'], 384);
      if (isRecord(data.verification)) output.verification = smallFacts(data.verification, ['status', 'performed', 'conditionMet'], 192);
    }
    var items = Array.isArray(data) ? data : data && data.items;
    if (Array.isArray(items)) {
      output.returned = items.length;
      output.items = [];
      var remaining = 2400;
      for (var index = 0; index < items.length && index < 30; index++) {
        var item = smallFacts(items[index], ['runId', 'id', 'status', 'name', 'label', 'startedAt'], 320);
        if (!Object.keys(item).length) break;
        remaining -= JSON.stringify(item).length + 1;
        if (remaining < 0) break;
        output.items.push(item);
      }
      if (!output.items.length) delete output.items;
    }
    return output;
  }
  function automaticReceipt(event, value, decision) {
    var output = resultReceipt(event, value, decision.legacyChars, false, decision.minimal);
    if (decision.auto) output.auto = smallFacts(decision.auto,
      ['reason', 'rule', 'version', 'inputLimit', 'remainingBefore', 'estimatedTokens', 'thresholdTokens', 'group', 'policy'], 1024);
    var images = modelImages(value);
    if (images.length) output.modelContent = images.map(function (image) {
      return Object.assign({ type: 'image', artifactUri: image.artifactUri }, smallFacts(image, ['detail', 'mimeType', 'width', 'height'], 100));
    });
    return toolResultContent(output);
  }
  function automaticOffload(event, source, content, capacity, remaining, estimate, canQuery) {
    var group = largeResultGroup(event, source.resourceCall);
    var ample = 5 * remaining >= 3 * capacity;
    if (ample && !group) return null;
    var tokens = estimate(content);
    var priority = !!group && 10 * tokens > remaining;
    if (!priority && (ample || 6 * capacity * tokens <= remaining * remaining)) return null;
    var decision = {
      sequence: event.sequence,
      auto: {
        reason: priority ? '大结果黑名单超出剩余空间的 10%' : '剩余空间不足 60%，结果超过动态阈值',
        rule: priority ? 'priority_10pct' : 'dynamic', version: 1,
        inputLimit: capacity, remainingBefore: remaining, estimatedTokens: tokens,
        thresholdTokens: priority ? remaining / 10 : remaining * remaining / (6 * capacity),
      },
    };
    if (group) decision.auto.group = group;
    if (canQuery) decision.auto.policy = OFFLOAD_POLICY;
    var value = source.content;
    if (Array.isArray(value) && value[0] && value[0].type === 'text' && imageParts(value).length) value = businessResult(event);
    var receipt = automaticReceipt(event, value, decision);
    if (estimate(receipt) >= tokens) {
      decision.minimal = true;
      receipt = automaticReceipt(event, value, decision);
      if (estimate(receipt) >= tokens) return null;
    }
    return { content: receipt, decision: decision };
  }
  function projectGovernanceCall(call) {
    if (!call || call.name !== 'POST' || !call.arguments || call.arguments.uri !== OFFLOADS_URI) return call;
    var input = call.arguments.body;
    if (!input || !hasOwn(input, 'summary')) return call;
    var result = clone(call);
    delete result.arguments.body.summary;
    return result;
  }
  function projectEventContent(event, resourceCall, offloaded) {
    if (!event || !hasOwn(TERMINAL_TYPES, event.type)) return null;
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) return toolResultContent(projectTerminalEvent(event, resourceCall));
    var payload = event.payload || {};
    var primary = payload.result && payload.result.primary;
    if (payload.canonicalUri === OFFLOADED_DETAILS_URI && primary && primary.type === 'OffloadedConversationDetailsPage'
        || payload.canonicalUri === OFFLOADS_URI && primary && primary.type === 'ConversationOffloadCandidates') return clone(primary.data);
    if (payload.canonicalUri === OFFLOADS_URI && primary && primary.type === 'ConversationOffloadReceipt') {
      var receipt = clone(primary.data);
      if (Array.isArray(receipt.records)) receipt.records.forEach(function (record) {
        var match = record && record.detail && /[?&]role=(user|assistant|tool|summary)$/.exec(record.detail.uri);
        if (match) record.detail.uri = detailUri(record.sequence, match[1]);
      });
      if (receipt.summary) {
        receipt.summarySequence = event.sequence;
        delete receipt.summary;
      }
      return receipt;
    }
    var value = businessResult(event);
    if (offloaded && offloaded.selected.has(event.sequence)) {
      return resultReceipt(event, value, JSON.stringify(value === undefined ? null : value).length, true);
    }
    var decision = offloaded && offloaded.decisions && offloaded.decisions.get(event.sequence);
    if (!decision) return toolResultContent(value);
    offloaded.automatic.add(event.sequence);
    return automaticReceipt(event, value, decision);
  }
  function contentText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(function (part) {
      return isRecord(part) && part.type === 'text' ? String(part.text || '') : '';
    }).filter(Boolean).join('\n');
    if (value === undefined || value === null) return '';
    try { return JSON.stringify(value, null, 2); }
    catch (_) { return String(value); }
  }
  function imageParts(value) {
    return (Array.isArray(value) ? value : []).filter(function (part) {
      return isRecord(part) && part.type === 'image' && IMAGE_URI.test(text(part.artifactUri));
    }).map(clone);
  }

  return Object.freeze({
    API_VERSION: API_VERSION,
    TERMINAL_TYPES: TERMINAL_TYPES,
    projectArpResponse: projectArpResponse,
    projectTerminalEvent: projectTerminalEvent,
    projectEventContent: projectEventContent,
    automaticOffload: automaticOffload,
    OFFLOAD_GUIDANCE: OFFLOAD_GUIDANCE,
    projectGovernanceCall: projectGovernanceCall,
    OFFLOADED_DETAILS_URI: OFFLOADED_DETAILS_URI,
    OFFLOADS_URI: OFFLOADS_URI,
    detailTargetAllowed: detailTargetAllowed,
    detailUri: detailUri,
    businessResult: businessResult,
    visibleText: visibleText,
    visibleValue: visibleValue,
    toolResultContent: toolResultContent,
    contentText: contentText,
    imageParts: imageParts,
  });
});
