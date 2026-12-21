/**
 * 07 导出专用字体注册（主机端、随包内置、不读取系统字体目录、不联网）。
 *
 * 字体来源：仓库生产依赖 `@fontsource/noto-sans-sc@5.3.2`（Noto Sans SC，SIL OFL 1.1，
 * 许可全文：仓库 `docs/licenses/OFL-1.1-NotoSansSC.txt` 与 `node_modules/@fontsource/noto-sans-sc/LICENSE`）。
 *
 * 选择 `files/noto-sans-sc-chinese-simplified-{700,400}-normal.woff`：
 *  - 该聚合子集 cmap 共 7,946 个码点：常用简体中文 + 基本拉丁/数字 + ASCII 标点 + 全角标点 + `×`/`·` 等；
 *    实测覆盖导出固定文案、1..300 坐标、全部 220 个色号（A–H、M 与 0–9）以及 `#`、`@`、`-`、`:` 等；
 *  - 不使用 `latin-*.woff`（只含 218 码点，缺中文/全角标点）；
 *  - 注意：fontsource 的 numbered subset（`noto-sans-sc-4-*.woff` 等 100 个子集）无法在
 *    @napi-rs/canvas 里按 unicode-range 合并（同族多 face 无 descriptors 时较新者覆盖），因此不用；
 *  - 不含 `→`/`←` 等箭头（子集外）；导出文案不使用这些字符。
 *
 * 注册为两个独立字族别名：`PindouExportSans`（700 粗体）与 `PindouExportSansText`（400 常规），
 * 避免同族多 face 的“最新 face 胜出”匹配歧义；canvas ctx.font 只写这两个别名。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { GlobalFonts, setTextRenderer } from '@napi-rs/canvas';
import { EXPORT_BOLD_FAMILY, EXPORT_REGULAR_FAMILY } from './constants';
import { ExportError } from './errors';

export interface ExportFontFileInfo {
  role: 'bold' | 'regular';
  family: string;
  /** 相对 @fontsource/noto-sans-sc 包根的路径（POSIX 形式；不暴露主机绝对路径）。 */
  file: string;
  bytes: number;
}

export interface ExportFontsInfo {
  boldFamily: string;
  regularFamily: string;
  packageName: string;
  packageVersion: string;
  license: string;
  licenseFile: string;
  files: ExportFontFileInfo[];
  /** 选用的 aggregated subset（chinese-simplified）实测 cmap 码点数；见 docs/报告。 */
  declaredCoverage: string;
}

interface RegisteredState {
  info: ExportFontsInfo;
  boldPath: string;
  regularPath: string;
}

let state: RegisteredState | null = null;

function readPkgVersion(pkgJsonPath: string): string {
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 幂等注册导出字体（首次调用时执行）。任何字体文件缺失/注册失败都会抛 ExportError，
 * 绝不静默回退到系统字体渲染。
 */
export function ensureExportFonts(): ExportFontsInfo {
  if (state) return state.info;
  const localRequire = createRequire(import.meta.url);
  let pkgJsonPath: string;
  try {
    pkgJsonPath = localRequire.resolve('@fontsource/noto-sans-sc/package.json');
  } catch {
    throw new ExportError(
      500,
      'EXPORT_FONT_UNAVAILABLE',
      '导出字体不可用：找不到随包内置的 @fontsource/noto-sans-sc。请确认已完整安装生产依赖（node_modules 未被裁剪）。',
    );
  }
  const pkgDir = path.dirname(pkgJsonPath);
  const boldFile = 'noto-sans-sc-chinese-simplified-700-normal.woff';
  const regularFile = 'noto-sans-sc-chinese-simplified-400-normal.woff';
  const boldPath = path.join(pkgDir, 'files', boldFile);
  const regularPath = path.join(pkgDir, 'files', regularFile);
  for (const p of [boldPath, regularPath]) {
    if (!existsSync(p)) {
      throw new ExportError(
        500,
        'EXPORT_FONT_UNAVAILABLE',
        `导出字体不可用：缺少内置字体文件 ${path.basename(p)}（应随 @fontsource/noto-sans-sc 一起安装）。`,
      );
    }
  }
  // 便携文本渲染：同一字体文件跨平台得到一致像素/度量，不读系统字体渲染器/LCD 子像素。
  try {
    setTextRenderer('portable');
  } catch {
    /* 旧版本无此 API 时保持默认 portable；不因此失败。 */
  }
  let boldKey: unknown;
  let regularKey: unknown;
  try {
    boldKey = GlobalFonts.registerFromPath(boldPath, EXPORT_BOLD_FAMILY);
    regularKey = GlobalFonts.registerFromPath(regularPath, EXPORT_REGULAR_FAMILY);
  } catch (err) {
    throw new ExportError(
      500,
      'EXPORT_FONT_REGISTER_FAILED',
      `导出字体注册失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!boldKey || !regularKey || !GlobalFonts.has(EXPORT_BOLD_FAMILY) || !GlobalFonts.has(EXPORT_REGULAR_FAMILY)) {
    throw new ExportError(500, 'EXPORT_FONT_REGISTER_FAILED', '导出字体注册失败：内置 Noto Sans SC 未能注册到渲染器。');
  }
  const info: ExportFontsInfo = {
    boldFamily: EXPORT_BOLD_FAMILY,
    regularFamily: EXPORT_REGULAR_FAMILY,
    packageName: '@fontsource/noto-sans-sc',
    packageVersion: readPkgVersion(pkgJsonPath),
    license: 'SIL Open Font License 1.1 (OFL-1.1); Noto Sans SC, Google Inc.',
    licenseFile: 'docs/licenses/OFL-1.1-NotoSansSC.txt',
    files: [
      { role: 'bold', family: EXPORT_BOLD_FAMILY, file: `files/${boldFile}`, bytes: statSync(boldPath).size },
      { role: 'regular', family: EXPORT_REGULAR_FAMILY, file: `files/${regularFile}`, bytes: statSync(regularPath).size },
    ],
    declaredCoverage: 'Noto Sans SC chinese-simplified aggregated subset (7,946 Unicode codepoints; no arrow glyphs)',
  };
  state = { info, boldPath, regularPath };
  return info;
}

/** 仅测试/诊断用：当前是否已注册（不触发注册）。 */
export function exportFontsRegistered(): boolean {
  return state !== null;
}
