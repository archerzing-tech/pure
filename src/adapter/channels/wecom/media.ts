// src/adapter/channels/wecom/media.ts
// 企业微信媒体解密（docs/cn-im-channels.md §3.2）：长连接回调里的附件 URL
// 带**每个 URL 独立**的 aeskey，AES-256-CBC + PKCS#7 填充到 32 字节倍数，
// IV 取 aeskey 前 16 字节。这是三家国内 IM 里唯一要自己写密码学的地方。
//
// 为什么不用 decipher 的自动去填充：企微按 32 字节块填充，pad 值可以到 32；
// Node 的 autoPadding 按 16 字节块判定，遇到 pad>16 的合法数据可能误判，
// 所以关掉自动填充、自己校验每个填充字节。
import { createDecipheriv } from 'node:crypto';

/** aeskey 是 base64 的 32 字节密钥；解不开直接报错，不猜。 */
export function decryptWeComMedia(encrypted: Uint8Array, aeskeyBase64: string): Uint8Array {
  const key = Buffer.from(aeskeyBase64, 'base64');
  if (key.length !== 32) {
    throw new Error(`wecom media: aeskey must decode to 32 bytes (got ${key.length})`);
  }
  if (encrypted.length === 0 || encrypted.length % 16 !== 0) {
    throw new Error('wecom media: ciphertext length must be a non-zero multiple of 16');
  }
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const pad = padded[padded.length - 1];
  if (pad < 1 || pad > 32 || pad > padded.length) {
    throw new Error('wecom media: invalid PKCS#7 padding');
  }
  for (let i = padded.length - pad; i < padded.length; i++) {
    if (padded[i] !== pad) throw new Error('wecom media: invalid PKCS#7 padding');
  }
  return new Uint8Array(padded.subarray(0, padded.length - pad));
}

/** 按魔数修正 mime（平台只给 msgtype，图片常常是 png 却报 image）。 */
export function sniffMediaMime(data: Uint8Array, fallback: string): string {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif';
  if (data.length >= 12 && String.fromCharCode(...data.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...data.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (data.length >= 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46) return 'application/pdf';
  return fallback;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'audio/amr': '.amr',
  'video/mp4': '.mp4',
  'text/plain': '.txt',
};

/** 文件名清洗：只留安全字符，避免把回调里的 filename 变成路径穿越。 */
export function safeMediaName(name: string | undefined, fallbackBase: string, mimeType: string): string {
  const ext = EXT_BY_MIME[mimeType] ?? '';
  const cleaned = (name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return `${fallbackBase}${ext}`;
  return /\.[A-Za-z0-9]{1,8}$/.test(cleaned) ? cleaned : `${cleaned}${ext}`;
}
