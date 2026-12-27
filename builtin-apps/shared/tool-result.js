export function fileBlob(file) {
  if (file.content instanceof Blob) return file.content;
  const bytes = file.encoding === 'base64' ? Uint8Array.from(atob(file.content), char => char.charCodeAt(0)) : file.content;
  return new Blob([bytes], { type: file.mime });
}

function imagePixels(bytes, mime) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (mime === 'image/png' && bytes.length >= 24 && view.getUint32(12) === 0x49484452) return view.getUint32(16) * view.getUint32(20);
  if (mime === 'image/gif' && bytes.length >= 10) return view.getUint16(6, true) * view.getUint16(8, true);
  if (mime === 'image/webp' && bytes.length >= 30) {
    const kind = String.fromCharCode(...bytes.subarray(12, 16));
    if (kind === 'VP8X') return (1 + (view.getUint32(24, true) & 0xffffff)) * (1 + (view.getUint32(26, true) >>> 8));
    if (kind === 'VP8 ') return (view.getUint16(26, true) & 16383) * (view.getUint16(28, true) & 16383);
    if (kind === 'VP8L') return (1 + (view.getUint32(21, true) & 16383)) * (1 + ((view.getUint32(21, true) >>> 14) & 16383));
  }
  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset < 1048576 && offset + 9 <= bytes.length && bytes[offset] === 255) {
      const marker = bytes[offset + 1];
      if (marker === 255) { offset++; continue; }
      if ([192, 193, 194].includes(marker)) return view.getUint16(offset + 5) * view.getUint16(offset + 7);
      const length = view.getUint16(offset + 2);
      if (length < 2 || marker === 218) break;
      offset += length + 2;
    }
  }
  return 0;
}

export function showDecodedFile(file, preview, editor) {
  const bytes = file.content instanceof Uint8Array ? file.content : Uint8Array.from(atob(file.content), char => char.charCodeAt(0));
  const blob = new Blob([bytes], { type: file.mime });
  file.content = blob;
  delete file.encoding;
  const summary = file.filename + ' · ' + file.mime + ' · ' + bytes.length.toLocaleString() + ' 字节';
  const textual = ['text/plain', 'text/csv', 'application/json'].includes(file.mime);
  editor.hidden = !textual;
  preview.hidden = textual;
  if (textual) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    editor.value = text;
    return { summary, text, url: null };
  }
  const caption = document.createElement('span'); caption.textContent = summary;
  preview.append(caption);
  const image = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mime);
  if (!image && file.mime !== 'application/pdf') return { summary, url: null };
  const pixels = image ? imagePixels(bytes, file.mime) : 0;
  if (image && (!pixels || pixels > 16777216)) {
    caption.textContent = summary + ' · 尺寸未知或超出打开上限，请下载查看'; return { summary, url: null };
  }
  const url = URL.createObjectURL(blob);
  if (image && pixels <= 4194304) {
    const picture = document.createElement('img'); picture.alt = file.filename; picture.decoding = 'async';
    picture.addEventListener('error', () => { picture.remove(); caption.textContent = summary + ' · 预览失败，可下载原文件'; }, { once: true });
    picture.src = url; preview.prepend(picture);
  } else {
    const open = document.createElement('a'); open.href = url; open.target = '_blank'; open.rel = 'noopener noreferrer';
    open.textContent = image ? '打开原图' : '打开 PDF'; preview.append(open);
  }
  return { summary, url };
}
