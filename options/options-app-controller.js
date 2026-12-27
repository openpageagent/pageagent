(function (root) {
  'use strict';
  function create(options) {
    var section = document.getElementById('section-apps'), client = options.resourceClient, C = root.AppContract;
    var apps = [], sequence = 0, loading = false, loadError = false, editor = null, permissionView = null, creation = null;
    var layoutKey = 'app_launcher_' + (chrome.extension.inIncognitoContext ? 'incognito' : 'regular');
    var layout = { order: [], favorites: [] }, layoutReady = false, layoutBusy = false, favoritesOnly = false, disposed = false;
    var sidebarFavoritesOnly = false;
    var drag = null, redrawPending = false, expandedApps = new Set();
    function el(tag, text, className) { var node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
    function button(text, action) { var node = el('button', text, 'btn-secondary'); node.type = 'button'; node.onclick = function (event) { Promise.resolve().then(function () { return action(event); }).catch(fail); }; return node; }
    function actionIcon(name) {
      var paths = {
        eye: 'M2 12C4 7 8 5 12 5s8 2 10 7c-2 5-6 7-10 7s-8-2-10-7Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
        favorite: 'm12 3 2.8 5.7 6.2 .9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z',
        open: 'M14 3h7v7m0-7L10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5',
        top: 'M4 3h16M12 21V7m-6 6 6-6 6 6',
        grip: 'M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01',
        settings: 'M10 2h4l.5 3 2 1.2 2.9-1 2 3.5-2.3 2v2.6l2.3 2-2 3.5-2.9-1-2 1.2-.5 3h-4l-.5-3-2-1.2-2.9 1-2-3.5 2.3-2v-2.6l-2.3-2 2-3.5 2.9 1 2-1.2ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
        more: 'M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z'
      };
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS(svg.namespaceURI, 'path');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
      path.setAttribute('d', paths[name]); svg.append(path); return svg;
    }
    function lastOpened(timestamp) {
      var minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
      if (minutes < 1) return '刚刚';
      if (minutes < 60) return minutes + ' 分钟前';
      if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前';
      if (minutes < 43200) return Math.floor(minutes / 1440) + ' 天前';
      return new Date(timestamp).toLocaleDateString();
    }
    function fail(error) { options.toast(root.ConversationProfileSchema.resourceErrorText(error), true); }
    function unwrap(response) { if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code }); return response.primary.data; }
    function get(uri) { return client.get(uri).then(unwrap); }
    function manage(operation, input) {
      return chrome.runtime.sendMessage({ type: 'APP_MANAGE', operation: operation, input: input }).then(function (response) {
        if (!response) throw new Error('后台未响应');
        if (response.error) throw Object.assign(new Error(response.error.message), response.error);
        if (operation === 'open') {
          var app = apps.find(function (item) { return item.appId === input.appId; });
          if (app) {
            app.lastUsedAt = Math.max(app.lastUsedAt || 0, response.result.lastUsedAt);
            app.openCount = Math.max(app.openCount || 0, response.result.openCount);
            draw();
          }
        }
        return response.result;
      });
    }
    function openApp(appId, event) {
      var newTab = event.metaKey || event.ctrlKey;
      return manage('open', { appId: appId, newTab: newTab, active: !newTab || event.shiftKey });
    }
    var header = el('header', undefined, 'section-header'), actions = el('div', undefined, 'app-actions');
    var description = el('p', '点击应用打开，按住 Command / Ctrl 点击可新开标签页。', 'section-desc');
    var newApp = button('新建应用', createApp); newApp.className = 'btn-primary';
    actions.append(button('导入应用', function () { document.getElementById('file-import-config').click(); }), newApp);
    header.append(el('h2', '应用入口'), actions);
    var recent = el('section', undefined, 'app-recent'), recentList = el('ul', undefined, 'app-recent-list');
    var recentTitle = el('h3', '最近使用'); recentTitle.id = 'app-recent-title';
    recent.setAttribute('aria-labelledby', recentTitle.id); recent.hidden = true; recent.append(recentTitle, recentList);
    var toolbar = el('div', undefined, 'app-toolbar'), search = el('input'), filters = el('div', undefined, 'app-filters');
    search.type = 'search'; search.placeholder = '搜索应用名称'; search.setAttribute('aria-label', '搜索应用名称');
    var allApps = button('全部', function () { favoritesOnly = false; draw(); });
    var favoriteApps = button('收藏', function () { favoritesOnly = true; draw(); });
    filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', '应用筛选'); filters.append(allApps, favoriteApps);
    var status = el('span', '正在加载…', 'app-list-status'), retry = button('重新加载', render);
    status.setAttribute('role', 'status'); retry.hidden = true;
    if (options.compact) toolbar.append(search, retry);
    else toolbar.append(filters, search, status, retry);
    var orderHint = el('p', undefined, 'app-order-hint'); orderHint.id = 'app-order-hint';
    orderHint.hidden = !!options.compact;
    var catalog = el('section', undefined, 'app-catalog-section'), catalogTitle = el('h3', '全部应用'); catalog.id = 'app-catalog';
    catalogTitle.hidden = !!options.compact;
    catalogTitle.id = 'app-catalog-title'; catalog.setAttribute('aria-labelledby', catalogTitle.id);
    var grid = el('ul', undefined, 'app-grid'); grid.id = 'app-grid'; grid.setAttribute('aria-label', '应用');
    catalog.append(catalogTitle, grid);
    if (options.compact) section.append(toolbar, orderHint, catalog);
    else section.append(header, description, drawerGuide('应用入口说明', [
      ['搜索与收藏', '按名称搜索，点击星标收藏，通过「全部／收藏」筛选。'],
      ['排序', '切到「全部」并清空搜索，拖拽图标与标题区域；更多操作中可置顶。'],
      ['应用管理', '更多操作 → 管理，可编辑代码、设置权限、复制或导出；内置应用需复制后修改。'],
      ['新增与导入', '新建应用或选择备份包导入。'],
    ]), recent, toolbar, orderHint, catalog);
    search.oninput = draw;
    var pluginTemplates = el('section'); pluginTemplates.hidden = true;
    if (!options.compact && options.renderPluginApps) section.append(pluginTemplates);
    function normalizeLayout(value) {
      var normalized = {};
      ['order', 'favorites'].forEach(function (key) {
        normalized[key] = Array.from(new Set(value && Array.isArray(value[key]) ? value[key].filter(function (id) { return typeof id === 'string'; }) : []));
      });
      // Preserve the displayed order when removing the previous separate pin list.
      var previousPins = value && Array.isArray(value.pinned) ? value.pinned.filter(function (id) { return typeof id === 'string'; }) : [];
      normalized.order = Array.from(new Set(previousPins.concat(normalized.order)));
      return normalized;
    }
    function byCreated(a, b) { return (a.createdAt || 0) - (b.createdAt || 0) || a.appId.localeCompare(b.appId); }
    function writeLayout(items, change) {
      return navigator.locks.request(layoutKey, async function () {
        var stored = await chrome.storage.local.get(layoutKey), next = normalizeLayout(stored[layoutKey]), before = JSON.stringify(stored[layoutKey] || next);
        var known = new Set(next.order);
        items.slice().sort(byCreated).forEach(function (app) { if (!known.has(app.appId)) { next.order.push(app.appId); known.add(app.appId); } });
        if (change) change(next);
        if (JSON.stringify(next) !== before) await chrome.storage.local.set({ [layoutKey]: next });
        return next;
      });
    }
    async function changeLayout(change) {
      if (loading || layoutBusy || !layoutReady) return;
      var focused = catalog.contains(document.activeElement) ? document.activeElement : null;
      layoutBusy = true; draw();
      try { layout = await writeLayout(apps, change); }
      finally {
        layoutBusy = false;
        if (!disposed) {
          draw();
          if (focused && document.activeElement === document.body) {
            var replacement = Array.from(catalog.querySelectorAll('button[data-app-id]')).find(function (node) { return node.dataset.appId === focused.dataset.appId && node.dataset.control === focused.dataset.control; });
            if (replacement) replacement.focus({ preventScroll: true }); else if (favoritesOnly) favoriteApps.focus({ preventScroll: true });
          }
        }
      }
    }
    function toggleLayout(key, appId) {
      return changeLayout(function (next) {
        var index = next[key].indexOf(appId);
        if (index < 0) next[key].push(appId); else next[key].splice(index, 1);
      });
    }
    function orderedApps() {
      var positions = new Map(layout.order.map(function (id, index) { return [id, index]; }));
      return apps.slice().sort(function (a, b) {
        var aPosition = positions.has(a.appId) ? positions.get(a.appId) : Infinity, bPosition = positions.has(b.appId) ? positions.get(b.appId) : Infinity;
        return aPosition - bPosition || byCreated(a, b);
      });
    }
    function canReorder() { return layoutReady && !loading && !layoutBusy && !favoritesOnly && !search.value.trim(); }
    async function moveApp(appId, targetId, after) {
      if (targetId && !canReorder() || appId === targetId) return;
      await changeLayout(function (next) {
        if (!apps.some(function (app) { return app.appId === appId; }) || targetId && !apps.some(function (app) { return app.appId === targetId; })) return;
        next.order = next.order.filter(function (id) { return id !== appId; });
        var index = targetId ? next.order.indexOf(targetId) + (after ? 1 : 0) : 0;
        next.order.splice(index, 0, appId);
      });
      if (disposed) return;
      var moved = Array.from(catalog.querySelectorAll('.app-card-main')).find(function (node) { return node.dataset.appId === appId; });
      if (moved) moved.focus({ preventScroll: true });
    }
    function endDrag() {
      if (drag) drag.layout.clear();
      drag = null;
      catalog.querySelectorAll('.app-dragging').forEach(function (node) { node.classList.remove('app-dragging'); });
      if (redrawPending) { redrawPending = false; draw(); }
    }
    catalog.addEventListener('dragstart', function (event) {
      var title = event.target.closest('.app-card-heading');
      if (!title || !canReorder()) { event.preventDefault(); return; }
      var card = title.closest('.app-card');
      var cards = Array.from(grid.children), index = cards.indexOf(card);
      drag = { appId: card.dataset.appId, index: index, cards: cards,
        layout: root.PageAgentSortLayout.create(grid, cards, index) };
      event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', drag.appId);
      card.classList.add('app-dragging');
    });
    catalog.addEventListener('dragover', function (event) {
      if (!drag || !canReorder()) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move';
      drag.layout.preview(drag.layout.destinationAt(event.clientX, event.clientY));
    });
    catalog.addEventListener('drop', function (event) {
      if (!drag || !canReorder()) { endDrag(); return; }
      event.preventDefault();
      var index = drag.layout.destinationAt(event.clientX, event.clientY), fromIndex = drag.index;
      var appId = drag.appId, targetId = drag.cards[index].dataset.appId;
      var previousOrder = layout.order, nextOrder;
      if (index !== fromIndex) {
        nextOrder = previousOrder.filter(function (id) { return id !== appId; });
        nextOrder.splice(nextOrder.indexOf(targetId) + (index > fromIndex ? 1 : 0), 0, appId);
        layout.order = nextOrder;
      }
      endDrag();
      if (index !== fromIndex) moveApp(appId, targetId, index > fromIndex).catch(function (error) {
        if (layout.order === nextOrder) layout.order = previousOrder;
        draw(); fail(error);
      });
    });
    catalog.addEventListener('dragend', endDrag);
    function drawerGuide(title, paragraphs) {
      var guide = el('details', undefined, 'reference-panel drawer-guide');
      var content = el('div', undefined, 'drawer-guide-content');
      paragraphs.forEach(function (entry) {
        var paragraph = el('p');
        paragraph.append(el('b', entry[0] + '：'), entry[1]);
        content.append(paragraph);
      });
      guide.append(el('summary', title), content);
      return guide;
    }
    var appAddressHelp = '1–64 位英文字母或数字，可用单个 - 连接，自动转小写；留空用 ID，改名后旧别名失效。';
    function addressField(input, id) {
      var row = el('div', undefined, 'form-row'), label = el('label', '应用别名');
      input.id = id; input.type = 'text'; input.maxLength = 64; input.placeholder = 'my-tools'; input.spellcheck = false; input.autocapitalize = 'none';
      label.htmlFor = id;
      row.append(label, input); return row;
    }
    async function createApp() {
      if (!await confirmDrawerClose()) return;
      var form = el('form'), name = el('input'), description = el('textarea'), slug = el('input');
      form.id = 'app-create-form';
      name.type = 'text'; name.id = 'app-create-name'; name.required = true; name.maxLength = C.limits.nameLength; name.placeholder = '应用名称，最多 ' + C.limits.nameLength + ' 个字符';
      description.id = 'app-create-description'; description.rows = 3; description.placeholder = '简要说明应用用途（可选）';
      var nameRow = el('div', undefined, 'form-row'), nameLabel = el('label', '应用名称'); nameLabel.htmlFor = name.id; nameRow.append(nameLabel, name);
      var descriptionRow = el('div', undefined, 'form-row'), descriptionLabel = el('label', '描述'); descriptionLabel.htmlFor = description.id; descriptionRow.append(descriptionLabel, description);
      var submit = el('button', '创建应用', 'btn-primary'); submit.type = 'submit'; submit.setAttribute('form', form.id);
      var cancel = el('button', '取消', 'btn-secondary'); cancel.type = 'button'; cancel.dataset.action = 'cancel-drawer';
      var fields = el('section', undefined, 'drawer-section');
      fields.append(el('h4', '应用信息'), nameRow, addressField(slug, 'app-create-slug'), descriptionRow);
      form.append(drawerGuide('新建应用说明', [
        ['应用别名', appAddressHelp],
        ['应用描述', '简述用途，可留空；创建后可编辑代码和权限。'],
      ]), fields);
      document.getElementById('drawer-title').textContent = '新建应用';
      document.getElementById('drawer-content').replaceChildren(form);
      document.getElementById('drawer-actions').replaceChildren(submit, cancel);
      creation = { form: form, busy: false };
      draw();
      options.openDrawer(); name.focus();
      form.onsubmit = async function (event) {
        event.preventDefault();
        if (submit.disabled) return;
        name.value = name.value.trim();
        if (!form.reportValidity()) return;
        creation.busy = true;
        newApp.disabled = true; submit.disabled = true; cancel.disabled = true; name.disabled = true; description.disabled = true; slug.disabled = true;
        try {
          slug.value = C.slug(slug.value) || '';
          var capabilities = await get('/apps/capabilities');
          var content = el('main', undefined, 'app-page'), header = el('header', undefined, 'app-header');
          header.append(el('h1', name.value), el('p', description.value.trim() || '从这里开始构建你的应用。', 'section-desc'));
          content.append(header);
          var app = unwrap(await client.post('/apps', {
            name: name.value, slug: slug.value, description: description.value.trim(), icon: 'fa-cube',
            code: {
              html: content.outerHTML, css: '', javascript: '', themeCss: capabilities.defaults.ui.themeCss,
              description: description.value.trim(), parameters: capabilities.defaults.parameters, capabilities: [], actions: [], dependencies: [], customBehavior: [], externalResources: []
            }
          }));
          options.toast('应用已创建');
          creation = null;
          search.value = ''; favoritesOnly = false; render().catch(fail);
          if (form.isConnected && document.getElementById('drawer').classList.contains('active')) {
            if (!await options.closeDrawer()) return;
            await edit(app.appId);
          }
        } catch (error) { fail(error); }
        finally {
          if (creation && creation.form === form) creation.busy = false;
          newApp.disabled = false; submit.disabled = false; cancel.disabled = false; name.disabled = false; description.disabled = false; slug.disabled = false;
        }
      };
    }
    async function render() {
      if (disposed || !options.isActive()) return;
      var ticket = ++sequence, collected = new Map(), cursor = null;
      loading = true; loadError = false; catalog.setAttribute('aria-busy', 'true'); draw();
      try {
        if (options.compact) {
          var settings = await root.PageAgentSystemSettings.load(chrome.storage.local, chrome.runtime);
          if (ticket !== sequence) return;
          sidebarFavoritesOnly = settings.sidebarAppsFavoritesOnly;
        }
        do {
          var query = new URLSearchParams({ limit: '100', sort: 'updated' });
          if (cursor) query.set('cursor', cursor);
          var page = await get('/apps?' + query);
          if (ticket !== sequence) return;
          page.items.forEach(function (app) { collected.set(app.appId, app); });
          cursor = page.nextCursor;
        } while (cursor);
        var nextApps = Array.from(collected.values()), nextLayout = await writeLayout(nextApps);
        if (ticket !== sequence) return;
        apps = nextApps; layout = nextLayout; layoutReady = true;
        if (!options.compact && options.renderPluginApps) {
          try { await options.renderPluginApps(pluginTemplates); }
          catch (error) { pluginTemplates.hidden = false; pluginTemplates.textContent = '插件应用模板加载失败：' + error.message; }
        }
      } catch (error) {
        if (ticket !== sequence) return;
        loadError = true;
        throw error;
      } finally {
        if (ticket === sequence) { loading = false; catalog.setAttribute('aria-busy', 'false'); draw(); }
      }
    }
    function draw() {
      if (disposed) return;
      if (drag) { redrawPending = true; return; }
      var term = C.normalizeName(search.value), favorites = new Set(layout.favorites), ordered = orderedApps();
      if (options.onFavoritesChanged) options.onFavoritesChanged(apps.some(function (app) { return favorites.has(app.appId); }));
      var filterFavorites = options.compact ? sidebarFavoritesOnly && !term : favoritesOnly;
      var visibleApps = ordered.filter(function (app) { return C.normalizeName(app.name).includes(term) && (!filterFavorites || favorites.has(app.appId)); });
      status.textContent = loading ? '正在加载…' : layoutBusy ? '正在保存…' : loadError ? '加载失败，请重试。' : (term ? '找到 ' : '') + visibleApps.length + ' 个应用';
      retry.hidden = !loadError;
      allApps.setAttribute('aria-pressed', String(!favoritesOnly)); favoriteApps.setAttribute('aria-pressed', String(favoritesOnly));
      favoriteApps.textContent = '收藏 ' + apps.filter(function (app) { return favorites.has(app.appId); }).length;
      orderHint.textContent = term || favoritesOnly
        ? options.compact ? '清空搜索后可拖拽标题调整顺序。' : '清空搜索并切换到“全部”后可拖拽标题调整顺序。'
        : '拖拽应用标题调整顺序。';
      var focused = catalog.contains(document.activeElement) || recentList.contains(document.activeElement) ? document.activeElement : null;
      recentList.replaceChildren();
      apps.filter(function (app) { return app.lastUsedAt > 0 && app.lastUsedAt !== app.createdAt; })
        .sort(function (a, b) { return b.lastUsedAt - a.lastUsedAt || a.appId.localeCompare(b.appId); }).slice(0, C.limits.recentApps).forEach(function (app) {
          var item = el('li'), open = button('', function (event) { return openApp(app.appId, event); });
          open.className = 'app-recent-open'; open.title = app.name; open.setAttribute('aria-label', '打开 ' + app.name);
          open.dataset.appId = app.appId; open.dataset.control = 'recent';
          var icon = el('span', C.ICONS[app.icon] || C.ICONS['fa-cube'], 'app-icon'); icon.setAttribute('aria-hidden', 'true');
          open.append(icon); item.append(open); recentList.append(item);
        });
      recent.hidden = !recentList.childElementCount;
      grid.replaceChildren();
      catalogTitle.textContent = filterFavorites ? '收藏的应用' : '全部应用';
      if (!visibleApps.length && (!creation || loading || loadError)) {
        var emptyText = loading ? '正在加载应用…' : loadError ? '暂时无法加载应用。'
          : term ? '没有找到匹配的应用，试试其他名称。'
          : filterFavorites ? options.compact ? '还没有收藏的应用，请在应用入口收藏，或搜索全部应用。' : '还没有收藏，切换到“全部”，点击应用下方的星标即可。'
          : options.compact ? '还没有应用，请在配置中心新建或导入应用。' : '还没有应用，点击“新建应用”或“导入应用”开始。';
        grid.append(el('li', emptyText, 'app-empty'));
      }
      visibleApps.forEach(function (app) {
        var card = el('li', undefined, 'app-card'); card.dataset.appId = app.appId;
        var main = button('', function (event) { return openApp(app.appId, event); }); main.className = 'app-card-main';
        main.setAttribute('aria-label', '打开 ' + app.name + (!options.compact && favorites.has(app.appId) ? '，已收藏' : ''));
        main.dataset.appId = app.appId; main.dataset.control = 'open'; main.setAttribute('aria-describedby', orderHint.id);
        var icon = el('span', C.ICONS[app.icon] || C.ICONS['fa-cube'], 'app-icon'); icon.setAttribute('aria-hidden', 'true');
        var copy = el('span', undefined, 'app-card-copy'), topLine = el('span', undefined, 'app-card-topline'), title = el('span', undefined, 'app-card-heading');
        title.draggable = canReorder();
        var handle = el('span', undefined, 'app-card-drag-handle'); handle.setAttribute('aria-hidden', 'true');
        handle.append(actionIcon('grip'));
        title.append(handle, el('span', app.name, 'app-card-name'));
        if (app.__builtin) title.append(el('span', '内置', 'app-card-builtin'));
        topLine.append(title); copy.append(topLine);
        if (app.description) copy.append(el('span', app.description, 'app-card-description'));
        main.append(icon, copy); card.append(main);
        var used = app.lastUsedAt > 0 && app.lastUsedAt !== app.createdAt;
        var lastUsed = el(used ? 'time' : 'span', used ? lastOpened(app.lastUsedAt) : '尚未打开', 'app-card-last-used');
        if (used) { lastUsed.dateTime = new Date(app.lastUsedAt).toISOString(); lastUsed.title = '打开时间：' + new Date(app.lastUsedAt).toLocaleString(); }
        topLine.append(lastUsed);
        var footer = el('div', undefined, 'app-card-footer');
        var openCount = Number.isSafeInteger(app.openCount) && app.openCount > 0 ? app.openCount : 0;
        var usage = el('span', undefined, 'app-card-usage');
        usage.append(actionIcon('eye'), el('span', openCount.toLocaleString()));
        usage.title = '打开次数：' + openCount.toLocaleString(); usage.setAttribute('aria-label', usage.title);
        footer.append(usage);
        var controls = el('div', undefined, 'app-card-controls');
        if (!options.compact) {
          var favorite = button('', function () { return toggleLayout('favorites', app.appId); }); favorite.className = 'app-card-action app-card-favorite';
          favorite.dataset.appId = app.appId; favorite.dataset.control = 'favorites'; favorite.disabled = loading || layoutBusy || !layoutReady;
          favorite.title = favorites.has(app.appId) ? '取消收藏' : '收藏';
          favorite.setAttribute('aria-label', (favorites.has(app.appId) ? '取消收藏 ' : '收藏 ') + app.name); favorite.setAttribute('aria-pressed', String(favorites.has(app.appId)));
          favorite.append(actionIcon('favorite')); controls.append(favorite);
        }
        var newTab = button('', function () { return manage('open', { appId: app.appId, newTab: true }); }); newTab.className = 'app-card-action';
        newTab.dataset.appId = app.appId; newTab.dataset.control = 'new-tab';
        newTab.title = '在新标签页打开';
        newTab.setAttribute('aria-label', '在新标签页打开 ' + app.name);
        newTab.append(actionIcon('open'));
        var more = el('button', undefined, 'app-card-action app-card-more'), menu = el('div', undefined, 'app-card-menu');
        more.type = 'button'; more.dataset.appId = app.appId; more.dataset.control = 'more';
        more.title = '更多操作';
        more.hidden = expandedApps.has(app.appId);
        more.setAttribute('aria-label', app.name + '的更多操作'); more.setAttribute('aria-expanded', String(expandedApps.has(app.appId))); more.append(actionIcon('more'));
        menu.id = 'app-menu-' + app.appId; menu.hidden = !expandedApps.has(app.appId); menu.setAttribute('role', 'group'); menu.setAttribute('aria-label', app.name + '的更多操作');
        more.setAttribute('aria-controls', menu.id);
        var top = button('', function () { return moveApp(app.appId, null, false); }); top.className = 'app-card-action';
        top.title = '置顶'; top.setAttribute('aria-label', '置顶 ' + app.name); top.append(actionIcon('top'));
        top.dataset.appId = app.appId; top.dataset.control = 'move-first'; top.disabled = loading || layoutBusy || !layoutReady || ordered[0].appId === app.appId;
        var settings = button('', function () { return options.openManagement ? options.openManagement(app.appId) : showManagement(app); }); settings.className = 'app-card-action';
        settings.title = '管理'; settings.setAttribute('aria-label', '管理 ' + app.name); settings.append(actionIcon('settings'));
        settings.dataset.appId = app.appId; settings.dataset.control = 'manage';
        menu.append(top, settings);
        more.onclick = function () {
          expandedApps.add(app.appId);
          menu.hidden = false; more.hidden = true; more.setAttribute('aria-expanded', 'true');
          (top.disabled ? settings : top).focus({ preventScroll: true });
        };
        controls.append(newTab, menu, more); footer.append(controls); card.append(footer);
        grid.append(card);
      });
      if (focused) {
        var replacement = Array.from(section.querySelectorAll('button[data-app-id]')).find(function (node) { return node.dataset.appId === focused.dataset.appId && node.dataset.control === focused.dataset.control; });
        if (replacement) replacement.focus({ preventScroll: true }); else if (favoritesOnly) favoriteApps.focus({ preventScroll: true });
      }
    }
    async function showManagement(app) {
      if (!await confirmDrawerClose()) return;
      var container = el('div', undefined, 'app-management'), overview = el('div', undefined, 'app-management-overview drawer-section');
      container.append(drawerGuide('应用管理说明', [
        app.__builtin
          ? ['内置应用', '只读，复制后可修改；副本仅含源码，不含业务数据和授权。']
          : ['编辑信息', '图标选择后立即保存；名称、别名、描述和源码在「编辑代码」中修改。'],
        ['草稿与发布', '预览使用草稿，应用入口使用发布版本；权限单独保存。'],
      ]));
      var icon = el('button'), iconPreview = el('span', undefined, 'app-icon'), copy = el('div');
      var iconGrid = el('div', undefined, 'app-icon-grid'), iconButtons = [];
      iconGrid.id = 'app-management-icon-grid'; iconGrid.setAttribute('popover', 'auto');
      iconGrid.setAttribute('role', 'group'); iconGrid.setAttribute('aria-label', '选择应用图标');
      icon.type = 'button'; icon.className = 'app-icon-trigger'; icon.title = '更换图标，选择后立即保存';
      if (app.__builtin) { icon.disabled = true; icon.title = '内置应用请复制后修改'; }
      icon.setAttribute('popovertarget', iconGrid.id);
      icon.setAttribute('aria-controls', iconGrid.id); icon.setAttribute('aria-expanded', 'false');
      iconPreview.setAttribute('aria-hidden', 'true'); icon.append(iconPreview);
      function setIcon(value) {
        icon.value = value; iconPreview.textContent = C.ICONS[value];
        icon.setAttribute('aria-label', '更换应用图标，当前：' + value);
        iconButtons.forEach(function (item) {
          var selected = item.value === value;
          item.setAttribute('aria-pressed', String(selected)); item.tabIndex = selected ? 0 : -1;
        });
      }
      Object.keys(C.ICONS).forEach(function (key) {
        var option = el('button', undefined, 'app-icon-option'), glyph = el('span', C.ICONS[key]);
        option.type = 'button'; option.value = key; option.setAttribute('aria-label', key);
        glyph.setAttribute('aria-hidden', 'true'); option.append(glyph);
        option.onclick = async function () {
          if (icon.disabled) return;
          iconGrid.hidePopover(); icon.focus({ preventScroll: true });
          if (icon.value === key) return;
          icon.disabled = true; icon.setAttribute('aria-busy', 'true');
          try {
            var current = await get('/apps/' + app.appId);
            app = unwrap(await client.patch('/apps/' + app.appId, { icon: key }, { preconditions: { ifMatch: '"' + current.revision + '"' } }));
            setIcon(app.icon);
            var listed = apps.find(function (item) { return item.appId === app.appId; });
            if (listed) Object.assign(listed, app);
            if (!disposed) draw();
            options.toast('图标已保存'); render().catch(fail);
          } catch (error) { fail(error); }
          finally {
            icon.disabled = false; icon.removeAttribute('aria-busy');
            if (container.isConnected && document.getElementById('drawer').classList.contains('active') && document.activeElement === document.body) icon.focus({ preventScroll: true });
          }
        };
        iconButtons.push(option); iconGrid.append(option);
      });
      setIcon(app.icon);
      iconGrid.addEventListener('beforetoggle', function (event) {
        icon.setAttribute('aria-expanded', String(event.newState === 'open'));
        if (event.newState !== 'open') return;
        var rect = icon.getBoundingClientRect(), width = Math.min(360, window.innerWidth - 24);
        var below = window.innerHeight - rect.bottom - 12, above = rect.top - 12, openBelow = below >= Math.min(320, above);
        var height = Math.min(320, Math.max(0, openBelow ? below : above));
        iconGrid.style.width = width + 'px';
        iconGrid.style.maxHeight = height + 'px';
        iconGrid.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)) + 'px';
        iconGrid.style.top = (openBelow ? rect.bottom + 6 : rect.top - height - 6) + 'px';
        setIcon(icon.value);
      });
      iconGrid.addEventListener('toggle', function (event) {
        if (event.newState !== 'open') return;
        var selected = iconButtons.find(function (item) { return item.value === icon.value; });
        selected.focus({ preventScroll: true }); selected.scrollIntoView({ block: 'nearest' });
      });
      iconGrid.onkeydown = function (event) {
        var index = iconButtons.indexOf(document.activeElement); if (index === -1) return;
        var columns = getComputedStyle(iconGrid).gridTemplateColumns.split(' ').length, next;
        if (event.key === 'ArrowRight') next = index + 1;
        else if (event.key === 'ArrowLeft') next = index - 1;
        else if (event.key === 'ArrowDown') next = index + columns;
        else if (event.key === 'ArrowUp') next = index - columns;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = iconButtons.length - 1;
        else return;
        event.preventDefault(); next = Math.max(0, Math.min(iconButtons.length - 1, next));
        iconButtons[index].tabIndex = -1; iconButtons[next].tabIndex = 0; iconButtons[next].focus();
      };
      var appName = el('h4', app.name); appName.title = app.name; copy.append(appName);
      overview.append(icon, copy);
      if (app.description) overview.append(el('p', app.description, 'app-management-description'));
      container.append(overview, iconGrid);
      function group(title, controls) {
        var group = el('section', undefined, 'app-management-group drawer-section'), row = el('div', undefined, 'app-actions');
        row.append.apply(row, controls); group.append(el('h4', title), row); return group;
      }
      var info = el('section', undefined, 'app-management-group drawer-section'), details = el('dl', undefined, 'app-management-details');
      var idValue = el('dd'), aliasValue = el('dd');
      var idCode = el('button', 'ID: ' + app.appId, 'item-id'); idCode.type = 'button';
      idCode.dataset.action = 'copy-id'; idCode.dataset.id = app.appId; idCode.title = '点击复制 ID: ' + app.appId;
      idCode.setAttribute('aria-label', '复制 ID: ' + app.appId); idValue.append(idCode);
      aliasValue.append(app.slug ? el('code', app.slug) : el('span', '未设置（使用 ID）'));
      details.append(el('dt', 'ID'), idValue, el('dt', '别名'), aliasValue);
      var accessActions = el('div', undefined, 'app-actions');
      accessActions.append(
        button('打开应用', function () { return manage('open', { appId: app.appId }); }),
        button('复制链接', async function () { var current = await get('/apps/' + app.appId); await navigator.clipboard.writeText(current.slots.published ? current.links.open : current.links.preview); options.toast('应用链接已复制'); })
      );
      info.append(el('h4', '应用信息'), details, accessActions); container.append(info);
      var managementActions = el('fieldset', undefined, 'app-management-actions'); managementActions.setAttribute('aria-label', '应用操作');
      var publishDraft = button('发布', async function () {
        publishDraft.disabled = true;
        try { await publish(app.appId); if (container.isConnected) options.closeDrawer(); }
        finally { publishDraft.disabled = false; }
      });
      var copyApp = button('复制后修改', async function () {
        var current = await get('/apps/' + app.appId);
        var result = await manage('copy', { appId: app.appId, revision: current.revision });
        await render(); options.toast('已创建副本，请在权限设置中启用所需能力');
        await edit(result.appId);
      });
      if (app.__builtin) managementActions.append(group('编辑', [button('查看源码与参数', function () { return edit(app.appId); }), copyApp]));
      else managementActions.append(group('编辑', [
        button('对话调整', async function () { if (await options.closeDrawer() !== false) return options.converse(app.appId); }),
        button('编辑代码', function () { return edit(app.appId); }),
        copyApp
      ]), group('发布', [
        button('预览草稿', function () { return manage('open', { appId: app.appId, slot: 'draft' }); }),
        publishDraft
      ]), group('导出', [
        button('导出应用', function () { return options.exportApp(app.appId); })
      ]));
      managementActions.append(group('权限', [button('权限设置', function () { return permissions(app.appId); })]));
      var running = group('运行', [
        button('查看运行记录', async function () { if (await options.closeDrawer() !== false) options.showRuns(); }),
        button('关闭应用标签页', function () { return manage('stop', { appId: app.appId }); }),
        button('取消此应用的任务', async function () { var result = await manage('cancel-runs', { appId: app.appId }); options.toast('已请求取消 ' + result.requested + ' 个任务；已发生的操作不会回滚。'); })
      ]);
      var remove = button('删除应用', async function () {
        if (!await options.confirm('删除“' + app.name + '”及其业务数据和主题资源？共享流程会保留。')) return;
        remove.disabled = true;
        try {
          var current = await get('/apps/' + app.appId);
          unwrap(await client.delete('/apps/' + app.appId, { preconditions: { ifMatch: '"' + current.revision + '"' } }));
          if (container.isConnected) options.closeDrawer();
          await render();
        } finally { remove.disabled = false; }
      }); remove.className = 'btn-danger';
      if (app.__builtin) { remove.disabled = true; remove.title = '内置应用不能删除'; }
      var danger = group('删除', [remove]);
      managementActions.append(running, danger); container.append(managementActions);
      var cancel = button('关闭', function () { options.closeDrawer(); });
      document.getElementById('drawer-title').textContent = app.name + ' · 管理';
      document.getElementById('drawer-content').replaceChildren(container);
      document.getElementById('drawer-actions').replaceChildren(cancel);
      options.openDrawer(); cancel.focus();
    }
    async function publish(appId) {
      var app = await get('/apps/' + appId);
      unwrap(await client.post('/apps/' + appId + '/publish', {}, { preconditions: { ifMatch: '"' + app.revision + '"' } }));
      options.toast('已发布'); await render();
    }
    async function permissions(appId) {
      if (!await confirmDrawerClose()) return;
      var target = new URLSearchParams(location.search);
      var requested = target.get('appId') === appId && target.get('action') === 'permissions' ? (target.get('focusPermission') || '').split(',').filter(Boolean) : [];
      var app = null, draft = null, readSequence = 0, pendingRefresh = false, ready = false;
      var container = el('div', undefined, 'app-permissions'), form = el('fieldset'), content = el('div', undefined, 'app-permission-content');
      var notice = el('p', '正在读取权限…', 'app-permission-notice'); notice.setAttribute('role', 'status');
      var permissionGuide = drawerGuide('应用权限说明', [
        ['作用范围', '草稿与发布共用应用权限；自定义原生调用不受 SDK 完整管理。'],
        ['关闭与重置', '关闭后停止对应调用，发布不重新开启；重置恢复 SDK 开关、数据与动作范围、模块权限，保存后生效。'],
        ['本地能力', '文件、命令与桌面操作还需在连接配置中启用。'],
      ]);
      var permissionDefaults = el('p');
      permissionGuide.querySelector('.drawer-guide-content').append(permissionDefaults);
      form.append(content); form.disabled = true; container.append(permissionGuide, notice, form);
      var state = { appId: appId, container: container, notice: notice, busy: false, dirty: false, refresh: refresh };
      permissionView = state;
      var done = button('取消', function () { options.closeDrawer(); });
      var save = button('保存权限', commit); save.className = 'btn-primary'; save.disabled = true;
      document.getElementById('drawer-title').textContent = '应用权限';
      document.getElementById('drawer-content').replaceChildren(container);
      document.getElementById('drawer-actions').replaceChildren(save, done);
      options.openDrawer(); done.focus();
      function active() { return permissionView === state && container.isConnected && document.getElementById('drawer').classList.contains('active'); }
      function report(message, error) { notice.textContent = message; notice.hidden = !message; notice.classList.toggle('error', !!error); }
      function resetDraft() {
        draft = { enabled: app.permissions.enabled, generationScope: app.permissions.generationScope.slice(), resources: app.permissions.resources.slice() };
        state.dirty = false; save.disabled = true;
      }
      async function refresh() {
        if (!active()) return;
        if (state.busy) { pendingRefresh = true; return; }
        if (state.dirty) return;
        var ticket = ++readSequence;
        form.disabled = true; save.disabled = true; report('正在读取权限…');
        try {
          var fresh = await get('/apps/' + appId);
          if (!active() || ticket !== readSequence) return;
          app = fresh; ready = true; resetDraft(); draw(); report('');
        } catch (error) {
          if (!active() || ticket !== readSequence) return;
          ready = false; report((error.message || String(error)) + '。请关闭后重新打开权限设置。', true);
        } finally {
          if (active() && ticket === readSequence) form.disabled = !ready;
        }
      }
      function change(input) {
        if (!active() || state.busy || !ready) return;
        Object.assign(draft, input);
        state.dirty = true; save.disabled = false; report(''); draw();
      }
      async function commit() {
        if (!active() || state.busy || !ready || !state.dirty) return;
        var failed = false;
        state.busy = true; readSequence++;
        form.disabled = true; done.disabled = true; save.disabled = true; report('正在保存权限…');
        try {
          var updated = await manage('permissions', Object.assign({ appId: appId, generation: app.permissions.generation }, draft));
          if (!active()) return;
          app = updated; resetDraft(); report(''); options.toast('权限已保存');
        } catch (error) {
          failed = true;
          if (!active()) return;
          report(error.code === 'AUTHORIZATION_CHANGED'
            ? '权限已被其他页面修改。当前输入已保留，请关闭后重新打开权限设置。'
            : (error.message || String(error)) + '。当前输入已保留。', true);
        } finally {
          state.busy = false;
          if (active()) {
            draw(); form.disabled = !ready; done.disabled = false; save.disabled = !state.dirty;
            if (pendingRefresh) { pendingRefresh = false; if (!failed) refresh(); }
          }
        }
      }
      function checkbox(text, checked, action) {
        var label = el('label', undefined, 'switch-label'), input = el('input'), slider = el('span', undefined, 'switch-slider');
        input.type = 'checkbox'; input.checked = checked; slider.setAttribute('aria-hidden', 'true');
        input.onchange = function () { Promise.resolve().then(function () { return action(input.checked); }).catch(fail); };
        label.append(input, slider, el('span', text, 'switch-text')); return label;
      }
      function draw() {
        var opened = new Set(Array.from(content.querySelectorAll('details[open]')).map(function (item) { return item.dataset.group; }));
        document.getElementById('drawer-title').textContent = app.name + ' · 权限';
        content.replaceChildren();
        var master = el('section', undefined, 'app-permission-card');
        var defaults = app.__builtin && app.__builtinDefaultPermissions;
        var sdk = checkbox('允许此应用通过 SDK 调用能力', draft.enabled, function (enabled) { change({ enabled: enabled }); });
        sdk.querySelector('input').disabled = !!defaults && !defaults.enabled;
        master.append(el('h4', 'SDK 开关'), sdk);
        var permissionActions = el('div', undefined, 'app-actions');
        permissionActions.append(button('重置为默认权限', function () {
          change({ enabled: app.permissions.defaultEnabled, generationScope: app.permissions.defaultGenerationScope.slice(), resources: app.permissions.defaultResources.slice() });
        }));
        master.append(permissionActions);
        var scope = el('section', undefined, 'app-permission-card');
        scope.append(el('h4', '应用数据与绑定动作范围'));
        var permissionLabel = root.ConversationProfileSchema.permissionLabel;
        (defaults ? app.permissions.defaultGenerationScope : C.CAPABILITIES).forEach(function (capability) {
          scope.append(checkbox(permissionLabel(capability), draft.generationScope.includes(capability), function (enabled) {
            var selected = draft.generationScope.filter(function (key) { return key !== capability; });
            if (enabled) selected.push(capability); change({ generationScope: selected });
          }));
        });
        permissionDefaults.replaceChildren(el('b', '默认权限：'),
          defaults
            ? '使用应用随包声明，可按需调整。' : '使用系统默认值，可按需调整。');
        content.append(master);
        if (!defaults || app.permissions.defaultGenerationScope.length) content.append(scope);
        if (app.permissions.resourceCatalog.length) content.append(el('h4', '扩展模块权限'));
        var groups = new Map();
        app.permissions.resourceCatalog.forEach(function (item) {
          var module = item.name.split('.')[0];
          if (!groups.has(module)) groups.set(module, []);
          groups.get(module).push(item);
        });
        var ordered = Array.from(groups);
        if (requested.length) ordered.sort(function (left, right) {
          return Number(right[1].some(item => requested.includes(item.name))) - Number(left[1].some(item => requested.includes(item.name)));
        });
        ordered.forEach(function ([group, items]) {
          var panel = el('details', undefined, 'app-permission-scope'); panel.dataset.group = group; panel.open = opened.has(group) || items.some(item => requested.includes(item.name));
          panel.append(el('summary', items[0].group + ' · ' + items.filter(function (item) { return draft.resources.includes(item.name); }).length + '/' + items.length));
          if (items.length > 1) panel.append(checkbox('允许此模块全部权限', items.every(function (item) { return draft.resources.includes(item.name); }), function (enabled) {
            var names = items.map(function (item) { return item.name; });
            change({ resources: draft.resources.filter(function (name) { return !names.includes(name); }).concat(enabled ? names : []) });
          }));
          items.forEach(function (item) {
            var control = checkbox(permissionLabel(item.name), draft.resources.includes(item.name), function (enabled) {
              var selected = draft.resources.filter(function (name) { return name !== item.name; });
              if (enabled) selected.push(item.name); change({ resources: selected });
            });
            panel.append(control);
          });
          content.append(panel);
        });
      }
      await refresh();
    }
    function getEditState() {
      var creating = creation && creation.form.isConnected;
      var editing = editor && editor.container.isConnected;
      var permissionsOpen = permissionView && permissionView.container.isConnected;
      return {
        dirty: !!(creating && Array.from(creation.form.querySelectorAll('input, textarea')).some(function (field) { return field.value !== ''; })
          || editing && editor.dirty || permissionsOpen && permissionView.dirty),
        busy: !!(creating && creation.busy || editing && editor.busy || permissionsOpen && permissionView.busy),
      };
    }

    async function confirmDrawerClose(discard) {
      var editState = getEditState();
      if (editState.busy) { options.toast('正在保存，请稍后再操作'); return false; }
      if (discard !== true && editState.dirty && !await options.confirm('有未保存的修改，是否放弃？')) return false;
      var wasCreating = !!creation;
      editor = null; permissionView = null; creation = null;
      if (wasCreating) draw();
      return true;
    }
    async function edit(appId) {
      if (editor && editor.container.isConnected) { editor.focus(); return; }
      if (!await confirmDrawerClose()) return;
      var loading = el('p', '正在读取草稿…', 'drawer-hint');
      document.getElementById('drawer-title').textContent = '编辑代码';
      document.getElementById('drawer-content').replaceChildren(loading);
      document.getElementById('drawer-actions').replaceChildren(button('取消', function () { options.closeDrawer(); }));
      options.openDrawer();
      var app;
      try { app = await get('/apps/' + appId + '/draft'); }
      catch (error) {
        if (!loading.isConnected || !document.getElementById('drawer').classList.contains('active')) return;
        loading.textContent = error.message || String(error); throw error;
      }
      if (!loading.isConnected || !document.getElementById('drawer').classList.contains('active')) return;
      var readOnly = app.__builtin === true;
      var container = el('div', undefined, 'app-editor'), notice = el('p', '已保存', 'app-editor-notice');
      notice.setAttribute('role', 'status');
      editor = { appId: appId, revision: app.revision, container: container, notice: notice, dirty: false, busy: false, inputGeneration: 0 };
      var activeEditor = editor, name = el('input'), description = el('textarea'), slug = el('input');
      name.type = 'text'; name.required = true; name.maxLength = C.limits.nameLength; name.placeholder = '应用名称，最多 ' + C.limits.nameLength + ' 个字符'; name.value = app.name;
      slug.value = app.slug || '';
      description.rows = 2; description.value = app.description || ''; description.placeholder = '简要说明应用用途';
      function field(label, input, id) {
        var row = el('div', undefined, 'form-row'), caption = el('label', label);
        input.id = id; caption.htmlFor = id; row.append(caption, input); return row;
      }
      var metadata = el('section', undefined, 'app-editor-meta drawer-section');
      metadata.append(el('h4', '应用信息'), field('应用名称', name, 'app-edit-name'), addressField(slug, 'app-edit-slug'));
      var tabs = el('div', undefined, 'app-editor-tabs'), panes = el('div'), inputs = {}, tabButtons = [];
      tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', '源码类型');
      var fields = [['html', 'HTML'], ['css', 'CSS'], ['javascript', 'JavaScript'], ['themeCss', '主题'], ['declarations', '功能与依赖']];
      var declarations = Object.assign({}, app.code); ['html', 'css', 'javascript', 'themeCss', 'description', 'files', 'parameters'].forEach(function (key) { delete declarations[key]; });
      fields.forEach(function (field, index) {
        var input = el('page-code-editor'); input.setAttribute('aria-label', field[1]); input.className = 'app-source'; input.hidden = index !== 0;
        input.setAttribute('language', { html: 'html', css: 'css', javascript: 'javascript', themeCss: 'css', declarations: 'json' }[field[0]]);
        input.rows = 20;
        input.id = 'app-source-' + field[0];
        input.value = field[0] === 'declarations' ? JSON.stringify(declarations, null, 2) : app.code[field[0]];
        if (field[0] === 'declarations') {
          var properties = Object.assign({}, C.codeSchema.properties);
          ['html', 'css', 'javascript', 'themeCss', 'description', 'files', 'parameters'].forEach(function (key) { delete properties[key]; });
          input.schema = { type: 'object', properties: properties, required: C.codeSchema.required.filter(function (key) { return Object.hasOwn(properties, key); }), additionalProperties: false };
        }
        inputs[field[0]] = input; panes.append(input);
        var tab = button(field[1], function () {
          Object.values(inputs).forEach(function (item) { item.hidden = item !== input; });
          tabButtons.forEach(function (item) { item.setAttribute('aria-pressed', String(item === tab)); });
          input.focus();
        });
        tab.className = 'app-editor-tab'; tab.setAttribute('aria-pressed', String(index === 0)); tab.setAttribute('aria-controls', input.id);
        tabButtons.push(tab); tabs.append(tab);
      });
      var fileSources = Object.assign({}, app.code.files), filePane = el('div'), fileSelect = el('select'), fileEditor = el('page-code-editor');
      filePane.id = 'app-source-files'; filePane.hidden = true;
      fileSelect.setAttribute('aria-label', '选择源码文件'); fileEditor.setAttribute('aria-label', '源码文件内容'); fileEditor.rows = 20; fileEditor.className = 'app-source';
      function selectFile() {
        var name = fileSelect.value;
        fileEditor.value = name ? fileSources[name] : ''; fileEditor.readOnly = readOnly || !name;
        fileEditor.setAttribute('language', name.endsWith('.css') ? 'css' : 'javascript');
      }
      function loadFiles(files) {
        var selected = fileSelect.value;
        fileSources = Object.assign({}, files); fileSelect.replaceChildren();
        Object.keys(fileSources).forEach(function (name) { var option = el('option', name); option.value = name; fileSelect.append(option); });
        if (!fileSelect.childElementCount) { var empty = el('option', '暂无源码文件'); empty.value = ''; fileSelect.append(empty); }
        if (Object.prototype.hasOwnProperty.call(fileSources, selected)) fileSelect.value = selected;
        selectFile();
      }
      fileSelect.onchange = selectFile;
      fileEditor.addEventListener('input', function () { if (fileSelect.value) fileSources[fileSelect.value] = fileEditor.value; });
      var fileActions = el('div', undefined, 'form-row app-actions app-source-file-actions');
      var addFile = button('新增文件', async function () {
        var name = await options.prompt('源码文件名，例如 helpers.js 或 layout.css'); if (name === null) return;
        name = C.sourceFileName(name.trim());
        if (Object.prototype.hasOwnProperty.call(fileSources, name)) throw new Error('文件已存在');
        fileSources[name] = ''; loadFiles(fileSources); fileSelect.value = name; selectFile(); markDirty();
      }); addFile.className = 'btn-primary';
      var removeFile = button('删除文件', async function () {
        var name = fileSelect.value; if (!name || !await options.confirm('删除源码文件 ' + name + '？请同时移除对它的引用。')) return;
        delete fileSources[name]; loadFiles(fileSources); markDirty();
      }); removeFile.className = 'btn-danger';
      fileActions.append(fileSelect, addFile, removeFile);
      filePane.append(fileActions, fileEditor); filePane.focus = function () { fileEditor.focus(); }; inputs.files = filePane; panes.append(filePane); loadFiles(fileSources);
      var fileTab = button('源码文件', function () {
        Object.values(inputs).forEach(function (item) { item.hidden = item !== filePane; });
        tabButtons.forEach(function (item) { item.setAttribute('aria-pressed', String(item === fileTab)); }); filePane.focus();
      });
      fileTab.className = 'app-editor-tab'; fileTab.setAttribute('aria-pressed', 'false'); fileTab.setAttribute('aria-controls', filePane.id); tabButtons.push(fileTab); tabs.append(fileTab);
      var parameterPane = el('div', undefined, 'app-parameters'), parameterStatus = el('p', undefined, 'app-parameter-status');
      var parameterOverview = drawerGuide('参数说明', []), parameterOverviewTitle = parameterOverview.querySelector('summary');
      var parameterDetails = parameterOverview.querySelector('.drawer-guide-content'); parameterDetails.classList.add('app-parameter-content');
      var parameterEditor = el('page-code-editor');
      parameterPane.id = 'app-source-parameters'; parameterPane.hidden = true; parameterPane.tabIndex = -1;
      parameterStatus.setAttribute('role', 'status');
      parameterEditor.setAttribute('language', 'json'); parameterEditor.setAttribute('aria-label', '启动参数声明'); parameterEditor.className = 'app-source';
      parameterEditor.schema = C.parameterSchema; parameterEditor.readOnly = readOnly;
      var parameterNone = button('重置为空参数', function () { loadParameters(C.noParameters()); markDirty(); });
      parameterNone.className = 'btn-small'; parameterNone.hidden = readOnly; parameterNone.disabled = readOnly;
      function renderParameters() {
        parameterDetails.replaceChildren(); parameterOverview.hidden = true; parameterStatus.hidden = true;
        parameterNone.hidden = readOnly; parameterStatus.classList.remove('error');
        try {
          var parameters = C.validateParameters({ parameters: JSON.parse(parameterEditor.value), files: fileSources });
          parameterNone.hidden = readOnly || parameters.mode === 'none';
          var names = Object.keys(parameters.schema.properties);
          parameterOverviewTitle.textContent = '参数说明（' + names.length + ' 项）'; parameterOverview.hidden = false;
          parameterDetails.append(el('p', parameters.description));
          if (parameters.mode === 'none') return;
          var fieldTable = el('table'), fieldHead = el('thead'), fieldHeader = el('tr'), fieldBody = el('tbody');
          fieldTable.setAttribute('aria-label', '接收的启动参数');
          ['参数', '类型', '必填', '用途'].forEach(function (label) { var cell = el('th', label); cell.scope = 'col'; fieldHeader.append(cell); });
          fieldHead.append(fieldHeader);
          function appendParameterField(path, schema, required, binding) {
            var property = schema && typeof schema === 'object' && !Array.isArray(schema) ? schema : {};
            var row = el('tr'), fieldName = el('td');
            var type = Array.isArray(property.type) ? property.type.join(' | ') : property.type || '见声明';
            fieldName.append(el('code', path));
            row.append(fieldName, el('td', type), el('td', required),
              el('td', (property.description || '—') + (binding ? ' → 控件 #' + binding : '')));
            fieldBody.append(row);
            var properties = property.properties;
            if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
              Object.keys(properties).forEach(function (name) {
                var required = Array.isArray(property.required) && property.required.includes(name);
                appendParameterField(path + '.' + name, properties[name], required ? '父级内必填' : '否');
              });
            }
            if (property.items && typeof property.items === 'object' && !Array.isArray(property.items)) {
              appendParameterField(path + '[]', property.items, '—');
            }
            if (property.additionalProperties && typeof property.additionalProperties === 'object' && !Array.isArray(property.additionalProperties)) {
              appendParameterField(path + '[key]', property.additionalProperties, '—');
            }
          }
          names.forEach(function (name) {
            appendParameterField(name, parameters.schema.properties[name], (parameters.schema.required || []).includes(name) ? '是' : '否',
              parameters.mode === 'form' ? parameters.bindings[name] : undefined);
          });
          parameterOverviewTitle.textContent = '参数说明（' + fieldBody.childElementCount + ' 项）';
          fieldTable.append(fieldHead, fieldBody);
          var fieldContainer = el('div', undefined, 'app-parameter-fields'); fieldContainer.append(fieldTable);
          parameterDetails.append(fieldContainer, el('h4', '处理方式'));
          if (parameters.mode === 'module') {
            parameterDetails.append(el('p', '参数由 ' + parameters.module + ' 的 applyParameters(input) 处理，文件见“源码文件”页签。', 'form-help'));
          } else if (parameters.mode === 'form') parameterDetails.append(el('p', '处理顺序：校验参数 → 等待页面初始化 → 按 bindings 填入控件。', 'form-help'));
          var example = el('pre'); example.textContent = 'POST /apps/' + appId + '/open\n' + JSON.stringify({ input: parameters.example }, null, 2);
          parameterDetails.append(el('h4', '调用示例'), example);
        } catch (error) { parameterStatus.textContent = '参数声明有误：' + error.message; parameterStatus.hidden = false; parameterStatus.classList.add('error'); }
      }
      function loadParameters(parameters) { parameterEditor.value = JSON.stringify(parameters ?? C.noParameters(), null, 2); renderParameters(); }
      parameterPane.append(parameterStatus, parameterOverview, parameterEditor, parameterNone);
      inputs.parameters = parameterPane; panes.append(parameterPane);
      parameterEditor.addEventListener('input', renderParameters); fileEditor.addEventListener('input', renderParameters);
      var parameterTab = button('启动参数', function () {
        renderParameters();
        Object.values(inputs).forEach(function (item) { item.hidden = item !== parameterPane; });
        tabButtons.forEach(function (item) { item.setAttribute('aria-pressed', String(item === parameterTab)); }); parameterPane.focus();
      });
      parameterTab.className = 'app-editor-tab'; parameterTab.setAttribute('aria-pressed', 'false'); parameterTab.setAttribute('aria-controls', parameterPane.id); tabButtons.push(parameterTab); tabs.append(parameterTab);
      loadParameters(app.code.parameters);
      function report(message, error) { notice.textContent = message; notice.classList.toggle('error', !!error); }
      function markDirty() {
        if (readOnly) return;
        activeEditor.dirty = true; activeEditor.inputGeneration++;
        if (!activeEditor.busy) report('有变更未保存');
      }
      [name, slug, description].forEach(function (input) { input.addEventListener('input', markDirty); });
      panes.addEventListener('input', markDirty);
      activeEditor.focus = function () { options.openDrawer(); Object.values(inputs).find(function (input) { return !input.hidden; }).focus(); };
      var review = el('section', undefined, 'app-editor-review'); review.hidden = true;
      var asset = el('input'); asset.type = 'file'; asset.accept = 'image/*,.woff,.woff2,.ttf,.otf';
      var controls = [];
      async function runBusy(message, action) {
        if (editor !== activeEditor || activeEditor.busy) return;
        activeEditor.busy = true; report(message);
        controls.forEach(function (control) { control.disabled = true; }); asset.disabled = true;
        review.querySelectorAll('button').forEach(function (control) { control.disabled = true; });
        try { await action(); }
        catch (error) {
          if (error.code === 'REVISION_CONFLICT') refresh.hidden = false;
          report(root.ConversationProfileSchema.resourceErrorText(error), true); throw error;
        }
        finally {
          activeEditor.busy = false; controls.forEach(function (control) { control.disabled = false; }); asset.disabled = false;
          review.querySelectorAll('button').forEach(function (control) { control.disabled = false; });
          if (activeEditor.dirty && !notice.classList.contains('error')) report('有变更未保存');
        }
      }
      var save = button('保存草稿', function () {
        name.value = name.value.trim();
        if (name.value.length > C.limits.nameLength) { options.toast('应用名称最多 ' + C.limits.nameLength + ' 个字符', true); name.focus(); return; }
        if (!name.reportValidity()) return;
        return runBusy('正在保存草稿…', async function () {
          slug.value = C.slug(slug.value) || '';
          review.hidden = true;
          var fields = { description: description.value }, inputGeneration = activeEditor.inputGeneration, savedRevision = activeEditor.revision;
          var metadata = { name: name.value, slug: slug.value, description: description.value };
          ['html', 'css', 'javascript', 'themeCss'].forEach(function (key) { fields[key] = inputs[key].value; });
          fields.parameters = JSON.parse(parameterEditor.value) ?? C.noParameters();
          fields.files = Object.assign({}, fileSources);
          var code = await root.AppBackup.work('prepare-code', { declarations: inputs.declarations.value, fields: fields, scope: app.permissions.generationScope });
          var current = unwrap(await client.put('/apps/' + appId + '/draft', Object.assign(metadata, { code: code }), { preconditions: { ifMatch: '"' + savedRevision + '"' } }));
          activeEditor.revision = current.revision; activeEditor.dirty = activeEditor.inputGeneration !== inputGeneration; app = current;
          refresh.hidden = true;
          report(activeEditor.dirty ? '有变更未保存' : '已保存'); await render();
        });
      });
      save.className = 'btn-primary';
      var preview = button('打开预览', function () {
        return runBusy('正在打开预览…', async function () {
          await manage('open', { appId: appId, slot: 'draft' }); report('已打开预览');
        });
      });
      var publishButton = button('发布', function () {
        return runBusy('正在发布…', async function () {
          review.hidden = true;
          var current = unwrap(await client.post('/apps/' + appId + '/publish', {}, { preconditions: { ifMatch: '"' + activeEditor.revision + '"' } }));
          refresh.hidden = true;
          activeEditor.revision = current.revision; app = current; report('已发布'); await render();
        });
      });
      var refresh = button('查看最新代码', function () {
        return runBusy('正在读取最新草稿…', async function () {
          var current = await get('/apps/' + appId + '/draft'), external = el('page-code-editor');
          external.className = 'app-source'; external.readOnly = true; external.setAttribute('language', 'json'); external.rows = 20;
          external.setAttribute('aria-label', '外部最新源码');
          external.value = JSON.stringify({ name: current.name, slug: current.slug || '', description: current.description, code: current.code }, null, 2);
          var reviewActions = el('div', undefined, 'app-actions');
          reviewActions.append(
            button('保留输入，采用最新版本', function () {
              if (activeEditor.busy || editor !== activeEditor) return;
              activeEditor.revision = current.revision; activeEditor.dirty = true; app = current;
              refresh.hidden = true;
              report('有变更未保存'); review.hidden = true;
            }),
            button('载入最新草稿', async function () {
              if (activeEditor.busy || editor !== activeEditor) return;
              if (activeEditor.dirty && !await options.confirm('确认放弃当前未保存输入，载入上述最新草稿？')) return;
              name.value = current.name; slug.value = current.slug || ''; description.value = current.description || '';
              var declarations = Object.assign({}, current.code);
              ['html', 'css', 'javascript', 'themeCss'].forEach(function (key) { inputs[key].value = current.code[key]; delete declarations[key]; });
              delete declarations.description;
              delete declarations.files; loadFiles(current.code.files);
              delete declarations.parameters; loadParameters(current.code.parameters);
              inputs.declarations.value = JSON.stringify(declarations, null, 2);
              activeEditor.inputGeneration++;
              refresh.hidden = true;
              activeEditor.revision = current.revision; activeEditor.dirty = false; app = current; report('已载入最新草稿。'); review.hidden = true;
            }), button('收起', function () { review.hidden = true; }));
          review.replaceChildren(el('h4', '核对最新草稿 · ' + current.name), el('p', '原编辑器输入仍保留。可复制需要合并的内容，再选择保留输入或载入最新草稿。', 'form-help'), external, reviewActions);
          review.hidden = false; report('已读取最新草稿，请核对下方内容。'); review.scrollIntoView({ block: 'start' });
        });
      });
      refresh.className = 'btn-small'; refresh.hidden = true;
      activeEditor.showExternalChange = function () {
        refresh.hidden = false;
        report('代码已在其他位置更新' + (activeEditor.dirty ? ' · 有变更未保存' : ''));
      };
      controls.push(save, preview, publishButton, refresh);
      var status = el('div', undefined, 'app-editor-status'); status.append(notice, refresh);
      asset.onchange = async function () {
        var file = asset.files[0]; if (!file) return;
        try {
          await runBusy('正在保存主题资源…', async function () {
            review.hidden = true;
            var current = await root.AppBackup.work('asset', { appId: appId, revision: activeEditor.revision, name: file.name, file: file });
            activeEditor.revision = current.revision;
            refresh.hidden = true;
            await manage('content-committed', { appId: appId, revision: current.revision });
            report('主题资源已保存：app-asset:assets/' + file.name + '。当前代码输入仍保留，需单独保存。');
          });
        } catch (error) { fail(error); }
        asset.value = '';
      };
      var assetRow = field('主题图片和字体', asset, 'app-edit-asset');
      metadata.append(assetRow, field('应用描述', description, 'app-edit-description'));
      var source = el('section', undefined, 'drawer-section'); source.append(el('h4', '应用源码'), tabs, panes);
      container.append(drawerGuide('代码编辑说明', [
        ['应用别名', appAddressHelp],
        ['保存与发布', '保存写入草稿，预览查看效果；发布后更新应用入口。'],
        ['主题资源', '文件名限字母、数字、点、横线或下划线。上传即保存，用 app-asset:assets/文件名 引用；代码需另存。'],
        ['启动参数', '默认无参数，按需配置字段和处理方式。'],
      ]), metadata, source, review);
      document.getElementById('drawer-title').textContent = app.name + ' · 编辑代码';
      document.getElementById('drawer-content').replaceChildren(container);
      document.getElementById('drawer-actions').replaceChildren(save, preview, publishButton, status);
      if (readOnly) {
        [name, slug, description, asset, addFile, removeFile].forEach(function (control) { control.disabled = true; });
        container.querySelectorAll('page-code-editor').forEach(function (control) { control.readOnly = true; });
        assetRow.hidden = true;
        document.getElementById('drawer-title').textContent = app.name + ' · 查看源码';
        document.getElementById('drawer-actions').replaceChildren(button('关闭', function () { options.closeDrawer(); }));
        parameterTab.click();
      }
      activeEditor.focus();
    }
    function onChanged(event) {
      if (event.type !== 'APP_CHANGED') return;
      if (event.change === 'deleted') writeLayout([], function (next) {
        ['order', 'favorites'].forEach(function (key) { next[key] = next[key].filter(function (id) { return id !== event.appId; }); });
      }).catch(fail);
      if (permissionView && event.appId === permissionView.appId && !document.hidden) permissionView.refresh();
      if (editor && !editor.busy && event.appId === editor.appId && event.revision && event.revision !== editor.revision) editor.showExternalChange();
      if (options.isActive() && !document.hidden) render().catch(fail);
    }
    function onLayoutChanged(changes, area) {
      if (area !== 'local' || disposed) return;
      var settingsChange = options.compact && changes[root.PageAgentSystemSettings.SETTINGS_KEY];
      if (!changes[layoutKey] && !settingsChange) return;
      if (changes[layoutKey]) layout = normalizeLayout(changes[layoutKey].newValue);
      if (settingsChange) sidebarFavoritesOnly = root.PageAgentSystemSettings.normalize(settingsChange.newValue).sidebarAppsFavoritesOnly;
      if (options.isActive() && !document.hidden) draw();
    }
    function visible() {
      if (document.hidden) return;
      if (permissionView) permissionView.refresh();
      if (options.isActive()) render().catch(fail);
      var currentEditor = editor;
      if (currentEditor) get('/apps/' + currentEditor.appId).then(function (app) {
        if (editor === currentEditor && !currentEditor.busy && app.revision !== currentEditor.revision) currentEditor.showExternalChange();
      }).catch(function (error) { if (editor === currentEditor && !currentEditor.busy) currentEditor.notice.textContent = error.message + '，当前输入仍保留'; });
    }
    var usageTimer = setInterval(function () {
      if (document.hidden || !options.isActive()) return;
      catalog.querySelectorAll('time.app-card-last-used').forEach(function (node) { node.textContent = lastOpened(Date.parse(node.dateTime)); });
    }, 60000);
    chrome.runtime.onMessage.addListener(onChanged); document.addEventListener('visibilitychange', visible);
    chrome.storage.onChanged.addListener(onLayoutChanged);
    return { render: render, edit: edit, permissions: permissions, manage: manage,
      openManagement: function (appId) { return get('/apps/' + appId).then(showManagement); },
      getEditState: getEditState,
      confirmDrawerClose: confirmDrawerClose, destroy: function () {
      disposed = true; sequence++; endDrag();
      clearInterval(usageTimer);
      chrome.runtime.onMessage.removeListener(onChanged); document.removeEventListener('visibilitychange', visible);
      chrome.storage.onChanged.removeListener(onLayoutChanged);
      editor = null; permissionView = null;
    } };
  }
  root.OptionsAppController = Object.freeze({ create: create });
})(globalThis);
