// Streaming JSON/error semantics adapted from pi-mono packages/ai (MIT; see PI_UPSTREAM_NOTICE.md).
(function attachBrowserProviderUtilities(root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BrowserProviderUtilities = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var API_VERSION = 1;
  var MAX_ERROR_BODY_CHARS = 4000;
  var VALID_JSON_ESCAPES = Object.freeze({
    '"': true, '\\': true, '/': true, b: true, f: true, n: true, r: true, t: true, u: true,
  });
  var RETRYABLE_STATUS = Object.freeze({ 408: true, 409: true, 425: true, 429: true, 500: true, 502: true, 503: true, 504: true, 524: true });
  var NON_RETRYABLE_LIMIT = /insufficient_quota|quota exceeded|out of budget|billing|(?:daily|monthly) usage limit|freeusagelimit|gousagelimit/i;
  var RETRYABLE_ERROR = /overloaded|rate.?limit|too many requests|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|connection.?lost|fetch failed|upstream.?connect|reset before headers|socket hang up|timed? out|timeout|terminated|ended without|stream ended before|you can retry|try your request again|please retry/i;

  function text(value) {
    return String(value === undefined || value === null ? '' : value);
  }

  function safeJsonStringify(value) {
    try {
      var serialized = JSON.stringify(value);
      return serialized === undefined ? String(value) : serialized;
    } catch (_) {
      return String(value);
    }
  }

  function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function sanitizeSurrogates(value) {
    var source = text(value);
    var output = '';
    for (var index = 0; index < source.length; index += 1) {
      var code = source.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        var next = source.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          output += source.charAt(index) + source.charAt(index + 1);
          index += 1;
        }
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) continue;
      output += source.charAt(index);
    }
    return output;
  }

  function escapeControlCharacter(character) {
    if (character === '\b') return '\\b';
    if (character === '\f') return '\\f';
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    if (character === '\t') return '\\t';
    return '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
  }

  function repairJson(json) {
    json = text(json);
    var repaired = '';
    var inString = false;
    for (var index = 0; index < json.length; index += 1) {
      var character = json.charAt(index);
      if (!inString) {
        repaired += character;
        if (character === '"') inString = true;
        continue;
      }
      if (character === '"') {
        repaired += character;
        inString = false;
        continue;
      }
      if (character === '\\') {
        var next = json.charAt(index + 1);
        if (!next) {
          repaired += '\\\\';
          continue;
        }
        if (next === 'u') {
          var digits = json.slice(index + 2, index + 6);
          if (/^[0-9a-fA-F]{4}$/.test(digits)) {
            repaired += '\\u' + digits;
            index += 5;
            continue;
          }
        }
        if (VALID_JSON_ESCAPES[next]) {
          repaired += '\\' + next;
          index += 1;
          continue;
        }
        repaired += '\\\\';
        continue;
      }
      var code = character.charCodeAt(0);
      repaired += code >= 0 && code <= 0x1f ? escapeControlCharacter(character) : character;
    }
    return repaired;
  }

  function parseJsonWithRepair(json) {
    try { return JSON.parse(text(json)); }
    catch (originalError) {
      var repaired = repairJson(json);
      if (repaired !== text(json)) return JSON.parse(repaired);
      throw originalError;
    }
  }

  function completePartialJson(value) {
    var source = repairJson(value).trim();
    if (!source) return '{}';
    var stack = [];
    var inString = false;
    var escaped = false;
    for (var index = 0; index < source.length; index += 1) {
      var character = source.charAt(index);
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === '{') stack.push('}');
      else if (character === '[') stack.push(']');
      else if ((character === '}' || character === ']') && stack[stack.length - 1] === character) stack.pop();
    }
    if (escaped) source += '\\';
    if (inString) source += '"';
    source = source.replace(/,\s*$/, '').replace(/:\s*$/, ':null');
    while (stack.length) source += stack.pop();
    return source;
  }

  function parseStreamingJson(value) {
    if (!text(value).trim()) return {};
    try { return parseJsonWithRepair(value); }
    catch (_) {
      try { return parseJsonWithRepair(completePartialJson(value)); }
      catch (_) { return {}; }
    }
  }

  function parseFinalArguments(value) {
    // 模型输出的参数 JSON 可能损坏或修复后不是对象。这里兜底为空对象而不是抛错：
    // 抛错会击穿 Provider 层杀死整个 generation；空参数会被资源 schema 校验拒绝，
    // 错误作为工具结果反馈给模型，由它在下一轮修正。
    var parsed;
    try { parsed = parseJsonWithRepair(text(value || '{}')); }
    catch (_) { return {}; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  }

  function shortHash(value) {
    value = text(value);
    var h1 = 0xdeadbeef;
    var h2 = 0x41c6ce57;
    for (var index = 0; index < value.length; index += 1) {
      var code = value.charCodeAt(index);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
  }

  async function promptCacheKey(sessionId, cryptoApi) {
    sessionId = text(sessionId).trim();
    if (!sessionId) return '';
    cryptoApi = cryptoApi || globalThis.crypto;
    if (!cryptoApi && typeof require === 'function') cryptoApi = require('node:crypto').webcrypto;
    if (!cryptoApi || !cryptoApi.subtle) throw new Error('SHA-256 is required for provider cache routing');
    var digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(sessionId));
    var hash = Array.from(new Uint8Array(digest), function (value) { return value.toString(16).padStart(2, '0'); }).join('');
    return 'pfa_' + hash.slice(0, 60);
  }

  function truncate(value, limit) {
    var source = text(value);
    var max = Math.max(1, Number(limit) || MAX_ERROR_BODY_CHARS);
    if (source.length <= max) return source;
    return source.slice(0, max) + '... [truncated ' + (source.length - max) + ' chars]';
  }

  function omitInlineImageData(value) {
    return text(value).replace(/data:image\/[^,;\s]+(?:;[^,\s]*)?;base64,[A-Za-z0-9+/_=-]+/gi, '[image data omitted]');
  }

  function errorMessageFromBody(body) {
    if (!body || typeof body !== 'object') return '';
    if (body.error && typeof body.error === 'object' && body.error.message !== undefined) return text(body.error.message).trim();
    if (body.error !== undefined && body.error !== null) return typeof body.error === 'string' ? body.error.trim() : safeJsonStringify(body.error);
    if (body.message !== undefined && body.message !== null) return text(body.message).trim();
    return '';
  }

  function ProviderHttpError(status, statusText, bodyText, body) {
    this.name = 'ProviderHttpError';
    this.status = Number(status) || 0;
    this.statusText = text(statusText);
    this.body = body;
    this.bodyText = omitInlineImageData(truncate(bodyText || '', MAX_ERROR_BODY_CHARS));
    var detail = omitInlineImageData(errorMessageFromBody(body) || this.bodyText || this.statusText);
    this.message = 'Provider request failed (HTTP ' + this.status + ')' + (detail ? ': ' + detail : '');
    this.retryable = isRetryableStatus(this.status)
      && !NON_RETRYABLE_LIMIT.test(detail + '\n' + safeJsonStringify(body || {}));
    if (Error.captureStackTrace) Error.captureStackTrace(this, ProviderHttpError);
  }
  ProviderHttpError.prototype = Object.create(Error.prototype);
  ProviderHttpError.prototype.constructor = ProviderHttpError;

  function isRetryableStatus(status) {
    return !!RETRYABLE_STATUS[Number(status) || 0];
  }

  function isRetryableError(error) {
    if (!error) return false;
    if (error.name === 'AbortError') return false;
    var message = [text(error.code || error.type), text(error.message || error), text(error.bodyText),
      error.body ? safeJsonStringify(error.body) : ''].join('\n');
    if (NON_RETRYABLE_LIMIT.test(message)) return false;
    if (typeof error.retryable === 'boolean') return error.retryable;
    return RETRYABLE_ERROR.test(message);
  }

  function retryAfterMs(headers, now) {
    if (!headers || typeof headers.get !== 'function') return undefined;
    var milliseconds = Number(headers.get('retry-after-ms'));
    if (isFinite(milliseconds) && milliseconds >= 0) return milliseconds;
    var value = headers.get('retry-after');
    if (!value) return undefined;
    var seconds = Number(value);
    if (isFinite(seconds) && seconds >= 0) return seconds * 1000;
    var date = Date.parse(value);
    return isFinite(date) ? Math.max(0, date - (Number(now) || Date.now())) : undefined;
  }

  function retryDelayMs(attempt, headers, maxDelayMs) {
    var requested = retryAfterMs(headers);
    var exponential = Math.min(1000 * Math.pow(2, Math.max(0, Number(attempt) || 0)), 30000);
    var delay = requested === undefined ? exponential : requested;
    var cap = maxDelayMs === 0 ? 0 : Math.max(1, Number(maxDelayMs) || 60000);
    if (cap && delay > cap) {
      var error = new Error('Provider requested retry delay ' + delay + 'ms, above configured maximum ' + cap + 'ms');
      error.retryable = true;
      throw error;
    }
    return delay;
  }

  function normalizeError(error, signal) {
    if (signal && signal.aborted) {
      var reason = signal.reason;
      var aborted = reason instanceof Error ? reason : new Error(reason ? text(reason) : 'Provider request aborted');
      if (aborted.name !== 'TimeoutError') aborted.name = 'AbortError';
      return aborted;
    }
    if (error instanceof Error) return error;
    return new Error(safeJsonStringify(error));
  }

  function emptyUsage() {
    return {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheReadKnown: false,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
  }

  function tokenCount(value) {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }

  function openAIUsage(raw, protocol, previous) {
    raw = raw || {};
    previous = previous || emptyUsage();
    var chat = protocol === 'chat_completions';
    var inputDetails = (chat ? raw.prompt_tokens_details : raw.input_tokens_details) || {};
    var outputDetails = (chat ? raw.completion_tokens_details : raw.output_tokens_details) || {};
    var cached = tokenCount(inputDetails.cached_tokens) ?? tokenCount(raw.prompt_cache_hit_tokens);
    var read = cached ?? previous.cacheReadTokens;
    var write = tokenCount(inputDetails.cache_write_tokens) ?? previous.cacheWriteTokens;
    var misses = tokenCount(raw.prompt_cache_miss_tokens);
    var prompt = tokenCount(chat ? raw.prompt_tokens : raw.input_tokens)
      ?? (misses !== undefined ? misses + read + write : previous.inputTokens + previous.cacheReadTokens + previous.cacheWriteTokens);
    var output = tokenCount(chat ? raw.completion_tokens : raw.output_tokens) ?? previous.outputTokens;
    return {
      inputTokens: Math.max(0, prompt - read - write),
      outputTokens: output,
      totalTokens: tokenCount(raw.total_tokens) ?? prompt + output,
      cacheReadTokens: read,
      cacheReadKnown: cached !== undefined || previous.cacheReadKnown === true,
      cacheWriteTokens: write,
      reasoningTokens: tokenCount(outputDetails.reasoning_tokens) ?? previous.reasoningTokens,
    };
  }

  function observeSummary(input, protocol, response) {
    var diagnostic = input.summaryDiagnostics;
    if (!diagnostic || !response) return;
    diagnostic.received = true;
    if (response.id) diagnostic.responseId = response.id;
    if (response.model) diagnostic.responseModel = response.model;
    if (response.status) diagnostic.responseStatus = response.status;
    if (response.error) {
      diagnostic.providerError = true;
      diagnostic.providerCode = response.error.code || response.error.type;
      var detail = [response.error.param, diagnostic.providerCode, typeof response.error === 'string' ? response.error : response.error.message].join(' ');
      if (diagnostic.format === 'json_schema' && (!diagnostic.httpStatus || diagnostic.httpStatus < 400 || [400, 422].includes(diagnostic.httpStatus))
          && (response.error.param === 'text' || /text[. _-]?format|response_format|json_schema|structured outputs?|(?:parameter|field)[: ]+['"`]text['"`]/i.test(detail))
          && /unsupported|not (?:supported|allowed|permitted)|does not support|unknown[_ ](?:parameter|variant|field)|unrecognized|extra_forbidden|不支持|未知参数/i.test(detail)) {
        diagnostic.formatRejected = true;
      }
    }
    var details = response.incomplete_details;
    if (details) diagnostic.incompleteReason = details.reason || details.code;
    var raw = response.usage;
    if (!raw) return;
    var usage = diagnostic.usage || (diagnostic.usage = {});
    function put(key, value) {
      var count = tokenCount(value);
      if (count !== undefined) usage[key] = count;
    }
    put('totalTokens', raw.total_tokens);
    if (protocol === 'anthropic') {
      put('inputTokens', raw.input_tokens);
      put('outputTokens', raw.output_tokens);
      put('cacheReadTokens', raw.cache_read_input_tokens);
      put('cacheWriteTokens', raw.cache_creation_input_tokens);
      put('reasoningTokens', raw.output_tokens_details && raw.output_tokens_details.thinking_tokens);
      return;
    }
    var chat = protocol === 'chat_completions';
    var inputDetails = (chat ? raw.prompt_tokens_details : raw.input_tokens_details) || {};
    var outputDetails = (chat ? raw.completion_tokens_details : raw.output_tokens_details) || {};
    put('promptTokens', chat ? raw.prompt_tokens : raw.input_tokens);
    put('outputTokens', chat ? raw.completion_tokens : raw.output_tokens);
    put('reasoningTokens', outputDetails.reasoning_tokens);
    put('cacheReadTokens', tokenCount(inputDetails.cached_tokens) ?? raw.prompt_cache_hit_tokens);
    put('cacheWriteTokens', inputDetails.cache_write_tokens);
    if (tokenCount(raw.prompt_cache_miss_tokens) !== undefined) put('inputTokens', raw.prompt_cache_miss_tokens);
    else if (usage.promptTokens !== undefined && usage.cacheReadTokens !== undefined) {
      put('inputTokens', usage.promptTokens - usage.cacheReadTokens - (usage.cacheWriteTokens || 0));
    }
  }

  return Object.freeze({
    API_VERSION: API_VERSION,
    MAX_ERROR_BODY_CHARS: MAX_ERROR_BODY_CHARS,
    ProviderHttpError: ProviderHttpError,
    text: text,
    cloneJson: cloneJson,
    safeJsonStringify: safeJsonStringify,
    sanitizeSurrogates: sanitizeSurrogates,
    repairJson: repairJson,
    parseJsonWithRepair: parseJsonWithRepair,
    parseStreamingJson: parseStreamingJson,
    parseFinalArguments: parseFinalArguments,
    shortHash: shortHash,
    promptCacheKey: promptCacheKey,
    truncate: truncate,
    errorMessageFromBody: errorMessageFromBody,
    isRetryableStatus: isRetryableStatus,
    isRetryableError: isRetryableError,
    retryAfterMs: retryAfterMs,
    retryDelayMs: retryDelayMs,
    normalizeError: normalizeError,
    emptyUsage: emptyUsage,
    tokenCount: tokenCount,
    openAIUsage: openAIUsage,
    observeSummary: observeSummary,
  });
});
