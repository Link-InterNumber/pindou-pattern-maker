/**
 * 图片入口的输入保护上限（票 02）。
 *
 * 默认值（写入 README/报告；可用环境变量覆盖，便于测试构造超限样本）：
 *  - 单次上传原始字节上限：25 MiB（26,214,400 字节）   ← PINDOU_MAX_UPLOAD_BYTES
 *  - 源图像素总量上限：25,000,000 像素（25 MP）        ← PINDOU_MAX_SOURCE_PIXELS
 *  - 源图单边上限：16,384 像素                          ← PINDOU_MAX_SOURCE_SIDE
 *
 * 上限在解码前按容器头（IHDR / SOF / VP8X|VP8|VP8L）检查；解码器层再以
 * sharp limitInputPixels 作为第二道防护。超限抛 413 + 可读中文消息（含具体上限）。
 *
 * 注意：Phase A 本文件是 import 模块内部默认值；Phase B 会把同一组默认值接入
 * shared/limits.ts（对外 LIMITS / /api/meta 展示）并让 app.ts 传入 resolveImportLimits()。
 */

import { LIMITS } from '../../shared/limits';

export interface ImportLimits {
  /** 单次上传原始字节上限（字节）。 */
  maxUploadBytes: number;
  /** 源图像素总量上限（宽 × 高，解码前按容器头校验）。 */
  maxSourcePixels: number;
  /** 源图单边像素上限（宽、高各自）。 */
  maxSourceSide: number;
}

/** 默认上限（冻结常量；与 shared/limits.ts 的 LIMITS 为同一组数值，单一来源）。 */
export const IMPORT_LIMITS: Readonly<ImportLimits> = Object.freeze({
  maxUploadBytes: LIMITS.maxUploadBytes,
  maxSourcePixels: LIMITS.maxSourcePixels,
  maxSourceSide: LIMITS.maxSourceSide,
});

export type ImportLimitsOverrides = Partial<ImportLimits>;

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 合并并校验上限（未提供的项用默认值；非法值抛 Error，属于程序接线错误而非用户输入）。 */
export function resolveLimits(overrides?: ImportLimitsOverrides): ImportLimits {
  const merged: ImportLimits = {
    maxUploadBytes: overrides?.maxUploadBytes ?? IMPORT_LIMITS.maxUploadBytes,
    maxSourcePixels: overrides?.maxSourcePixels ?? IMPORT_LIMITS.maxSourcePixels,
    maxSourceSide: overrides?.maxSourceSide ?? IMPORT_LIMITS.maxSourceSide,
  };
  for (const key of ['maxUploadBytes', 'maxSourcePixels', 'maxSourceSide'] as const) {
    if (!isPositiveSafeInteger(merged[key])) {
      throw new Error(`图片入口上限配置非法（${key}=${String(merged[key])}）：必须为正整数。`);
    }
  }
  return merged;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  return isPositiveSafeInteger(n) ? n : fallback;
}

/**
 * 从环境变量读取上限覆盖；未设置或非法（非正整数）时回退默认值。
 * 环境变量名见文件头注释。
 */
export function resolveImportLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ImportLimits {
  return {
    maxUploadBytes: parsePositiveIntEnv(env.PINDOU_MAX_UPLOAD_BYTES, IMPORT_LIMITS.maxUploadBytes),
    maxSourcePixels: parsePositiveIntEnv(env.PINDOU_MAX_SOURCE_PIXELS, IMPORT_LIMITS.maxSourcePixels),
    maxSourceSide: parsePositiveIntEnv(env.PINDOU_MAX_SOURCE_SIDE, IMPORT_LIMITS.maxSourceSide),
  };
}

/** 人类可读的字节上限（如 25 MiB（26,214,400 字节））。 */
export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB（${bytes.toLocaleString('en-US')} 字节）`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB（${bytes.toLocaleString('en-US')} 字节）`;
  }
  return `${bytes.toLocaleString('en-US')} 字节`;
}

/** 1,234,567 样式（错误消息里的像素数，避免浮点科学计数法）。 */
export function formatCount(value: number): string {
  return Math.trunc(value).toLocaleString('en-US');
}
