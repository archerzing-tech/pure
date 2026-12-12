// src/channels/pairing.ts
// 第一层入口信任（设计文档 §6.1）：dmPolicy: pairing(默认) | allowlist | open。
// 首次私信生成配对码，必须在本地 `pure channels approve <code>` 批准；未配对来源
// 根本不进 agent（不是靠提示词自觉）。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export type DmPolicy = 'pairing' | 'allowlist' | 'open';

export interface PendingPairing {
  code: string;
  channelId: string;
  peerId: string;
  name?: string;
  createdAt: number;
}

export interface PairedPeer {
  channelId: string;
  peerId: string;
  name?: string;
  approvedAt: number;
}

export interface PairingCheck {
  allowed: boolean;
  /** 未配对且策略为 pairing 时给出的配对码。 */
  code?: string;
  /** 这次检查刚生成新码（用于只提示一次）。 */
  isNew?: boolean;
}

export interface PairingGateOptions {
  pendingPath: string;
  peersPath: string;
  now?: () => number;
  log?: (message: string) => void;
}

function keyOf(channelId: string, peerId: string): string {
  return `${channelId}:${peerId}`;
}

function randomCode(): string {
  // 8 位大写 base32-ish，避免易混字符。
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export class PairingGate {
  private pending = new Map<string, PendingPairing>();
  private peers = new Map<string, PairedPeer>();
  private pendingMtime = -1;
  private peersMtime = -1;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: PairingGateOptions) {
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.pending = this.load<PendingPairing>(options.pendingPath, (v) => typeof v.code === 'string' && typeof v.peerId === 'string');
    this.peers = this.load<PairedPeer>(options.peersPath, (v) => typeof v.peerId === 'string');
    this.pendingMtime = this.mtimeOf(options.pendingPath);
    this.peersMtime = this.mtimeOf(options.peersPath);
  }

  private mtimeOf(path: string): number {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return -1;
    }
  }

  /**
   * 跨进程批准：`pure channels approve` 是另一个进程，直接改磁盘文件。
   * gateway 每次决策前按 mtime 增量重读，批准/撤销才会在不重启的情况下生效。
   */
  private refreshFromDisk(): void {
    const pm = this.mtimeOf(this.options.peersPath);
    if (pm !== this.peersMtime) {
      this.peersMtime = pm;
      this.peers = this.load<PairedPeer>(this.options.peersPath, (v) => typeof v.peerId === 'string');
    }
    const dm = this.mtimeOf(this.options.pendingPath);
    if (dm !== this.pendingMtime) {
      this.pendingMtime = dm;
      this.pending = this.load<PendingPairing>(this.options.pendingPath, (v) => typeof v.code === 'string' && typeof v.peerId === 'string');
    }
  }

  private load<T extends { peerId: string }>(path: string, valid: (v: Partial<T>) => boolean): Map<string, T> {
    const out = new Map<string, T>();
    try {
      if (!existsSync(path)) return out;
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Partial<T>>;
      for (const [key, value] of Object.entries(raw)) {
        if (value && valid(value)) out.set(key, value as T);
      }
    } catch {
      this.log(`pairing file unreadable: ${path} (starting empty)`);
    }
    return out;
  }

  private persist(path: string, data: Map<string, unknown>): void {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(Object.fromEntries(data), null, 2), 'utf8');
    } catch (err) {
      this.log(`pairing persist failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  isPaired(channelId: string, peerId: string): boolean {
    this.refreshFromDisk();
    return this.peers.has(keyOf(channelId, peerId));
  }

  check(channelId: string, peerId: string, policy: DmPolicy, name?: string): PairingCheck {
    this.refreshFromDisk();
    if (policy === 'open' || this.isPaired(channelId, peerId)) return { allowed: true };
    if (policy === 'allowlist') return { allowed: false };

    const key = keyOf(channelId, peerId);
    const existing = this.pending.get(key);
    if (existing) return { allowed: false, code: existing.code };
    const pending: PendingPairing = { code: randomCode(), channelId, peerId, name, createdAt: this.now() };
    this.pending.set(key, pending);
    this.persist(this.options.pendingPath, this.pending);
    this.log(`pairing requested by ${key} — code ${pending.code}`);
    return { allowed: false, code: pending.code, isNew: true };
  }

  approve(code: string): PairedPeer | null {
    this.refreshFromDisk();
    const normalized = code.trim().toUpperCase();
    for (const [key, pending] of this.pending) {
      if (pending.code !== normalized) continue;
      this.pending.delete(key);
      const peer: PairedPeer = { channelId: pending.channelId, peerId: pending.peerId, name: pending.name, approvedAt: this.now() };
      this.peers.set(key, peer);
      this.persist(this.options.pendingPath, this.pending);
      this.persist(this.options.peersPath, this.peers);
      return peer;
    }
    return null;
  }

  revoke(channelId: string, peerId: string): boolean {
    const key = keyOf(channelId, peerId);
    if (!this.peers.delete(key)) return false;
    this.persist(this.options.peersPath, this.peers);
    return true;
  }

  listPending(): PendingPairing[] {
    this.refreshFromDisk();
    return [...this.pending.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  listPeers(): PairedPeer[] {
    this.refreshFromDisk();
    return [...this.peers.values()].sort((a, b) => a.approvedAt - b.approvedAt);
  }
}

/** 未配对来源的固定文案（gateway 只回这一句，不进 agent）。
 *  批准入口在桌面应用「设置 → 频道」卡内一键点，CLI 命令只是无头环境的
 *  兜底——手机端看到命令文本无从执行，按它找入口反而是死路。 */
export function pairingNotice(code: string): string {
  return [
    '这是未配对的来源，已挡在 agent 之外。',
    `请在桌面端 pure 的「设置 → 频道」里批准配对码 ${code}（点一下即可），或在本机运行：pure channels approve ${code}`,
    '批准后这条会话才会开始工作。',
  ].join('\n');
}
