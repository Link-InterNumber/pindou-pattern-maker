/** 固定常量与输入上限（主机/浏览器/测试共用；改动需同步文档与测试）。 */

export const APP_NAME = '拼豆图纸生成器';
export const APP_ID = 'pindou-pattern-maker';
export const APP_VERSION = '0.1.0';

/**
 * 输入边界（02 起：静态 JPEG / PNG / WebP 按内容识别）。
 *  - 单次上传原始字节上限 25 MiB；源像素总量上限 25,000,000；单边上限 16,384 px。
 *  - 解码前按容器头（PNG IHDR / JPEG SOF / WebP VP8X|VP8|VP8L）检查，超限 413 + 可读中文消息。
 *  - 主机可用环境变量 PINDOU_MAX_UPLOAD_BYTES / PINDOU_MAX_SOURCE_PIXELS / PINDOU_MAX_SOURCE_SIDE 覆盖
 *    （见 server/import/limits.ts 与 README）；/api/meta 的 limits 反映程序内默认值。
 */
export const LIMITS = {
  /** 单次上传原始字节上限：25 MiB。 */
  maxUploadBytes: 25 * 1024 * 1024,
  /** 源图像素总量上限：25,000,000 像素（25 MP）。 */
  maxSourcePixels: 25_000_000,
  /** 单边像素上限（防止异常细长/超大边长）。 */
  maxSourceSide: 16384,
  /** 项目名称最大字符数（按 Unicode 码点计）。 */
  maxProjectNameLength: 80,
  /** 原始文件名最大字符数（仅作元数据与默认项目名来源）。 */
  maxFilenameLength: 200,
} as const;

/** 初始建议几何：完整源图（方向归一后）长边 52 格、每格 2.6 mm、锁原图比例。 */
export const INITIAL_LONG_SIDE = 52;
export const INITIAL_MM_PER_CELL = 2.6;
