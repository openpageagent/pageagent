import { copyText } from './feedback.js';

const names = {
  connectionId: 'MCP 连接 ID', profileId: '服务连接 ID', sql: 'SQL', params: '参数数组', maxRows: '最多返回行数',
  jql: 'JQL', cql: 'CQL', issueKey: '工单键', pageId: '页面 ID', folder: '文件夹', job: '任务路径', buildNumber: '构建号', queueId: '队列 ID',
  project: '项目 ID 或路径', iid: '合并请求 IID', pipelineId: '流水线 ID', ref: '分支或标签', jobId: '作业 ID', state: '状态',
  key: '完整键名', pattern: '匹配模式', prefix: '前缀', versionId: '版本 ID', encoding: '编码', search: '搜索词',
  page: '页码', perPage: '每页数量', count: '扫描数量', maxResults: '结果数', limit: '数量上限', maxKeys: '最多返回对象数',
  startAt: '起始位置', start: '偏移量', nextPageToken: '下一页令牌', cursor: '游标', continuationToken: '续传令牌'
};

export function pluginTabs(container, tools, tab) {
  const groups = new Map();
  for (const tool of tools) {
    if (!groups.has(tool.pluginId)) groups.set(tool.pluginId, []);
    groups.get(tool.pluginId).push(tool);
  }
  for (const [id, items] of groups) {
    const group = document.createElement('div'), heading = document.createElement('span'), actions = document.createElement('div');
    group.className = 'plugin-group'; group.setAttribute('role', 'presentation');
    const prefix = items.find(item => item.id === id + '.connections')?.label.replace(/ 连接$/, '') || id;
    heading.textContent = prefix.split(' ')[0];
    heading.setAttribute('aria-hidden', 'true'); group.append(heading, actions);
    for (const item of items) {
      const label = String(item.label);
      const button = tab(item, label.startsWith(prefix + ' ') ? label.slice(prefix.length).replace(/^\s*·?\s*/, '') || label : label);
      button.setAttribute('aria-label', heading.textContent + ' · ' + button.textContent);
      actions.append(button);
    }
    container.append(group);
  }
}

export function createPluginForm(tool, editor, changed, report, previous) {
  const schema = tool.inputSchema, required = new Set(Array.isArray(schema.required) ? schema.required : []), fields = new Map();
  const panel = document.createElement('div'), form = document.createElement('div'), toggle = document.createElement('button');
  panel.className = 'plugin-panel'; form.className = 'plugin-fields'; toggle.type = 'button'; toggle.textContent = '编辑 JSON';
  if (tool.description && !String(tool.label).endsWith(tool.description)) {
    const description = document.createElement('p'); description.className = 'section-desc'; description.textContent = tool.description;
    panel.append(description);
  }
  panel.append(toggle, form); editor.before(panel);
  const profiles = document.createElement('datalist'); profiles.id = 'plugin-profiles'; panel.append(profiles);
  const controls = Object.entries(schema.properties || {});
  for (const [key, definition] of controls) {
    const spec = definition || {};
    const label = document.createElement('label'), caption = document.createElement('span');
    const title = spec.title || (Object.hasOwn(names, key) ? names[key] : key);
    const choices = Array.isArray(spec.enum) ? spec.enum : spec.type === 'boolean' ? [true, false] : null;
    const json = !choices && !['string', 'integer', 'number'].includes(spec.type);
    const multiline = json || ['sql', 'jql', 'cql'].includes(key);
    const control = document.createElement(choices ? 'select' : multiline ? 'textarea' : 'input');
    caption.textContent = title + (required.has(key) ? ' *' : '');
    label.title = [key, spec.description].filter(Boolean).join(' · '); label.classList.toggle('wide', multiline);
    control.required = required.has(key); control.autocomplete = 'off'; control.spellcheck = false;
    if (choices) {
      control.add(new Option('请选择', ''));
      for (const value of choices) control.add(new Option(String(value), JSON.stringify(value)));
    } else {
      control.placeholder = spec.description || (json ? 'JSON' : key);
      if (multiline) control.rows = key === 'sql' ? 6 : 3;
      if (['integer', 'number'].includes(spec.type)) {
        control.type = 'number'; control.step = spec.type === 'integer' ? '1' : 'any';
        if (spec.minimum != null) control.min = spec.minimum;
        if (spec.maximum != null) control.max = spec.maximum;
      } else if (spec.type === 'string') {
        if (spec.maxLength != null) control.maxLength = spec.maxLength;
        if (spec.minLength != null) control.minLength = spec.minLength;
        if (spec.pattern) control.pattern = spec.pattern;
      }
    }
    if (spec.default !== undefined) control.value = choices || json ? JSON.stringify(spec.default) : spec.default;
    if (key === 'profileId') control.setAttribute('list', profiles.id);
    if (previous && ['connectionId', 'profileId'].includes(key)) control.value = previous.fields.get(key)?.control.value || '';
    fields.set(key, { control, title, json, choices }); label.append(caption, control); form.append(label);
  }
  if (previous) profiles.append(...previous.profiles.children);
  const details = document.createElement('details'), summary = document.createElement('summary'), contract = document.createElement('pre');
  details.hidden = true; summary.textContent = '参数定义'; contract.textContent = JSON.stringify(schema, null, 2);
  details.append(summary, contract); panel.append(details);
  form.addEventListener('input', event => {
    if (event.target === fields.get('connectionId')?.control) {
      profiles.replaceChildren();
      if (fields.has('profileId')) fields.get('profileId').control.value = '';
    }
    changed();
  });
  function read(validate = true, useRaw = form.hidden) {
    if (useRaw) {
      const input = JSON.parse(editor.value.trim() || '{}');
      if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('插件输入须为 JSON 对象');
      return input;
    }
    const input = Object.create(null);
    for (const [key, { control, title, choices, json }] of fields) {
      if (validate && !control.reportValidity()) throw new Error('请检查' + title + ' · ' + control.validationMessage);
      if (!control.value) continue;
      try { input[key] = choices || json ? JSON.parse(control.value) : control.type === 'number' ? control.valueAsNumber : control.value; }
      catch { control.focus(); throw new Error(title + ' 需要有效的 JSON'); }
    }
    return input;
  }
  const raw = value => {
    form.hidden = true; details.hidden = false; editor.hidden = false; editor.value = value; toggle.textContent = '使用表单'; profiles.replaceChildren();
  };
  toggle.addEventListener('click', () => {
    try {
      const input = read(false);
      if (form.hidden) {
        if (Object.keys(input).some(key => !fields.has(key))) throw new Error('含表单未定义的字段，请使用 JSON 模式');
        for (const [key, { control, choices, json }] of fields) {
          const value = Object.hasOwn(input, key) ? input[key] : undefined;
          control.value = value === undefined ? '' : choices || json ? JSON.stringify(value) : value;
        }
        const converted = read(false, false);
        if (Object.keys(input).some(key => JSON.stringify(input[key]) !== JSON.stringify(converted[key]))) {
          throw new Error('字段值无法完整转入表单，请继续使用 JSON');
        }
        form.hidden = false;
        editor.hidden = details.hidden = true; toggle.textContent = '编辑 JSON'; form.querySelector('input, select, textarea')?.focus();
      } else { raw(JSON.stringify(input, null, 2)); editor.focus(); }
      changed();
    } catch (error) { report(error.message, true); }
  });
  editor.hidden = true;
  if (!fields.size) { raw('{}'); toggle.hidden = true; }
  return { panel, fields, profiles, read, raw, form };
}

export function pluginResult(tool, value, plugin, target) {
  const actions = document.createElement('span'); actions.className = 'app-actions'; actions.id = 'plugin-actions';
  const add = (title, action) => {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = title;
    button.addEventListener('click', action); actions.append(button);
  };
  if (tool.id === tool.pluginId + '.connections' && Array.isArray(value?.items)) {
    plugin.profiles.replaceChildren();
    for (const item of value.items) if (item?.enabled && typeof item.id === 'string') plugin.profiles.append(new Option(item.name || item.id, item.id));
  }
  if (Array.isArray(value?.rows) && value.rows.length) add('复制数据行', () => copyText(JSON.stringify(value.rows, null, 2)));
  if (typeof value?.text === 'string') add('复制正文', () => copyText(value.text));
  if (tool.id === 's3.get' && typeof value?.content === 'string') add(value.encoding === 'base64' ? '复制 Base64' : '复制内容', () => copyText(value.content));
  if (tool.id === 'redis.get' && typeof value?.value === 'string') add('复制值', () => copyText(value.value));
  if (!plugin.form.hidden && value) {
    const page = {
      page: value.nextPage, nextPageToken: value.nextPageToken, continuationToken: value.nextContinuationToken,
      cursor: tool.pluginId === 'redis' ? (String(value.cursor) !== '0' ? value.cursor : null) : value.nextCursor,
      start: value.hasMore === false ? null : value.nextStart,
      startAt: value.startAt + value.maxResults < value.total ? value.startAt + value.maxResults : null
    };
    for (const [key, next] of Object.entries(page)) {
      const control = plugin.fields.get(key)?.control;
      if (!control || !['string', 'number'].includes(typeof next) || !String(next)) continue;
      add(tool.id === 'jenkins.log' ? '填入后续偏移量' : '填入下一页', () => {
        control.value = next; control.dispatchEvent(new Event('input', { bubbles: true })); control.focus();
      });
      break;
    }
  }
  if (actions.childElementCount) target.append(actions);
  const list = [value?.rows, value?.items, value?.issues, value?.results, value?.jobs, value?.keys, value?.entries, value?.transitions, value].find(Array.isArray);
  return (list ? '返回 ' + list.length + ' 条' : '执行完成') + (value?.truncated ? ' · 结果已截断' : '');
}
