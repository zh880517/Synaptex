#!/usr/bin/env node
/**
 * scripts/release.mjs — Synaptex 发布前检查 / 预发布 dry-run（纯 Node ESM，零第三方依赖）。
 *
 * 用途：发布 npm 包前/`prepublishOnly` 里跑的一组可复算检查；只读仓库、不联网、不写用户目录。
 * 本脚本**绝不执行 npm publish**：真正发布（内网 registry + 凭据）必须人工执行。
 *
 * 动作：
 *   --check（缺省）  逐项 PASS/FAIL/WARN/SKIP 并打印原因；任一 FAIL → exit 1。
 *   --dry-run        先跑 --check，再打印发布步骤（build → pack --dry-run → 人工 publish）。
 *
 * 发布检查项：
 *   1) package.json 合法 JSON；
 *   2) version 为合法 semver；
 *   3) private !== true；
 *   4) license 字段存在；
 *   5) files 白名单含 dist / profiles / web / npm-shim.js / README.md / CHANGELOG.md / LICENSE / NOTICE；
 *   6) LICENSE / NOTICE 文件存在且非空；
 *   7) CHANGELOG 可发布性（规则见下）；
 *   8) build：默认 spawn `npm run build` 并检查 exit 0；--skip-build 时 SKIP（本地演练用，
 *      正式发布/CI 最终验证不要带该 flag）。**build 必须在 pack 清单检查之前**：`dist/` 被
 *      .gitignore 忽略，干净 checkout（fresh clone / dist 被清）时 pack 清单本来就没有产物，
 *      若先跑 pack 会在干净的发布路径上误 FAIL；先构建再查清单才符合 `prepublishOnly` 语义。
 *   9) `npm pack --dry-run --json` 清单：含 dist/src/server/main.js、dist/src/cli.js、dist/src/npm-shim.js、npm-shim.js、profiles/、web/、README.md、
 *      CHANGELOG.md、LICENSE、NOTICE；不含 src/、tests/、scripts/、docs/、
 *      .github/、.git/、.tmp/、.teamagents/、node_modules/、点文件/点目录
 *      （额外断言不含 dist/tests/，与 T1 `files: ["dist", "!dist/tests"]` 对齐）；
 *  10) git 工作区：干净 PASS；dirty WARN（里程碑未提交时也允许 dry-run）；--strict 时 dirty=FAIL。
 *
 * CHANGELOG 可发布性规则（规则写在此处与运行输出里，不伪造）：
 *   规则 A：CHANGELOG 存在 `## <version>` 已发版段（例如 `## 0.1.0 (2026-12-05)`），且该标题
 *           到下一个 `## ` 之间**至少有一条真正的列表项**（行首 `-` / `*` + 非空文本；
 *           ``` 代码块内的 `*`、`###` 子标题、一句 prose 都不算）→ PASS。
 *   规则 B：版本还没切段时，`## Unreleased` 段必须存在且至少 1 条同样的真实列表项 → PASS，
 *           并提示发布前应把 Unreleased 折叠为 `<version>` 段。
 *           脚本无法判定 Unreleased 的语义是否真覆盖“本次改动”，需人工确认（不伪造）。
 *   其它情况 → FAIL。
 *   附加 WARN（不阻塞）：version 已有已发版段、但 CHANGELOG 仍有 Unreleased 变更时，
 *   提示“这些变更不会随当前版本发布，发布前需 bump 版本并整理 CHANGELOG”。
 *
 * 退出码：0 全 PASS（WARN/SKIP 不阻塞）；1 任一 FAIL；2 参数/路径错误。
 *
 * 递归防护：本脚本只 spawn `npm run build` / `npm pack --dry-run --json`，**不** spawn
 * `npm publish`；`prepublishOnly` 只在 `npm publish` 前触发、`npm pack` 不会触发它，
 * 因此正常无递归。另作防御：spawn 出的 npm 子进程带 `SYNAPTEX_RELEASE_ACTIVE=1`，
 * 若本脚本在该环境下再次被调起（意外的生命周期递归），则跳过 build / pack spawn 并标注，
 * 由外层调用完成完整校验（幂等、无副作用）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
/** 仓库根：scripts/ 的上一级。 */
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const EXIT = Object.freeze({ PASS: 0, FAIL: 1, USAGE: 2 });
const STATUS = Object.freeze({ PASS: 'PASS', FAIL: 'FAIL', WARN: 'WARN', SKIP: 'SKIP' });

/** 递归防护标记：本脚本 spawn npm 时设置；再次被嵌套调起时据此跳过 spawn 类检查。 */
const ACTIVE_ENV = 'SYNAPTEX_RELEASE_ACTIVE';

/** package.json#files 必须包含的白名单项。 */
const REQUIRED_PACKAGE_FILES = Object.freeze([
  'dist',
  'profiles',
  'web',
  'npm-shim.js',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'NOTICE',
]);

/** 用户安装和 Windows 更新脚本依赖的包身份契约。 */
const REQUIRED_PACKAGE_NAME = '@synaptex/cli';
const REQUIRED_NODE_ENGINES = '>=24.9.0 <25 || >=26.0.0 <27';
const REQUIRED_USER_BIN = 'npm-shim.js';

/** `npm pack` 清单必须包含的内容（匹配函数对目录用前缀，对文件用精确路径）。 */
const REQUIRED_PACK_INCLUDES = Object.freeze([
  { label: 'dist/src/server/main.js', match: (p) => p === 'dist/src/server/main.js' },
  { label: 'dist/src/server/mcp-stdio.js', match: (p) => p === 'dist/src/server/mcp-stdio.js' },
  { label: 'dist/src/cli.js', match: (p) => p === 'dist/src/cli.js' },
  { label: 'dist/src/npm-shim.js', match: (p) => p === 'dist/src/npm-shim.js' },
  { label: 'npm-shim.js', match: (p) => p === 'npm-shim.js' },
  { label: 'profiles/', match: (p) => p.startsWith('profiles/') },
  // 原生模块没有 bundler 兜底，缺失任意静态依赖都会导致控制台启动失败。
  ...[
    'index.html', 'settings.html', 'console.css', 'mark.svg', 'icons.svg', 'theme.js',
    'console.js', 'api.js', 'config.js', 'ui.js', 'state.js', 'shell.js', 'search.js', 'status.js',
    'integration.js', 'projects.js', 'folders.js', 'llm.js', 'embedding.js', 'sources.js', 'rebuild.js', 'logs.js', 'workspaces.js', 'memory.js', 'knowledge.js', 'sessions.js',
  ].map(file => ({ label: 'web/' + file, match: p => p === 'web/' + file })),
  { label: 'README.md', match: (p) => p === 'README.md' },
  { label: 'CHANGELOG.md', match: (p) => p === 'CHANGELOG.md' },
  { label: 'LICENSE', match: (p) => p === 'LICENSE' },
  { label: 'NOTICE', match: (p) => p === 'NOTICE' },
]);

/**
 * `npm pack` 清单禁止出现的路径前缀（发布面只留 dist/profiles/web + 元数据文件）。
 * 与 T1 的强断言清单对齐：除运行时代码目录外，连仓库/CI/工具目录也一并禁止，
 * 防止 `files` 白名单误改后把 `.github/`、`docs/`、`scripts/` 等打进发布包。
 */
const FORBIDDEN_PACK_PREFIXES = Object.freeze([
  'src/',
  'tests/',
  'scripts/',
  'docs/',
  '.github/',
  '.git/',
  '.tmp/',
  '.teamagents/',
  'node_modules/',
  'dist/tests/',
]);

/**
 * 禁止「点路径段」：根点文件（`.gitignore` / `.npmrc` / `.env`）与任意层级的点目录
 * （`.github/`、`web/.hidden/`）都不应进发布包。注意 `.map` / `.js` 这类文件后缀不算点段。
 */
function isDotPath(manifestPath) {
  return String(manifestPath)
    .split('/')
    .some((segment) => segment.startsWith('.'));
}

/** 清单路径是否属于禁止发布面（前缀禁止 + 点路径段禁止）。 */
function isForbiddenPackPath(manifestPath) {
  const p = String(manifestPath);
  return FORBIDDEN_PACK_PREFIXES.some((prefix) => p.startsWith(prefix)) || isDotPath(p);
}

/** SemVer 2.0.0 语法（不含 npm 允许的 `v` 前缀；package.json#version 不应带 v）。 */
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const USAGE = `用法：
  node scripts/release.mjs --check [--skip-build] [--strict] [--root <dir>]
  node scripts/release.mjs --dry-run [--skip-build] [--strict] [--root <dir>]
  node scripts/release.mjs --help

动作（缺省 --check）：
  --check          发布前检查：package.json / version / private / license / files、
                   LICENSE/NOTICE、CHANGELOG 可发布性、build、npm pack 清单、git 状态；
                   顺序固定为「元数据 → LICENSE/NOTICE → CHANGELOG → build → pack 清单 → git」，
                   即 build 先于 pack（干净 checkout 无 dist/ 时先构建，避免 pack 误 FAIL）；
                   任一 FAIL → exit 1（WARN/SKIP 不阻塞）
  --dry-run        先跑 --check，再打印发布步骤（build → pack --dry-run → 人工 publish）；
                   本脚本绝不执行 npm publish（真正发布需内网 registry + 凭据，人工执行）
  --skip-build     跳过 npm run build（本地演练用；正式发布 / CI 最终验证不要用该 flag）
  --strict         git 工作区 dirty 由 WARN 升级为 FAIL（发布前复核用）
  --root <dir>     检查指定目录（缺省仓库根；用于 <repo>/.tmp 下的副本演练 / 负例）
  -h, --help       显示本帮助

CHANGELOG 规则：A) 存在 “## <version>” 已发版段，且该段（到下一个 “## ” 为止）至少 1 条
真正的列表项（行首 - / * + 非空文本；代码块内 *、### 子标题、prose 都不算）；
B) 版本未切段时 “## Unreleased” 段至少有 1 条同样的列表项。语义是否覆盖本次改动需人工确认。

退出码：0 全部 PASS（WARN/SKIP 不阻塞）；1 任一 FAIL；2 参数 / 路径错误。
`;

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// 参数解析 / 路径
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { check: false, dryRun: false, skipBuild: false, strict: false, root: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    if (!arg.startsWith('-')) throw new UsageError(`无法识别的参数：${arg}`);
    let inline = null;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`参数 ${arg} 缺少取值`);
      i += 1;
      return next;
    };
    const takeNoValue = () => {
      if (inline !== null) throw new UsageError(`参数 ${arg} 不接受取值`);
    };
    switch (arg) {
      case '-h':
      case '--help':
        takeNoValue();
        opts.help = true;
        break;
      case '--check':
        takeNoValue();
        opts.check = true;
        break;
      case '--dry-run':
        takeNoValue();
        opts.dryRun = true;
        break;
      case '--skip-build':
        takeNoValue();
        opts.skipBuild = true;
        break;
      case '--strict':
        takeNoValue();
        opts.strict = true;
        break;
      case '--root':
        opts.root = takeValue();
        break;
      default:
        throw new UsageError(`无法识别的参数：${arg}`);
    }
  }
  // 缺省动作 --check（--dry-run 隐含先跑 --check）。
  if (!opts.help && !opts.check && !opts.dryRun) opts.check = true;
  return opts;
}

function resolveRoot(opts) {
  const root = opts.root === null ? REPO_ROOT : path.resolve(process.cwd(), opts.root);
  let stat;
  try {
    stat = fs.statSync(root);
  } catch (err) {
    throw new UsageError(`--root 目录不存在：${root}（${err.code || err.message}）`);
  }
  if (!stat.isDirectory()) throw new UsageError(`--root 不是目录：${root}`);
  return root;
}

/** 仓库内路径显示为相对路径（正斜杠）；仓库外原样显示。 */
function displayPath(p) {
  const rel = path.relative(REPO_ROOT, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return p;
  return rel.split(path.sep).join('/');
}

function truncate(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function tail(text, max = 400) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '（无 stderr）';
  return flat.length <= max ? flat : `…${flat.slice(-(max - 1))}`;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// 子进程（npm / git）
// ---------------------------------------------------------------------------

/**
 * spawn npm 子命令。优先用 npm 自己暴露的 `npm_execpath`（`npm run release:check` 时存在，
 * 避免 Windows 上直接 spawn `npm.cmd` 的 EINVAL）；直接 `node scripts/release.mjs` 时回退
 * 到 `cmd.exe /d /s /c npm ...`（Windows）/ `npm ...`（POSIX）。
 * 环境：带递归防护标记；npm cache 固定到 <root>/.tmp/npm-cache（不写用户目录）。
 */
function npmSpawn(args, cwd) {
  const env = {
    ...process.env,
    [ACTIVE_ENV]: '1',
    npm_config_cache: path.join(cwd, '.tmp', 'npm-cache'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  const options = {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env,
    shell: false,
  };
  const display = `npm ${args.join(' ')}`;
  const npmCli = process.env.npm_execpath;
  if (npmCli && fs.existsSync(npmCli)) {
    return { result: spawnSync(process.execPath, [npmCli, ...args], options), display };
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return { result: spawnSync(comspec, ['/d', '/s', '/c', 'npm', ...args], options), display };
  }
  return { result: spawnSync('npm', args, options), display };
}

// ---------------------------------------------------------------------------
// 各项检查（纯函数 + 写入 ctx.rows）
// ---------------------------------------------------------------------------

function addRow(ctx, status, title, detail = '') {
  ctx.rows.push({ status, title, detail });
}

function readPackageJson(ctx) {
  const pkgPath = path.join(ctx.root, 'package.json');
  try {
    const text = fs.readFileSync(pkgPath, 'utf8');
    ctx.pkg = JSON.parse(text.replace(/^\uFEFF/, ''));
    ctx.pkgPath = pkgPath;
    if (ctx.pkg === null || typeof ctx.pkg !== 'object' || Array.isArray(ctx.pkg)) {
      ctx.pkg = null;
      ctx.pkgError = 'package.json 顶层不是对象';
    }
  } catch (err) {
    ctx.pkg = null;
    ctx.pkgError =
      err.code === 'ENOENT'
        ? `文件不存在：${displayPath(pkgPath)}`
        : err instanceof SyntaxError
          ? `不是合法 JSON：${err.message}`
          : `读取失败：${err.code || err.message}`;
  }
}

function checkPackageJson(ctx) {
  if (ctx.pkgError) {
    addRow(ctx, STATUS.FAIL, 'package.json 合法 JSON', ctx.pkgError);
    addRow(ctx, STATUS.SKIP, 'version 是合法 semver', 'package.json 不可用，跳过');
    addRow(ctx, STATUS.SKIP, 'private !== true', 'package.json 不可用，跳过');
    addRow(ctx, STATUS.SKIP, 'license 字段存在', 'package.json 不可用，跳过');
    addRow(ctx, STATUS.SKIP, 'files 白名单', 'package.json 不可用，跳过');
    return;
  }

  const pkg = ctx.pkg;
  const name = typeof pkg.name === 'string' && pkg.name ? pkg.name : '（无 name）';
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  addRow(
    ctx,
    STATUS.PASS,
    'package.json 合法 JSON',
    `${name}${version ? `@${version}` : ''}（${displayPath(ctx.pkgPath)}）`,
  );

  if (pkg.name !== REQUIRED_PACKAGE_NAME) {
    addRow(ctx, STATUS.FAIL, '包身份', `name 必须为 ${REQUIRED_PACKAGE_NAME}，实际为 ${JSON.stringify(pkg.name)}`);
  } else {
    addRow(ctx, STATUS.PASS, '包身份', REQUIRED_PACKAGE_NAME);
  }

  if (pkg.engines?.node !== REQUIRED_NODE_ENGINES) {
    addRow(ctx, STATUS.FAIL, 'Node 引擎约束', `必须为 ${REQUIRED_NODE_ENGINES}，实际为 ${JSON.stringify(pkg.engines?.node)}`);
  } else {
    addRow(ctx, STATUS.PASS, 'Node 引擎约束', REQUIRED_NODE_ENGINES);
  }

  if (pkg.bin?.synaptex !== REQUIRED_USER_BIN) {
    addRow(ctx, STATUS.FAIL, '用户命令入口', `bin.synaptex 必须为 ${REQUIRED_USER_BIN}，实际为 ${JSON.stringify(pkg.bin?.synaptex)}`);
  } else {
    addRow(ctx, STATUS.PASS, '用户命令入口', `synaptex → ${REQUIRED_USER_BIN}`);
  }

  // version：合法 semver
  if (!version) {
    addRow(ctx, STATUS.FAIL, 'version 是合法 semver', '缺少字符串字段 version');
  } else if (!SEMVER_RE.test(version)) {
    addRow(ctx, STATUS.FAIL, 'version 是合法 semver', `${version} 不是合法 semver（应为 x.y.z[-pre][+build]）`);
  } else {
    addRow(ctx, STATUS.PASS, 'version 是合法 semver', version);
  }

  // private !== true
  if (pkg.private === true) {
    addRow(ctx, STATUS.FAIL, 'private !== true', 'private=true 时 npm publish 会被拒绝，发布前必须改为 false 或删除');
  } else if (pkg.private !== undefined && pkg.private !== false && typeof pkg.private !== 'boolean') {
    addRow(ctx, STATUS.WARN, 'private !== true', `private 非布尔值（${JSON.stringify(pkg.private)}），建议删除或设 false`);
  } else {
    addRow(ctx, STATUS.PASS, 'private !== true', pkg.private === false ? 'false' : '未设置');
  }

  // license
  const license = typeof pkg.license === 'string' ? pkg.license.trim() : '';
  if (!license) {
    addRow(ctx, STATUS.FAIL, 'license 字段存在', '缺少非空字符串字段 license（当前预期 UNLICENSED）');
  } else {
    addRow(
      ctx,
      STATUS.PASS,
      'license 字段存在',
      `${license}${license === 'UNLICENSED' ? '（专有/内部使用，见 LICENSE/NOTICE）' : ''}`,
    );
  }

  // files 白名单
  const files = Array.isArray(pkg.files) ? pkg.files : null;
  if (!files) {
    addRow(ctx, STATUS.FAIL, 'files 白名单', '缺少 files 数组（无白名单会把 src/tests 等一并打包）');
  } else {
    const missing = REQUIRED_PACKAGE_FILES.filter((item) => !files.includes(item));
    if (missing.length > 0) {
      addRow(ctx, STATUS.FAIL, 'files 白名单', `缺少必需项：${missing.join('、')}（当前：${files.join(', ')}）`);
    } else {
      addRow(
        ctx,
        STATUS.PASS,
        'files 白名单',
        `含 ${REQUIRED_PACKAGE_FILES.length} 项必需项（${REQUIRED_PACKAGE_FILES.join(' / ')}）`,
      );
    }
  }
}

function checkLegalFiles(ctx) {
  for (const fileName of ['LICENSE', 'NOTICE']) {
    const filePath = path.join(ctx.root, fileName);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        addRow(ctx, STATUS.FAIL, `${fileName} 文件存在`, `不是普通文件：${displayPath(filePath)}`);
      } else if (stat.size === 0) {
        addRow(ctx, STATUS.FAIL, `${fileName} 文件存在`, `文件为空：${displayPath(filePath)}`);
      } else {
        addRow(ctx, STATUS.PASS, `${fileName} 文件存在`, `${stat.size} B`);
      }
    } catch (err) {
      addRow(ctx, STATUS.FAIL, `${fileName} 文件存在`, `缺失/不可读：${displayPath(filePath)}（${err.code || err.message}）`);
    }
  }
}

/** 取 CHANGELOG 二级标题的“版本 token”：`0.1.0 (date)` / `[0.1.0] - date` / `v0.1.0` 均归一。 */
function versionToken(title) {
  const first = String(title).trim().split(/\s+/)[0] || '';
  return first.replace(/^\[/, '').replace(/\]$/, '');
}

/**
 * 统计 markdown 段落 body 里「真正的变更列表项」条数（规则 A/B 共用，防伪）：
 * - 只认行首 `-` / `*` + 非空文本的列表项（`### Added` 子标题、一句 prose 都不算）；
 * - 排除 ``` / ~~~ 围栏代码块内的行（代码块里的 `*` 不是变更条目）；
 * - 排除空列表项（`-` 后只有空白）。
 */
function countChangelogBullets(body) {
  let count = 0;
  let inFence = false;
  for (const line of body) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*[-*]\s+\S/.test(line)) count += 1;
  }
  return count;
}

/**
 * CHANGELOG 可发布性分析（纯函数，便于独立断言）。
 * 返回 { ok, mode: 'released'|'unreleased'|'none', heading, unreleasedEntryCount, entryCount, detail }。
 */
function analyzeChangelog(text, version) {
  const lines = String(text).split(/\r?\n/);
  const sections = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (match) sections.push({ title: match[1].trim(), start: i });
  }
  for (let s = 0; s < sections.length; s += 1) {
    const end = s + 1 < sections.length ? sections[s + 1].start : lines.length;
    sections[s].body = lines.slice(sections[s].start + 1, end);
  }

  const unreleased = sections.find((section) => /^unreleased\b/i.test(section.title));
  const released = sections.find((section) => {
    const token = versionToken(section.title);
    return token === version || token === `v${version}`;
  });
  const unreleasedEntryCount = unreleased ? countChangelogBullets(unreleased.body) : 0;

  // 规则 A：当前版本有已发版段，且段内至少 1 条真正的列表项（子标题/prose/代码块不算）。
  if (released) {
    const heading = `## ${released.title}`;
    const entryCount = countChangelogBullets(released.body);
    if (entryCount >= 1) {
      return {
        ok: true,
        mode: 'released',
        heading,
        unreleasedEntryCount,
        entryCount,
        detail: `${heading} 含 ${entryCount} 条真正的变更条目（规则 A）`,
      };
    }
    return {
      ok: false,
      mode: 'none',
      heading,
      unreleasedEntryCount,
      entryCount: 0,
      detail: `已发版段 \`${heading}\` 没有真正的变更列表项（只有子标题/prose/代码块不算），不能作为 ${version} 的发布说明（规则 A）`,
    };
  }

  // 规则 B：版本未切段时，Unreleased 至少有 1 条真正的变更条目（同样排除代码块）。
  if (unreleased) {
    if (unreleasedEntryCount >= 1) {
      return {
        ok: true,
        mode: 'unreleased',
        heading: `## ${unreleased.title}`,
        unreleasedEntryCount,
        entryCount: unreleasedEntryCount,
        detail: `version=${version} 尚无已发版段；\`## ${unreleased.title}\` 含 ${unreleasedEntryCount} 条真正的变更条目（规则 B）——发布前应把 Unreleased 折叠为 ${version} 段；语义是否覆盖本次改动需人工确认`,
      };
    }
    return {
      ok: false,
      mode: 'unreleased',
      heading: `## ${unreleased.title}`,
      unreleasedEntryCount: 0,
      entryCount: 0,
      detail: `\`## ${unreleased.title}\` 段没有任何真正的变更列表项（只有子标题/prose/代码块不算），无法确认 ${version} 的可发布内容（规则 B）`,
    };
  }

  return {
    ok: false,
    mode: 'none',
    heading: null,
    unreleasedEntryCount: 0,
    entryCount: 0,
    detail: `CHANGELOG 既无 ${version} 已发版段，也无 Unreleased 段（规则 A/B 均不满足）`,
  };
}

function checkChangelog(ctx) {
  const changelogPath = path.join(ctx.root, 'CHANGELOG.md');
  let text;
  try {
    text = fs.readFileSync(changelogPath, 'utf8');
  } catch (err) {
    addRow(
      ctx,
      STATUS.FAIL,
      'CHANGELOG 可发布性',
      `读取失败：${displayPath(changelogPath)}（${err.code || err.message}）`,
    );
    return;
  }
  const version = typeof ctx.pkg?.version === 'string' ? ctx.pkg.version.trim() : '';
  if (!version) {
    addRow(ctx, STATUS.SKIP, 'CHANGELOG 可发布性', 'package.json 无 version，无法判定对应发布段');
    return;
  }

  const analysis = analyzeChangelog(text, version);
  if (!analysis.ok) {
    addRow(ctx, STATUS.FAIL, 'CHANGELOG 可发布性', analysis.detail);
    return;
  }
  addRow(
    ctx,
    STATUS.PASS,
    'CHANGELOG 可发布性',
    `${analysis.detail}；规则 A/B（见 --help 与文件头注释）`,
  );

  // 附加 WARN：已发版版本之上仍有 Unreleased 变更。
  if (analysis.mode === 'released' && analysis.unreleasedEntryCount > 0) {
    addRow(
      ctx,
      STATUS.WARN,
      'CHANGELOG Unreleased 段',
      `仍有 ${analysis.unreleasedEntryCount} 条 Unreleased 变更，但 version=${version} 已有已发版段 —— 这些变更不会随 ${version} 发布；正式发布前请 bump 版本并把 Unreleased 折叠为新版本段（不阻塞 --check）`,
    );
  }
}

function parsePackJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { error: 'npm pack --dry-run --json 没有 stdout' };
  const candidates = [text];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed) && parsed.length > 0) return { entry: parsed[0] };
    } catch {
      // 继续尝试下一个候选片段
    }
  }
  return { error: `npm pack --json 输出无法解析（前 200 字符：${truncate(text, 200)}）` };
}

/** 清单断言（纯函数）：返回 { files, entryCount, size, missing, leaked }。 */
function evaluatePackManifest(entry) {
  const files = Array.isArray(entry?.files) ? entry.files.map((file) => String(file?.path ?? '')) : [];
  const missing = REQUIRED_PACK_INCLUDES.filter((item) => !files.some((p) => item.match(p))).map(
    (item) => item.label,
  );
  const leaked = files.filter(isForbiddenPackPath);
  return {
    files,
    entryCount: files.length,
    size: typeof entry?.size === 'number' ? entry.size : null,
    missing,
    leaked,
  };
}

function checkPack(ctx) {
  if (ctx.pkgError) {
    addRow(ctx, STATUS.SKIP, 'npm pack 清单', 'package.json 不可用，跳过打包清单校验');
    return;
  }
  if (ctx.nested) {
    addRow(ctx, STATUS.SKIP, 'npm pack 清单', `嵌套生命周期调用（${ACTIVE_ENV}=1），跳过 npm pack 以避免递归`);
    return;
  }

  const { result, display } = npmSpawn(['pack', '--dry-run', '--json'], ctx.root);
  if (result.error) {
    addRow(ctx, STATUS.FAIL, 'npm pack 清单', `无法启动 npm：${result.error.message}`);
    return;
  }
  if (result.status !== 0) {
    addRow(ctx, STATUS.FAIL, 'npm pack 清单', `${display} exit ${result.status}：${tail(result.stderr)}`);
    return;
  }

  const parsed = parsePackJson(result.stdout);
  if (parsed.error) {
    addRow(ctx, STATUS.FAIL, 'npm pack 清单', parsed.error);
    return;
  }
  const manifest = evaluatePackManifest(parsed.entry);
  const problems = [];
  if (manifest.entryCount === 0) problems.push('清单为空');
  if (manifest.missing.length > 0) problems.push(`缺少必需项：${manifest.missing.join('、')}`);
  if (manifest.leaked.length > 0) {
    problems.push(
      `泄漏禁止项：${manifest.leaked.slice(0, 10).join('、')}${manifest.leaked.length > 10 ? `…共 ${manifest.leaked.length} 项` : ''}`,
    );
  }
  if (problems.length > 0) {
    addRow(
      ctx,
      STATUS.FAIL,
      'npm pack 清单',
      `打包清单不符（${manifest.entryCount} 项）：${problems.join('；')}`,
    );
    return;
  }
  const sizeText = manifest.size === null ? '大小未知' : `${manifest.size} B`;
  addRow(
    ctx,
    STATUS.PASS,
    'npm pack 清单',
    `${manifest.entryCount} 项 / ${sizeText}；含 dist/src/server/main.js、dist/src/cli.js、dist/src/npm-shim.js、npm-shim.js、profiles/、web/、README.md、CHANGELOG.md、LICENSE、NOTICE；不含 src/tests/scripts/docs/.github/.tmp/.teamagents/node_modules/dist-tests 与任何点文件/点目录`,
  );
}

function checkGit(ctx) {
  const result = spawnSync('git', ['status', '--porcelain=v1'], {
    cwd: ctx.root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const readFailure = (detail) => {
    if (ctx.opts.strict) {
      addRow(ctx, STATUS.FAIL, 'git 工作区状态', `无法读取 git 状态（--strict 要求可判定的干净工作区）：${detail}`);
    } else {
      addRow(ctx, STATUS.WARN, 'git 工作区状态', `无法读取 git 状态：${detail}（不阻塞；正式发布前人工确认）`);
    }
  };
  if (result.error) {
    readFailure(result.error.message);
    return;
  }
  if (result.status !== 0) {
    readFailure(tail(result.stderr || `exit ${result.status}`));
    return;
  }
  const changes = String(result.stdout || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  if (changes.length === 0) {
    addRow(ctx, STATUS.PASS, 'git 工作区状态', '干净（无未提交变更）');
    return;
  }
  const preview = changes.slice(0, 5).join('；');
  const more = changes.length > 5 ? `；…共 ${changes.length} 项` : '';
  if (ctx.opts.strict) {
    addRow(
      ctx,
      STATUS.FAIL,
      'git 工作区状态',
      `dirty（--strict）：${changes.length} 项未提交变更：${preview}${more}`,
    );
  } else {
    addRow(
      ctx,
      STATUS.WARN,
      'git 工作区状态',
      `dirty：${changes.length} 项未提交变更（${preview}${more}）—— 里程碑未提交时允许 dry-run；正式发布前需提交或单独审阅（--strict 时 FAIL）`,
    );
  }
}

function checkBuild(ctx) {
  if (ctx.opts.skipBuild) {
    addRow(
      ctx,
      STATUS.SKIP,
      'build（npm run build）',
      '已指定 --skip-build（本地演练；正式发布 / CI 最终验证不要用该 flag）',
    );
    return;
  }
  if (ctx.nested) {
    addRow(
      ctx,
      STATUS.SKIP,
      'build（npm run build）',
      `嵌套生命周期调用（${ACTIVE_ENV}=1），跳过 build 以避免递归`,
    );
    return;
  }
  const { result, display } = npmSpawn(['run', 'build'], ctx.root);
  if (result.error) {
    addRow(ctx, STATUS.FAIL, 'build（npm run build）', `无法启动 npm：${result.error.message}`);
    return;
  }
  if (result.status !== 0) {
    addRow(
      ctx,
      STATUS.FAIL,
      'build（npm run build）',
      `${display} exit ${result.status}：${tail(result.stderr)}`,
    );
    return;
  }
  addRow(ctx, STATUS.PASS, 'build（npm run build）', `${display} exit 0`);
}

function runChecks(ctx) {
  readPackageJson(ctx);
  checkPackageJson(ctx);
  checkLegalFiles(ctx);
  checkChangelog(ctx);
  // 顺序要求（S-1）：build 必须先于 pack 清单检查。`dist/` 被 .gitignore 忽略，干净 checkout
  // 时 pack 清单本来就没有 dist/src/cli.js；若先 pack 会误 FAIL，先 build 才符合 prepublishOnly 语义。
  // --skip-build 时 checkBuild 自身 SKIP，pack 仍按当前工作树清单检查（本地演练口径）。
  checkBuild(ctx);
  checkPack(ctx);
  checkGit(ctx);
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function renderHeader(ctx) {
  const lines = [];
  lines.push('[release] Synaptex 发布前检查');
  const rootNote = ctx.root === REPO_ROOT ? '' : '（--root 演练副本，不是本仓库）';
  lines.push(
    `[release] 动作=${ctx.opts.dryRun ? '--dry-run（先 --check，再打印发布计划）' : '--check'} root=${ctx.root}${rootNote}`,
  );
  lines.push(
    `[release] build=${ctx.opts.skipBuild ? 'skip（--skip-build）' : 'run'} strict=${ctx.opts.strict ? 'on（git dirty → FAIL）' : 'off（git dirty → WARN）'}`,
  );
  lines.push(
    '[release] 顺序：package.json → LICENSE/NOTICE → CHANGELOG → build（--skip-build 时 SKIP，排 pack 之前）→ npm pack 清单 → git 状态。',
  );
  lines.push(
    '[release] CHANGELOG 规则：A) 当前版本有 `## <version>` 已发版段，且该段到下一个 `## ` 之间至少 1 条真正的列表项（行首 `-`/`*` + 非空文本；代码块内、`###` 子标题、prose 不算）；或 B) 版本未切段时 `## Unreleased` 至少有 1 条同样的列表项（脚本不能判定语义是否覆盖本次改动，需人工确认；不伪造）。',
  );
  if (ctx.nested) {
    lines.push(
      `[release] 注意：检测到 ${ACTIVE_ENV}=1（嵌套生命周期调用），本次跳过 build / npm pack spawn 以避免递归；外层调用仍做完整校验。`,
    );
  }
  return lines;
}

function renderRows(ctx) {
  const lines = [];
  for (const row of ctx.rows) {
    lines.push(`${row.status.padEnd(4)}  ${row.title}${row.detail ? ` —— ${row.detail}` : ''}`);
  }
  return lines;
}

function renderSummary(ctx, exitCode) {
  const count = (status) => ctx.rows.filter((row) => row.status === status).length;
  const failed = count(STATUS.FAIL);
  const verdict = failed === 0 ? 'PASS' : 'FAIL';
  const lines = [
    `[release] 结论：${verdict}（${ctx.rows.length} 项：${count(STATUS.PASS)} PASS / ${count(STATUS.WARN)} WARN / ${count(STATUS.SKIP)} SKIP / ${failed} FAIL；exit ${exitCode}）`,
  ];
  if (failed === 0 && !ctx.opts.dryRun) {
    lines.push(
      '[release] 后续：npm pack（或 CI 安装冒烟）→ 内网 registry 人工 npm publish（本脚本不执行 publish）',
    );
  }
  if (failed > 0) {
    lines.push('[release] 提示：修复上述 FAIL 后重跑；WARN 不阻塞 --check，但正式发布前应逐条确认。');
  }
  return lines;
}

function renderPlan(ctx, exitCode) {
  const lines = [];
  lines.push('');
  lines.push('[release] 发布计划（--dry-run：只打印步骤，绝不执行 npm publish）：');
  lines.push('  1. npm run build');
  lines.push('     tsc 构建 dist/（等价于本脚本 --check 不加 --skip-build 时内部执行的构建）');
  lines.push('  2. node scripts/release.mjs --check');
  lines.push('     元数据 / CHANGELOG / build（先于 pack）/ npm pack 清单 / git 全量校验（本脚本）');
  lines.push('  3. npm pack --dry-run --json');
  lines.push('     再次确认打包清单（只读，不产 tgz）');
  lines.push('  4. npm pack --pack-destination .tmp/release-pack');
  lines.push('     产出本地 tgz 供安装冒烟（写入 <repo>/.tmp/，不入库）');
  lines.push('  5. 干净目录安装 + 服务入口冒烟（plan §6.3）');
  lines.push('     新机器/临时目录安装 tgz（维护者操作；验证 .bin/synaptex --help 和服务入口）后跑' +
    ' node dist/src/server/main.js 并检查 /health 200；真实 KB 冒烟需 live OpenViking，属发布前人工门禁');
  lines.push('  6. npm publish --dry-run --registry <内网 registry>');
  lines.push('     人工：需要内网 registry 地址与凭据（仓库未配置；403/OTP 由人处理）');
  lines.push('  7. npm publish --registry <内网 registry>');
  lines.push('     人工：真正发布；触发 prepublishOnly → node scripts/release.mjs --check；本脚本不代跑');
  lines.push(
    '[release] blocked / 手动：内网 registry 地址与发布凭据不在仓库中，publish 必须人工执行（见 git 历史与团队记录）。',
  );
  if (exitCode !== EXIT.PASS) {
    lines.push('[release] 注意：当前 --check 未全 PASS，上述计划仅示意；先修复 FAIL 再按计划执行。');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main(argv) {
  let opts;
  let root;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(USAGE);
      return EXIT.PASS;
    }
    root = resolveRoot(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`[release] 错误：${err.message}\n\n${USAGE}\n`);
      return EXIT.USAGE;
    }
    throw err;
  }

  const ctx = {
    opts,
    root,
    nested: process.env[ACTIVE_ENV] === '1',
    rows: [],
    pkg: null,
    pkgPath: null,
    pkgError: null,
  };

  runChecks(ctx);
  const failed = ctx.rows.some((row) => row.status === STATUS.FAIL);
  const exitCode = failed ? EXIT.FAIL : EXIT.PASS;
  const output = [...renderHeader(ctx), ...renderRows(ctx), ...renderSummary(ctx, exitCode)];
  process.stdout.write(`${output.join('\n')}\n`);
  if (opts.dryRun) process.stdout.write(`${renderPlan(ctx, exitCode)}\n`);
  return exitCode;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath.toLowerCase() === SCRIPT_PATH.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}

export {
  main,
  parseArgs,
  resolveRoot,
  analyzeChangelog,
  countChangelogBullets,
  evaluatePackManifest,
  isForbiddenPackPath,
  parsePackJson,
  npmSpawn,
  runChecks,
  REQUIRED_PACKAGE_FILES,
  REQUIRED_PACK_INCLUDES,
  FORBIDDEN_PACK_PREFIXES,
  SEMVER_RE,
  EXIT,
  STATUS,
};
