(function (root) {
  'use strict';
  root.DirectoriesPanel = { create(ui) {
    const { $, el, button, itemCard, admin, request, run, toast, confirmAction } = ui;
    let items = [], revision = 0, selected = null, dirty = false, loaded = false;
    const fixed = item => item?.kind === 'startup' || item?.builtIn === true;
    function closeEditor() {
      selected = null; dirty = false; $('directory-editor').hidden = true;
      $('directory-form').reset(); $('directory-grants').replaceChildren();
    }
    async function edit(item) {
      if (dirty && !await confirmAction('放弃未保存的目录配置？')) return;
      const clients = await request('GET', '/bots/clients');
      closeEditor(); selected = item;
      $('directory-editor').hidden = false;
      $('directory-editor-title').textContent = item ? '目录 · ' + item.alias : '新增目录';
      $('directory-alias').value = item?.alias || '';
      $('directory-path').value = item?.path || '';
      $('directory-location-fields').disabled = fixed(item);
      $('directory-resolved-path').textContent = item?.resolvedPath || '';
      $('directory-resolved-path').hidden = !item?.resolvedPath || item.resolvedPath === item.path;
      const targets = [{ clientId: 'http:operator', name: 'HTTP 操作者（当前令牌）' }, ...clients.items.filter(client => !client.clientId.startsWith('http:'))];
      for (const grant of item?.grants || []) if (!targets.some(client => client.clientId === grant.clientId)) targets.push({ clientId: grant.clientId, name: grant.clientId });
      for (const client of targets) {
        const row = el('tr'); row.dataset.clientId = client.clientId;
        const identity = el('td'); identity.append(el('span', client.name));
        if (client.name !== client.clientId) identity.append(el('small', client.clientId)); row.append(identity);
        const grant = item?.grants.find(value => value.clientId === client.clientId);
        for (const [permission, label] of [['read', '读取文件'], ['write', '写入文件'], ['execute', '执行命令']]) {
          const cell = el('td'), input = el('input'); input.type = 'checkbox'; input.dataset.permission = permission;
          input.checked = item ? grant?.permissions[permission] === true : client.clientId === 'http:operator';
          input.disabled = item?.fixedClientIds.includes(client.clientId) === true;
          input.setAttribute('aria-label', client.name + ' · ' + label); cell.append(input); row.append(cell);
        }
        $('directory-grants').append(row);
      }
      $('directory-editor').scrollIntoView({ block: 'nearest' });
    }
    function render() {
      $('directories').replaceChildren();
      for (const item of items) {
        const actions = [button('配置', () => edit(item))];
        if (!fixed(item)) actions.push(button('删除', async () => {
          if (!await confirmAction('删除目录「' + item.alias + '」的配置和全部客户端授权？磁盘文件保留。', '删除目录配置', '删除', '取消')) return;
          const value = await admin('directories/remove', { id: item.id, revision });
          items = value.items; revision = value.revision;
          if (selected?.id === item.id) closeEditor(); render(); toast('目录配置已删除');
        }, 'btn-danger'));
        const granted = item.grants.filter(grant => Object.values(grant.permissions).some(Boolean)).length;
        $('directories').append(itemCard(item.alias, item.kind === 'startup' ? '工作目录' : item.builtIn ? '内置目录' : '目录', '', item.id,
          item.path + ' · ' + granted + ' 个客户端已授权', actions));
      }
    }
    async function refresh() {
      const value = await admin('directories');
      items = value.items; revision = value.revision; loaded = true;
      closeEditor(); render();
    }
    async function save() {
      const grants = [...$('directory-grants').children].filter(row => !selected?.fixedClientIds.includes(row.dataset.clientId)).map(row => {
        const permissions = Object.fromEntries([...row.querySelectorAll('input')].map(input => [input.dataset.permission, input.checked]));
        return { clientId: row.dataset.clientId, permissions };
      }).filter(grant => grant.clientId === 'http:operator' || Object.values(grant.permissions).some(Boolean));
      const previousId = selected?.id;
      const value = await admin('directories', { revision, ...(selected ? { id: selected.id } : {}),
        ...(!fixed(selected) ? { alias: $('directory-alias').value.trim(), path: $('directory-path').value.trim() } : {}), grants });
      items = value.items; revision = value.revision; dirty = false; render();
      await edit(items.find(item => item.id === previousId) || items[items.length - 1]); toast('目录授权已保存');
    }
    $('add-directory').onclick = () => run(() => edit(null));
    $('refresh-directories').onclick = () => run(async () => {
      if (dirty && !await confirmAction('放弃未保存的目录配置并刷新？')) return;
      await refresh();
    });
    $('directory-form').addEventListener('input', () => { dirty = true; });
    $('directory-path').addEventListener('input', () => {
      if (selected && $('directory-path').value.trim() !== selected.path) $('directory-grants').querySelectorAll('input').forEach(input => { input.checked = false; });
    });
    $('directory-form').addEventListener('submit', event => { event.preventDefault(); run(save); });
    $('cancel-directory').onclick = () => run(async () => {
      if (dirty && !await confirmAction('放弃未保存的目录配置？')) return;
      closeEditor();
    });
    return { refresh, get dirty() { return dirty; },
      lock(busy) {
        $('directory-fields').disabled = busy; $('directory-location-fields').disabled = fixed(selected);
        $('add-directory').disabled = busy || !loaded;
      },
      reset() { items = []; revision = 0; loaded = false; closeEditor(); $('directories').replaceChildren(); } };
  } };
})(window);
