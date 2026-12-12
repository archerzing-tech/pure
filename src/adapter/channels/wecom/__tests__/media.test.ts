// 固定向量：key=0x00..0x1f，IV=key[0..16]，AES-256-CBC + PKCS#7 填充到 32 字节。
// 向量写死是为了锁住「32 字节块填充」这条平台事实——改成 Node 默认的 16 字节
// 自动去填充，pad>16 的合法消息会被判坏。
import { describe, it, expect } from 'bun:test';
import { createCipheriv } from 'node:crypto';
import { decryptWeComMedia, safeMediaName, sniffMediaMime } from '../media';

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const AESKEY_B64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';

function encrypt(plain: Uint8Array, key = KEY): Uint8Array {
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([Buffer.from(plain), Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([cipher.update(padded), cipher.final()]));
}

describe('wecom media decryption', () => {
  it('decrypts a fixed vector', () => {
    const ciphertext = Buffer.from('801ae05a99f54ce18dcd9312f7148d9243eab38ffb7e1383fe399263ef031e89', 'hex');
    expect(Buffer.from(decryptWeComMedia(new Uint8Array(ciphertext), AESKEY_B64)).toString()).toBe('pure-wecom-media-v1');
  });

  it('accepts pad == 32 (plaintext already a 32-byte multiple)', () => {
    const plain = new Uint8Array(32).fill(0x61);
    const out = decryptWeComMedia(encrypt(plain), AESKEY_B64);
    expect(out).toHaveLength(32);
    expect(Buffer.from(out).toString()).toBe('a'.repeat(32));
  });

  it('accepts pad > 16 (would break naive 16-byte unpadding)', () => {
    // 15 字节明文 → pad = 17，超过 AES 块长 16。
    const plain = new TextEncoder().encode('y'.repeat(15));
    expect(Buffer.from(decryptWeComMedia(encrypt(plain), AESKEY_B64)).toString()).toBe('y'.repeat(15));
  });

  it('rejects a wrong-size aeskey and tampered padding', () => {
    expect(() => decryptWeComMedia(encrypt(new Uint8Array([1])), Buffer.from('short').toString('base64'))).toThrow(/32 bytes/);
    const bad = encrypt(new Uint8Array([1, 2, 3]));
    bad[bad.length - 1] ^= 0xff;
    expect(() => decryptWeComMedia(bad, AESKEY_B64)).toThrow(/padding/);
  });

  it('sniffs png/jpeg/pdf from magic bytes', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(sniffMediaMime(png, 'image/jpeg')).toBe('image/png');
    expect(sniffMediaMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'application/octet-stream')).toBe('image/jpeg');
    expect(sniffMediaMime(new TextEncoder().encode('%PDF-1.7'), 'application/octet-stream')).toBe('application/pdf');
    expect(sniffMediaMime(new Uint8Array([1, 2]), 'audio/amr')).toBe('audio/amr');
  });

  it('sanitizes filenames so callbacks cannot escape the media dir', () => {
    const escaped = safeMediaName('../../etc/passwd', 'f', 'text/plain');
    expect(escaped).not.toContain('/');
    expect(escaped.startsWith('.')).toBe(false);
    expect(escaped.endsWith('.txt')).toBe(true);
    expect(safeMediaName('报告', 'f', 'image/png')).toBe('报告.png');
    expect(safeMediaName(undefined, 'msg-1', 'image/png')).toBe('msg-1.png');
  });
});
