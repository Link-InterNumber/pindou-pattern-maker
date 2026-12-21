/** 启动横幅文本（纯函数，便于单测）：本机与局域网访问地址、数据目录、版本。 */
import { networkInterfaces } from 'node:os';
import { APP_NAME, APP_VERSION } from '../shared/limits';
import { GENERATOR_VERSION } from '../shared/engine-identity';
import { DITHER_DEFAULT } from '../shared/dimensions';
import { PALETTE_VERSION } from '../shared/palette';

export interface BannerInput {
  port: number;
  host: string;
  dataDir: string;
  /** 可注入网卡信息以便测试；默认 os.networkInterfaces()。 */
  interfaces?: ReturnType<typeof networkInterfaces>;
}

/** 列出非回环 IPv4 地址（局域网可达地址）。 */
export function listLanAddresses(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)];
}

export function formatBanner(input: BannerInput): string {
  const { port, host, dataDir } = input;
  const lan = listLanAddresses(input.interfaces);
  const lines: string[] = [];
  lines.push('──────────────────────────────────────────────');
  lines.push(`  ${APP_NAME} v${APP_VERSION}`);
  lines.push('──────────────────────────────────────────────');
  lines.push(`数据目录：${dataDir}`);
  lines.push(`色卡版本：${PALETTE_VERSION}（MARD 221 常用色参考值；220 实色 + H1 透明禁用）`);
  lines.push(`生成版本：${GENERATOR_VERSION}（Bayer 8×8 固定有序抖动；新项目默认 dither=${DITHER_DEFAULT}，dither=0 为无抖动最近实色）`);
  lines.push(`本机访问：http://localhost:${port}`);
  if (host === '0.0.0.0' || host === '::') {
    if (lan.length > 0) {
      lines.push(`局域网访问：${lan.map((ip) => `http://${ip}:${port}`).join('  ')}`);
    } else {
      lines.push('局域网访问：未检测到可用的局域网 IPv4 地址（仍可通过本机地址访问）。');
    }
  } else if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    lines.push(`监听地址：${host}（仅本机可访问；未设置 PINDOU_HOST 时默认 0.0.0.0 供局域网访问）`);
  } else {
    lines.push(`监听地址：http://${host}:${port}`);
  }
  lines.push('停止服务：在本终端按 Ctrl+C。');
  lines.push('提示：若局域网内其他设备打不开，请检查 Windows 防火墙是否允许 Node.js 的入站连接。');
  lines.push('──────────────────────────────────────────────');
  return lines.join('\n');
}
