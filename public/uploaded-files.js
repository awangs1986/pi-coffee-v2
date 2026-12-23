// Shared with the Host so issued attachment manifests and wire prompts match.
export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
export function uploadManifest(files) {
  return files.length ? '\n\n[已上传到工作目录的文件]\n' +
    files.map(f => '- ' + f.path + ' (' + formatBytes(f.size) + ')').join('\n') : '';
}

// Inert upload references only; fresh scoped URLs are resolved by the caller.
export function splitUploadedFilesText(rawText, downloadUrl = () => undefined) {
  const text = String(rawText || '');
  const marker = '\n\n[已上传到工作目录的文件]\n';
  const cut = text.indexOf(marker);
  if (cut < 0) return { text, files: [] };
  const body = text.slice(0, cut);
  const tail = text.slice(cut + marker.length);
  const files = [];
  for (const line of tail.split('\n')) {
    const match = /^- (.+?)(?: \(([^()]+)\))?$/.exec(line.trim());
    if (!match) continue;
    const path = match[1].trim();
    const name = path.split('/').pop() || path;
    const sizeText = match[2] || '';
    files.push({ name, path, uploadPath: path, sizeText, href: downloadUrl(path) });
  }
  return { text: body, files };
}
