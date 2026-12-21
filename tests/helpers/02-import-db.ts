/**
 * 02 E2E：只读核对主机数据目录（SQLite）里保存的原图原始字节/来源元数据/项目状态。
 * 独立用 node:sqlite 打开（不调用生产 store），仅 SELECT；不写库、不改文件。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface StoredSourceRow {
  projectId: string;
  filename: string;
  mediaType: string;
  format: string;
  byteSize: number;
  sha256: string;
  width: number;
  height: number;
  storedWidth: number;
  storedHeight: number;
  orientation: number;
  storedAt: string;
  blobBytes: number;
  blobSha256: string;
  blobBase64Head: string;
}

export interface StoredPatternRow {
  projectId: string;
  id: string;
  cols: number;
  rows: number;
  mmPerCell: number;
  origin: string;
  dither: number;
  generation: number;
  revision: number;
  createdAt: string;
}

export interface StoredDbSnapshot {
  userVersion: number;
  projects: { id: string; name: string; status: string; lastErrorCode: string | null; lastErrorMessage: string | null; createdAt: string; updatedAt: string }[];
  sources: StoredSourceRow[];
  patterns: StoredPatternRow[];
  drafts: { projectId: string; cols: number; rows: number; mmPerCell: number; ratioLocked: number; dither: number; revision: number }[];
  counts: { projects: number; sources: number; patterns: number; drafts: number };
}

export function readStoredSource(dataDir: string, projectId: string): StoredSourceRow | null {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    const row = db
      .prepare('SELECT project_id, filename, media_type, format, byte_size, sha256, width, height, stored_width, stored_height, orientation, stored_at, bytes FROM sources WHERE project_id = ?')
      .get(projectId) as
      | {
          project_id: string;
          filename: string;
          media_type: string;
          format: string;
          byte_size: number;
          sha256: string;
          width: number;
          height: number;
          stored_width: number | null;
          stored_height: number | null;
          orientation: number | null;
          stored_at: string;
          bytes: Uint8Array;
        }
      | undefined;
    if (!row) return null;
    const blob = Buffer.from(row.bytes);
    return {
      projectId: row.project_id,
      filename: row.filename,
      mediaType: row.media_type,
      format: row.format,
      byteSize: Number(row.byte_size),
      sha256: row.sha256,
      width: Number(row.width),
      height: Number(row.height),
      storedWidth: row.stored_width === null ? Number(row.width) : Number(row.stored_width),
      storedHeight: row.stored_height === null ? Number(row.height) : Number(row.stored_height),
      orientation: Number(row.orientation ?? 1),
      storedAt: row.stored_at,
      blobBytes: blob.length,
      blobSha256: createHash('sha256').update(blob).digest('hex'),
      blobBase64Head: blob.subarray(0, 24).toString('base64'),
    };
  } finally {
    db.close();
  }
}

/** 只读快照：项目状态/来源元数据/patterns 行数/drafts 行数（不含原图字节全文，只给哈希与头）。 */
export function readStoredSnapshot(dataDir: string): StoredDbSnapshot {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    const uv = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const projects = (db.prepare('SELECT id, name, status, last_error_code, last_error_message, created_at, updated_at FROM projects ORDER BY created_at, id').all() as any[]).map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      lastErrorCode: p.last_error_code ?? null,
      lastErrorMessage: p.last_error_message ?? null,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));
    const src = db.prepare('SELECT project_id, filename, media_type, format, byte_size, sha256, width, height, stored_width, stored_height, orientation, stored_at, bytes FROM sources ORDER BY project_id').all() as any[];
    const sources: StoredSourceRow[] = src.map((row) => {
      const blob = Buffer.from(row.bytes);
      return {
        projectId: row.project_id,
        filename: row.filename,
        mediaType: row.media_type,
        format: row.format,
        byteSize: Number(row.byte_size),
        sha256: row.sha256,
        width: Number(row.width),
        height: Number(row.height),
        storedWidth: row.stored_width === null ? Number(row.width) : Number(row.stored_width),
        storedHeight: row.stored_height === null ? Number(row.height) : Number(row.stored_height),
        orientation: Number(row.orientation ?? 1),
        storedAt: row.stored_at,
        blobBytes: blob.length,
        blobSha256: createHash('sha256').update(blob).digest('hex'),
        blobBase64Head: blob.subarray(0, 24).toString('base64'),
      };
    });
    const patterns = (db.prepare('SELECT project_id, id, cols, rows, mm_per_cell, origin, dither, generation, revision, created_at FROM patterns ORDER BY project_id, id').all() as any[]).map((r) => ({
      projectId: r.project_id,
      id: r.id,
      cols: Number(r.cols),
      rows: Number(r.rows),
      mmPerCell: Number(r.mm_per_cell),
      origin: r.origin,
      dither: Number(r.dither),
      generation: Number(r.generation),
      revision: Number(r.revision),
      createdAt: r.created_at,
    }));
    const drafts = (db.prepare('SELECT project_id, cols, rows, mm_per_cell, ratio_locked, dither, revision FROM drafts ORDER BY project_id').all() as any[]).map((d) => ({
      projectId: d.project_id,
      cols: Number(d.cols),
      rows: Number(d.rows),
      mmPerCell: Number(d.mm_per_cell),
      ratioLocked: Number(d.ratio_locked),
      dither: Number(d.dither),
      revision: Number(d.revision),
    }));
    return {
      userVersion: Number(uv.user_version),
      projects,
      sources,
      patterns,
      drafts,
      counts: { projects: projects.length, sources: sources.length, patterns: patterns.length, drafts: drafts.length },
    };
  } finally {
    db.close();
  }
}
