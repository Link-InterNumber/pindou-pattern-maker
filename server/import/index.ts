/**
 * server/import 对外入口（票 02）。
 *
 * 上层只需要：
 *   import { decodeUpload, resolveImportLimitsFromEnv, IMPORT_LIMITS } from './import';
 *   const decoded = await decodeUpload(originalBytes, limits);
 *
 * 另导出容器校验函数供测试/诊断（inspectPng / inspectJpeg / inspectWebp / sniffContainer），
 * 不鼓励业务层绕过 decodeUpload 直接使用。
 */
export { decodeUpload, type DecodeDeps } from './decode';
export {
  IMPORT_LIMITS,
  resolveLimits,
  resolveImportLimitsFromEnv,
  formatByteLimit,
  formatCount,
  type ImportLimits,
  type ImportLimitsOverrides,
} from './limits';
export { IMPORT_MEDIA_TYPE, orientationSwapsAxes, type DecodedUpload, type ImportFormat, type ImportMediaType, type ImportOrientation } from './types';
export { sniffContainer, type SniffResult } from './sniff';
export { inspectPng, enforceSourceLimits, type PngContainerInfo } from './png';
export { inspectJpeg, parseJpegStructure, type JpegContainerInfo, type ParsedJpeg, type ParsedScan } from './jpeg';
export { inspectWebp, type WebpContainerInfo } from './webp';
