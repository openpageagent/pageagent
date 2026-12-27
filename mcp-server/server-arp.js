'use strict';

const fs = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');
const arp = require('../resources/protocol');
const adapters = require('../resources/resource-module-adapter');
const contract = require('../shared/mcp-contract');
const { OPERATIONS, ENVIRONMENT_INPUT_SCHEMA, isRead } = require('../resources/modules/local-resource');
const { execute, localPath, checkedPath } = require('./local-operations');
const { checkSignal } = require('./execution-control');
const { LIMITS } = contract;
const { createBotResource } = require('./bot-resource');
const { createPostgresResource } = require('./postgres-resource');
const { createDevToolsResource } = require('./devtools-resource');
const EMPTY = { type: 'object', properties: {}, additionalProperties: false };

function createServerArp(server) {
  const registry = arp.createResourceRegistry();
  function result(uri, type, data, receipt) {
    return { statusCode: 200, primary: { uri, type, data }, ...(receipt ? { receipt } : {}) };
  }
  function route(template, method, inputSchema, permission, summary, safety = 'read', preconditions = []) {
    return new arp.RouteContract({ template, resourceType: 'ServerResource', relation: template.split('/').pop(), summary,
      methods: { [method]: { inputSchema, outputSchema: {}, safety, idempotency: method === 'GET' ? 'inherent' : 'keyed',
        execution: 'sync', permissions: [permission], preconditions,
        ...(method === 'PATCH' ? { patchMediaTypes: ['application/merge-patch+json'] } : {}) } } });
  }
  function supported(name) {
    const definition = OPERATIONS[name];
    return (!definition.desktop || server.capabilities.desktop.supported && (name === 'desktop' || server.capabilities.desktop.actions[name]))
      && (name !== 'bash' || !!server.shell);
  }
  function describeLocal() {
    return { serverId: server.serverId, serverName: server.serverName, workingDirectory: server.startupDirectory,
      fileAccess: 'client-directory-grants', clientId: 'http:operator',
      ...server.directoryGrants.forClient('http:operator'),
      authorization: 'http-bearer', capabilities: { ...server.capabilities, audit: { ...server.capabilities.audit, available: server.audit.available } },
      links: [
        { rel: 'environment', href: '/local/environment', method: 'GET' },
        { rel: 'disk', href: '/local/disk', method: 'GET' },
        { rel: 'desktop', href: '/local/desktop', method: 'GET' },
        ...Object.keys(OPERATIONS).filter(name => name !== 'desktop' && supported(name))
          .map(name => ({ rel: name, href: '/local/' + name, method: 'POST' })),
      ] };
  }
  async function runLocal(name, input, context, targetBinding) {
    if (context.sourceIdentity) throw arp.arpError('FORBIDDEN', 'WebSocket 本地操作请使用已授权的 local.call', { performed: 'no' });
    const environmental = name === 'environment' || name === 'disk';
    const identity = { clientId: 'http:operator', transportSessionId: context.sessionId };
    const requestId = randomUUID();
    const directoryScoped = name === 'disk' || contract.own(contract.DIRECTORY_OPERATIONS, name);
    const workspace = directoryScoped ? server.directoryGrants.authorize(identity.clientId, input.workspaceId, name) : null;
    const directory = workspace ? workspace.resolvedPath : server.startupDirectory;
    const directoryRevision = server.directoryGrants.revision;
    if (targetBinding && targetBinding.directoryRevision !== directoryRevision) {
      throw arp.arpError('AUTHORIZATION_CHANGED', '目录授权已变化，请重新发现目录', { performed: 'no' });
    }
    function authorizeDirectory() {
      if (!workspace) return;
      const current = server.directoryGrants.authorize(identity.clientId, input.workspaceId, name);
      if (current.path !== workspace.path || current.resolvedPath !== directory) {
        throw arp.arpError('DEPENDENCY_CHANGED', '授权目录已变化，请重新发现目录', { performed: 'no' });
      }
    }
    const auditContext = { transportSessionId: context.sessionId, requestId, parentRequest: context.parentRequest || null,
      principal: { transport: 'http', id: 'http:operator', clientId: null, pairingId: null },
      caller: { kind: 'external', actorId: 'http:operator', conversationId: context.conversationId, runId: null },
      callerAssurance: 'server_verified', executor: { ...server.environment.base.executor, pid: null },
      operation: name, decision: 'allow', ruleIds: ['session.authenticated', 'http.operator', 'platform.supported', ...(workspace ? ['workspace.' + (contract.DIRECTORY_OPERATIONS[name] || 'authorized')] : [])],
      policyRevision: 1, grantRevision: directoryRevision, workspaceId: workspace?.id || null,
      configuredPath: workspace?.path || null, resolvedPath: workspace ? directory : null, parameters: server.audit.parameters(name, input, server.shell) };
    const timeoutMs = environmental ? LIMITS.sampleTimeoutMs : name === 'bash' ? input.timeoutMs || LIMITS.bashDefaultTimeoutMs
      : OPERATIONS[name].desktop ? LIMITS.desktopTimeoutMs : LIMITS.fileTimeoutMs;
    const pending = server.execution.run({ identity, requestId, operation: name, workspaceId: auditContext.workspaceId,
      timeoutMs, readOnly: isRead(name, input), context: auditContext,
      validate: async signal => {
        checkSignal(signal); checkSignal(context.abortSignal);
        if (!environmental && !supported(name)) throw arp.arpError('UNSUPPORTED_CAPABILITY', '服务端不支持此操作', { performed: 'no' });
        if (OPERATIONS[name] && OPERATIONS[name].desktop && input.action && !server.capabilities.desktop.actions[name].includes(input.action)) {
          throw arp.arpError('UNSUPPORTED_CAPABILITY', '服务端不支持此桌面动作', { performed: 'no' });
        }
        authorizeDirectory();
        if (workspace && (await fs.realpath(workspace.path) !== directory || !(await fs.stat(directory)).isDirectory())) {
          throw arp.arpError('DEPENDENCY_CHANGED', '授权目录的实际路径已变化，请检查服务端目录配置', { performed: 'no' });
        }
        const inputPath = input.path || input.templatePath;
        if (inputPath) {
          const target = localPath(inputPath, directory);
          const checked = await checkedPath(directory, name === 'delete' ? path.dirname(target) : target, name === 'write');
          auditContext.targetPath = name === 'delete' ? path.join(checked, path.basename(target)) : checked;
        }
      },
      execute: async signal => {
        authorizeDirectory(); checkSignal(signal);
        const data = name === 'environment' ? await server.environment.server(input.refresh)
          : name === 'disk' ? await server.environment.disk(workspace, directoryRevision, input.refresh) : await execute(name, input, signal, directory, server.shell);
        authorizeDirectory(); return data;
      },
    });
    const abort = () => server.execution.cancel(identity, requestId, 'http_cancelled');
    if (context.abortSignal) {
      context.abortSignal.addEventListener('abort', abort, { once: true });
      if (context.abortSignal.aborted) abort();
    }
    let value;
    try { value = await pending; }
    catch (error) { throw arp.arpError(error.code || 'UPSTREAM_FAILED', error.message,
      { performed: error.performed || 'no', details: { reason: error.reason } }); }
    finally { if (context.abortSignal) context.abortSignal.removeEventListener('abort', abort); }
    if (!value.ok) throw arp.arpError(value.error.code, value.error.message, { performed: value.receipt.performed,
      details: { reason: value.error.reason, result: value.result, execution: value.execution, audit: value.audit } });
    return { ...value.result, execution: value.execution, receipt: value.receipt, audit: value.audit,
      target: { serverId: server.serverId, workspaceId: workspace?.id || null, resolvedPath: workspace ? directory : null } };
  }
  function withWorkspace(schema) {
    return { ...schema, properties: { ...schema.properties,
      workspaceId: { type: 'string', minLength: 1, maxLength: 200, description: 'GET /local 返回的已授权目录 ID；权限由服务端 /config 管理' } },
      required: [...(schema.required || []), 'workspaceId'] };
  }
  const local = { routeContracts: [], handlers: { GET: {}, POST: {} } };
  function localGet(uri, schema, summary, handler) {
    local.routeContracts.push(route(uri, 'GET', schema, 'local.execute', summary));
    local.handlers.GET[uri] = handler;
  }
  localGet('/local', EMPTY, '服务端本地能力与当前 HTTP 操作者的目录授权；内置目录按清单授权，界面新增目录由 /config 管理', request => result(request.uri, 'ServerLocal', describeLocal()));
  localGet('/local/desktop', EMPTY, '服务端桌面能力', request => result(request.uri, 'ServerDesktop', server.capabilities.desktop));
  for (const name of ['environment', 'disk']) localGet('/local/' + name, name === 'disk' ? withWorkspace(ENVIRONMENT_INPUT_SCHEMA) : ENVIRONMENT_INPUT_SCHEMA, '服务端' + name,
    async (request, context) => result(request.uri, 'LocalEnvironment', await runLocal(name, request.query, context)));
  for (const [name, definition] of Object.entries(OPERATIONS)) {
    if (name === 'desktop') continue;
    const uri = '/local/' + name;
    const inputSchema = contract.own(contract.DIRECTORY_OPERATIONS, name) ? withWorkspace(definition.inputSchema) : definition.inputSchema;
    local.routeContracts.push(route(uri, 'POST', inputSchema, 'local.execute', definition.summary, isRead(name, {}) ? 'read' : 'execute'));
    local.handlers.POST[uri] = async (request, context) => {
      const data = await runLocal(name, request.body, context, request.targetBinding);
      return result(request.uri, 'LocalOperationResult', data, data.receipt);
    };
  }
  const localAdapter = adapters.create({ root: 'local', resource: local });
  localAdapter.prepareRequest = (_context, request) => {
    const name = request.uri.split('/').pop();
    if (request.method !== 'POST' || !contract.own(contract.DIRECTORY_OPERATIONS, name)) return;
    const workspace = server.directoryGrants.authorize('http:operator', request.body.workspaceId, name);
    request.targetBinding = { workspaceId: workspace.id, resolvedPath: workspace.resolvedPath, directoryRevision: server.directoryGrants.revision };
  };
  registry.register(localAdapter);
  const clients = { routeContracts: [
    route('/clients', 'GET', EMPTY, 'clients.read', 'WebSocket 扩展与有权访问的 HTTP MCP 客户端；type 区分接入类型，isSelf 标识来源客户端'),
    route('/clients/{clientId}/arp', 'POST', { type: 'object', properties: {
      method: { enum: arp.METHODS }, request: { type: 'object', description: '目标客户端的 ARP 工具参数，包含 uri 以及该方法需要的 body、patch 等字段' },
    }, required: ['method', 'request'], additionalProperties: false }, 'clients.call', '通过服务端调用 WebSocket 扩展客户端的 ARP 能力；拒绝调用自己，HTTP MCP 客户端请使用 /tools 路径', 'execute'),
    route('/clients/{clientId}/tools', 'GET', contract.HTTP_MCP_TOOL_LIST_QUERY, 'clients.read', '查询 HTTP MCP 客户端的工具目录，支持 q 关键词过滤；name 和 inputSchema 用于同一客户端的 /tools/{toolName}/calls'),
    route('/clients/{clientId}/tools/{toolName}/calls', 'POST', { type: 'object', properties: { arguments: { type: 'object' } },
      required: ['arguments'], additionalProperties: false }, 'clients.call', '调用指定 HTTP MCP 客户端的工具；工具名称取自目录，参数由远端验证，结果未知时不自动重试', 'execute'),
  ], handlers: { GET: {}, POST: {} } };
  clients.handlers.GET['/clients'] = (request, context) => {
    const items = server.listClients(context).map(item => {
      const isSelf = !!context.sourceIdentity && item.clientId === context.sourceIdentity.clientId;
      return { ...item, isSelf, links: isSelf ? [] : item.type === 'mcp'
        ? [{ rel: 'tools', href: '/clients/' + encodeURIComponent(item.clientId) + '/tools', method: 'GET' }]
        : [{ rel: 'arp', href: '/clients/' + encodeURIComponent(item.clientId) + '/arp', method: 'POST' }] };
    });
    return result(request.uri, 'ClientCollection', { serverId: server.serverId, serverName: server.serverName, items, total: items.length });
  };
  clients.handlers.POST['/clients/{clientId}/arp'] = async (request, context) => {
    let envelope;
    try { envelope = await server.forwardArp(request.params.clientId, request.body.method, request.body.request, 180000, context); }
    catch (error) { throw arp.arpError(error.code || 'UPSTREAM_FAILED', error.message,
      { performed: error.performed || 'no', details: { ...(error.details || {}), reason: error.reason } }); }
    return clientResult(request.uri, envelope);
  };
  clients.handlers.GET['/clients/{clientId}/tools'] = (request, context) => result(request.uri, 'McpClientTools', server.httpMcpClients.tools(request.params.clientId, context, request.query));
  clients.handlers.POST['/clients/{clientId}/tools/{toolName}/calls'] = async (request, context) => {
    const value = await server.httpMcpClients.call(request.params.toolName, request.body.arguments, { ...context, target: request.params.clientId });
    if (value.isError) throw arp.arpError('UPSTREAM_FAILED', '远端 MCP 工具返回执行错误', {
      performed: 'yes', retryable: false, details: { result: value },
    });
    return result(request.uri, 'McpToolResult', value, { performed: 'yes' });
  };
  registry.register(adapters.create({ root: 'clients', resource: clients }));
  const archive = server.archive;
  const archiveResource = { routeContracts: [], handlers: { GET: {}, POST: {}, PATCH: {} } };
  function archiveRoute(uri, method, schema, summary, handler) {
    const next = route(uri, method, schema, 'archive.manage', summary, method === 'GET' ? 'read' : 'write', method === 'PATCH' ? ['if-match'] : []);
    const index = archiveResource.routeContracts.findIndex(item => item.template === uri);
    if (index === -1) archiveResource.routeContracts.push(next);
    else {
      const previous = archiveResource.routeContracts[index];
      archiveResource.routeContracts[index] = new arp.RouteContract({ ...previous, methods: { ...previous.methods, ...next.methods } });
    }
    archiveResource.handlers[method][uri] = handler;
  }
  archiveRoute('/archive', 'GET', EMPTY, '备份桶、实例和最近同步/备份操作',
    async (request, context) => result(request.uri, 'Archive', await archive.list(context)));
  archiveRoute('/archive/buckets', 'POST', { type: 'object', additionalProperties: false, required: ['id'],
    properties: { id: { type: 'string' }, name: { type: 'string' } } }, '创建备份桶',
    async (request, context) => result(request.uri, 'Bucket', await archive.createBucket(request.body, context)));
  archiveRoute('/archive/buckets/{bucketId}', 'GET', EMPTY, '读取备份桶及修改前提 ETag', async (request, context) => {
    const bucket = archive.publicBucket(await archive.visibleBucket(request.params.bucketId, context));
    const response = result(request.uri, 'Bucket', bucket);
    response.primary.etag = '"bucket-' + bucket.revision + '"';
    return response;
  });
  archiveRoute('/archive/buckets/{bucketId}/versions', 'GET', EMPTY, '列出不可变配置版本',
    async (request, context) => result(request.uri, 'ArchiveVersions', await archive.versions(request.params.bucketId, context)));
  archiveRoute('/archive/buckets/{bucketId}/versions/{versionId}', 'GET', EMPTY, '读取备份版本；不含模型密钥与对话数据', async (request, context) => {
    await archive.visibleBucket(request.params.bucketId, context);
    return result(request.uri, 'ArchiveVersion', await archive.version(request.params.bucketId, request.params.versionId));
  });
  archiveRoute('/archive/buckets/{bucketId}/versions/{versionId}', 'PATCH', { type: 'object', additionalProperties: false,
    required: ['syncable'], properties: { syncable: { type: 'boolean' } } }, '标记或取消可同步版本',
    async (request, context) => result(request.uri, 'ArchiveVersion', await archive.updateVersion(
      request.params.bucketId, request.params.versionId, request.patch, request.preconditions && request.preconditions.ifMatch, context)));
  archiveRoute('/archive/operations', 'POST', { type: 'object', additionalProperties: false, required: ['kind'],
    properties: { kind: { enum: ['backup', 'apply'] }, clientId: { type: 'string' }, operationId: { type: 'string' }, versionId: { type: 'string' } } }, '备份配置或执行已授权的同步；通过操作 ID 查询结果',
    async (request, context) => result(request.uri, 'ArchiveOperation', await archive.createOperation(request.body, context)));
  archiveRoute('/archive/operations/{operationId}', 'GET', EMPTY, '查询配置操作结果',
    async (request, context) => result(request.uri, 'ArchiveOperation', await archive.getOperation(request.params.operationId, context)));
  archiveRoute('/archive/operations/{operationId}/retries', 'POST', EMPTY, '恢复中断或失败的配置操作',
    async (request, context) => result(request.uri, 'ArchiveOperation', await archive.retryOperation(request.params.operationId, context)));
  registry.register(adapters.create({ root: 'archive', resource: archiveResource }));
  registry.register(createBotResource(server.bots));
  registry.register(createPostgresResource(server.postgres));
  registry.register(createDevToolsResource(server.devtools));
  const router = arp.createRouter({ registry, requestId: randomUUID, idempotency: { retentionMs: LIMITS.settledTtlMs },
    authorize: ({ descriptor, request, context, route }) => {
      if (route.template.startsWith('/local/') && request.method !== 'OPTIONS') {
        const name = route.template.split('/').pop();
        if (name === 'disk' || contract.own(contract.DIRECTORY_OPERATIONS, name)) {
          if (context.sourceIdentity) throw arp.arpError('FORBIDDEN', 'WebSocket 本地操作请使用已授权的 local.call');
          server.directoryGrants.authorize('http:operator', (request.body || request.query).workspaceId, name);
        }
      }
      if (route.template === '/clients/{clientId}/arp' && context.target && context.target !== route.match(request.uri).clientId) {
        throw arp.arpError('INVALID_REQUEST', '目标客户端与 HTTP 会话绑定不一致');
      }
      if (route.template.startsWith('/clients/{clientId}/tools')) {
        const params = route.match(request.uri);
        if (context.target && context.target !== params.clientId) throw arp.arpError('INVALID_REQUEST', '目标客户端与 HTTP 会话绑定不一致');
        server.httpMcpClients.authorize(params.clientId, context);
      }
      // Check current database grants before the router can replay a cached result.
      if (route.template.startsWith('/postgres/')) server.postgres.authorize(context, route.template === '/postgres/execute', request.body);
      if (route.template.startsWith('/devtools/')) {
        const [, , kind, operation] = route.template.split('/');
        server.devtools.authorize(context, kind, operation, request.body);
      }
      return descriptor.requiredPermissions.every(permission => context.permissionScope.includes(permission));
    } });
  return { owns(method, request) {
    const uri = arp.canonicalizeUri(arp.parseRequestTarget(request.uri, method).path, { allowRoot: true });
    return uri === '/' || /^\/(local|clients|archive|bots|postgres|devtools)(\/|$)/.test(uri);
  }, dispatch(method, request, options) {
    const context = { ...options, ...options.context, abortSignal: options.signal,
      actorId: options.sourceIdentity ? 'websocket:' + options.sourceIdentity.clientId : 'http:operator',
      permissionScope: options.sourceIdentity ? ['clients.read', 'clients.call', 'archive.manage', 'bots.read', 'bots.manage', 'bots.send', 'postgres.read', 'postgres.write', 'devtools.read', 'devtools.write']
        : ['local.execute', 'clients.read', 'clients.call', 'archive.manage', 'bots.read', 'bots.manage', 'bots.send', 'postgres.read', 'postgres.write', 'devtools.read', 'devtools.write'] };
    return router.dispatch(method, request, context);
  } };
}
function clientResult(uri, envelope) {
  if (envelope.status.code >= 400) throw arp.arpError(envelope.error && envelope.error.code || 'UPSTREAM_FAILED',
    envelope.error && envelope.error.message || '客户端请求失败', { status: envelope.status.code,
      performed: envelope.receipt && envelope.receipt.performed || 'unknown', retryable: envelope.error && envelope.error.retryable,
      details: { ...(envelope.error && envelope.error.details || {}), response: envelope } });
  return { statusCode: envelope.status.code, primary: envelope.primary
      || (envelope.capabilities ? { uri, type: 'ClientCapabilities', data: envelope.capabilities } : undefined),
    included: envelope.included, warnings: envelope.warnings, receipt: envelope.receipt || { performed: 'no' }, schemaValue: {} };
}
module.exports = { createServerArp };
