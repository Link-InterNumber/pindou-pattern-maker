/** 票 07 证据目录 helper（与 03/04/05/06 的 evidence helper 同约定）。 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './host';

export const EVIDENCE_REL_DIR_07 = '.scratch/pindou-pattern-maker/coordination/reports/07/evidence';
export const EVIDENCE_DIR_07 = join(REPO_ROOT, ...EVIDENCE_REL_DIR_07.split('/'));

export function writeEvidence07(name: string, data: unknown): string {
  mkdirSync(EVIDENCE_DIR_07, { recursive: true });
  const file = join(EVIDENCE_DIR_07, name);
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}
