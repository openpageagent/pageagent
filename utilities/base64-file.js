export function base64Source(input) {
  const source = input.trimStart();
  if (!/^data:/i.test(source)) return { encoded: source, declared: '' };
  const comma = source.indexOf(',');
  if (comma > 4096) throw new Error('data URL 头部最多 4096 个字符');
  const header = comma < 0 ? null : /^data:([^;,\s]*)(?:;[^;,]+)*;base64$/i.exec(source.slice(0, comma));
  if (!header) throw new Error('请输入包含 ;base64, 的 data URL');
  return { encoded: source.slice(comma + 1), declared: header[1].toLowerCase() };
}

export function decodedType(bytes, declared) {
  const header = Array.from(bytes.subarray(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
  let type = header.startsWith('255044462d') ? ['application/pdf', 'pdf']
    : header.startsWith('89504e470d0a1a0a') ? ['image/png', 'png']
    : header.startsWith('ffd8ff') ? ['image/jpeg', 'jpg']
    : /^47494638(37|39)61/.test(header) ? ['image/gif', 'gif']
    : /^52494646........57454250/.test(header) ? ['image/webp', 'webp']
    : /^52494646........57415645/.test(header) ? ['audio/wav', 'wav']
    : /^504b(0304|0506|0708)/.test(header) ? ['application/zip', 'zip']
    : header.startsWith('1f8b08') ? ['application/gzip', 'gz']
    : header.startsWith('377abcaf271c') ? ['application/x-7z-compressed', '7z']
    : header.startsWith('494433') ? ['audio/mpeg', 'mp3'] : null;
  if (!type && bytes.length <= 65536 && (!declared || declared.startsWith('text/') || ['application/json', 'application/xml', 'application/octet-stream'].includes(declared))) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) {
        type = declared === 'application/json' ? [declared, 'json'] : declared === 'text/csv' ? [declared, 'csv'] : ['text/plain', 'txt'];
      }
    } catch {}
  }
  const [mime, extension] = type || ['application/octet-stream', 'bin'];
  return { mime, filename: 'decoded.' + extension };
}
