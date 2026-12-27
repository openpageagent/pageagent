(function (root) {
  'use strict';
  root.HttpMcpClientsPanel = { create: function (ui) {
    const { $, el, button, itemCard, switchLabel, passwordInput, admin, request, run, toast, confirmAction } = ui;
    let items = [], revision = 0, selected = null, dirty = false, loaded = false;
    const token = $('http-client-token');
    const tokenRow = token.parentElement;
    tokenRow.append(passwordInput(token, 'Bearer 令牌'));
    function closeEditor() {
      selected = null; dirty = false; $('http-client-editor').hidden = true; $('http-client-form').reset();
      $('http-client-authorizations').replaceChildren();
    }
    async function edit(item) {
      if (dirty && !await confirmAction('放弃当前未保存的 HTTP MCP 配置？')) return;
      const { items: paired } = await request('GET', '/bots/clients');
      closeEditor(); selected = item;
      $('http-client-editor').hidden = false;
      $('http-client-editor-title').textContent = item ? (item.builtIn ? '内置客户端 · ' : '编辑客户端 · ') + item.name : '添加 HTTP MCP 客户端';
      $('http-client-name').value = item?.name || '';
      $('http-client-url').value = item?.url || '';
      $('http-client-timeout').value = item?.timeoutMs || 30000;
      $('http-client-enabled').checked = item?.enabled ?? true;
      $('http-client-secret-state').textContent = item?.builtIn ? '由内置配置管理，修改配置文件后重启生效。'
        : item?.hasBearerToken || item?.headerNames.length ? '已保存认证信息；留空保留，修改地址时需重新填写。' : '';
      $('http-client-secret-state').hidden = !$('http-client-secret-state').textContent;
      $('http-client-clear-row').hidden = !!item?.builtIn || !(item?.hasBearerToken || item?.headerNames.length);
      for (const client of paired) {
        const input = el('input'); input.type = 'checkbox'; input.value = client.clientId;
        input.checked = !!item?.authorizedClientIds.includes(client.clientId);
        $('http-client-authorizations').append(switchLabel(input, client.name + (client.online ? '（在线）' : '（离线）')));
      }
      if (!paired.length) $('http-client-authorizations').append(el('p', '暂无已配对扩展。', 'form-help'));
      $('http-client-connection-fields').disabled = !!item?.builtIn;
      $('http-client-editor').scrollIntoView({ block: 'nearest' });
    }
    function render() {
      $('http-clients').replaceChildren();
      for (const item of items) {
        const actions = [button('配置', () => edit(item))];
        if (item.enabled) actions.push(button('重新连接', async () => {
          const value = await admin('http-clients/reconnect', { id: item.id, revision });
          items = value.items; revision = value.revision; render(); toast('正在重新连接');
        }));
        if (!item.builtIn) actions.push(button('删除', async () => {
          if (!await confirmAction('删除 HTTP MCP 客户端「' + item.name + '」及保存的凭据？', '删除客户端', '删除', '取消')) return;
          const value = await admin('http-clients/remove', { id: item.id, revision });
          items = value.items; revision = value.revision;
          if (selected?.id === item.id) closeEditor();
          render(); toast('客户端已删除');
        }, 'btn-danger'));
        const card = itemCard(item.name, item.builtIn ? '内置 · HTTP MCP' : 'HTTP MCP', item.state,
          item.clientId, item.address + ' · ' + item.toolCount + ' 个工具', actions);
        if (item.error) card.querySelector('.item-sub')?.append(el('span', item.error, 'account-error'));
        $('http-clients').append(card);
      }
      if (!items.length) $('http-clients').append(el('p', '尚未添加 HTTP MCP 客户端。', 'placeholder'));
    }
    async function refresh() {
      const value = await admin('http-clients');
      items = value.items; revision = value.revision; loaded = true;
      if (!dirty) closeEditor(); render();
    }
    async function save() {
      const headers = $('http-client-headers').value.trim();
      let parsed;
      if (headers) {
        try { parsed = JSON.parse(headers); } catch (_) { throw new Error('Header 必须为 JSON 对象'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Header 必须为 JSON 对象');
      }
      const previousId = selected?.id;
      const value = await admin('http-clients', { revision, ...(selected ? { id: selected.id } : {}),
        ...(!selected?.builtIn ? {
          name: $('http-client-name').value.trim(), url: $('http-client-url').value.trim(),
          enabled: $('http-client-enabled').checked, timeoutMs: Number($('http-client-timeout').value),
          ...(token.value ? { bearerToken: token.value } : {}), ...(headers ? { headers: parsed } : {}),
          clearCredentials: $('http-client-clear').checked,
        } : {}),
        authorizedClientIds: [...$('http-client-authorizations').querySelectorAll('input:checked')].map(input => input.value) });
      items = value.items; revision = value.revision; dirty = false; render();
      await edit(items.find(item => item.id === previousId) || items[items.length - 1]); toast('已保存');
    }
    $('add-http-client').onclick = () => run(() => edit(null));
    $('refresh-http-clients').onclick = () => run(async () => {
      if (dirty && !await confirmAction('放弃未保存的 HTTP MCP 配置并刷新？')) return;
      dirty = false; await refresh();
    });
    $('http-client-form').addEventListener('input', () => { dirty = true; });
    $('http-client-form').addEventListener('submit', event => { event.preventDefault(); run(save); });
    $('cancel-http-client').onclick = () => run(async () => {
      if (dirty && !await confirmAction('放弃未保存的 HTTP MCP 配置？')) return;
      closeEditor();
    });
    return { refresh, get dirty() { return dirty; },
      lock(busy) {
        $('http-client-fields').disabled = busy; $('http-client-connection-fields').disabled = !!selected?.builtIn;
        $('add-http-client').disabled = busy || !loaded;
      },
      reset() { items = []; revision = 0; loaded = false; closeEditor(); $('http-clients').replaceChildren(); },
    };
  } };
})(window);
