/** 02 夹具索引（manifest 的只读包装；tests/helpers/02-*.ts 与 02 测试共用）。 */
import { loadManifest, type RejectFixture, type ValidFixture } from './import-oracle';

const manifest = loadManifest();
export const VALID: Map<string, ValidFixture> = new Map(manifest.valid.map((v) => [v.name, v]));
export const REJECT: Map<string, RejectFixture> = new Map(manifest.reject.map((r) => [r.name, r]));
export const MANIFEST = manifest;
export type { ValidFixture, RejectFixture };
