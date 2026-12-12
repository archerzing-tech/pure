// services/update-relay/api/asset.ts
// 资产重定向：/api/asset?tag=v3.0.3&name=pure_3.0.3_x64-setup.exe → 307 到
// GitHub 公开下载地址（仓库公开，下载 URL 按 tag+name 决定，无需 API 往返）。
// tauri updater 跟随重定向；Vercel 不经手二进制字节。

export const config = { runtime: 'edge' };

const OWNER = 'archerzing-tech';
const REPO = 'pure';
// 文件名白名单前缀：本端点只重定向 release 产物，防止被当任意跳转服务用。
const ALLOWED_PREFIXES = ['pure', 'latest.json'];

// 可选的镜像前缀重定向（环境变量开关，默认关）：设 PURE_RELAY_ASSET_PREFIX
// 为任一已实测可达的 GitHub 前缀代理（如 https://cors.isteed.cc）后，资产
// URL 改走该前缀；不设则直连 GitHub，与从前逐字节一致。为什么做成开关而
// 不是写死：前缀代理会随时间生死，绑定某一家等于把更新链绑在它的寿命上；
// 开关让运维按大陆实测结果切换，不需要改代码重新部署。
const ASSET_PREFIX = (process.env.PURE_RELAY_ASSET_PREFIX ?? '').replace(/\/+$/, '');

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const tag = url.searchParams.get('tag') ?? '';
  const name = url.searchParams.get('name') ?? '';
  if (!/^v?[0-9][A-Za-z0-9.\-]*$/.test(tag) || !/^[A-Za-z0-9._\-]+$/.test(name)) {
    return new Response(JSON.stringify({ error: 'bad tag or name' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (!ALLOWED_PREFIXES.some((p) => name.startsWith(p))) {
    return new Response(JSON.stringify({ error: 'asset not allowed' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }
  const githubUrl = `https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${name}`;
  const target = ASSET_PREFIX ? `${ASSET_PREFIX}/${githubUrl}` : githubUrl;
  return new Response(null, {
    status: 307,
    headers: { location: target, 'cache-control': 'public, s-maxage=3600' },
  });
}
