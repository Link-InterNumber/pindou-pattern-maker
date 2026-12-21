#!/usr/bin/env node
// 拼豆图纸生成器 — Windows x64 离线分发包构建脚本（票 08）
//
// 一条命令从当前源码生成可直接运行、不联网的成品分发包（默认 release/）：
//   1) npm run build（严格类型检查 + 主机 esbuild 单文件 + 前端 Vite）→ dist/server、web/dist
//   2) 在临时 staging 目录执行 npm ci --omit=dev --ignore-scripts（严格按 lockfile，仅生产依赖）
//   3) 复制包内 Node 运行时 node.exe + 运行时依赖最小闭包（裁剪测试/docs/TS 源码/多余字体）
//      + 生产构建产物 + 启动器 + 中文提示 + README/启动说明 + 许可 + 版本/清单/哈希；可选 zip
// 不把 node.exe 放进源码树；分发包输出到 release/（已加入 .gitignore）。
//
// 用法（在仓库根目录）：
//   node scripts/package-offline.mjs                 # 默认：构建 + 安装生产依赖 + 生成 release/<name>/ 与 zip
//   node scripts/package-offline.mjs --skip-build    # 复用现有 dist/server 与 web/dist（已构建时更快）
//   node scripts/package-offline.mjs --no-zip        # 只生成目录
//   node scripts/package-offline.mjs --out=D:\release
//   node scripts/package-offline.mjs --deps=repo     # 制作机无 npm 网络/缓存时复用仓库 node_modules（仍按 lockfile 算闭包）
//   node scripts/package-offline.mjs --keep-stage    # 保留 %TEMP% staging 便于排查
// 环境变量：PINDOU_NODE_EXE（默认 C:\Program Files\nodejs\node.exe）、PINDOU_NPM_CLI。
//
// 退出码：0 成功；非 0 失败并打印清晰中文原因。本脚本只在“制作阶段”需要 npm registry 或本地缓存；
// 生成的成品运行时不联网、不需要 npm/node（只用包内 runtime/node.exe）。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ''), 'true'];
  }),
);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(args.repo ?? (existsSync(join(HERE, '..', 'package.json')) ? join(HERE, '..') : process.cwd()));
const OUT_ROOT = resolve(args.out ?? join(REPO, 'release'));
const ASSETS = resolve(args.assets ?? join(REPO, 'packaging'));
const NODE_EXE = resolve(args['node-exe'] ?? process.env.PINDOU_NODE_EXE ?? 'C:\\Program Files\\nodejs\\node.exe');
const SKIP_BUILD = args['skip-build'] === 'true';
const NO_ZIP = args['no-zip'] === 'true';
const KEEP_STAGE = args['keep-stage'] === 'true';
const DEPS_MODE = args.deps ?? 'ci';

const log = (msg) => console.log(`[package-offline] ${msg}`);
const fail = (msg) => { console.error(`[package-offline] 失败：${msg}`); process.exit(2); };
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const size = (file) => statSync(file).size;

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: REPO, stdio: 'inherit', windowsHide: true, ...opts });
  if (r.error) fail(`无法执行 ${cmd}：${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${argv.join(' ')} 退出码 ${r.status}`);
}
// npm 以 node + npm-cli.js 方式运行：避免 Windows 上 npm.cmd 位于带空格路径（C:\Program Files\…）时的 shell 引号问题，
// 也绕开 PowerShell 对 npm.ps1 的执行策略拦截。
function runNpm(argv, cwd) {
  const cli = process.env.PINDOU_NPM_CLI || join(dirname(NODE_EXE), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(cli)) return run(process.execPath, [cli, ...argv], { cwd });
  const npmCmd = join(dirname(NODE_EXE), 'npm.cmd');
  if (!existsSync(npmCmd)) fail(`找不到 npm：${cli} / ${npmCmd}（请确认制作机已装 Node/npm，或设 PINDOU_NPM_CLI）`);
  const line = `"${npmCmd}" ${argv.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ')}`;
  return run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', `"${line}"`], { cwd });
}

if (!existsSync(join(REPO, 'package.json'))) fail(`未找到仓库 package.json：${REPO}`);
const rootPkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
const VERSION = rootPkg.version;
const PKG_NAME = `pindou-pattern-maker-${VERSION}-win-x64`;
const pkgDir = join(OUT_ROOT, PKG_NAME);
const zipPath = join(OUT_ROOT, `${PKG_NAME}.zip`);
if (pkgDir === REPO || REPO.startsWith(pkgDir + sep)) fail('输出目录不能覆盖仓库');
if (!existsSync(NODE_EXE)) fail(`找不到 Node 运行时：${NODE_EXE}（用 PINDOU_NODE_EXE 或 --node-exe 指定 node.exe）`);
if (!existsSync(join(ASSETS, 'launchers', 'pindou.cmd'))) fail(`找不到打包资产目录（--assets）：${ASSETS}`);
if (!existsSync(join(ASSETS, 'licenses', 'Node-LICENSE.txt'))) fail(`缺少 Node 许可：${join(ASSETS, 'licenses', 'Node-LICENSE.txt')}`);

// ---------- 1. Build ----------
if (!SKIP_BUILD) {
  log('构建：npm run build（类型检查 + 主机 bundle + 前端 Vite）…');
  runNpm(['run', 'build'], REPO);
} else {
  log('跳过构建（--skip-build），使用现有 dist/server 与 web/dist');
}
for (const f of ['dist/server/index.js', 'web/dist/index.html', 'package-lock.json']) {
  if (!existsSync(join(REPO, f))) fail(`缺少构建产物/锁文件：${f}。请先运行 npm.cmd run build 与 npm install。`);
}

// ---------- 2. Staging production install (lockfile-exact) ----------
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const stageDir = join(process.env.TEMP ?? process.env.TMP ?? '/tmp', `pindou-package-stage-${stamp}-${process.pid}`);
const stageApp = join(stageDir, 'app');
mkdirSync(stageApp, { recursive: true });
copyFileSync(join(REPO, 'package.json'), join(stageApp, 'package.json'));
copyFileSync(join(REPO, 'package-lock.json'), join(stageApp, 'package-lock.json'));
let nmSrc, lockSrc;
if (DEPS_MODE === 'ci') {
  log(`安装生产依赖到临时 staging（npm ci --omit=dev --ignore-scripts）：${stageApp}`);
  runNpm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stageApp);
  nmSrc = join(stageApp, 'node_modules');
  lockSrc = join(stageApp, 'package-lock.json');
} else if (DEPS_MODE === 'repo') {
  log('复用仓库现有 node_modules（--deps=repo；仍按 lockfile 计算运行时闭包；用于无 npm 网络/缓存的制作机）');
  nmSrc = join(REPO, 'node_modules');
  lockSrc = join(REPO, 'package-lock.json');
} else {
  fail(`未知 --deps=${DEPS_MODE}（支持 ci | repo）`);
}
const lock = JSON.parse(readFileSync(lockSrc, 'utf8'));
const lockPkgs = lock.packages ?? {};

// ---------- 3. Runtime closure from lockfile ----------
// Roots = packages the bundled server imports or resolves at runtime. Kept in sync with
// dist/server/index.js external imports + server/export/fonts.ts createRequire lookup.
const RUNTIME_ROOTS = ['fastify', '@fastify/static', '@fastify/multipart', 'sharp', 'ws', '@napi-rs/canvas', '@fontsource/noto-sans-sc'];
function resolveDep(fromKey, depName) {
  let base = fromKey;
  for (;;) {
    const cand = (base ? base + '/' : '') + 'node_modules/' + depName;
    if (lockPkgs[cand]) return cand;
    if (!base) return null;
    const idx = base.lastIndexOf('/node_modules/');
    base = idx >= 0 ? base.slice(0, idx) : '';
  }
}
for (const r of RUNTIME_ROOTS) {
  if (!lockPkgs['node_modules/' + r]) fail(`lockfile 缺少运行时依赖 ${r}。请确认 package.json/lockfile 已包含全部生产依赖（如 @napi-rs/canvas）并重新 npm install。`);
}
const closure = new Set();
const queue = RUNTIME_ROOTS.map((r) => 'node_modules/' + r);
while (queue.length) {
  const key = queue.shift();
  if (closure.has(key)) continue;
  closure.add(key);
  const p = lockPkgs[key];
  const deps = { ...(p.dependencies ?? {}), ...(p.optionalDependencies ?? {}) };
  for (const name of Object.keys(deps)) {
    const k = resolveDep(key, name);
    if (k) queue.push(k);
  }
}
for (const must of ['@img/sharp-win32-x64', '@napi-rs/canvas-win32-x64-msvc']) {
  if (!existsSync(join(nmSrc, must))) fail(`运行时原生平台包缺失：node_modules/${must}。请在 Windows x64 上执行 npm ci --omit=dev（或先 npm install）。`);
}

// ---------- 4. Assemble output (clean old artifacts first) ----------
if (existsSync(OUT_ROOT)) {
  for (const e of readdirSync(OUT_ROOT)) {
    if (/^pindou-pattern-maker-.*-win-x64(\.zip)?$/.test(e) || /^SHA256SUMS-.*\.txt$/.test(e) || e === 'package-summary.json') {
      const p = join(OUT_ROOT, e);
      if (p !== pkgDir && p !== zipPath) rmSync(p, { recursive: true, force: true });
    }
  }
}
log(`组装分发包：${pkgDir}`);
if (existsSync(pkgDir)) rmSync(pkgDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });

// 4a. app code / frontend / runtime / lockfile
mkdirSync(join(pkgDir, 'app', 'dist', 'server'), { recursive: true });
cpSync(join(REPO, 'dist', 'server'), join(pkgDir, 'app', 'dist', 'server'), { recursive: true });
cpSync(join(REPO, 'web', 'dist'), join(pkgDir, 'app', 'web', 'dist'), { recursive: true });
mkdirSync(join(pkgDir, 'runtime'), { recursive: true });
copyFileSync(NODE_EXE, join(pkgDir, 'runtime', 'node.exe'));
copyFileSync(lockSrc, join(pkgDir, 'app', 'package-lock.json'));

// 4b. Runtime node_modules closure (pruned: no tests/docs/TS sources/maps/dev files)
const SKIP_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'docs', 'doc', 'examples', 'example', 'benchmarks', 'benchmark', 'test-d', '.github', '.nyc_output', 'coverage']);
const SKIP_FILE_RE = /\.(ts|tsx|mts|cts|map|cc|cpp|c|h|hpp|pdb|lib|a|gyp|gypi)$/i;
const KEEP_FILE_RE = /^(licen[cs]e|copying|notice)(\.|$)/i;
function keepSrc(src) {
  const rel = relative(nmSrc, src).replace(/\\/g, '/');
  if (rel === '') return true;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (SKIP_DIRS.has(parts[i].toLowerCase())) return false;
  }
  const base = parts[parts.length - 1];
  if (KEEP_FILE_RE.test(base)) return true;
  if (/^(changelog|history)/i.test(base)) return false;
  if (SKIP_FILE_RE.test(base)) return false;
  return true;
}
const copiedPkgs = [];
for (const key of [...closure].sort()) {
  const rel = key.slice('node_modules/'.length);
  const from = join(nmSrc, rel);
  if (!existsSync(from)) continue; // optional platform package for another OS/arch
  const to = join(pkgDir, 'app', 'node_modules', rel);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: true, filter: keepSrc });
  copiedPkgs.push(rel);
}
for (const must of [
  'app/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
  'app/node_modules/@img/sharp-win32-x64/lib/libvips-cpp-8.18.8.dll',
  'app/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.6.node',
  'app/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
]) {
  if (!existsSync(join(pkgDir, must))) fail(`裁剪后缺少原生二进制：${must}`);
}
// @napi-rs/canvas needs icudtl.dat alongside the .node (unicode/text shaping).
if (!existsSync(join(pkgDir, 'app/node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat'))) fail('裁剪后缺少 @napi-rs/canvas icudtl.dat');

// 4c. @fontsource/noto-sans-sc: keep only the export fonts (chinese-simplified 400/700 + latin 400/700) + metadata/license.
const fsDir = join(pkgDir, 'app', 'node_modules', '@fontsource', 'noto-sans-sc');
const fsSrc = join(nmSrc, '@fontsource', 'noto-sans-sc');
if (!existsSync(fsDir)) fail('裁剪后缺少 @fontsource/noto-sans-sc');
for (const sub of readdirSync(fsDir)) {
  if (['package.json', 'LICENSE', 'README.md'].includes(sub)) continue;
  rmSync(join(fsDir, sub), { recursive: true, force: true });
}
mkdirSync(join(fsDir, 'files'), { recursive: true });
let fontKept = 0;
for (const f of readdirSync(join(fsSrc, 'files'))) {
  if (/^noto-sans-sc-(chinese-simplified|latin)-(400|700)-normal\.(woff|woff2)$/.test(f)) {
    copyFileSync(join(fsSrc, 'files', f), join(fsDir, 'files', f));
    fontKept++;
  }
}
if (fontKept < 4) fail(`fontsource 导出字体裁剪异常：仅保留 ${fontKept} 个字体文件`);

// 4d. app/package.json (minimal production manifest; no devDependencies/scripts)
const runtimeDeps = {};
for (const r of RUNTIME_ROOTS) runtimeDeps[r] = lockPkgs['node_modules/' + r]?.version ?? rootPkg.dependencies?.[r] ?? '*';
const appPkg = {
  name: 'pindou-pattern-maker-app',
  version: VERSION,
  private: true,
  description: '拼豆图纸生成器 — 生产运行时（离线分发包内置；无需 npm install）',
  type: 'module',
  engines: rootPkg.engines ?? { node: '>=22.0.0' },
  dependencies: runtimeDeps,
};
writeFileSync(join(pkgDir, 'app', 'package.json'), JSON.stringify(appPkg, null, 2) + '\n');

// ---------- 5. Licenses / docs / launchers ----------
mkdirSync(join(pkgDir, 'docs', 'licenses'), { recursive: true });
for (const f of readdirSync(join(REPO, 'docs', 'licenses'))) {
  if (/\.txt$/i.test(f)) copyFileSync(join(REPO, 'docs', 'licenses', f), join(pkgDir, 'docs', 'licenses', f));
}
copyFileSync(join(ASSETS, 'licenses', 'Node-LICENSE.txt'), join(pkgDir, 'docs', 'licenses', 'Node-LICENSE.txt'));
for (const f of readdirSync(join(ASSETS, 'licenses'))) {
  if (/^Node-SHASUMS/i.test(f)) copyFileSync(join(ASSETS, 'licenses', f), join(pkgDir, 'docs', f));
}
copyFileSync(join(ASSETS, 'launchers', 'pindou.cmd'), join(pkgDir, 'pindou.cmd'));
copyFileSync(join(ASSETS, 'launchers', '启动拼豆图纸生成器.bat'), join(pkgDir, '启动拼豆图纸生成器.bat'));
copyFileSync(join(ASSETS, 'launchers', 'Start Pindou Pattern Maker.bat'), join(pkgDir, 'Start Pindou Pattern Maker.bat'));
mkdirSync(join(pkgDir, 'launcher-msgs'), { recursive: true });
for (const f of readdirSync(join(ASSETS, 'launchers', 'msgs'))) {
  if (f.endsWith('.txt')) copyFileSync(join(ASSETS, 'launchers', 'msgs', f), join(pkgDir, 'launcher-msgs', f));
}
// Pure ASCII check for batch launchers (cmd.exe UTF-8 parsing pitfall; all Chinese text lives in launcher-msgs).
for (const f of ['pindou.cmd', '启动拼豆图纸生成器.bat', 'Start Pindou Pattern Maker.bat']) {
  const buf = readFileSync(join(pkgDir, f));
  if (buf.some((b) => b > 0x7f)) fail(`启动器不是纯 ASCII（cmd.exe 对 UTF-8 批处理的解析有缺陷）：${f}`);
  if (!buf.includes(Buffer.from('\r\n'))) fail(`启动器缺少 CRLF 行尾：${f}`);
}
writeFileSync(join(pkgDir, 'README.md'), readFileSync(join(ASSETS, 'README-package.md'), 'utf8').replaceAll('{{VERSION}}', VERSION));
writeFileSync(join(pkgDir, '启动说明.txt'), readFileSync(join(ASSETS, '启动说明.txt'), 'utf8'));

// License table from the shipped packages' own package.json.
const licenseRows = [];
for (const rel of copiedPkgs) {
  const dir = join(pkgDir, 'app', 'node_modules', rel);
  let pj;
  try { pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { continue; }
  let lic = typeof pj.license === 'string' ? pj.license : pj.license?.type ?? '';
  if (!lic) lic = lockPkgs['node_modules/' + rel]?.license ?? 'see package LICENSE';
  let hasLicenseFile = false;
  try { hasLicenseFile = readdirSync(dir).some((n) => /^(licen[cs]e|copying)/i.test(n)); } catch { /* ignore */ }
  licenseRows.push({ name: rel, version: pj.version, license: lic, licenseFile: hasLicenseFile ? `app/node_modules/${rel}/LICENSE` : '' });
}
licenseRows.sort((a, b) => a.name.localeCompare(b.name));
const notices = [
  '# 第三方组件与许可（THIRD-PARTY NOTICES）',
  '',
  '本离线分发包内含以下第三方组件及其许可文本。完整许可原文随包放在 `docs/licenses/` 和 `app/node_modules/<包名>/LICENSE*`。',
  '',
  '## 内置运行时',
  '',
  `- **Node.js ${process.version}**（MIT 及随附的第三方许可）— 官方 win-x64 二进制 \`runtime/node.exe\`；许可全文 \`docs/licenses/Node-LICENSE.txt\`（官方 v26.14.0 发行版 LICENSE）。来源：https://nodejs.org/dist/v26.14.0/ ；win-x64/node.exe 的官方 SHA-256 为 \`14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623\`，与包内 runtime/node.exe 一致。另见 \`docs/Node-SHASUMS256.txt\`。`,
  '',
  '## 色卡数据与字体',
  '',
  '- **MARD 221 常用色参考值**（221 条 = 220 实色 + H1 透明禁用）— 来源：BeadSheet「MARD 色号表」的“MARD 参考色值”主列，上游 makebead/craft-color-codes `mard-291.csv`；按 **CC BY 4.0** 使用；许可原文 `docs/licenses/CC-BY-4.0.txt`；署名与来源说明见包内 `README.md`。屏幕参考值，非 MARD 官方测色。',
  '- **Noto Sans SC**（界面字体与导出字体，`@fontsource/noto-sans-sc@5.3.2`）— **SIL Open Font License 1.1**；许可原文 `docs/licenses/OFL-1.1-NotoSansSC.txt` 与 `app/node_modules/@fontsource/noto-sans-sc/LICENSE`。界面字体子集随 `app/web/dist/assets` 内置；导出字体（chinese-simplified 400/700 woff + latin 400/700）随 `app/node_modules/@fontsource/noto-sans-sc/files` 内置。',
  '- **sharp**（图像解码，含预编译 libvips）— `sharp@0.35.6` 为 Apache-2.0；`@img/sharp-win32-x64` 为 Apache-2.0，并捆绑 **libvips**（LGPL-3.0-or-later）未修改的 DLL；许可文本在 `app/node_modules/sharp/LICENSE` 与 `app/node_modules/@img/sharp-win32-x64/LICENSE`。',
  '- **@napi-rs/canvas**（主机端 PNG 标注渲染）— MIT（内含 Skia 等第三方组件，许可见包内 LICENSE 与 `sbom.cdx.json`）；`@napi-rs/canvas-win32-x64-msvc` 为其预编译 Windows x64 运行时。',
  '',
  '## 随包 npm 生产依赖（`app/node_modules`）',
  '',
  '| 包 | 版本 | 许可 | 许可文件 |',
  '| --- | --- | --- | --- |',
  ...licenseRows.map((r) => `| ${r.name} | ${r.version} | ${r.license} | ${r.licenseFile || '见包内 package.json'} |`),
  '',
  '> npm 包自身的 LICENSE 文件随包位于 `app/node_modules/<包名>/`。未列入上表的可选平台包（其他操作系统/架构的预编译二进制）未随包安装。',
  '',
].join('\n');
writeFileSync(join(pkgDir, 'THIRD-PARTY-NOTICES.md'), notices);

const nodeSha = sha256(join(pkgDir, 'runtime', 'node.exe'));
const versionTxt = [
  '拼豆图纸生成器 Pindou Pattern Maker — Windows 离线分发包',
  `版本: ${VERSION}`,
  `包名: ${PKG_NAME}`,
  `构建时间(UTC): ${new Date().toISOString()}`,
  `内置 Node.js: ${process.version}（官方 win-x64 node.exe；SHA-256 ${nodeSha}）`,
  `主机入口: app/dist/server/index.js`,
  `前端资源: app/web/dist`,
  '',
].join('\r\n');
writeFileSync(join(pkgDir, 'VERSION.txt'), '\uFEFF' + versionTxt);

// ---------- 6. Manifest / hashes ----------
function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) walk(f, base, out);
    else if (e.isFile()) out.push(f);
  }
  return out;
}
const allFiles = walk(pkgDir).sort();
const fileRows = allFiles.map((f) => ({ path: relative(pkgDir, f).replace(/\\/g, '/'), size: size(f) }));
const totalBytes = fileRows.reduce((a, b) => a + b.size, 0);
const keyFiles = ['runtime/node.exe', 'app/dist/server/index.js', 'app/web/dist/index.html', 'pindou.cmd', '启动拼豆图纸生成器.bat', 'Start Pindou Pattern Maker.bat'];
const manifest = {
  name: PKG_NAME,
  appVersion: VERSION,
  builtAt: new Date().toISOString(),
  node: { version: process.version, file: 'runtime/node.exe', bytes: size(join(pkgDir, 'runtime', 'node.exe')), sha256: nodeSha },
  source: {
    packageJsonVersion: rootPkg.version,
    packageLockSha256: sha256(join(REPO, 'package-lock.json')),
    stagingLockSha256: sha256(lockSrc),
    stagingInstall: DEPS_MODE === 'ci' ? 'npm ci --omit=dev --ignore-scripts' : 'reuse repo node_modules (closure from lockfile)',
  },
  fileCount: fileRows.length,
  totalBytes,
  keyHashes: Object.fromEntries(keyFiles.map((k) => [k, sha256(join(pkgDir, k))])),
  runtimeDependencies: runtimeDeps,
  installedPackages: copiedPkgs,
  fontFilesKept: fontKept,
};
writeFileSync(join(pkgDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const manifestFiles = walk(pkgDir).sort();
const shaList = manifestFiles.filter((f) => !/^(manifest\.json|MANIFEST\.sha256)$/.test(relative(pkgDir, f).replace(/\\/g, '/')))
  .map((f) => `${sha256(f)}  ${relative(pkgDir, f).replace(/\\/g, '/')}`).join('\n') + '\n';
writeFileSync(join(pkgDir, 'MANIFEST.sha256'), shaList);

// ---------- 7. Self-checks on the produced directory (fail the build if violated) ----------
const allRel = manifestFiles.map((f) => relative(pkgDir, f).replace(/\\/g, '/'));
const checks = {
  noTsSources: allRel.filter((p) => /\.(ts|tsx|mts|cts)$/.test(p) && !/node_modules\/.*\.d\.ts$/.test(p)).length,
  noTestFiles: allRel.filter((p) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(p)).length,
  noSourceDirs: allRel.filter((p) => /^(server|web\/src|shared|tests|\.scratch|verification|coordination)\//.test(p)).length,
  noDevPackages: allRel.filter((p) => /node_modules\/(typescript|esbuild|vite|vitest|@playwright|@vitest|@rolldown|pngjs)\//.test(p)).length,
  noSpecOrVerification: allRel.filter((p) => /(^|\/)(spec\.md|verification)(\/|$)/.test(p)).length,
  // noGit=true 表示包内没有 .git 目录（期望值 true）。
  noGit: !existsSync(join(pkgDir, '.git')),
  nodeExeCount: allRel.filter((p) => /node\.exe$/i.test(p)),
  leaksTempPath: allRel.filter((p) => p.includes('pindou-package-stage')).length,
};
const bad = Object.entries(checks).filter(([k, v]) => (k === 'nodeExeCount' ? v.length !== 1 || v[0] !== 'runtime/node.exe' : k === 'noGit' ? v !== true : v !== 0));
if (bad.length) fail(`成品目录自检失败：${JSON.stringify(Object.fromEntries(bad))}`);
for (const f of ['app/dist/server/index.js', 'app/web/dist/index.html', 'app/web/dist/assets', 'runtime/node.exe', 'docs/licenses/OFL-1.1-NotoSansSC.txt', 'docs/licenses/CC-BY-4.0.txt', 'docs/licenses/Node-LICENSE.txt', 'app/node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-700-normal.woff', 'app/node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff', 'app/node_modules/@napi-rs/canvas/index.js', 'app/node_modules/sharp/package.json', 'app/node_modules/ws/package.json', 'app/node_modules/fastify/package.json']) {
  if (!existsSync(join(pkgDir, f))) fail(`成品目录缺少必要项：${f}`);
}
// Verify MANIFEST.sha256 against files on disk (full pass).
let hashBad = 0;
for (const line of readFileSync(join(pkgDir, 'MANIFEST.sha256'), 'utf8').trim().split('\n')) {
  const m = line.match(/^([0-9a-f]{64}) {2}(.+)$/);
  if (!m) { hashBad++; continue; }
  if (sha256(join(pkgDir, m[2])) !== m[1]) hashBad++;
}
if (hashBad) fail(`MANIFEST.sha256 自检失败：${hashBad} 项不匹配`);

// ---------- 8. Zip + release checksums ----------
let zipInfo = null;
if (!NO_ZIP) {
  if (existsSync(zipPath)) rmSync(zipPath);
  const tarExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  if (!existsSync(tarExe)) fail(`找不到系统 tar.exe（Windows 10 1803+ 自带）：${tarExe}`);
  const t0 = Date.now();
  log('压缩 zip（tar.exe -a）…');
  run(tarExe, ['-a', '-c', '-f', zipPath, '-C', OUT_ROOT, PKG_NAME]);
  if (!existsSync(zipPath)) fail('zip 未生成');
  zipInfo = { path: zipPath, bytes: size(zipPath), sha256: sha256(zipPath), zipSeconds: +((Date.now() - t0) / 1000).toFixed(1) };
  const sums = `${zipInfo.sha256}  ${PKG_NAME}.zip\r\n` + allFiles.map((f) => `${sha256(f)}  ${PKG_NAME}/${relative(pkgDir, f).replace(/\\/g, '/')}`).join('\r\n') + '\r\n';
  writeFileSync(join(OUT_ROOT, `SHA256SUMS-${PKG_NAME}.txt`), sums);
}
if (!KEEP_STAGE) {
  try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* best effort */ }
} else {
  log(`保留 staging：${stageDir}`);
}
// packageBytes/fileCount 是 manifest.json 与 MANIFEST.sha256 落盘前的载荷统计（= manifest.totalBytes /
// manifest.fileCount = MANIFEST.sha256 条目数）；final* 是包含这两个清单文件后的最终目录实测值。
const finalFiles = walk(pkgDir);
const finalBytes = finalFiles.reduce((a, f) => a + size(f), 0);
const summary = {
  pkgDir,
  packageBytes: totalBytes,
  packageMB: +(totalBytes / 1048576).toFixed(2),
  fileCount: fileRows.length,
  finalFileCount: finalFiles.length,
  finalPackageBytes: finalBytes,
  finalPackageMB: +(finalBytes / 1048576).toFixed(2),
  payloadStatsNote: 'fileCount/packageBytes/packageMB 为 manifest.json 与 MANIFEST.sha256 写入之前的载荷统计（= manifest.json.fileCount/totalBytes = MANIFEST.sha256 条目数）。最终目录含 manifest.json 与 MANIFEST.sha256：finalFileCount/finalPackageBytes 为最终目录实测值；zip 字节与 SHA-256 不受影响。',
  installedPackageCount: copiedPkgs.length,
  fontFilesKept: fontKept,
  zip: zipInfo,
  node: manifest.node,
  keyHashes: manifest.keyHashes,
  checks,
  builtAt: manifest.builtAt,
};
writeFileSync(join(OUT_ROOT, 'package-summary.json'), JSON.stringify(summary, null, 2) + '\n');
log('完成：' + JSON.stringify(summary));
