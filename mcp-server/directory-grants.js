'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const c = require('../shared/mcp-contract');
const arp = require('../resources/protocol');
const { atomicJson } = require('./state-lock');
const builtin = require('./builtin-directories.json');

function httpGrant(enabled = true) {
  return { clientId: 'http:operator', permissions: { read: enabled, write: enabled, execute: enabled } };
}

class DirectoryGrants {
  constructor(server) {
    this.server = server;
    this.file = path.join(server.auth.directory, 'directory-grants.json');
    this.revision = 1; this.items = []; this.fixedGrants = new Map(); this.saving = false;
  }
  validate(items) {
    if (!Array.isArray(items) || !items.length || items.length > c.LIMITS.workspaces) throw new Error('目录数量无效');
    const ids = new Set(), roots = new Set();
    for (const item of items) {
      c.fields(item, ['id', 'kind', 'alias', 'path', 'resolvedPath', 'grants', 'builtIn'], ['id', 'kind', 'alias', 'path', 'resolvedPath', 'grants']);
      c.id(item.id); c.alias(item.alias); c.workspacePath(item.path); c.workspacePath(item.resolvedPath);
      if (ids.has(item.id) || item.kind !== (item.id === 'startup' ? 'startup' : 'custom')) throw new Error('目录标识无效');
      if (item.builtIn !== undefined && (typeof item.builtIn !== 'boolean' || item.id === 'startup')) throw new Error('内置目录标识无效');
      ids.add(item.id);
      const root = process.platform === 'win32' ? item.resolvedPath.toLowerCase() : item.resolvedPath;
      if (roots.has(root)) throw new Error('目录实际路径重复');
      roots.add(root);
      if (item.id === 'startup' && item.alias !== '工作目录' || item.id !== 'startup' && item.alias === '工作目录') throw new Error('工作目录别名保留');
      if (!Array.isArray(item.grants) || item.grants.length > 100) throw new Error('目录客户端授权无效');
      const clients = new Set();
      for (const grant of item.grants) {
        c.fields(grant, ['clientId', 'permissions'], ['clientId', 'permissions']);
        c.id(grant.clientId); c.permissions(grant.permissions);
        if (clients.has(grant.clientId)) throw new Error('目录客户端授权重复');
        clients.add(grant.clientId);
      }
    }
    if (!ids.has('startup')) throw new Error('缺少工作目录');
    c.uniqueAliases(items);
  }
  async init() {
    let saved;
    try {
      saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (saved !== undefined) {
      c.fields(saved, ['version', 'revision', 'items'], ['version', 'revision', 'items']);
      if (![1, 2].includes(saved.version) || !Number.isSafeInteger(saved.revision) || saved.revision < 1) throw new Error('目录授权文件无效');
      this.validate(saved.items); this.revision = saved.revision;
    }
    const previous = saved?.items || [];
    this.items = previous.filter(item => item.id !== 'startup' && !item.builtIn).map(item => ({ ...item, grants: [...item.grants] }));
    this.items.unshift({ id: 'startup', kind: 'startup', alias: '工作目录', path: this.server.startupDirectory,
      resolvedPath: this.server.startupDirectory, grants: [httpGrant()] });
    this.fixedGrants.set('startup', [httpGrant()]);
    const source = this.server.options.directoriesFile || process.env.PAGE_AGENT_DIRECTORIES_FILE;
    const defaults = source ? JSON.parse(await fs.readFile(source, 'utf8')) : builtin;
    c.fields(defaults, ['version', 'directories'], ['version', 'directories']);
    if (defaults.version !== 1 || !Array.isArray(defaults.directories) || defaults.directories.length >= c.LIMITS.workspaces) throw new Error('内置目录清单无效');
    for (const entry of defaults.directories) {
      c.fields(entry, ['id', 'alias', 'path', 'grants'], ['id', 'alias', 'path']);
      c.id(entry.id); const alias = c.alias(entry.alias);
      c.workspacePath(entry.path, process.platform === 'win32' ? 'win32' : 'posix');
      if (entry.id === 'startup' || this.items.some(item => item.id === entry.id)) throw new Error('内置目录 ID 与已有目录重复');
      const resolvedPath = await fs.realpath(entry.path);
      if (!(await fs.stat(resolvedPath)).isDirectory()) throw new Error('内置路径不是目录：' + entry.path);
      const grants = entry.grants === undefined ? [httpGrant()] : entry.grants;
      this.items.push({ id: entry.id, kind: 'custom', builtIn: true, alias, path: entry.path, resolvedPath, grants });
      this.fixedGrants.set(entry.id, grants);
    }
    this.validate(this.items);
    // Version 2 stores only page-managed grants for fixed directories; manifest grants remain authoritative.
    if (saved?.version === 2) for (const item of this.items) {
      if (!this.fixedGrants.has(item.id)) continue;
      const old = previous.find(entry => entry.id === item.id && entry.path === item.path && entry.resolvedPath === item.resolvedPath);
      const fixed = this.fixedClientIds(item.id);
      if (old) item.grants = [...item.grants, ...old.grants.filter(grant => !fixed.includes(grant.clientId))];
    }
    for (const item of this.items) if (!item.builtIn && !item.grants.some(grant => grant.clientId === 'http:operator')) item.grants.push(httpGrant());
    this.validate(this.items);
    const items = this.persistedItems(this.items);
    if (saved?.version === 2 && JSON.stringify(previous) === JSON.stringify(items)) return;
    if (saved) this.revision++;
    await atomicJson(this.file, { version: 2, revision: this.revision, items });
  }
  fixedClientIds(id) { return this.fixedGrants.has(id) ? [...new Set(['http:operator', ...this.fixedGrants.get(id).map(grant => grant.clientId)])] : []; }
  persistedItems(items) {
    return items.map(item => ({ ...item, grants: item.grants.filter(grant => !this.fixedClientIds(item.id).includes(grant.clientId)) }));
  }
  settings() { return { revision: this.revision, items: this.items.map(item => ({ ...item, fixedClientIds: this.fixedClientIds(item.id) })) }; }
  forClient(clientId) {
    return { revision: this.revision, workspaces: this.items.flatMap(item => {
      const grant = item.grants.find(entry => entry.clientId === clientId);
      return item.id === 'startup' || grant ? [{ id: item.id, kind: item.kind, alias: item.alias,
        path: item.path, resolvedPath: item.resolvedPath, permissions: grant ? { ...grant.permissions } : c.closedPermissions() }] : [];
    }) };
  }
  authorize(clientId, workspaceId, operation) {
    if (!workspaceId) throw arp.arpError('INVALID_REQUEST', '请先 GET /local，再指定已授权的 workspaceId', { performed: 'no' });
    const workspace = this.forClient(clientId).workspaces.find(item => item.id === workspaceId);
    const permission = c.DIRECTORY_OPERATIONS[operation];
    if (!workspace || (permission ? !workspace.permissions[permission] : !Object.values(workspace.permissions).some(Boolean))) {
      throw arp.arpError('FORBIDDEN', '此客户端没有该目录的操作权限，请检查服务端目录配置', { performed: 'no' });
    }
    return workspace;
  }
  async save(input, remove = false) {
    c.fields(input, remove ? ['id', 'revision'] : ['id', 'revision', 'alias', 'path', 'grants'], remove ? ['id', 'revision'] : ['revision', 'grants']);
    if (this.saving) throw arp.arpError('RESOURCE_BUSY', '目录配置正在保存');
    if (input.revision !== this.revision) throw arp.arpError('PRECONDITION_FAILED', '目录配置已变化，请刷新');
    const previous = input.id === undefined ? null : this.items.find(item => item.id === input.id);
    if (input.id !== undefined && !previous) throw arp.arpError('RESOURCE_NOT_FOUND', '目录不存在');
    const fixed = this.fixedGrants.has(previous?.id), fixedClientIds = this.fixedClientIds(previous?.id);
    if (fixed && (remove || Object.keys(input).some(key => !['id', 'revision', 'grants'].includes(key)))) {
      throw arp.arpError('FORBIDDEN', '此目录的路径、别名和预设权限由服务端管理，仅可修改扩展客户端授权');
    }
    this.saving = true;
    try {
      let next = this.items.filter(item => item !== previous);
      if (!remove) {
        const directoryPath = fixed ? previous.path : input.path;
        c.workspacePath(directoryPath, process.platform === 'win32' ? 'win32' : 'posix');
        if (!Array.isArray(input.grants)) throw arp.arpError('INVALID_REQUEST', '目录客户端授权无效');
        const grants = input.grants.map(grant => { c.fields(grant, ['clientId', 'permissions'], ['clientId', 'permissions']); return grant; });
        if (grants.some(grant => fixedClientIds.includes(grant.clientId))) throw arp.arpError('FORBIDDEN', '目录预设权限不可修改');
        if (fixed) grants.unshift(...this.fixedGrants.get(previous.id));
        else if (!grants.some(grant => grant.clientId === 'http:operator')) grants.push(httpGrant(!previous));
        const item = { ...previous, id: previous?.id || randomUUID(), kind: previous?.kind || 'custom', alias: fixed ? previous.alias : c.alias(input.alias),
          path: directoryPath, resolvedPath: previous?.resolvedPath || directoryPath, grants };
        next = previous ? this.items.map(entry => entry === previous ? item : entry) : [...this.items, item];
        this.validate(next);
        const reduction = previous && previous.path === item.path && item.grants.every(grant => {
          const old = previous.grants.find(entry => entry.clientId === grant.clientId);
          return Object.keys(grant.permissions).every(permission => !grant.permissions[permission] || old?.permissions[permission]);
        });
        try {
          const resolvedPath = await fs.realpath(directoryPath);
          if (!(await fs.stat(resolvedPath)).isDirectory()) throw arp.arpError('INVALID_REQUEST', '路径不是目录');
          item.resolvedPath = resolvedPath;
        } catch (error) {
          // Revocation must also work when a previously authorized directory is unavailable.
          if (!reduction) throw error;
        }
        const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
        if (next.some(entry => entry !== item && key(entry.resolvedPath) === key(item.resolvedPath))) throw arp.arpError('RESOURCE_CONFLICT', '该实际目录已存在');
        if (previous && (previous.path !== item.path || previous.resolvedPath !== item.resolvedPath) && item.grants.some(grant => Object.values(grant.permissions).some(Boolean))) {
          throw arp.arpError('INVALID_REQUEST', '路径变化后请先清除授权并保存目录，再重新授权');
        }
        const paired = new Set((await this.server.auth.list()).filter(entry => !entry.revokedAt && !entry.clientId.startsWith('http:')).map(entry => entry.clientId));
        paired.add('http:operator');
        if (item.grants.some(grant => !fixedClientIds.includes(grant.clientId) && !paired.has(grant.clientId))) throw arp.arpError('INVALID_REQUEST', '请选择有效的已配对客户端');
      }
      const revision = this.revision + 1;
      await atomicJson(this.file, { version: 2, revision, items: this.persistedItems(next) });
      this.items = next; this.revision = revision;
      for (const record of this.server.clients.values()) record.local?.refreshGrants();
      this.server.execution.cancelWhere(item => {
        if (item.identity.clientId !== 'http:operator' || !item.workspaceId) return false;
        try {
          const workspace = this.authorize('http:operator', item.workspaceId, item.operation);
          return workspace.resolvedPath !== item.context.resolvedPath || workspace.path !== item.context.configuredPath;
        } catch (_) { return true; }
      }, 'grant_revoked');
      this.server.broadcastStatus(this.server.audit.available);
      return this.settings();
    } finally { this.saving = false; }
  }
}

module.exports = { DirectoryGrants };
