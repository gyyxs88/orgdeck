import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { HubError } from './hub-error.mjs';

const maxUploadSize = 15 * 1024 * 1024;
const maxBase64Size = Math.ceil(maxUploadSize / 3) * 4;
export const uploadBodyLimit = maxBase64Size + 4096;

const imageFormats = [
  { ext: 'png', mime: 'image/png', matches: data => data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  { ext: 'jpg', mime: 'image/jpeg', matches: data => data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) },
  { ext: 'webp', mime: 'image/webp', matches: data => data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' },
  { ext: 'gif', mime: 'image/gif', matches: data => ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) },
];
const imageExts = new Set(imageFormats.map(format => format.ext));

const allowedFileExts = new Map([
  ['pdf', 'application/pdf'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['csv', 'text/csv'], ['tsv', 'text/tab-separated-values'], ['rtf', 'application/rtf'],
  ['odt', 'application/vnd.oasis.opendocument.text'], ['ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'],
  ['json', 'application/json'], ['jsonl', 'application/x-ndjson'],
  ['yaml', 'text/yaml'], ['yml', 'text/yaml'], ['toml', 'text/plain'],
  ['ini', 'text/plain'], ['cfg', 'text/plain'], ['conf', 'text/plain'], ['env', 'text/plain'],
  ['xml', 'application/xml'], ['sql', 'text/plain'], ['log', 'text/plain'],
  ['py', 'text/plain'], ['js', 'text/plain'], ['mjs', 'text/plain'], ['cjs', 'text/plain'],
  ['ts', 'text/plain'], ['tsx', 'text/plain'], ['jsx', 'text/plain'],
  ['java', 'text/plain'], ['go', 'text/plain'], ['rs', 'text/plain'],
  ['c', 'text/plain'], ['cpp', 'text/plain'], ['h', 'text/plain'], ['hpp', 'text/plain'],
  ['cs', 'text/plain'], ['rb', 'text/plain'], ['php', 'text/plain'],
  ['sh', 'text/plain'], ['bash', 'text/plain'], ['zsh', 'text/plain'], ['ps1', 'text/plain'],
  ['css', 'text/plain'], ['scss', 'text/plain'], ['vue', 'text/plain'], ['svelte', 'text/plain'],
  ['diff', 'text/plain'], ['patch', 'text/plain'], ['graphql', 'text/plain'], ['proto', 'text/plain'],
  ['zip', 'application/zip'], ['tar', 'application/x-tar'], ['gz', 'application/gzip'],
  ['tgz', 'application/gzip'], ['7z', 'application/x-7z-compressed'], ['rar', 'application/vnd.rar'],
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'],
  ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'],
]);

const extensionlessTextNames = new Set(['dockerfile', 'makefile', 'procfile', 'readme', 'license', 'changelog']);
const uploadIdPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([a-z0-9]{1,10})(?![\s\S])/;

function cleanDisplayName(rawName) {
  const leaf = basename(rawName.replaceAll('\\', '/')).replace(/[\0\r\n]/g, '').trim();
  return leaf || 'attachment';
}

function resolveFileFormat(name, mime, data) {
  const normalizedMime = typeof mime === 'string' ? mime.trim().toLowerCase() : '';
  if (normalizedMime.startsWith('image/')) {
    const format = imageFormats.find(item => item.mime === normalizedMime);
    if (!format) throw new HubError(415, 'INVALID_MIME', '仅支持 PNG、JPEG、WebP 和 GIF 图片');
    if (!format.matches(data)) throw new HubError(415, 'INVALID_MIME', '图片内容与声明的格式不匹配');
    return { ext: format.ext, mime: format.mime, kind: 'image' };
  }

  const clean = cleanDisplayName(name);
  let ext = extname(clean).slice(1).toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';

  if (imageExts.has(ext)) {
    const format = imageFormats.find(item => item.ext === ext);
    if (!format.matches(data)) throw new HubError(415, 'INVALID_MIME', '图片内容与声明的格式不匹配');
    return { ext: format.ext, mime: format.mime, kind: 'image' };
  }

  if (!ext && extensionlessTextNames.has(clean.toLowerCase())) ext = 'txt';
  if (!ext && normalizedMime.startsWith('text/')) ext = 'txt';
  const safeMime = allowedFileExts.get(ext);
  if (!safeMime) {
    throw new HubError(415, 'INVALID_MIME', '不支持的文件类型（支持图片、PDF、Office 文档、表格、代码、日志与常见压缩包）');
  }
  return { ext, mime: safeMime, kind: 'file' };
}

export function isImageUploadId(id) {
  const ext = typeof id === 'string' && uploadIdPattern.exec(id)?.[2];
  return Boolean(ext && imageExts.has(ext));
}

export async function saveUpload(directory, { name, mime, dataBase64 }) {
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || typeof dataBase64 !== 'string' || !dataBase64) {
    throw new HubError(400, 'INVALID_UPLOAD', '请提供文件名称和 Base64 数据');
  }
  if (dataBase64.length > maxBase64Size) throw new HubError(413, 'TOO_LARGE', '文件超过 15 MiB');
  const data = Buffer.from(dataBase64, 'base64');
  if (data.length === 0) throw new HubError(400, 'INVALID_UPLOAD', '文件内容不能为空');
  if (data.length > maxUploadSize) throw new HubError(413, 'TOO_LARGE', '文件超过 15 MiB');
  if (data.toString('base64') !== dataBase64) throw new HubError(400, 'INVALID_UPLOAD', '文件 Base64 数据无效');

  const resolved = resolveFileFormat(name, mime, data);
  const displayName = cleanDisplayName(name);
  const id = randomUUID() + '.' + resolved.ext;
  const path = join(directory, id);
  await mkdir(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new HubError(500, 'INVALID_UPLOAD_DIR', '上传目录无效');
  await writeFile(path, data, { flag: 'wx' });
  if (resolved.kind === 'file') {
    const meta = { name: displayName, mime: resolved.mime, size: data.length, kind: 'file' };
    await writeFile(path + '.meta.json', JSON.stringify(meta), { flag: 'wx' }).catch(() => {});
  }
  return { id, name: displayName, mime: resolved.mime, kind: resolved.kind, size: data.length, path, url: '/api/uploads/' + id };
}

export function findUpload(directory, id) {
  const match = typeof id === 'string' ? uploadIdPattern.exec(id) : null;
  const ext = match?.[2];
  if (!ext || (!imageExts.has(ext) && !allowedFileExts.has(ext))) return;
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(directory, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  const kind = imageExts.has(ext) ? 'image' : 'file';
  const defaultMime = kind === 'image'
    ? imageFormats.find(format => format.ext === ext).mime
    : allowedFileExts.get(ext);
  let name = id;
  let mime = defaultMime;
  if (kind === 'file') {
    try {
      const meta = JSON.parse(readFileSync(path + '.meta.json', 'utf8'));
      if (typeof meta?.name === 'string' && meta.name.trim()) name = cleanDisplayName(meta.name);
      if (typeof meta?.mime === 'string' && meta.mime.trim()) mime = meta.mime;
    } catch { /* fall back to generated filename */ }
  }
  return { id, path, size: stat.size, mime, kind, name };
}
