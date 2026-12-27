import { base64Source, decodedType } from '/utilities/base64-file.js';

const inputLimit = 16 * 1024 * 1024;
const chunkSize = 256 * 1024;

async function decodeFile(input, current) {
  const { revision } = await PageAgent.ready;
  await PageAgent.refresh();
  if (!current()) return;
  const { slot } = AppContract.parsePath(location.pathname);
  const { encoded, declared } = base64Source(input);
  const buffer = new Uint8Array(Math.floor(encoded.length * 3 / 4));
  let written = 0, carry = '', padded = false;
  for (let start = 0; start < encoded.length; start += chunkSize) {
    if (start) await new Promise(resolve => setTimeout(resolve, 0));
    if (!current()) return;
    if (PageAgent.state.slots[slot]?.revision !== revision) throw new Error('应用已更新，请重新加载页面');
    const part = carry + encoded.slice(start, start + chunkSize).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (padded && part) throw new Error('Base64 填充后不能有其他内容');
    const end = start + chunkSize >= encoded.length ? part.length : part.length - part.length % 4;
    carry = part.slice(end);
    if (!end) continue;
    const block = part.slice(0, end);
    padded = block.includes('=');
    if (padded && (end % 4 || carry)) throw new Error('Base64 填充不正确');
    let binary;
    try { binary = atob(block); }
    catch { throw new Error('Base64 格式或填充不正确'); }
    for (let index = 0; index < binary.length; index++) buffer[written++] = binary.charCodeAt(index);
  }
  if (!written) throw new Error('Base64 内容为空');
  const bytes = buffer.subarray(0, written);
  return { ...decodedType(bytes, declared), content: bytes };
}

export function createBase64Input(editor, enabled, changed) {
  let source = '', reader = null;
  const panel = document.createElement('div'), summary = document.createElement('span'), reset = document.createElement('button');
  panel.className = 'base64-source'; panel.hidden = true; panel.tabIndex = 0;
  reset.type = 'button'; reset.textContent = '清空';
  reset.addEventListener('click', () => { clear(); changed(); editor.focus(); });
  panel.append(summary, reset); editor.after(panel);
  function clear() {
    reader?.abort(); reader = null;
    if (source) { panel.hidden = true; editor.hidden = false; }
    source = '';
  }
  function load(value) {
    clear();
    if (value.length <= 65536) { editor.value = value; changed(); return; }
    editor.value = '';
    if (value.length > inputLimit) { changed('Base64 输入超过 16,777,216 字符，未载入', true); return; }
    source = value; editor.hidden = true; panel.hidden = false;
    summary.textContent = 'Base64 · ' + value.length.toLocaleString() + ' 个字符 · 可粘贴替换';
    panel.focus({ preventScroll: true });
    changed();
  }
  function read(file) {
    clear(); editor.value = '';
    if (file.size > inputLimit) { changed('Base64 文本文件最多 16 MiB，未载入', true); return; }
    const pending = new FileReader(); reader = pending;
    changed('正在读取 Base64 文件…');
    pending.onload = () => {
      if (reader !== pending) return;
      reader = null;
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(pending.result); }
      catch { changed('请选择 UTF-8 编码的 Base64 文本文件', true); return; }
      if (!text) { changed('Base64 文件为空', true); return; }
      load(text);
    };
    pending.onerror = () => { if (reader === pending) { reader = null; changed('无法读取 Base64 文件', true); } };
    try { pending.readAsArrayBuffer(file); }
    catch { reader = null; changed('无法读取 Base64 文件', true); }
  }
  editor.parentElement.addEventListener('paste', event => {
    if (!enabled() || editor.disabled || editor.readOnly || event.target !== editor && !panel.contains(event.target)) return;
    const text = event.clipboardData?.getData('text/plain');
    if (!text || text.length <= 65536 && !source) return;
    event.preventDefault(); event.stopPropagation(); load(text);
    if (!source) editor.focus();
  }, true);
  editor.addEventListener('input', event => {
    if (!enabled()) return;
    clear();
    if (editor.value.length <= 65536) return;
    event.stopImmediatePropagation(); load(editor.value);
  }, true);
  panel.addEventListener('keydown', event => {
    if (!source || !['Backspace', 'Delete'].includes(event.key)) return;
    event.preventDefault(); reset.click();
  }, true);
  return { clear, load, read, get length() { return source.length; }, get reading() { return !!reader; }, decode: current => decodeFile(source, current) };
}
