// 发版前验签：把 latest.json 里的每条更新签名，对着真正的产物字节验一遍。
//
// 为什么要有这一步：签名格式对、key id 对，都不代表签的就是这个文件。
// v3.3.13 曾差点带着空签名发布；v3.3.10 的 darwin 条目还出现过双层
// base64——更新器验签失败，用户侧表现为「检查到新版本但装不上」。这些
// 都不是类型检查能发现的，只能在发布口拿字节做一次密码学验证。
//
// 用法：
//   bun run scripts/verify-release-signatures.ts --manifest dist/latest.json --dist dist
// 退出码非 0 时 publish job 会停在创建 Release 之前。

import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`)
  const value = index === -1 ? undefined : process.argv[index + 1]
  return value && !value.startsWith('--') ? value : fallback
}

interface ManifestEntry {
  signature?: string
  url?: string
}

interface Manifest {
  version?: string
  platforms?: Record<string, ManifestEntry>
}

interface PublicKey {
  keyId: Buffer
  key: ReturnType<typeof createPublicKey>
}

function loadPublicKey(confPath: string): PublicKey {
  const conf = JSON.parse(readFileSync(confPath, 'utf8')) as {
    plugins?: { updater?: { pubkey?: string } }
  }
  const encoded = conf.plugins?.updater?.pubkey
  if (!encoded) throw new Error(`${confPath}: plugins.updater.pubkey 缺失`)
  const text = Buffer.from(encoded, 'base64').toString('utf8')
  const line = text
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry && !entry.startsWith('untrusted comment'))
  if (!line) throw new Error(`${confPath}: 公钥文件里没有密钥行`)
  const raw = Buffer.from(line, 'base64')
  // minisign 公钥：2 字节算法 + 8 字节 key id + 32 字节 Ed25519 公钥。
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') {
    throw new Error(`${confPath}: 公钥不是 Ed25519 minisign 格式（len=${raw.length}）`)
  }
  return {
    keyId: raw.subarray(2, 10),
    key: createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10, 42)]),
      format: 'der',
      type: 'spki',
    }),
  }
}

function verifyEntry(
  platform: string,
  entry: ManifestEntry,
  version: string,
  distDir: string,
  publicKey: PublicKey,
  digests: Map<string, Buffer>,
): string[] {
  const failures: string[] = []
  const fail = (message: string) => failures.push(`${platform}: ${message}`)

  if (typeof entry.url !== 'string' || !entry.url) {
    fail('url 缺失')
    return failures
  }
  if (typeof entry.signature !== 'string' || !entry.signature) {
    fail('signature 缺失')
    return failures
  }

  let url: URL
  try {
    url = new URL(entry.url)
  } catch {
    fail(`url 不是合法绝对地址：${entry.url}`)
    return failures
  }
  const name = basename(url.pathname)
  if (!name) {
    fail(`url 里没有文件名：${entry.url}`)
    return failures
  }
  if (!url.pathname.includes(`/v${version}/`)) fail(`url 的 tag 不是 v${version}：${entry.url}`)

  const filePath = join(distDir, name)
  if (!existsSync(filePath)) {
    fail(`产物不存在：${filePath}`)
    return failures
  }
  const size = statSync(filePath).size
  if (size === 0) {
    fail(`产物是空文件：${filePath}`)
    return failures
  }

  let lines: string[]
  try {
    lines = Buffer.from(entry.signature, 'base64').toString('utf8').trim().split('\n')
  } catch {
    fail('signature 不是 base64')
    return failures
  }
  // minisign 签名文件：untrusted comment / 74 字节签名 / trusted comment / 全局签名。
  if (lines.length < 4) {
    fail(`signature 结构不完整（${lines.length} 行）`)
    return failures
  }

  const packet = Buffer.from(lines[1], 'base64')
  if (packet.length !== 74) {
    fail(`签名包长度 ${packet.length} != 74`)
    return failures
  }
  const algorithm = packet.subarray(0, 2).toString('latin1')
  if (algorithm !== 'ED') {
    fail(`签名算法是 ${algorithm}，不是预哈希 ED`)
    return failures
  }
  if (!packet.subarray(2, 10).equals(publicKey.keyId)) {
    fail(`签名 key id ${packet.subarray(2, 10).toString('hex')} != 配置公钥 ${publicKey.keyId.toString('hex')}`)
  }
  // trusted comment 里的 file: 是 tauri 内部产物名（mac 是 pure.app.tar.gz，
  // release 资产名是 pure_x64.app.tar.gz），不能拿来对文件名；版本才是硬约束。
  const versionField = new RegExp(`(?:^|\\t)version:${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\t)`)
  if (!versionField.test(lines[2])) {
    fail(`trusted comment 版本不是 ${version}：${lines[2]}`)
  }

  let digest = digests.get(name)
  if (!digest) {
    digest = createHash('blake2b512').update(readFileSync(filePath)).digest()
    digests.set(name, digest)
  }
  if (!verify(null, digest, publicKey.key, packet.subarray(10))) {
    fail(`Ed25519 验签失败：${name}`)
  }
  return failures
}

function main(): void {
  const manifestPath = argValue('manifest', 'dist/latest.json')
  const distDir = argValue('dist', 'dist')
  const confPath = argValue('config', join(REPO_ROOT, 'src-tauri/tauri.conf.json'))

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  if (!manifest.version) throw new Error(`${manifestPath}: version 缺失`)
  const platforms = Object.entries(manifest.platforms ?? {})
  if (platforms.length === 0) throw new Error(`${manifestPath}: platforms 为空`)

  const publicKey = loadPublicKey(confPath)
  const digests = new Map<string, Buffer>()
  const failures = platforms.flatMap(([platform, entry]) =>
    verifyEntry(platform, entry, manifest.version!, distDir, publicKey, digests),
  )

  for (const [platform, entry] of platforms) {
    const name = basename(new URL(entry.url ?? 'https://invalid/').pathname)
    const digest = digests.get(name)
    console.log(
      `${failures.some((line) => line.startsWith(`${platform}:`)) ? 'FAIL' : 'PASS'} ${platform} ${name} blake2b512=${digest?.toString('hex').slice(0, 16) ?? '?'}…`,
    )
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`::error::${failure}`)
    process.exit(1)
  }
  console.log(`OK: ${platforms.length} 个更新条目验签通过（version=${manifest.version}）`)
}

try {
  main()
} catch (err) {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
