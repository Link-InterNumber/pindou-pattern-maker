/**
 * 导出文件名与 Content-Disposition：
 *  - 明确、单文件、`.png` 结尾：`拼豆图纸-<项目名>-<cols>x<rows>.png`
 *  - 去掉 Windows 非法文件名字符/控制字符；限长；空名回退到项目 id；
 *  - HTTP 头只含 ASCII：`attachment; filename="<ASCII fallback>"; filename*=UTF-8''<RFC 5987>`；
 *  - 不暴露本地路径、原图文件名或原图字节。
 */

export interface ExportFilenameInfo {
  /** UTF-8 显示文件名（中文；单文件 `.png`）。 */
  utf8: string;
  /** 纯 ASCII fallback（无引号/控制字符）。 */
  ascii: string;
  /** 可直接作为 Content-Disposition 值（ASCII-only）。 */
  contentDisposition: string;
}

const MAX_NAME_CODE_POINTS = 36;

/** 项目名 → 可安全进文件名的片段（保留中文/字母/数字/空格/连字符等；去非法字符）。 */
export function sanitizeFilenamePart(raw: string): string {
  let name = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    // Windows 非法字符 + 路径分隔符 + 引号/反斜杠
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows 文件名尾部的点/空格不允许
    .replace(/[. ]+$/g, '')
    .replace(/^[. ]+/g, '');
  const cp = Array.from(name);
  if (cp.length > MAX_NAME_CODE_POINTS) name = cp.slice(0, MAX_NAME_CODE_POINTS).join('').trim();
  // Windows 保留设备名（CON/PRN/AUX/NUL/COM1..9/LPT1..9）不作为文件名片段；前缀有“拼豆图纸-”，不会触发，但片段单独校验。
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = '';
  return name;
}

/** RFC 5987 attr-char 编码（encodeURIComponent 之外补编码 ' ( ) *）。 */
export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildExportFilename(input: { projectId: string; projectName: string; cols: number; rows: number }): ExportFilenameInfo {
  const safeName = sanitizeFilenamePart(input.projectName);
  const dims = `${input.cols}x${input.rows}`;
  const utf8 = safeName.length > 0 ? `拼豆图纸-${safeName}-${dims}.png` : `拼豆图纸-${dims}.png`;
  const idPart = (input.projectId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'project';
  const ascii = `pindou-pattern-${idPart}-${dims}.png`;
  return {
    utf8,
    ascii,
    contentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(utf8)}`,
  };
}
