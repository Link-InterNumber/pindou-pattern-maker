/**
 * 项目存储（SQLite，node:sqlite 的 DatabaseSync；WAL + synchronous=FULL + foreign_keys=ON）。
 *
 * 职责：把“项目 + 原图原始字节 + 生效图纸（网格/几何/生成身份）+ 待应用草稿”以事务提交或整体回滚。
 *  - 01：创建项目（项目 + 原图 + 首张生效图 + 初始草稿，一次原子提交）与重命名。
 *  - 03：草稿保存（只写 drafts 表，绝不触碰 patterns）、重置草稿、重新生成（在一个事务里替换
 *    整张生效网格/几何/生成身份/版本，旧网格不被当输入；失败整体回滚）。
 *  - 读取只 SELECT 已提交数据；颗数/图例在读取时由 cells 逐格派生，不存独立计数真值。
 *  - 原图原始字节保存在 sources.bytes（重算的唯一输入来源），永不通过 HTTP 返回。
 *  - 读取不重算、不写库：pattern.id / created_at 在多次读取与重启前后保持不变（重新生成除外）。
 *
 * 迁移：用 PRAGMA user_version 记录 schema 版本；后续票追加 MIGRATIONS 条目，保证旧数据目录可升级打开。
 *  - v1（01）：projects / sources / patterns（origin 只允许 initial-upload）。
 *  - v2（03）：patterns 重建，追加 dither（04 占位，默认 0）、manual_edited（06 占位，默认 0）、
 *    generation、revision、updated_at；origin 允许 'initial-upload' | 'regenerate'；新增 drafts 表。
 *    旧项目升级时：生效参数原样保留，草稿初始化为与生效相同的几何（ratio_locked 由源图比例推导），
 *    故 01 旧数据目录打开后无待应用、可继续编辑草稿/重新生成。
 *  - v3（02）：projects 追加 status（ready | upload_failed | pending | generation_failed）与最近失败信息
 *    （last_error_code / last_error_message / last_error_at）；sources 追加 format（jpeg/png/webp）、
 *    stored_width / stored_height（未应用 EXIF 方向前的存储宽高）与 orientation（1..8）；width/height
 *    语义改为“EXIF 方向归一后的完整源图宽高”（v1/v2 旧数据无 EXIF，stored_width=width）。
 *    尚未生成（无生效图）的项目没有 patterns 行；upload_failed 项目也没有 sources/drafts 行。
 *    旧 v1/v2 数据目录升级后 status 全为 ready、format 全为 png、orientation=1、stored=归一宽高，不丢项目。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CellEditResponse,
  CellValue,
  DimensionEdit,
  DraftInfo,
  DraftResetRequest,
  DraftStateResponse,
  DraftUpdateRequest,
  EffectivePatternBrief,
  PendingField,
  PendingInfo,
  PatternInfo,
  PatternOrigin,
  ProjectLastError,
  ProjectDetail,
  ProjectStatus,
  ProjectSummary,
  RegenerateResponse,
  RetryableProjectDetail,
  RetryableProjectStatus,
  RetryableProjectSummary,
  SourceInfo,
  SourceFormat,
  SourceMediaType,
} from '../shared/api-types';
import {
  assertValidDraftGeometry,
  assertValidEffectiveGeometry,
  draftGeometryEquals,
  formatMmPerCell,
  formatRealSize,
  initialDraftGeometry,
  isRatioConsistent,
  parseDitherValue,
  pendingStateWithDither,
  resetDraftGeometry,
  applyDimensionEdit,
  type DraftGeometry,
  type EffectiveGeometry,
  type PendingState,
} from '../shared/dimensions';
import { geometryFromCells } from '../shared/geometry';
import { AppError, badRequest, isAppError, notFound, unprocessable } from './errors';
import { assertGridShape, deriveStats } from './engine/stats';
import { applyCellEditBatch } from './edit-batch';

export interface SourceRecord {
  filename: string;
  mediaType: SourceMediaType;
  bytes: Buffer;
  sha256: string;
  /** 归一（EXIF 方向应用）后的完整源图宽高 —— 几何比例唯一来源。 */
  width: number;
  height: number;
  /** 02：真实格式；缺省 'png'（01 旧调用方/旧数据）。 */
  format?: SourceFormat;
  /** 02：未应用方向前的存储宽高；缺省 = width/height。 */
  storedWidth?: number;
  storedHeight?: number;
  /** 02：EXIF Orientation 1..8；缺省 1。 */
  orientation?: number;
}

export interface PatternRecord {
  cols: number;
  rows: number;
  mmPerCell: number;
  cells: CellValue[];
  paletteId: string;
  paletteVersion: string;
  generatorVersion: string;
  algorithm: string;
  /** 04：抖动位置（0..100 整数）。缺省 0 = 无抖动最近实色（旧式/测试用）；新项目正式路径传 50。 */
  dither?: number;
  origin: 'initial-upload';
}

export interface PersistProjectInput {
  name: string;
  source: SourceRecord;
  pattern: PatternRecord;
  /** 可注入时间（测试/确定性演示）；默认当前时间。 */
  now?: Date;
}

export interface RenameResult {
  /** 就绪项目为 ProjectSummary；尚未生成的可重试项目为 RetryableProjectDetail（仅有名称/状态/来源元数据）。 */
  project: ProjectSummary | RetryableProjectDetail;
  savedAt: string;
}

/** 02：创建“尚未生成”的可重试项目（已有原图，尚无生效图）；pattern 之后由 completeInitialGeneration 原子写入。 */
export interface CreatePendingProjectInput {
  name: string;
  source: SourceRecord;
  now?: Date;
}

/** 02：首次生成提交输入（原图与草稿已在库中/同事务补齐；这里校验来源未变并写入首张生效图）。 */
export interface CompleteInitialGenerationInput {
  projectId: string;
  /** 首次生成所读取的原图 sha256（提交时必须仍等于 sources.sha256，防止原图被替换/并发变化）。 */
  expectedSourceSha256: string;
  /** 新生成的整图（来自解码后的归一源图 + 初始建议几何）。 */
  pattern: {
    cells: CellValue[];
    cols: number;
    rows: number;
    mmPerCell: number;
    paletteId: string;
    paletteVersion: string;
    generatorVersion: string;
    algorithm: string;
    /** 04：抖动位置（0..100 整数）；首次生成（含重试生成/重试上传成功）默认 50（v2 引擎）。 */
    dither?: number;
    origin: 'initial-upload';
  };
  now?: Date;
}

/** 02：重试上传——用新原图替换尚未生成项目的来源并原子生成生效图。 */
export interface RetryUploadCompleteInput {
  projectId: string;
  source: SourceRecord;
  pattern: CompleteInitialGenerationInput['pattern'];
  now?: Date;
}

export interface DraftRecord {
  cols: number;
  rows: number;
  mmPerCell: number;
  ratioLocked: boolean;
  dither: number;
  revision: number;
  updatedAt: string;
}

export interface UpdateDraftInput {
  /** 按序原子应用的一组编辑；任一条无效 → 整组不写并返回该条错误。 */
  edits: DimensionEdit[];
  /** 04：抖动草稿位置（0..100 整数）。与 edits 同批原子应用；非法 → 422 DITHER_INVALID（field='dither'），整组不写。 */
  dither?: unknown;
  expectedDraftRevision?: number;
  expectedPatternRevision?: number;
  now?: Date;
}

/** 重新生成提交输入：新网格已由调用方在事务外由原图完整重算并校验；这里只做版本校验 + 原子替换。 */
export interface RegenerateCommitInput {
  projectId: string;
  expectedDraftRevision: number;
  expectedPatternRevision: number;
  /** 本次重算所基于的草稿快照（提交时必须仍是当前草稿；否则视为过期请求）。 */
  expectedDraft: DraftGeometry & { dither: number };
  /** 本次重算所读取的原图字节 sha256（提交时原图必须未变）。 */
  expectedSourceSha256: string;
  /** 新生成的整图（全部格子；只来自原图 + 草稿参数，不来自旧网格）。 */
  pattern: {
    cells: CellValue[];
    paletteId: string;
    paletteVersion: string;
    generatorVersion: string;
    algorithm: string;
    dither: number;
  };
  /** 06：有手改时需显式确认；缺省/false 且 manual_edited=1 → 409 MANUAL_EDITS_CONFIRM_REQUIRED。 */
  confirmDiscardManualEdits?: boolean;
  now?: Date;
}

/** 06：手改批次提交输入（校验与应用由 server/edit-batch 纯逻辑完成，这里负责事务/版本/落库）。 */
export interface ApplyCellEditsInput {
  projectId: string;
  /** 页面所见生效版本（必填）；与主机当前不一致 → 409 PATTERN_VERSION_CONFLICT，不应用。 */
  expectedPatternRevision: number;
  /** 有序变更 [{ index, value }]（原始输入，由 applyCellEditBatch 做形状/索引/色号/H1/上限校验）。 */
  edits: unknown;
  now?: Date;
}

interface ProjectRow {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

interface SourceRow {
  project_id: string;
  filename: string;
  media_type: string;
  byte_size: number;
  sha256: string;
  width: number;
  height: number;
  stored_at: string;
  format: string;
  stored_width: number | null;
  stored_height: number | null;
  orientation: number;
}

interface PatternRow {
  id: string;
  project_id: string;
  cols: number;
  rows: number;
  mm_per_cell: number;
  cells_json: string;
  palette_id: string;
  palette_version: string;
  generator_version: string;
  algorithm: string;
  origin: string;
  dither: number;
  manual_edited: number;
  generation: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface JoinedRow extends ProjectRow {
  s_filename: string;
  s_media_type: string;
  s_byte_size: number;
  s_sha256: string;
  s_width: number;
  s_height: number;
  s_stored_at: string;
  s_format: string;
  s_stored_width: number | null;
  s_stored_height: number | null;
  s_orientation: number;
  p_id: string;
  p_cols: number;
  p_rows: number;
  p_mm_per_cell: number;
  p_cells_json: string;
  p_palette_id: string;
  p_palette_version: string;
  p_generator_version: string;
  p_algorithm: string;
  p_origin: string;
  p_dither: number;
  p_manual_edited: number;
  p_generation: number;
  p_revision: number;
  p_created_at: string;
  p_updated_at: string;
  d_cols: number;
  d_rows: number;
  d_mm_per_cell: number;
  d_ratio_locked: number;
  d_dither: number;
  d_revision: number;
  d_updated_at: string;
}

const SCHEMA_VERSION = 3;

/** 02：把 DB 中的字符串恢复为受支持的源格式/媒体类型（未知值回退 png，兼容旧库）。 */
function sourceFormatOf(raw: unknown): SourceFormat {
  return raw === 'jpeg' || raw === 'webp' || raw === 'png' ? raw : 'png';
}

function sourceMediaTypeOf(format: SourceFormat): SourceMediaType {
  return format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
}

function retryableStatusOf(raw: unknown): RetryableProjectStatus {
  return raw === 'upload_failed' || raw === 'generation_failed' || raw === 'pending' ? raw : 'generation_failed';
}

/**
 * SQLite busy_timeout：默认 5000ms。测试可用 PINDOU_SQLITE_BUSY_TIMEOUT_MS 缩短等待
 * （只影响等待时长，不改变任何业务规则；生产默认 5000 未变）。
 */
function sqliteBusyTimeoutMs(): number {
  const raw = process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return 5000;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 60_000 ? n : 5000;
}

/**
 * 迁移列表。每个条目是从版本 N-1 升到 N 的 SQL（或函数）。
 * 后续票新增表/列时在末尾追加 `{ version: 3, run: ... }`，不要改已发布的条目（v1/v2 已发布）。
 */
const MIGRATIONS: { version: number; run: (db: DatabaseSync) => void }[] = [
  {
    version: 1,
    run(db) {
      db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL CHECK (length(name) >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE sources (
          project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          filename TEXT NOT NULL,
          media_type TEXT NOT NULL,
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          width INTEGER NOT NULL CHECK (width >= 1),
          height INTEGER NOT NULL CHECK (height >= 1),
          bytes BLOB NOT NULL,
          stored_at TEXT NOT NULL
        );

        CREATE TABLE patterns (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
          cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300),
          rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
          mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0),
          cells_json TEXT NOT NULL,
          palette_id TEXT NOT NULL,
          palette_version TEXT NOT NULL,
          generator_version TEXT NOT NULL,
          algorithm TEXT NOT NULL,
          origin TEXT NOT NULL CHECK (origin IN ('initial-upload')),
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    // v2（票 03）：扩展生效图身份列 + 新增待应用草稿表；旧项目：draft = 生效几何（无待应用）。
    version: 2,
    run(db) {
      db.exec(`
        CREATE TABLE patterns_v2 (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
          cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300),
          rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
          mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0),
          cells_json TEXT NOT NULL,
          palette_id TEXT NOT NULL,
          palette_version TEXT NOT NULL,
          generator_version TEXT NOT NULL,
          algorithm TEXT NOT NULL,
          origin TEXT NOT NULL CHECK (origin IN ('initial-upload', 'regenerate')),
          dither INTEGER NOT NULL DEFAULT 0 CHECK (dither BETWEEN 0 AND 100),
          manual_edited INTEGER NOT NULL DEFAULT 0 CHECK (manual_edited IN (0, 1)),
          generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        INSERT INTO patterns_v2 (
          id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version,
          generator_version, algorithm, origin, dither, manual_edited, generation, revision, created_at, updated_at
        )
        SELECT id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version,
               generator_version, algorithm, origin, 0, 0, 1, 1, created_at, created_at
        FROM patterns;

        DROP TABLE patterns;
        ALTER TABLE patterns_v2 RENAME TO patterns;

        CREATE TABLE drafts (
          project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300),
          rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
          mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0),
          ratio_locked INTEGER NOT NULL DEFAULT 1 CHECK (ratio_locked IN (0, 1)),
          dither INTEGER NOT NULL DEFAULT 0 CHECK (dither BETWEEN 0 AND 100),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          updated_at TEXT NOT NULL
        );
      `);

      // 旧项目：草稿 = 生效几何；锁状态由“生效几何是否与原图比例相容”决定（初始建议总能相容）。
      const rows = db
        .prepare(
          `SELECT p.project_id AS project_id, p.cols AS cols, p.rows AS rows, p.mm_per_cell AS mm_per_cell,
                  p.created_at AS created_at, s.width AS width, s.height AS height
           FROM patterns p JOIN sources s ON s.project_id = p.project_id`,
        )
        .all() as unknown as { project_id: string; cols: number; rows: number; mm_per_cell: number; created_at: string; width: number; height: number }[];
      const insert = db.prepare(
        `INSERT INTO drafts (project_id, cols, rows, mm_per_cell, ratio_locked, dither, revision, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
      );
      for (const r of rows) {
        const locked = isRatioConsistent(Number(r.cols), Number(r.rows), { width: Number(r.width), height: Number(r.height) });
        insert.run(r.project_id, Number(r.cols), Number(r.rows), Number(r.mm_per_cell), locked ? 1 : 0, r.created_at);
      }
    },
  },
  {
    // v3（票 02）：项目状态/最近失败 + 来源真实格式/存储宽高/EXIF 方向。旧数据：全部 ready、png、orientation=1、stored=width/height。
    version: 3,
    run(db) {
      db.exec(`
        ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'
          CHECK (status IN ('ready', 'upload_failed', 'pending', 'generation_failed'));
        ALTER TABLE projects ADD COLUMN last_error_code TEXT;
        ALTER TABLE projects ADD COLUMN last_error_message TEXT;
        ALTER TABLE projects ADD COLUMN last_error_at TEXT;

        ALTER TABLE sources ADD COLUMN format TEXT NOT NULL DEFAULT 'png';
        ALTER TABLE sources ADD COLUMN stored_width INTEGER;
        ALTER TABLE sources ADD COLUMN stored_height INTEGER;
        ALTER TABLE sources ADD COLUMN orientation INTEGER NOT NULL DEFAULT 1;
        UPDATE sources SET stored_width = width, stored_height = height WHERE stored_width IS NULL;
      `);
    },
  },
];

const SELECT_JOINED = `
  SELECT pr.id AS id, pr.name AS name, pr.created_at AS created_at, pr.updated_at AS updated_at,
         s.filename AS s_filename, s.media_type AS s_media_type, s.byte_size AS s_byte_size,
         s.sha256 AS s_sha256, s.width AS s_width, s.height AS s_height, s.stored_at AS s_stored_at,
         s.format AS s_format, s.stored_width AS s_stored_width, s.stored_height AS s_stored_height,
         s.orientation AS s_orientation,
         p.id AS p_id, p.cols AS p_cols, p.rows AS p_rows, p.mm_per_cell AS p_mm_per_cell,
         p.cells_json AS p_cells_json, p.palette_id AS p_palette_id, p.palette_version AS p_palette_version,
         p.generator_version AS p_generator_version, p.algorithm AS p_algorithm, p.origin AS p_origin,
         p.dither AS p_dither, p.manual_edited AS p_manual_edited, p.generation AS p_generation,
         p.revision AS p_revision, p.created_at AS p_created_at, p.updated_at AS p_updated_at,
         d.cols AS d_cols, d.rows AS d_rows, d.mm_per_cell AS d_mm_per_cell, d.ratio_locked AS d_ratio_locked,
         d.dither AS d_dither, d.revision AS d_revision, d.updated_at AS d_updated_at
  FROM projects pr
  JOIN sources s ON s.project_id = pr.id
  JOIN patterns p ON p.project_id = pr.id
  JOIN drafts d ON d.project_id = pr.id
`;

/**
 * 02：尚未生成（无生效图）项目的只读查询：projects LEFT JOIN sources（upload_failed 没有 sources 行）。
 * 没有 patterns / drafts 参与（尚未生成的项目不写生效图；草稿在首次生成成功时才与生效图对齐落定）。
 */
const SELECT_RETRYABLE = `
  SELECT pr.id AS id, pr.name AS name, pr.created_at AS created_at, pr.updated_at AS updated_at,
         pr.status AS status, pr.last_error_code AS last_error_code, pr.last_error_message AS last_error_message,
         pr.last_error_at AS last_error_at,
         s.filename AS s_filename, s.media_type AS s_media_type, s.byte_size AS s_byte_size,
         s.sha256 AS s_sha256, s.width AS s_width, s.height AS s_height, s.stored_at AS s_stored_at,
         s.format AS s_format, s.stored_width AS s_stored_width, s.stored_height AS s_stored_height,
         s.orientation AS s_orientation
  FROM projects pr
  LEFT JOIN sources s ON s.project_id = pr.id
`;

interface RetryableJoinedRow {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  status: string;
  last_error_code: string | null;
  last_error_message: string | null;
  last_error_at: string | null;
  s_filename: string | null;
  s_media_type: string | null;
  s_byte_size: number | null;
  s_sha256: string | null;
  s_width: number | null;
  s_height: number | null;
  s_stored_at: string | null;
  s_format: string | null;
  s_stored_width: number | null;
  s_stored_height: number | null;
  s_orientation: number | null;
}

/** 当前生效几何（只含有效三要素）。 */
function effectiveFromRow(row: JoinedRow): EffectiveGeometry {
  return { cols: Number(row.p_cols), rows: Number(row.p_rows), mmPerCell: Number(row.p_mm_per_cell) };
}

/** 当前草稿（含锁状态与 04 占位 dither）。 */
function draftFromRow(row: JoinedRow): DraftGeometry & { dither: number } {
  return {
    cols: Number(row.d_cols),
    rows: Number(row.d_rows),
    mmPerCell: Number(row.d_mm_per_cell),
    ratioLocked: Number(row.d_ratio_locked) === 1,
    dither: Number(row.d_dither),
  };
}

/**
 * 更新/生效比较：几何 + dither 统一用 shared/dimensions.pendingStateWithDither（纯函数，权威规则）。
 * 锁状态不参与比较；几何与 dither 都相等 → 无待应用（summary=null）。
 */
function computePending(effective: EffectiveGeometry & { dither: number }, draft: EffectiveGeometry & { dither: number }): PendingInfo {
  const base: PendingState = pendingStateWithDither(
    { cols: effective.cols, rows: effective.rows, mmPerCell: effective.mmPerCell, dither: Number(effective.dither) },
    { cols: draft.cols, rows: draft.rows, mmPerCell: draft.mmPerCell, ratioLocked: true, dither: Number(draft.dither) },
  );
  return { hasPending: base.hasPending, changed: base.changed as PendingField[], summary: base.summary };
}

function originOf(row: JoinedRow): PatternOrigin {
  return row.p_origin === 'regenerate' ? 'regenerate' : 'initial-upload';
}

/** 02：从 JOIN 行构造对外来源元数据（含真实格式、归一宽高、存储宽高、EXIF 方向；永不含字节）。 */
function sourceInfoFromRow(row: JoinedRow): SourceInfo {
  const format = sourceFormatOf(row.s_format);
  const width = Number(row.s_width);
  const height = Number(row.s_height);
  return {
    filename: row.s_filename,
    mediaType: sourceMediaTypeOf(format),
    format,
    byteSize: Number(row.s_byte_size),
    sha256: row.s_sha256,
    width,
    height,
    storedWidth: row.s_stored_width === null || row.s_stored_width === undefined ? width : Number(row.s_stored_width),
    storedHeight: row.s_stored_height === null || row.s_stored_height === undefined ? height : Number(row.s_stored_height),
    orientation: Number(row.s_orientation ?? 1),
    storedAt: row.s_stored_at,
  };
}

function sourceSummaryFromRow(row: JoinedRow): Omit<SourceInfo, 'storedAt'> {
  const { storedAt: _storedAt, ...rest } = sourceInfoFromRow(row);
  return rest;
}

export class PatternStore {
  readonly dataDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(dataDir: string, db: DatabaseSync) {
    this.dataDir = dataDir;
    this.dbPath = join(dataDir, 'pindou.sqlite');
    this.db = db;
  }

  static open(dataDir: string): PatternStore {
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, 'pindou.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      // WAL：读写并发与崩溃恢复；FULL：每次提交都落稳（断电/强杀已提交数据不丢）。
      const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
      if (String(journal?.journal_mode ?? '').toLowerCase() !== 'wal') {
        throw new Error(`无法启用 SQLite WAL 模式（实际：${String(journal?.journal_mode)}）`);
      }
      db.exec('PRAGMA synchronous = FULL');
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(`PRAGMA busy_timeout = ${sqliteBusyTimeoutMs()}`);
      PatternStore.migrate(db);
      return new PatternStore(dataDir, db);
    } catch (err) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private static migrate(db: DatabaseSync): void {
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const current = Number(row?.user_version ?? 0);
    if (current > SCHEMA_VERSION) {
      throw new Error(`数据目录的 schema 版本（${current}）高于当前程序支持的版本（${SCHEMA_VERSION}）。`);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        migration.run(db);
        db.exec(`PRAGMA user_version = ${migration.version}`);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
    }
  }

  /** 当前 WAL 模式与 synchronous 等运行事实（诊断/测试用，只读）。 */
  pragmaState(): { journalMode: string; synchronous: number; foreignKeys: number; userVersion: number } {
    const jm = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const sy = this.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    const fk = this.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    const uv = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    return {
      journalMode: String(jm.journal_mode),
      synchronous: Number(sy.synchronous),
      foreignKeys: Number(fk.foreign_keys),
      userVersion: Number(uv.user_version),
    };
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private getJoinedRow(id: string): JoinedRow | undefined {
    return this.db.prepare(`${SELECT_JOINED} WHERE pr.id = ?`).get(id) as unknown as JoinedRow | undefined;
  }

  /** 乐观并发校验：传入的期望版本必须等于主机当前版本，否则 409 且不写任何状态。 */
  private assertVersions(row: JoinedRow, expectedDraftRevision?: number, expectedPatternRevision?: number): void {
    const draftRev = Number(row.d_revision);
    const patternRev = Number(row.p_revision);
    if (expectedDraftRevision !== undefined && expectedDraftRevision !== draftRev) {
      throw new AppError(
        409,
        'VERSION_CONFLICT',
        `草稿已在主机更新（主机当前草稿版本 v${draftRev}，本次请求基于 v${expectedDraftRevision}）。本次操作未应用；请重新载入项目后再试。`,
      );
    }
    if (expectedPatternRevision !== undefined && expectedPatternRevision !== patternRev) {
      throw new AppError(
        409,
        'VERSION_CONFLICT',
        `生效图已在主机更新（主机当前生效版本 v${patternRev}，本次请求基于 v${expectedPatternRevision}）。本次操作未应用；请重新载入项目后再试。`,
      );
    }
  }

  /**
   * 原子创建：项目 + 原图原始字节 + 首张生效图纸 + 初始草稿在同一次 SQLite 事务中提交。
   * 任何一步失败都整体回滚，不会留下半成品项目或空图。
   */
  persistProject(input: PersistProjectInput): ProjectDetail {
    const { name, source, pattern } = input;
    assertGridShape(pattern.cells, pattern.cols, pattern.rows);
    const stats = deriveStats(pattern.cells);
    geometryFromCells(pattern.cols, pattern.rows, pattern.mmPerCell);
    if (source.bytes.length !== source.bytes.byteLength) throw new Error('原图字节缓冲区非法');
    const now = (input.now ?? new Date()).toISOString();
    const projectId = `prj_${randomUUID()}`;
    const patternId = `pat_${randomUUID()}`;
    // 04：低频存储接口 persistProject 默认 dither=0（03 测试/旧式调用保持原行为）；正式初始生成走 completeInitialGeneration（传 50/v2）。
    const patternDither = pattern.dither ?? 0;
    const ditherParsed = parseDitherValue(patternDither);
    if (!ditherParsed.ok) throw new Error(`初始生成抖动位置非法：${ditherParsed.message}`);
    const initialDraft = { cols: pattern.cols, rows: pattern.rows, mmPerCell: pattern.mmPerCell, ratioLocked: true, dither: ditherParsed.value };

    return this.transaction(() => {
      this.db
        .prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(projectId, name, now, now);
      this.db
        .prepare(
          `INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at,
                                format, stored_width, stored_height, orientation)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          source.filename,
          source.mediaType,
          source.bytes.length,
          source.sha256,
          source.width,
          source.height,
          source.bytes,
          now,
          source.format ?? 'png',
          source.storedWidth ?? source.width,
          source.storedHeight ?? source.height,
          source.orientation ?? 1,
        );
      this.db
        .prepare(
          `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version,
                                 generator_version, algorithm, origin, dither, manual_edited, generation, revision,
                                 created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          patternId,
          projectId,
          pattern.cols,
          pattern.rows,
          pattern.mmPerCell,
          JSON.stringify(pattern.cells),
          pattern.paletteId,
          pattern.paletteVersion,
          pattern.generatorVersion,
          pattern.algorithm,
          pattern.origin,
          patternDither,
          0,
          1,
          1,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO drafts (project_id, cols, rows, mm_per_cell, ratio_locked, dither, revision, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(projectId, initialDraft.cols, initialDraft.rows, initialDraft.mmPerCell, initialDraft.ratioLocked ? 1 : 0, initialDraft.dither, 1, now);

      const detail = this.getProject(projectId);
      if (!detail) throw new Error('事务内未能读回刚创建的项目');
      if (detail.pattern.beanCount !== stats.beanCount) throw new Error('写入校验失败：颗数不一致');
      if (detail.pending.hasPending) throw new Error('写入校验失败：新项目不应有待应用草稿');
      return detail;
    });
  }

  /** 列出全部“已就绪（有生效图）”项目摘要（按创建时间升序，时间相同按 id 稳定排序）。只读。 */
  listProjects(): ProjectSummary[] {
    const rows = this.db.prepare(`${SELECT_JOINED} ORDER BY pr.created_at ASC, pr.id ASC`).all() as unknown as JoinedRow[];
    return rows.map((row) => this.toSummary(row));
  }

  /** 02：列出尚未生成（无生效图）的可重试项目摘要（upload_failed / pending / generation_failed）。只读。 */
  listRetryableProjects(): RetryableProjectSummary[] {
    const rows = this.db
      .prepare(`${SELECT_RETRYABLE} WHERE pr.status <> 'ready' ORDER BY pr.created_at ASC, pr.id ASC`)
      .all() as unknown as RetryableJoinedRow[];
    return rows.map((row) => this.toRetryableSummary(row));
  }

  /** 读取一个项目的完整详情（含生效网格/图例/待应用草稿）；不存在返回 null。只读，不重算、不写库。 */
  getProject(id: string): ProjectDetail | null {
    const row = this.getJoinedRow(id);
    if (!row) return null;
    return this.toDetail(row);
  }

  /** 02：读取尚未生成（无生效图）的可重试项目详情；不存在或已就绪返回 null。只读。 */
  getRetryableProject(id: string): RetryableProjectDetail | null {
    const row = this.db.prepare(`${SELECT_RETRYABLE} WHERE pr.id = ? AND pr.status <> 'ready'`).get(id) as unknown as RetryableJoinedRow | undefined;
    if (!row) return null;
    return this.toRetryableDetail(row);
  }

  /** 02：统一的项目视图（就绪 → ProjectDetail；尚未生成 → RetryableProjectDetail；不存在 → null）。只读。 */
  getProjectView(id: string): ProjectDetail | RetryableProjectDetail | null {
    return this.getProject(id) ?? this.getRetryableProject(id);
  }

  /** 读取原图原始字节（仅主机内部/重算用；绝不通过 HTTP 返回）。只读。 */
  readSource(projectId: string): (SourceRecord & { storedAt: string }) | null {
    const row = this.db
      .prepare('SELECT project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at, format, stored_width, stored_height, orientation FROM sources WHERE project_id = ?')
      .get(projectId) as unknown as (Omit<SourceRow, 'project_id'> & { bytes: Uint8Array }) | undefined;
    if (!row) return null;
    const format = sourceFormatOf(row.format);
    const width = Number(row.width);
    const height = Number(row.height);
    return {
      filename: row.filename,
      mediaType: sourceMediaTypeOf(format),
      bytes: Buffer.from(row.bytes),
      sha256: row.sha256,
      width,
      height,
      format,
      storedWidth: row.stored_width === null || row.stored_width === undefined ? width : Number(row.stored_width),
      storedHeight: row.stored_height === null || row.stored_height === undefined ? height : Number(row.stored_height),
      orientation: Number(row.orientation ?? 1),
      storedAt: row.stored_at,
    };
  }

  /** 重命名：只更新名称与 updated_at（一次事务）；不触碰原图、生效图纸与草稿。项目不存在返回 null。兼容尚未生成的可重试项目。 */
  renameProject(id: string, name: string, now: Date = new Date()): RenameResult | null {
    const at = now.toISOString();
    const changed = this.transaction(() => {
      const res = this.db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, at, id);
      return Number(res.changes);
    });
    if (changed === 0) return null;
    const row = this.getJoinedRow(id);
    if (row) return { project: this.toSummary(row), savedAt: at };
    const retryable = this.getRetryableProject(id);
    if (!retryable) return null;
    return { project: retryable, savedAt: at };
  }

  // -------------------------------------------------------------------------
  // 02：首次上传失败可重试 / 首次生成失败可重试
  // -------------------------------------------------------------------------

  /**
   * 首次上传/解码被拒：保留一个尚未生成的可重试项目（无来源、无生效图、无草稿）。
   * 仅记录项目名与可读失败原因；不伪造空网格。
   */
  createFailedProject(input: { name: string; code: string; message: string; now?: Date }): RetryableProjectDetail {
    const at = (input.now ?? new Date()).toISOString();
    const id = `prj_${randomUUID()}`;
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO projects (id, name, created_at, updated_at, status, last_error_code, last_error_message, last_error_at)
           VALUES (?, ?, ?, ?, 'upload_failed', ?, ?, ?)`,
        )
        .run(id, input.name, at, at, input.code, input.message.slice(0, 500), at);
      const detail = this.getRetryableProject(id);
      if (!detail) throw new Error('事务内未能读回刚创建的可重试项目');
      return detail;
    });
  }

  /**
   * 02：把真实原图原始字节与初始草稿落库（status=pending，尚无生效图），供首次生成；
   * 首次生成失败时保留来源与待生成/失败状态，可重试生成；成功后由 completeInitialGeneration 原子写入生效图。
   */
  createPendingProject(input: CreatePendingProjectInput): RetryableProjectDetail {
    const { name, source } = input;
    if (source.bytes.length !== source.bytes.byteLength) throw new Error('原图字节缓冲区非法');
    const at = (input.now ?? new Date()).toISOString();
    const id = `prj_${randomUUID()}`;
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO projects (id, name, created_at, updated_at, status, last_error_code, last_error_message, last_error_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL)`,
        )
        .run(id, name, at, at);
      this.insertSource(id, source, at);
      const detail = this.getRetryableProject(id);
      if (!detail) throw new Error('事务内未能读回刚创建的待生成项目');
      return detail;
    });
  }

  /**
   * 02：记录一次失败（不触碰原图字节、不写/删生效图、不改草稿几何/版本）。
   * status 由调用方决定（upload_failed / pending / generation_failed）；更新 updated_at 与最近失败信息（revision 不推进）。
   */
  markProjectFailed(projectId: string, status: RetryableProjectStatus, error: { code: string; message: string }, now: Date = new Date()): RetryableProjectDetail {
    const at = now.toISOString();
    return this.transaction(() => {
      const project = this.db.prepare('SELECT id, status FROM projects WHERE id = ?').get(projectId) as { id: string; status: string } | undefined;
      if (!project) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      if (project.status === 'ready') throw new AppError(409, 'PROJECT_ALREADY_READY', '该项目已有生效图；失败记录不会覆盖已生效的图纸与原图。');
      this.db
        .prepare('UPDATE projects SET status = ?, last_error_code = ?, last_error_message = ?, last_error_at = ?, updated_at = ? WHERE id = ?')
        .run(status, error.code, error.message.slice(0, 500), at, at, projectId);
      const detail = this.getRetryableProject(projectId);
      if (!detail) throw new Error('事务内未能读回失败项目');
      return detail;
    });
  }

  /**
   * 02：首次生成成功——在同一事务里写入首张生效图（origin=initial-upload、generation=1、revision=1）、
   * 把草稿对齐为初始建议几何、将项目置为 ready 并清除失败信息。只允许从非 ready 状态迁移；
   * 事务内校验原图 sha256 未变（防止生成期间来源被替换）。
   */
  completeInitialGeneration(input: CompleteInitialGenerationInput): ProjectDetail {
    const { projectId, pattern } = input;
    assertGridShape(pattern.cells, pattern.cols, pattern.rows);
    const stats = deriveStats(pattern.cells);
    geometryFromCells(pattern.cols, pattern.rows, pattern.mmPerCell);
    const at = (input.now ?? new Date()).toISOString();
    return this.transaction(() => {
      const project = this.db.prepare('SELECT id, status FROM projects WHERE id = ?').get(projectId) as { id: string; status: string } | undefined;
      if (!project) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      if (project.status === 'ready') throw new AppError(409, 'PROJECT_ALREADY_READY', '该项目已有生效图；不会重复写入初始生成结果。');
      const src = this.db.prepare('SELECT sha256, width, height FROM sources WHERE project_id = ?').get(projectId) as { sha256: string; width: number; height: number } | undefined;
      if (!src) throw unprocessable('SOURCE_MISSING', '该项目尚未保存原图，无法生成生效图；请先重新选择图片上传。');
      if (src.sha256 !== input.expectedSourceSha256) {
        throw new AppError(409, 'SOURCE_CHANGED', '原图已在主机变化（可能刚完成另一次重试）；本次生成结果未写入，请重新载入项目后再试。');
      }
      this.finalizeInitialGeneration(projectId, pattern, Number(src.width), Number(src.height), at);
      const detail = this.getProject(projectId);
      if (!detail) throw new Error('事务内未能读回刚生成的项目');
      if (detail.pattern.beanCount !== stats.beanCount) throw new Error('写入校验失败：颗数不一致');
      if (detail.pending.hasPending) throw new Error('写入校验失败：新项目不应有待应用草稿');
      return detail;
    });
  }

  /**
   * 02：重试上传成功——用新的原始上传字节替换尚未生成项目的来源（旧字节/旧来源元数据整体替换），
   * 并在同一事务写入首张生效图（基于新原图归一宽高 + 初始建议几何）、重置草稿为初始建议、置 ready、清失败信息。
   * 已有生效图的项目一律拒绝（409 SOURCE_REPLACE_NOT_ALLOWED）——不提供“更换原图”。
   */
  retryUploadComplete(input: RetryUploadCompleteInput): ProjectDetail {
    const { projectId, source, pattern } = input;
    if (source.bytes.length !== source.bytes.byteLength) throw new Error('原图字节缓冲区非法');
    assertGridShape(pattern.cells, pattern.cols, pattern.rows);
    const stats = deriveStats(pattern.cells);
    geometryFromCells(pattern.cols, pattern.rows, pattern.mmPerCell);
    const at = (input.now ?? new Date()).toISOString();
    return this.transaction(() => {
      const project = this.db.prepare('SELECT id, status FROM projects WHERE id = ?').get(projectId) as { id: string; status: string } | undefined;
      if (!project) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      if (project.status === 'ready') {
        throw new AppError(409, 'SOURCE_REPLACE_NOT_ALLOWED', '已有生效图的项目不提供更换原图/重新上传入口；本次上传未改动任何已有原图、图纸或草稿。');
      }
      // 替换来源（旧 pending 来源或不存在）；旧 draft 重置为按新来源的初始建议几何。
      this.db.prepare('DELETE FROM sources WHERE project_id = ?').run(projectId);
      this.insertSource(projectId, source, at);
      this.db.prepare('DELETE FROM drafts WHERE project_id = ?').run(projectId);
      this.finalizeInitialGeneration(projectId, pattern, source.width, source.height, at);
      const detail = this.getProject(projectId);
      if (!detail) throw new Error('事务内未能读回刚重试成功的项目');
      if (detail.pattern.beanCount !== stats.beanCount) throw new Error('写入校验失败：颗数不一致');
      if (detail.pending.hasPending) throw new Error('写入校验失败：重试成功后不应有待应用草稿');
      return detail;
    });
  }

  private insertSource(projectId: string, source: SourceRecord, at: string): void {
    this.db
      .prepare(
        `INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at,
                              format, stored_width, stored_height, orientation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        projectId,
        source.filename,
        source.mediaType,
        source.bytes.length,
        source.sha256,
        source.width,
        source.height,
        source.bytes,
        at,
        source.format ?? 'png',
        source.storedWidth ?? source.width,
        source.storedHeight ?? source.height,
        source.orientation ?? 1,
      );
  }

  /** 在事务内写入首张生效图 + 对齐初始草稿 + 置 ready/清失败（调用方负责事务与前置校验）。 */
  private finalizeInitialGeneration(
    projectId: string,
    pattern: CompleteInitialGenerationInput['pattern'],
    normalizedWidth: number,
    normalizedHeight: number,
    at: string,
  ): void {
    const patternId = `pat_${randomUUID()}`;
    // 04：首张生效图的 dither 来自生成身份（首次生成 v2 默认 50；兼容调用缺省 0）→ 写入 patterns.dither 与首份 draft.dither。
    const patternDither = pattern.dither ?? 0;
    const ditherParsed = parseDitherValue(patternDither);
    if (!ditherParsed.ok) throw new Error(`初始生成抖动位置非法：${ditherParsed.message}`);
    this.db
      .prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version,
                               generator_version, algorithm, origin, dither, manual_edited, generation, revision,
                               created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial-upload', ?, 0, 1, 1, ?, ?)`,
      )
      .run(
        patternId,
        projectId,
        pattern.cols,
        pattern.rows,
        pattern.mmPerCell,
        JSON.stringify(pattern.cells),
        pattern.paletteId,
        pattern.paletteVersion,
        pattern.generatorVersion,
        pattern.algorithm,
        patternDither,
        at,
        at,
      );
    // 02：首次生成成功时首份草稿 = 按归一后完整源图比例的初始建议几何（revision=1，与 01/03 新项目合同一致）。
    // 04：首份草稿 dither = 首张生效图的 dither（新项目默认 50；兼容调用缺省 0）。
    // 尚未生成期间不写草稿；重试上传/重试生成成功后这里重新落定首份草稿。
    const draft = initialDraftGeometry({ width: normalizedWidth, height: normalizedHeight });
    this.db.prepare('DELETE FROM drafts WHERE project_id = ?').run(projectId);
    this.db
      .prepare(
        `INSERT INTO drafts (project_id, cols, rows, mm_per_cell, ratio_locked, dither, revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(projectId, draft.cols, draft.rows, draft.mmPerCell, draft.ratioLocked ? 1 : 0, patternDither, at);
    this.db
      .prepare("UPDATE projects SET status = 'ready', last_error_code = NULL, last_error_message = NULL, last_error_at = NULL, updated_at = ? WHERE id = ?")
      .run(at, projectId);
  }

  // -------------------------------------------------------------------------
  // 03：草稿保存 / 重置 / 重新生成
  // -------------------------------------------------------------------------

  /**
   * 草稿保存：把一次或一组尺寸/豆规格/比例锁编辑应用到草稿并自动提交到主机。
   * - 只写 drafts 表（生效图/生效几何/颗数/版本一律不动）。
   * - 任一条编辑无效 → 抛 422 DIMENSION_EDIT_INVALID（带 field），整组不写，之前有效草稿保持不变。
   * - 期望版本不匹配 → 409 VERSION_CONFLICT，不写。
   * - 规范化后草稿与当前完全一致（如等价 mm 写法/无变化）→ 不写库，changed=false。
   */
  updateDraft(projectId: string, input: UpdateDraftInput): DraftStateResponse {
    const now = input.now ?? new Date();
    return this.transaction(() => {
      const row = this.getJoinedRow(projectId);
      if (!row) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      this.assertVersions(row, input.expectedDraftRevision, input.expectedPatternRevision);
      const source = { width: Number(row.s_width), height: Number(row.s_height) };
      const currentDraft = draftFromRow(row);
      let draft: DraftGeometry = currentDraft;
      let nextDither: number = Number(currentDraft.dither);
      let changed = false;
      for (const edit of input.edits) {
        const result = applyDimensionEdit(draft, source, edit);
        if (!result.ok) {
          throw new AppError(422, 'DIMENSION_EDIT_INVALID', result.message, result.field);
        }
        if (result.changed) changed = true;
        draft = result.draft;
      }
      // 04：dither 与几何 edits 同批原子应用——先校验全部输入，任一非法整组不写（之前有效草稿保持）。
      if (input.dither !== undefined) {
        const parsed = parseDitherValue(input.dither);
        if (!parsed.ok) {
          throw new AppError(422, 'DITHER_INVALID', parsed.message, 'dither');
        }
        if (parsed.value !== nextDither) changed = true;
        nextDither = parsed.value;
      }
      if (!changed) {
        // 没有任何实际变化：不写库、不推进版本；saved.at 取草稿最后真实提交时间。
        return this.draftStateFromRow(row, Date.parse(row.d_updated_at), false);
      }
      const at = now.toISOString();
      this.db
        .prepare(
          `UPDATE drafts SET cols = ?, rows = ?, mm_per_cell = ?, ratio_locked = ?, dither = ?, revision = revision + 1, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(draft.cols, draft.rows, draft.mmPerCell, draft.ratioLocked ? 1 : 0, nextDither, at, projectId);
      const newRow = this.getJoinedRow(projectId);
      if (!newRow) throw new Error('事务内未能读回刚保存草稿的项目');
      if (Number(newRow.d_revision) !== Number(row.d_revision) + 1) throw new Error('写入校验失败：草稿版本未推进');
      return this.draftStateFromRow(newRow, Date.parse(at), true);
    });
  }

  /**
   * 重置草稿：放弃未应用的尺寸草稿，几何回到当前生效值（只写 drafts 表；不是撤销手改/历史）。
   * 期望版本不匹配 → 409；草稿已与生效一致 → 不写库，changed=false。
   */
  resetDraft(projectId: string, input: DraftResetRequest & { now?: Date }): DraftStateResponse {
    const now = input.now ?? new Date();
    return this.transaction(() => {
      const row = this.getJoinedRow(projectId);
      if (!row) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      this.assertVersions(row, input.expectedDraftRevision, input.expectedPatternRevision);
      const source = { width: Number(row.s_width), height: Number(row.s_height) };
      const current: DraftGeometry & { dither: number } = draftFromRow(row);
      const effective = effectiveFromRow(row);
      const next = resetDraftGeometry(current, effective, source);
      const nextDraft: DraftGeometry & { dither: number } = { ...next, dither: Number(row.p_dither) };
      if (draftGeometryEquals(current, nextDraft) && Number(current.dither) === Number(nextDraft.dither)) {
        return this.draftStateFromRow(row, Date.parse(row.d_updated_at), false);
      }
      const at = now.toISOString();
      this.db
        .prepare(
          `UPDATE drafts SET cols = ?, rows = ?, mm_per_cell = ?, ratio_locked = ?, dither = ?, revision = revision + 1, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(nextDraft.cols, nextDraft.rows, nextDraft.mmPerCell, nextDraft.ratioLocked ? 1 : 0, nextDraft.dither, at, projectId);
      const newRow = this.getJoinedRow(projectId);
      if (!newRow) throw new Error('事务内未能读回刚重置草稿的项目');
      return this.draftStateFromRow(newRow, Date.parse(at), true);
    });
  }

  /**
   * 重新生成提交：在一个不可分割的事务里版本校验 → 原图/草稿一致性校验 → 整张替换生效图 →
   * 提交。任何一步失败（版本冲突、原图已变、网格非法、写入/提交失败、故障注入）都整体回滚：
   * 旧网格、旧生效几何/身份、旧草稿与原图保持原样。
   * 新网格的取整/取色由调用方在事务外完成（server/regenerate.ts），这里只做形状/值/统计校验与落库。
   */
  commitRegeneration(input: RegenerateCommitInput): RegenerateResponse {
    const now = input.now ?? new Date();
    const at = now.toISOString();
    return this.transaction(() => {
      const row = this.getJoinedRow(input.projectId);
      if (!row) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      this.assertVersions(row, input.expectedDraftRevision, input.expectedPatternRevision);
      if (Number(row.p_manual_edited) === 1 && input.confirmDiscardManualEdits !== true) {
        // 06 扩展点：03 恒无手改（manual_edited 恒 0），此分支为未来手改确认预留；不在此做假确认。
        throw new AppError(409, 'MANUAL_EDITS_CONFIRM_REQUIRED', '当前图纸存在手改；重新生成会永久丢失这些手改，请先确认后再重新生成。');
      }
      // 提交时草稿必须仍是计算所基于的同一份（防止“基于旧草稿算完、提交时草稿已变”的过期应用）。
      const current = draftFromRow(row);
      const expected = input.expectedDraft;
      const sameDraft =
        current.cols === expected.cols &&
        current.rows === expected.rows &&
        current.mmPerCell === expected.mmPerCell &&
        current.ratioLocked === expected.ratioLocked &&
        Number(current.dither) === Number(expected.dither);
      if (!sameDraft) {
        throw new AppError(409, 'VERSION_CONFLICT', '草稿在重算期间发生变化，本次重新生成未应用；请重新载入项目后再试。');
      }
      if (row.s_sha256 !== input.expectedSourceSha256) {
        throw new AppError(409, 'SOURCE_CHANGED', '主机保存的原图在重算期间发生变化，本次重新生成未应用；请重试。');
      }

      const cols = current.cols;
      const rows = current.rows;
      const mmPerCell = current.mmPerCell;
      const dither = Number(current.dither);
      assertValidEffectiveGeometry({ cols, rows, mmPerCell });
      assertGridShape(input.pattern.cells, cols, rows);
      const stats = deriveStats(input.pattern.cells);
      if (input.pattern.cells.length !== cols * rows) throw new Error('重算结果格数与草稿网格不一致');
      const paletteId = input.pattern.paletteId;
      const paletteVersion = input.pattern.paletteVersion;
      const generatorVersion = input.pattern.generatorVersion;
      const algorithm = input.pattern.algorithm;
      if (!paletteId || !paletteVersion || !generatorVersion || !algorithm) throw new Error('重算结果缺少生成身份');
      // 04：生成结果自报的 dither 必须等于本次提交的草稿 dither（防止“按 0 算却记 50”的身份不一致）。
      if (Number(input.pattern.dither) !== dither) throw new Error(`重算结果抖动位置（${String(input.pattern.dither)}）与草稿（${dither}）不一致`);

      const newPatternId = `pat_${randomUUID()}`;
      this.db
        .prepare(
          `UPDATE patterns
           SET id = ?, cols = ?, rows = ?, mm_per_cell = ?, cells_json = ?, palette_id = ?, palette_version = ?,
               generator_version = ?, algorithm = ?, origin = 'regenerate', dither = ?, manual_edited = 0,
               generation = generation + 1, revision = revision + 1, created_at = ?, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(
          newPatternId,
          cols,
          rows,
          mmPerCell,
          JSON.stringify(input.pattern.cells),
          paletteId,
          paletteVersion,
          generatorVersion,
          algorithm,
          dither,
          at,
          at,
          input.projectId,
        );
      this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(at, input.projectId);

      // 测试专用故障注入（默认关闭；仅用于验证事务回滚原子性）：写入已执行、COMMIT 前失败。
      if (process.env.PINDOU_FAULT_INJECT === 'regenerate-before-commit') {
        throw new Error('注入故障：事务提交前持久化失败（测试专用 PINDOU_FAULT_INJECT=regenerate-before-commit）');
      }

      const newRow = this.getJoinedRow(input.projectId);
      if (!newRow) throw new Error('事务内未能读回刚重新生成的项目');
      const detail = this.toDetail(newRow);
      if (detail.pattern.id !== newPatternId) throw new Error('写入校验失败：生效图 id 未更新');
      if (detail.pattern.beanCount !== stats.beanCount) throw new Error('写入校验失败：颗数不一致');
      if (detail.pending.hasPending) throw new Error('写入校验失败：重新生成后草稿应与生效对齐（无待应用）');
      if (detail.pattern.manualEdited) throw new Error('写入校验失败：重新生成后手改标记应清除');
      const previous = {
        id: row.p_id,
        generation: Number(row.p_generation),
        revision: Number(row.p_revision),
      };
      return {
        project: detail,
        saved: { at },
        result: {
          previousPatternId: previous.id,
          patternId: detail.pattern.id,
          generation: detail.pattern.generation,
          revision: detail.pattern.revision,
          cols: detail.pattern.cols,
          rows: detail.pattern.rows,
          mmPerCell: detail.pattern.mmPerCell,
          widthCm: detail.pattern.widthCm,
          heightCm: detail.pattern.heightCm,
          beanCount: detail.pattern.beanCount,
          colorCount: detail.pattern.colorCount,
          regeneratedAt: detail.pattern.createdAt,
        },
      } satisfies RegenerateResponse;
    });
  }

  /**
   * 06：应用一批手改到当前已生效图（单一 SQLite 事务；同步执行，与草稿/重算写入同一串行顺序）。
   *
   * 事务内顺序：
   *  ① 读当前项目（不存在 → 404 PROJECT_NOT_FOUND）；
   *  ② 版本校验：`expectedPatternRevision` 必须等于主机当前 `patterns.revision`，否则 409 `PATTERN_VERSION_CONFLICT`（不应用）；
   *  ③ 读取当前网格 → `applyCellEditBatch` 校验/应用（任一条非法 → 整批拒绝、不改图；400/422 code 透传）；
   *  ④ `changed=false`（涂成原色/空橡皮/批内改了又改回）→ 不写库、不推进版本、不置手改标记，返回 changed:false（saved.at=上次确认时间）；
   *  ⑤ `changed=true` → 只重写 `patterns.cells_json`、`revision=revision+1`、`manual_edited=1`、`updated_at=now`，
   *     并更新 `projects.updated_at`；**不动 drafts / draft.revision / 几何 / 参数 / 生成身份 / 色卡版本**；
   *  ⑥ 读回自检（revision+1、manual_edited=1、cells 回读一致）→ 返回权威 `CellEditResponse`。
   * 失败包装：SQLite busy/locked 等非业务错误 → 503 `CELL_EDIT_PERSIST_FAILED`（事务回滚，旧图原样）；其它 → 500 `CELL_EDIT_FAILED`。
   * 测试专用故障注入：`PINDOU_FAULT_INJECT=cells-before-commit`（写入已执行、COMMIT 前抛错 → 整个事务回滚）。
   */
  applyCellEdits(input: ApplyCellEditsInput): CellEditResponse {
    const now = input.now ?? new Date();
    const at = now.toISOString();
    try {
      return this.transaction(() => {
        const row = this.getJoinedRow(input.projectId);
        if (!row) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
        const currentRevision = Number(row.p_revision);
        if (!Number.isInteger(input.expectedPatternRevision) || input.expectedPatternRevision !== currentRevision) {
          throw new AppError(
            409,
            'PATTERN_VERSION_CONFLICT',
            `生效图已在主机更新（主机当前生效版本 v${currentRevision}，本次手改基于 v${String(input.expectedPatternRevision)}）。本批手改未应用；请重新载入项目后再试。`,
          );
        }
        const cols = Number(row.p_cols);
        const rows = Number(row.p_rows);
        const cells = this.parseCells(row);
        const result = applyCellEditBatch({ cells, cols, rows, edits: input.edits });
        if (!result.ok) {
          const indexHint = result.editIndex === undefined ? '' : `（第 ${result.editIndex + 1} 条）`;
          throw new AppError(result.statusCode, result.code, `${result.message}${indexHint}`, result.field);
        }
        if (!result.changed) {
          // 没有任何实际变化：不写库、不推进版本、不置手改标记；saved.at 取生效图最后真实提交时间。
          const info = this.toPatternInfo(row);
          return {
            projectId: input.projectId,
            pattern: info,
            versions: { patternRevision: info.revision, draftRevision: Number(row.d_revision) },
            changed: false,
            changedIndices: [],
            countDelta: [],
            beanDelta: 0,
            revision: info.revision,
            saved: { at: row.p_updated_at },
          } satisfies CellEditResponse;
        }
        this.db
          .prepare(
            `UPDATE patterns
             SET cells_json = ?, revision = revision + 1, manual_edited = 1, updated_at = ?
             WHERE project_id = ?`,
          )
          .run(JSON.stringify(result.cells), at, input.projectId);
        this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(at, input.projectId);

        // 测试专用故障注入（默认关闭；仅验证事务回滚原子性）：写入已执行、COMMIT 前失败。
        if (process.env.PINDOU_FAULT_INJECT === 'cells-before-commit') {
          throw new Error('注入故障：手改事务提交前持久化失败（测试专用 PINDOU_FAULT_INJECT=cells-before-commit）');
        }

        const newRow = this.getJoinedRow(input.projectId);
        if (!newRow) throw new Error('事务内未能读回刚保存手改的项目');
        const info = this.toPatternInfo(newRow);
        if (info.revision !== currentRevision + 1) throw new Error('写入校验失败：手改后生效版本未推进');
        if (info.manualEdited !== true) throw new Error('写入校验失败：手改后手改标记未置位');
        if (info.cells.length !== result.cells.length || info.cells.some((v, i) => v !== result.cells[i])) {
          throw new Error('写入校验失败：手改后回读网格与本次应用结果不一致');
        }
        const stats = deriveStats(info.cells);
        if (stats.beanCount !== info.beanCount || stats.legend.length !== info.colorCount) {
          throw new Error('写入校验失败：手改后颗数/图例派生不一致');
        }
        return {
          projectId: input.projectId,
          pattern: info,
          versions: { patternRevision: info.revision, draftRevision: Number(newRow.d_revision) },
          changed: true,
          changedIndices: result.changedIndices,
          countDelta: result.countDelta,
          beanDelta: result.beanDelta,
          revision: info.revision,
          saved: { at },
        } satisfies CellEditResponse;
      });
    } catch (err) {
      if (isAppError(err)) throw err;
      const raw = err instanceof Error ? err.message : String(err);
      if (/busy|locked|SQLITE_BUSY|SQLITE_LOCKED|readonly|read-only|注入故障/i.test(raw)) {
        throw new AppError(
          503,
          'CELL_EDIT_PERSIST_FAILED',
          '主机暂时无法写入数据（数据库被占用或只读）。本次手改未保存，图纸保持原样，请稍后重试。',
        );
      }
      throw new AppError(500, 'CELL_EDIT_FAILED', '主机保存本次手改时出错，本次手改未保存，图纸保持原样，请稍后重试。');
    }
  }

  /** 数据库自检（证据用）：表行数、完整性。只读。 */
  diagnostics(): { projects: number; sources: number; patterns: number; drafts: number; quickCheck: string; userVersion: number } {
    const one = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    const qc = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    const uv = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return {
      projects: one('SELECT COUNT(*) AS n FROM projects'),
      sources: one('SELECT COUNT(*) AS n FROM sources'),
      patterns: one('SELECT COUNT(*) AS n FROM patterns'),
      drafts: one('SELECT COUNT(*) AS n FROM drafts'),
      quickCheck: String(qc?.quick_check ?? 'unknown'),
      userVersion: Number(uv?.user_version ?? 0),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      // 正常关闭时做一次 WAL checkpoint（崩溃场景由 SQLite 自动恢复 WAL）。
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* 忽略：关闭阶段尽力而为 */
    }
    this.db.close();
  }

  private parseCells(row: JoinedRow): CellValue[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.p_cells_json);
    } catch {
      throw new Error(`项目 ${row.id} 的生效网格数据损坏（JSON 无法解析）`);
    }
    if (!Array.isArray(parsed)) throw new Error(`项目 ${row.id} 的生效网格数据损坏（不是数组）`);
    const cells = parsed as CellValue[];
    assertGridShape(cells, Number(row.p_cols), Number(row.p_rows));
    return cells;
  }

  private toPatternInfo(row: JoinedRow): PatternInfo {
    const cells = this.parseCells(row);
    const stats = deriveStats(cells);
    const geometry = geometryFromCells(Number(row.p_cols), Number(row.p_rows), Number(row.p_mm_per_cell));
    return {
      id: row.p_id,
      cols: geometry.cols,
      rows: geometry.rows,
      mmPerCell: geometry.mmPerCell,
      widthCm: geometry.widthCm,
      heightCm: geometry.heightCm,
      cells,
      legend: stats.legend,
      beanCount: stats.beanCount,
      colorCount: stats.colorCount,
      paletteId: row.p_palette_id,
      paletteVersion: row.p_palette_version,
      generatorVersion: row.p_generator_version,
      algorithm: row.p_algorithm,
      origin: originOf(row),
      dither: Number(row.p_dither),
      manualEdited: Number(row.p_manual_edited) === 1,
      generation: Number(row.p_generation),
      revision: Number(row.p_revision),
      createdAt: row.p_created_at,
      updatedAt: row.p_updated_at,
    };
  }

  private toDraftInfo(row: JoinedRow): DraftInfo {
    const cols = Number(row.d_cols);
    const rows = Number(row.d_rows);
    const mmPerCell = Number(row.d_mm_per_cell);
    const geometry = geometryFromCells(cols, rows, mmPerCell);
    const ratioLocked = Number(row.d_ratio_locked) === 1;
    return {
      cols,
      rows,
      mmPerCell,
      widthCm: geometry.widthCm,
      heightCm: geometry.heightCm,
      ratioLocked,
      dither: Number(row.d_dither),
      revision: Number(row.d_revision),
      updatedAt: row.d_updated_at,
    };
  }

  private toDetail(row: JoinedRow): ProjectDetail {
    const pattern = this.toPatternInfo(row);
    const draft = this.toDraftInfo(row);
    const pending = computePending(
      { cols: pattern.cols, rows: pattern.rows, mmPerCell: pattern.mmPerCell, dither: pattern.dither },
      { cols: draft.cols, rows: draft.rows, mmPerCell: draft.mmPerCell, dither: draft.dither },
    );
    const source: SourceInfo = sourceInfoFromRow(row);
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      source,
      pattern,
      draft,
      pending,
      versions: { patternRevision: pattern.revision, draftRevision: draft.revision },
      status: 'ready',
      lastError: null,
    };
  }

  private toSummary(row: JoinedRow): ProjectSummary {
    const stats = deriveStats(this.parseCells(row));
    const geometry = geometryFromCells(Number(row.p_cols), Number(row.p_rows), Number(row.p_mm_per_cell));
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      source: sourceSummaryFromRow(row),
      pattern: {
        id: row.p_id,
        cols: geometry.cols,
        rows: geometry.rows,
        mmPerCell: geometry.mmPerCell,
        widthCm: geometry.widthCm,
        heightCm: geometry.heightCm,
        beanCount: stats.beanCount,
        colorCount: stats.colorCount,
        paletteVersion: row.p_palette_version,
        generatorVersion: row.p_generator_version,
        createdAt: row.p_created_at,
      },
    };
  }

  private toEffectiveBrief(row: JoinedRow): EffectivePatternBrief {
    const stats = deriveStats(this.parseCells(row));
    const geometry = geometryFromCells(Number(row.p_cols), Number(row.p_rows), Number(row.p_mm_per_cell));
    return {
      id: row.p_id,
      cols: geometry.cols,
      rows: geometry.rows,
      mmPerCell: geometry.mmPerCell,
      widthCm: geometry.widthCm,
      heightCm: geometry.heightCm,
      beanCount: stats.beanCount,
      colorCount: stats.colorCount,
      dither: Number(row.p_dither),
      manualEdited: Number(row.p_manual_edited) === 1,
      generation: Number(row.p_generation),
      revision: Number(row.p_revision),
      origin: originOf(row),
      createdAt: row.p_created_at,
      updatedAt: row.p_updated_at,
    };
  }

  // ---------- 02：尚未生成（可重试）项目的视图 ----------

  private retryableLastError(row: RetryableJoinedRow): ProjectLastError | null {
    if (!row.last_error_code || !row.last_error_message) return null;
    return {
      code: row.last_error_code,
      message: row.last_error_message,
      at: row.last_error_at ?? row.updated_at,
    };
  }

  private retryableSourceInfo(row: RetryableJoinedRow, withStoredAt: boolean): (Omit<SourceInfo, 'storedAt'> | SourceInfo) | null {
    if (row.s_filename === null || row.s_sha256 === null || row.s_width === null || row.s_height === null) return null;
    const format = sourceFormatOf(row.s_format);
    const width = Number(row.s_width);
    const height = Number(row.s_height);
    const base = {
      filename: row.s_filename,
      mediaType: sourceMediaTypeOf(format),
      format,
      byteSize: Number(row.s_byte_size ?? 0),
      sha256: row.s_sha256,
      width,
      height,
      storedWidth: row.s_stored_width === null || row.s_stored_width === undefined ? width : Number(row.s_stored_width),
      storedHeight: row.s_stored_height === null || row.s_stored_height === undefined ? height : Number(row.s_stored_height),
      orientation: Number(row.s_orientation ?? 1),
    };
    if (!withStoredAt) return base;
    return { ...base, storedAt: row.s_stored_at ?? row.updated_at };
  }

  private toRetryableSummary(row: RetryableJoinedRow): RetryableProjectSummary {
    const source = this.retryableSourceInfo(row, false);
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status: retryableStatusOf(row.status),
      source,
      lastError: this.retryableLastError(row),
    };
  }

  private toRetryableDetail(row: RetryableJoinedRow): RetryableProjectDetail {
    const source = this.retryableSourceInfo(row, true) as SourceInfo | null;
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status: retryableStatusOf(row.status),
      source,
      pattern: null,
      lastError: this.retryableLastError(row),
      canRetryGenerate: source !== null,
      draft: null,
      pending: null,
      versions: null,
    };
  }

  private draftStateFromRow(row: JoinedRow, savedAtMs: number, changed: boolean): DraftStateResponse {
    const draft = this.toDraftInfo(row);
    const pattern = this.toPatternInfo(row);
    const pending = computePending(
      { cols: pattern.cols, rows: pattern.rows, mmPerCell: pattern.mmPerCell, dither: pattern.dither },
      { cols: draft.cols, rows: draft.rows, mmPerCell: draft.mmPerCell, dither: draft.dither },
    );
    const savedAt = new Date(Number.isFinite(savedAtMs) ? savedAtMs : Date.now()).toISOString();
    return {
      projectId: row.id,
      draft,
      pending,
      versions: { patternRevision: pattern.revision, draftRevision: draft.revision },
      pattern: this.toEffectiveBrief(row),
      saved: { at: savedAt },
      changed,
    };
  }
}
