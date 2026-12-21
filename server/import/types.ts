/**
 * 图片入口（server/import）对外类型：decodeUpload 的输入/输出形状。
 *
 * 上层（app.ts / 03 的重新生成）只需要：
 *   const decoded = await decodeUpload(originalBytes, limits);
 *   → decoded.format / mediaType：按内容识别并被解码器确认的真实格式
 *   → decoded.width / height（= normalizedWidth / normalizedHeight）：应用 EXIF 方向后的完整源图宽高，
 *     是后续几何比例推导（初始建议、锁比例、换 mm、重新生成）的唯一来源
 *   → decoded.storedWidth / storedHeight：未应用方向前的存储宽高（仅记录/诊断）
 *   → decoded.orientation：EXIF Orientation 1..8（缺省/无效按 1）
 *   → decoded.rgba：归一方向后的完整 8-bit sRGB RGBA（行主序，长度 = width*height*4），
 *     已按 D-009 取色合同的输入（alpha 原样保留，未预乘、未裁剪、未缩放、未清理背景）
 *   → decoded.hasAlpha：是否存在 alpha < 255 的像素
 *
 * 失败一律抛 AppError（server/errors.ts）：带 HTTP 状态码、稳定错误码、可读中文消息；
 * 不产生任何持久化副作用，消息不包含服务器路径/堆栈。
 */

export type ImportFormat = 'jpeg' | 'png' | 'webp';
export type ImportMediaType = 'image/jpeg' | 'image/png' | 'image/webp';

export const IMPORT_MEDIA_TYPE: Readonly<Record<ImportFormat, ImportMediaType>> = Object.freeze({
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
});

/** EXIF Orientation 合法值 1..8（其他值/缺省视为 1）。 */
export type ImportOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface DecodedUpload {
  /** 按内容识别、并经解码器确认的真实格式（不信任扩展名/Content-Type）。 */
  format: ImportFormat;
  /** 对应的媒体类型（存入 sources.media_type；如 image/jpeg / image/png / image/webp）。 */
  mediaType: ImportMediaType;
  /** 归一（应用方向）后的完整源图宽（像素）——几何比例唯一来源。 */
  width: number;
  /** 归一（应用方向）后的完整源图高（像素）。 */
  height: number;
  /** 同 width（显式命名字段，便于调用方/报告引用）。 */
  normalizedWidth: number;
  normalizedHeight: number;
  /** 未应用 EXIF 方向前的存储宽高（仅记录/诊断，不用于比例推导）。 */
  storedWidth: number;
  storedHeight: number;
  /** EXIF Orientation（1..8；缺省/无效按 1）。 */
  orientation: ImportOrientation;
  /** 源图是否存在 alpha < 255 的像素（全不透明时为 false）。 */
  hasAlpha: boolean;
  /** 归一后的完整 8-bit sRGB RGBA（行主序；长度 = width*height*4）。 */
  rgba: Uint8Array;
  /** 原始上传字节长度。 */
  byteSize: number;
}

/** 方向 5/6/7/8 会交换宽高（EXIF 标准：旋转 90°/270° 或转置/横置）。 */
export function orientationSwapsAxes(orientation: number): boolean {
  return orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8;
}
