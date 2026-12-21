/** 输入校验/规范化（项目名、文件名、路径参数）。 */
import { LIMITS } from '../shared/limits';
import { badRequest } from './errors';

/** 按 Unicode 码点截断字符串（不拆代理对）。 */
export function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join('');
}

/** 按 Unicode 码点计长度。 */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * 规范化用户主动输入的项目名：去首尾空白；不能为空、不能含换行/控制字符、不超过上限。
 * 失败抛 AppError（中文说明）。
 */
export function normalizeProjectName(raw: unknown): string {
  if (typeof raw !== 'string') throw badRequest('NAME_INVALID', '项目名称必须是文本。');
  const name = raw.trim();
  if (name === '') throw badRequest('NAME_REQUIRED', '项目名称不能为空。');
  if (CONTROL_CHARS.test(name)) throw badRequest('NAME_INVALID', '项目名称不能包含换行或其他控制字符。');
  if (codePointLength(name) > LIMITS.maxProjectNameLength) {
    throw badRequest('NAME_TOO_LONG', `项目名称过长：最多 ${LIMITS.maxProjectNameLength} 个字符，当前 ${codePointLength(name)} 个。`);
  }
  return name;
}

/** 从上传文件名取默认项目名：去路径、去最后一个扩展名、清理空白/控制字符、截到上限。 */
export function defaultNameFromFilename(filename: string): string {
  const base = stripPath(filename);
  const withoutExt = base.replace(/\.[^.]*$/, '');
  const cleaned = withoutExt.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '未命名项目';
  return truncateCodePoints(cleaned, LIMITS.maxProjectNameLength);
}

/** 仅保留文件名主体（去掉客户端可能带上的目录路径），去掉控制字符并限长。 */
export function sanitizeUploadFilename(raw: string | undefined): string {
  const base = stripPath(raw ?? '');
  const cleaned = base.replace(CONTROL_CHARS, '').trim();
  const result = cleaned === '' ? 'image.png' : truncateCodePoints(cleaned, LIMITS.maxFilenameLength);
  return result;
}

function stripPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] ?? '';
}
