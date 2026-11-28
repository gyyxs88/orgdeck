import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HubError } from './hub-error.mjs';

const maxImageSize = 15 * 1024 * 1024;
const maxBase64Size = Math.ceil(maxImageSize / 3) * 4;
export const uploadBodyLimit = maxBase64Size + 4096;

const formats = [
  { ext: 'png', mime: 'image/png', matches: data => data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  { ext: 'jpg', mime: 'image/jpeg', matches: data => data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) },
  { ext: 'webp', mime: 'image/webp', matches: data => data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' },
  { ext: 'gif', mime: 'image/gif', matches: data => ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) },
];
const uploadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(png|jpg|webp|gif)(?![\s\S])/;

export async function saveUpload(directory, { name, mime, dataBase64 }) {
  const format = formats.find(format => format.mime === mime);
  if (!format) throw new HubError(415, 'INVALID_MIME', '仅支持 PNG、JPEG、WebP 和 GIF 图片');
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || typeof dataBase64 !== 'string' || !dataBase64) {
    throw new HubError(400, 'INVALID_UPLOAD', '请提供图片名称和 Base64 数据');
  }
  if (dataBase64.length > maxBase64Size) throw new HubError(413, 'TOO_LARGE', '图片超过 15 MiB');
  const data = Buffer.from(dataBase64, 'base64');
  if (data.length > maxImageSize) throw new HubError(413, 'TOO_LARGE', '图片超过 15 MiB');
  if (data.toString('base64') !== dataBase64) throw new HubError(400, 'INVALID_UPLOAD', '图片 Base64 数据无效');
  if (!format.matches(data)) throw new HubError(415, 'INVALID_MIME', '图片内容与声明的格式不匹配');
  const id = randomUUID() + '.' + format.ext;
  const path = join(directory, id);
  await mkdir(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new HubError(500, 'INVALID_UPLOAD_DIR', '上传目录无效');
  await writeFile(path, data, { flag: 'wx' });
  return { id, name, mime, size: data.length, path, url: '/api/uploads/' + id };
}

export function findUpload(directory, id) {
  const ext = typeof id === 'string' && uploadId.exec(id)?.[1];
  if (!ext || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(directory, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  return { path, size: stat.size, mime: formats.find(format => format.ext === ext).mime };
}
