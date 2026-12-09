/**
 * P4-A：只读诊断门面（`src/service/diagnostics.ts` 的 `logs()` / `fileLog()`，31 例）。
 *
 * 断言口径：文件元信息（3 个固定名、`exists`/`sizeBytes`）、有界尾部读取（64KB 边界/短读/半行）、
 * 名字白名单守卫（400 语义 = `SettingsError{EINVALID}`）、非普通文件与打不开的降级、
 * `logs/` 被换成符号链接时的拒绝路径（F1）、失败注入（read/close 抛，F5）。
 *
 * 安全边界：所有 dataDir 来自 `makeTempDir('p4-diag-*')`（严格 `<repo>/.tmp/tests`），
 * 收尾 `cleanupTempDir`；不读真实 home/tmp，不写 `logs/` 之外的任何东西。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  createDiagnostics,
  LOGS_DIR_NAME,
  TRAY_LOG_FILE_NAMES,
} from '../src/service/diagnostics.js';
import type { DiagnosticsFs, DiagnosticsStat, TailReader } from '../src/service/diagnostics.js';
import { createLogBuffer, LOG_VIEW_MAX_BYTES } from '../src/service/log-buffer.js';
import { SettingsError } from '../src/settings/errors.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

function makeDir(): string {
  const dir = makeTempDir('p4-diag-');
  tempDirs.push(dir);
  return dir;
}

function makeDiagnostics(dir: string, options: { fs?: DiagnosticsFs; fileTailBytes?: number } = {}) {
  return createDiagnostics({
    dataDir: dir,
    buffer: createLogBuffer(),
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.fileTailBytes === undefined ? {} : { fileTailBytes: options.fileTailBytes }),
  });
}

/** 写一个真实日志文件（父目录 `logs/` 按需创建）。 */
function writeLog(dir: string, name: string, content: string): void {
  const logsDir = path.join(dir, LOGS_DIR_NAME);
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(path.join(logsDir, name), content, 'utf8');
}

interface FakeFileSpec {
  name: string;
  isFile?: boolean;
  isDirectory?: boolean;
  isSymbolicLink?: boolean;
  content?: string;
  size?: number;
  /** false = `openTail` 返回 undefined（打不开）。 */
  openable?: boolean;
}

interface FakeFsSpec {
  dirExists?: boolean;
  /** `<dataDir>/logs` 是符号链接/junction（F1）。 */
  dirIsSymlink?: boolean;
  /** `<dataDir>/logs` 实际是普通文件（非目录）。 */
  dirIsFile?: boolean;
  /** `readdir` 返回 undefined。 */
  readdirFails?: boolean;
  /** `readdir` 直接抛（F5：真实失败注入）。 */
  readdirThrows?: boolean;
  files?: FakeFileSpec[];
  /** 真实短读：`reader.size` 是完整长度，`read` 只返回请求量的一半。 */
  shortRead?: boolean;
  /** `read` 抛。 */
  readThrows?: boolean;
  /** `close` 抛。 */
  closeThrows?: boolean;
  /** 覆盖 `realpath`（默认返回词法绝对路径）。 */
  realpathOf?: (file: string) => string | undefined;
  /** P4-C：`readFile` 抛（备份读失败 → 503）。 */
  readFileThrows?: boolean;
  /** P4-C F1：`readFile` 直接返回这个 Buffer（模拟 stat→read 竞态：文件增长/收缩/超限）。 */
  readResult?: Buffer;
  /** P4-C：`statFile` 抛（模拟 stat 失败）。 */
  statFileThrows?: boolean;
  /** P4-C：`statFile` 覆盖 size（默认与 lstat 同值；用于「下载前复核体积」用例）。 */
  statSize?: number;
  calls?: string[];
}

function statOf(found: FakeFileSpec, size: number): DiagnosticsStat {
  return {
    isFile: found.isFile ?? true,
    isDirectory: found.isDirectory ?? false,
    isSymbolicLink: found.isSymbolicLink ?? false,
    size,
  };
}

/** 极窄假 fs：按 `path.basename` 匹配，避免 Windows/POSIX 分隔符差异。 */
function fakeFs(spec: FakeFsSpec): DiagnosticsFs {
  const calls = spec.calls ?? [];
  const files = spec.files ?? [];
  const reader = (file: FakeFileSpec): TailReader => {
    const content = Buffer.from(file.content ?? '', 'utf8');
    return {
      // F5：size 是「fstat 看到的完整长度」，短读发生在 read() 里（与真实并发截断一致）。
      size: content.byteLength,
      read(from: number, length: number): Buffer {
        calls.push('read');
        if (spec.readThrows === true) throw new Error('read EIO');
        const want = spec.shortRead === true ? Math.floor(length / 2) : length;
        return content.subarray(from, from + want);
      },
      close(): void {
        calls.push('close');
        if (spec.closeThrows === true) throw new Error('close EIO');
      },
    };
  };
  return {
    readdir(dir: string): string[] | undefined {
      calls.push('readdir');
      if (spec.readdirThrows === true) throw new Error('readdir EACCES');
      if (spec.dirExists === false || spec.readdirFails === true) return undefined;
      assert.equal(path.basename(dir), LOGS_DIR_NAME, 'readdir 只应指向 <dataDir>/logs');
      return files.map((file) => file.name);
    },
    lstat(file: string) {
      const base = path.basename(file);
      // F10-①：记录 `lstat:<basename>`，才能断言「锚定失败后连具体文件都不 lstat」。
      calls.push(`lstat:${base}`);
      if (spec.dirExists === false) return undefined;
      if (base === LOGS_DIR_NAME) {
        return {
          isFile: spec.dirIsFile === true,
          isDirectory: spec.dirIsFile !== true && spec.dirIsSymlink !== true,
          isSymbolicLink: spec.dirIsSymlink === true,
          size: 0,
        };
      }
      const found = files.find((item) => item.name === base);
      if (found === undefined) return undefined;
      const size = found.size ?? Buffer.byteLength(found.content ?? '', 'utf8');
      return statOf(found, size);
    },
    realpath(file: string): string | undefined {
      calls.push('realpath');
      if (spec.realpathOf !== undefined) return spec.realpathOf(file);
      return path.resolve(file);
    },
    openTail(file: string) {
      calls.push('openTail');
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined || found.openable === false) return undefined;
      return reader(found);
    },
    readFile(file: string): Buffer {
      calls.push('readFile');
      if (spec.readFileThrows === true) throw new Error('read EACCES');
      if (spec.readResult !== undefined) return spec.readResult;
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined) throw new Error('ENOENT');
      return Buffer.from(found.content ?? '', 'utf8');
    },
    statFile(file: string): { mtimeMs: number; size: number } {
      calls.push('statFile');
      if (spec.statFileThrows === true) throw new Error('stat EACCES');
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined) throw new Error('ENOENT');
      const size = spec.statSize
        ?? found.size
        ?? Buffer.byteLength(found.content ?? '', 'utf8');
      return { mtimeMs: 1_700_000_000_000, size };
    },
  };
}

describe('P4-A 诊断门面 A：文件元信息', () => {
  it('A1 目录不存在 → 3 个固定名（固定顺序）且 exists:false，无 warning', () => {
    const view = makeDiagnostics(makeDir()).logs();
    assert.equal(view.source, 'buffer');
    assert.deepEqual(view.files.map((file) => file.name), [...TRAY_LOG_FILE_NAMES]);
    for (const file of view.files) {
      assert.equal(file.exists, false);
      assert.equal(file.sizeBytes, 0);
    }
    assert.deepEqual(view.warnings, [], '目录不存在是正常态（serve 模式），不该刷 warning');
  });

  it('A2 logs/ 下真实文件 → 对应项 exists:true 且 sizeBytes 与磁盘一致', () => {
    const dir = makeDir();
    writeLog(dir, 'tray.log', 'hello\n');
    writeLog(dir, 'service.err.log', 'boom\n');
    const view = makeDiagnostics(dir).logs();
    const byName = new Map(view.files.map((file) => [file.name, file]));
    assert.equal(byName.get('tray.log')?.exists, true);
    assert.equal(byName.get('tray.log')?.sizeBytes, 6);
    assert.equal(byName.get('service.out.log')?.exists, false);
    assert.equal(byName.get('service.err.log')?.exists, true);
    assert.equal(byName.get('service.err.log')?.sizeBytes, 5);
  });

  it('A3 readdir 抛异常（真实失败注入）→ warning，仍是 3 项（逐名 lstat）', () => {
    const dir = makeDir();
    const fs = fakeFs({
      dirExists: true,
      readdirThrows: true,
      files: [{ name: 'tray.log', content: 'x\n' }],
    });
    const view = makeDiagnostics(dir, { fs }).logs();
    assert.equal(view.files.length, 3);
    assert.match(view.warnings.join(' | '), /日志目录不可读/);
    assert.equal(view.files[0]?.exists, true, 'readdir 失败不影响逐名 lstat');
  });

  it('A4 logs() 是纯读：目录不存在时调用前后都不创建 logs/', () => {
    const dir = makeDir();
    const diag = makeDiagnostics(dir);
    const logsDir = path.join(dir, LOGS_DIR_NAME);
    assert.equal(existsSync(logsDir), false);
    diag.logs();
    diag.logs();
    assert.equal(existsSync(logsDir), false, '诊断面绝不创建 logs/');
  });
});

describe('P4-A 诊断门面 B：有界尾部读取', () => {
  it('B1 真实文件 10 行 → 全部返回且 truncated:false', () => {
    const dir = makeDir();
    const lines = Array.from({ length: 10 }, (_, index) => `line-${index}`);
    writeLog(dir, 'tray.log', `${lines.join('\n')}\n`);
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    assert.equal(view.source, 'file');
    assert.equal(view.exists, true);
    assert.deepEqual(view.lines, lines);
    assert.equal(view.truncated, false);
    assert.deepEqual(view.warnings, []);
    assert.equal(view.sizeBytes, Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8'));
  });

  it('B2 尾部字节上限 100 → 只回完整行、truncated:true、无半行/半个字符', () => {
    const dir = makeDir();
    const lines = Array.from({ length: 100 }, (_, index) => `line-${String(index).padStart(3, '0')}`);
    writeLog(dir, 'tray.log', `${lines.join('\n')}\n`);
    const view = makeDiagnostics(dir, { fileTailBytes: 100 }).fileLog({ name: 'tray.log' });
    assert.equal(view.truncated, true);
    assert.ok(view.lines.length > 0 && view.lines.length < lines.length, `实际 ${view.lines.length} 行`);
    for (const line of view.lines) {
      assert.match(line, /^line-\d{3}$/, `不允许半行：${line}`);
    }
    assert.deepEqual(view.lines, lines.slice(lines.length - view.lines.length), '返回的是文件尾部连续行');
  });

  it('B3 尾部 64KB 内没有完整行 → lines:[] + warning（不返回半行）', () => {
    const dir = makeDir();
    writeLog(dir, 'tray.log', 'x'.repeat(500));
    const view = makeDiagnostics(dir, { fileTailBytes: 100 }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /没有完整行/);
    assert.equal(view.truncated, true);
    assert.equal(view.exists, true);
  });

  it('B4 CRLF 与 LF 混用 → 正确分行（行内不含 \\r）', () => {
    const dir = makeDir();
    writeLog(dir, 'tray.log', 'a\r\nb\nc\r\n');
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, ['a', 'b', 'c']);
  });

  it('B5 空文件 → exists:true 且 lines:[]', () => {
    const dir = makeDir();
    writeLog(dir, 'tray.log', '');
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    assert.equal(view.exists, true);
    assert.equal(view.sizeBytes, 0);
    assert.deepEqual(view.lines, []);
    assert.equal(view.truncated, false);
  });

  it('B6 limit=2 → 只回最后 2 行且 truncated:true；>200 行按 200 行上限截断', () => {
    const dir = makeDir();
    const lines = Array.from({ length: 10 }, (_, index) => `line-${index}`);
    writeLog(dir, 'tray.log', `${lines.join('\n')}\n`);
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log', limit: 2 });
    assert.equal(view.limit, 2);
    assert.deepEqual(view.lines, ['line-8', 'line-9']);
    assert.equal(view.truncated, true);

    // 行数上限 `LOG_FILE_TAIL_LINES = 200`：250 行只回最新 200 行，且标记 truncated。
    const many = Array.from({ length: 250 }, (_, index) => `row-${String(index).padStart(3, '0')}`);
    writeLog(dir, 'service.out.log', `${many.join('\n')}\n`);
    const capped = makeDiagnostics(dir).fileLog({ name: 'service.out.log' });
    assert.equal(capped.lines.length, 200);
    assert.equal(capped.lines[0], 'row-050');
    assert.equal(capped.lines.at(-1), 'row-249');
    assert.equal(capped.truncated, true);
  });

  it('B7 读取期被截断（短读）→ 不抛、按实际字节解析', () => {
    const dir = makeDir();
    const content = 'alpha\nbeta\ngamma-delta\n';
    const fs = fakeFs({
      dirExists: true,
      shortRead: true,
      files: [{ name: 'tray.log', content, size: Buffer.byteLength(content, 'utf8') }],
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    // 短读只拿到前半，最后一行可能被截断；只要不抛、行都来自原文、且是连续尾部。
    assert.equal(view.exists, true);
    assert.ok(view.lines.length > 0, '短读仍应解析出实际读到的行');
    for (const line of view.lines) {
      assert.equal(line.length > 0, true);
      assert.equal(content.includes(line), true, `行必须来自原文：${line}`);
    }
    assert.equal(content.includes(view.lines.join('\n')), true, '行序列应是原文的连续片段');
  });

  it('B8 lines 的 JSON 也受 64KB 约束（超限从最旧丢一行）', () => {
    const dir = makeDir();
    // 200 行 × 109 个 CJK 字符（327 B + 换行 = 328 B/行）→ 文件 65,600 B：尾部 64KB 内恰 199 行，
    // 其 JSON 为 65,639 B（> 64KB），裁剪后应为 198 行 / 65,341 B —— 断言 198 即证明裁剪真的发生。
    const line = '汉'.repeat(109);
    const lines = Array.from({ length: 200 }, () => line);
    writeLog(dir, 'tray.log', `${lines.join('\n')}\n`);
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    const bytes = Buffer.byteLength(JSON.stringify(view.lines), 'utf8');
    assert.equal(view.lines.length, 198, '恰好裁掉最旧 1 行');
    assert.ok(bytes <= LOG_VIEW_MAX_BYTES, `lines JSON=${bytes} 应 ≤ 64KB`);
    assert.equal(view.truncated, true);
  });
});

describe('P4-A 诊断门面 C：名字白名单守卫', () => {
  const invalid = (name: unknown): SettingsError => {
    try {
      makeDiagnostics(makeDir()).fileLog({ name });
    } catch (err) {
      assert.ok(err instanceof SettingsError, `应是 SettingsError，实际 ${String(err)}`);
      assert.equal(err.code, 'EINVALID');
      assert.equal(err.fields[0]?.path, 'name');
      return err;
    }
    assert.fail(`name=${String(name)} 应被拒绝`);
  };

  it('C1 缺省/空/纯空白 → EINVALID（fields[0].path=name）', () => {
    invalid(undefined);
    invalid('');
    invalid('   ');
    invalid(123);
  });

  it('C2 name=../../config.json → EINVALID', () => {
    invalid('../../config.json');
    invalid('../tray.log');
  });

  it('C3 name=C:\\x.log → EINVALID', () => {
    invalid('C:\\x.log');
    invalid('logs\\tray.log');
    invalid('logs/tray.log');
  });

  it('C4 name=other.log（不在白名单）→ EINVALID', () => {
    invalid('other.log');
    invalid('tray.log.bak');
    invalid('TRAY.LOG');
  });

  it('C5 合法名但文件不存在 → 200 语义（exists:false，不报错、不创建）', () => {
    const dir = makeDir();
    const view = makeDiagnostics(dir).fileLog({ name: 'service.out.log' });
    assert.equal(view.exists, false);
    assert.equal(view.sizeBytes, 0);
    assert.deepEqual(view.lines, []);
    assert.deepEqual(view.warnings, []);
    assert.equal(existsSync(path.join(dir, LOGS_DIR_NAME)), false, '不得创建 logs/');
  });
});
describe('P4-A 诊断门面 F：读取期失败注入（F5）', () => {
  it('F1 read 抛 → exists:true + sizeBytes + warning「读取失败」（不 500、不抛）', () => {
    const dir = makeDir();
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      readThrows: true,
      calls,
      files: [{ name: 'tray.log', content: 'hello\n' }],
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.equal(view.exists, true);
    assert.equal(view.sizeBytes, 6);
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /读取失败/);
    assert.equal(calls.includes('close'), true, '读取失败也必须关闭句柄（finally）');
  });

  it('F2 close 抛 → 仍返回已读到的行、不抛（finally 吞关闭异常）', () => {
    const dir = makeDir();
    const fs = fakeFs({
      dirExists: true,
      closeThrows: true,
      files: [{ name: 'tray.log', content: 'alpha\nbeta\n' }],
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, ['alpha', 'beta']);
    assert.deepEqual(view.warnings, [], 'close 失败不影响结果、也不产生 warning');
  });
});

describe('P4-A 诊断门面 D：非普通文件与打不开', () => {
  it('D1 假 fs isFile:false → exists:true + 空行 + warning（不跟随）', () => {
    const dir = makeDir();
    const fs = fakeFs({
      dirExists: true,
      files: [{ name: 'tray.log', isFile: false, size: 42 }],
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.equal(view.exists, true);
    assert.equal(view.sizeBytes, 42);
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /不是普通文件/);
  });

  it('D2 真实目录占位 tray.log → exists:true + warning，不 500、不跟随', () => {
    const dir = makeDir();
    mkdirSync(path.join(dir, LOGS_DIR_NAME, 'tray.log'), { recursive: true });
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    assert.equal(view.exists, true);
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /不是普通文件/);
  });

  it('D3 openTail 返回 undefined（打不开）→ exists:true + sizeBytes + warning（F3，不谎报不存在）', () => {
    const dir = makeDir();
    const fs = fakeFs({
      dirExists: true,
      files: [{ name: 'tray.log', content: 'hello\n', openable: false }],
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.equal(view.exists, true, 'lstat 已确认存在：exists 只由 lstat 决定');
    assert.equal(view.sizeBytes, 6);
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /打开失败/);
  });

  it('D4 logs/ 是符号链接（fake）→ 三文件 false + warning，且不 readdir/openTail（F1）', () => {
    const dir = makeDir();
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      dirIsSymlink: true,
      calls,
      files: [{ name: 'tray.log', content: 'outside\n' }],
    });
    const diag = makeDiagnostics(dir, { fs });
    const bufferView = diag.logs();
    assert.deepEqual(bufferView.files.map((file) => file.exists), [false, false, false]);
    assert.match(bufferView.warnings.join(' | '), /日志目录不可用（符号链接\/非目录）/);
    assert.equal(calls.includes('readdir'), false, '符号链接目录不得 readdir');
    assert.equal(calls.includes('openTail'), false);

    const fileView = diag.fileLog({ name: 'tray.log' });
    assert.equal(fileView.exists, false);
    assert.deepEqual(fileView.lines, []);
    assert.match(fileView.warnings.join(' | '), /日志目录不可用（符号链接\/非目录）/);
    assert.equal(calls.includes('openTail'), false, '符号链接目录不得打开任何文件');
    assert.equal(calls.includes('realpath'), false);
  });

  it('D5 logs/ 是普通文件（源码注释里的「非目录」）→ 同样判为不可用', () => {
    const dir = makeDir();
    const fs = fakeFs({ dirExists: true, dirIsFile: true, files: [] });
    const view = makeDiagnostics(dir, { fs }).logs();
    assert.deepEqual(view.files.map((file) => file.exists), [false, false, false]);
    assert.match(view.warnings.join(' | '), /日志目录不可用/);
  });
});

describe('P4-A 诊断门面 E：真实路径校验（F1）', () => {
  it('E1 realpath 指向 logs 之外 → 拒绝（exists:true + 空行 + warning「路径校验失败」）', () => {
    const dir = makeDir();
    const outside = path.join(path.dirname(dir), 'outside-tray.log');
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      calls,
      files: [{ name: 'tray.log', content: 'SECRET-CONTENT\n' }],
      realpathOf: (file) => (path.basename(file) === 'tray.log' ? outside : path.resolve(file)),
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, [], '不得返回目标文件内容');
    assert.match(view.warnings.join(' | '), /路径校验失败/);
    assert.equal(calls.includes('read'), false, '校验失败必须在 read 之前返回');
    assert.equal(calls.includes('close'), true, '必须关闭已打开的句柄');
  });

  it('E2 打开后文件解析到别的父目录（真实父目录仍是 logs）→ 拒绝', () => {
    const dir = makeDir();
    const fs = fakeFs({
      dirExists: true,
      files: [{ name: 'tray.log', content: 'hello\n' }],
      realpathOf: (file) => {
        if (path.resolve(file) === path.resolve(dir)) return path.resolve(dir);
        if (path.basename(file) === LOGS_DIR_NAME) return path.resolve(file);
        return path.join(dir, 'other-logs', path.basename(file));
      },
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /路径校验失败/);
  });

  it('E5 F6 锚定：lstat 认为 logs 是普通目录，但 realpath(logs/file) 同指外部 → fileLog 拒绝且不读', () => {
    const dir = makeDir();
    const outside = path.join(path.dirname(dir), 'p4-outside-target');
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      calls,
      files: [{ name: 'tray.log', content: 'OUTSIDE-CANARY\n' }],
      realpathOf: (file) => {
        if (path.resolve(file) === path.resolve(dir)) return path.resolve(dir);
        if (path.basename(file) === LOGS_DIR_NAME) return outside;
        return path.join(outside, path.basename(file));
      },
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, [], '不得返回外部目录里的内容');
    assert.match(view.warnings.join(' | '), /日志目录越界（链接指向外部）/);
    assert.equal(calls.includes('openTail'), false, '目录锚定失败时不得打开文件');
    assert.equal(calls.includes('read'), false);
    assert.equal(calls.filter((call) => call === 'lstat:tray.log').length, 0, '锚定失败后连文件都不 lstat');
  });

  it('E6 F6 锚定：同一输入走 logs() → 三文件 exists:false + warning，且不 readdir', () => {
    const dir = makeDir();
    const outside = path.join(path.dirname(dir), 'p4-outside-target');
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      calls,
      files: [{ name: 'tray.log', content: 'OUTSIDE-CANARY\n' }],
      realpathOf: (file) => {
        if (path.resolve(file) === path.resolve(dir)) return path.resolve(dir);
        if (path.basename(file) === LOGS_DIR_NAME) return outside;
        return path.join(outside, path.basename(file));
      },
    });
    const view = makeDiagnostics(dir, { fs }).logs();
    assert.deepEqual(view.files.map((file) => file.exists), [false, false, false]);
    assert.match(view.warnings.join(' | '), /日志目录越界（链接指向外部）/);
    assert.equal(calls.includes('readdir'), false, '锚定失败时不得 readdir');
    assert.equal(calls.filter((call) => call.startsWith('lstat:tray.log')).length, 0, '锚定失败时不 lstat 文件');
  });

  it('E7 realpath(dataDir) 不可得 → 不读（拒绝读取，不做词法降级）', () => {
    const dir = makeDir();
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      calls,
      files: [{ name: 'tray.log', content: 'hello\n' }],
      realpathOf: (file) => (path.resolve(file) === path.resolve(dir) ? undefined : path.resolve(file)),
    });
    const view = makeDiagnostics(dir, { fs }).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, []);
    assert.match(view.warnings.join(' | '), /数据目录真实路径不可解析（已拒绝文件读取）/);
    assert.equal(calls.includes('openTail'), false);
    assert.equal(calls.filter((call) => call === 'lstat:tray.log').length, 0);
  });

  it('E8 logs 链接到 dataDir 内的其它目录（other-logs）→ 同样拒绝、不打开（F10-②）', () => {
    const dir = makeDir();
    const calls: string[] = [];
    const fs = fakeFs({
      dirExists: true,
      calls,
      files: [{ name: 'tray.log', content: 'INNER-CANARY\n' }],
      realpathOf: (file) => {
        if (path.resolve(file) === path.resolve(dir)) return path.resolve(dir);
        if (path.basename(file) === LOGS_DIR_NAME) return path.join(dir, 'other-logs');
        return path.join(dir, 'other-logs', path.basename(file));
      },
    });
    const diag = makeDiagnostics(dir, { fs });
    const fileView = diag.fileLog({ name: 'tray.log' });
    assert.deepEqual(fileView.lines, []);
    assert.match(fileView.warnings.join(' | '), /日志目录越界（链接指向外部）/);
    assert.equal(calls.includes('openTail'), false);
    assert.equal(calls.filter((call) => call === 'lstat:tray.log').length, 0);
    const bufferView = diag.logs();
    assert.deepEqual(bufferView.files.map((file) => file.exists), [false, false, false]);
    assert.match(bufferView.warnings.join(' | '), /日志目录越界（链接指向外部）/);
  });

  it('E3 真实日志目录（非链接）→ 正常返回内容（E1/E2/E5/E6 不误伤）', () => {
    const dir = makeDir();
    writeLog(dir, 'tray.log', 'real line\n');
    const view = makeDiagnostics(dir).fileLog({ name: 'tray.log' });
    assert.deepEqual(view.lines, ['real line']);
    assert.deepEqual(view.warnings, []);
  });

  it('E4 真实符号链接/junction 的 logs/ → 判定不可用且不读目标目录（POSIX/Windows 均覆盖）', (t) => {
    const dir = makeDir();
    const outside = makeTempDir('p4-diag-target-');
    tempDirs.push(outside);
    writeFileSync(path.join(outside, 'tray.log'), 'OUTSIDE-CANARY\n', 'utf8');
    const logsDir = path.join(dir, LOGS_DIR_NAME);
    // POSIX 用目录符号链接；Windows 默认权限下 symlink 会 EPERM，退化为 junction（lstat 同样报 isSymbolicLink）。
    try {
      symlinkSync(outside, logsDir, 'dir');
    } catch {
      try {
        symlinkSync(outside, logsDir, 'junction');
      } catch (err) {
        t.skip(`当前环境不允许创建目录链接（${(err as NodeJS.ErrnoException).code ?? 'EUNKNOWN'}）`);
        return;
      }
    }
    const diag = makeDiagnostics(dir);
    const bufferView = diag.logs();
    assert.deepEqual(bufferView.files.map((file) => file.exists), [false, false, false]);
    assert.match(bufferView.warnings.join(' | '), /日志目录不可用/);
    const fileView = diag.fileLog({ name: 'tray.log' });
    assert.equal(fileView.exists, false);
    assert.equal(fileView.lines.join('\n').includes('OUTSIDE-CANARY'), false, '不得读到目标目录内容');
  });
});

describe('P4-B 诊断门面 G：配置导出脱敏（plan §9.2 E 组；本文件 E 组已被路径校验占用，改用 G 前缀）', () => {
  /** 一份「像真配置」的 raw：保留字段 + 敏感字段 + 凭据 URL + 数组/数字/布尔/null。 */
  function rawConfig(): Record<string, unknown> {
    return {
      defaultProject: 'p1',
      gateway: { topK: 8, candidateLimit: 40 },
      answer: { mode: 'auto', maxPerDoc: 2 },
      llm: {
        model: 'm',
        baseUrl: 'https://llm.example/v1',
        apiKeyEnv: 'SYNAPTEX_LLM_KEY',
        apiKey: 'sk-LEAK-abc123',
        reasoningEffort: 'off',
      },
      openviking: {
        baseUrl: 'http://u:p@127.0.0.1:1933',
        kbUri: 'viking://kb/a',
        project: 'p1',
      },
      memoryTools: [
        {
          name: 'federation',
          url: 'http://u:p@h/x',
          headers: { Authorization: 'CANARY-AUTH', 'X-Trace': 'keep-me' },
          env: { TOKEN: 'CANARY-ENV' },
        },
      ],
      sources: [
        { id: 'sa', baseUrl: 'http://127.0.0.1:1933', enabled: true },
      ],
      limits: { maxBytes: 1024, nullable: null, flag: false },
    };
  }

  function exportOf(raw: unknown, options: { exists?: boolean; invalid?: { path: string; message: string }[] } = {}) {
    const diag = makeDiagnostics(makeDir());
    return diag.exportConfig({
      exists: options.exists ?? true,
      invalid: options.invalid ?? [],
      ...(raw === undefined ? {} : { raw }),
    });
  }

  it('G1 键集不增不减：脱敏只改值（非敏感分支结构逐层一致）', () => {
    const raw = rawConfig();
    const parsed = JSON.parse(exportOf(raw).text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), Object.keys(raw).sort(), '顶层键不增不减');
    // 非敏感分支：结构（键 + 叶子类型）逐层一致
    const shape = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(shape)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(Object.keys(value as Record<string, unknown>).map((key) => [key, shape((value as Record<string, unknown>)[key])]))
          : typeof value;
    assert.deepEqual(shape(parsed.llm), shape(raw.llm));
    assert.deepEqual(shape(parsed.openviking), shape(raw.openviking));
    assert.deepEqual(shape(parsed.gateway), shape(raw.gateway));
    assert.deepEqual(shape(parsed.answer), shape(raw.answer));
    assert.deepEqual(shape(parsed.sources), shape(raw.sources));
    assert.deepEqual(shape(parsed.limits), shape(raw.limits));
    // F4-⑤：数组元素里的**非敏感**键也要保留（`memoryTools[].name`），且敏感容器同级仍在。
    assert.equal((parsed.memoryTools as any)[0].name, 'federation');
    assert.deepEqual(Object.keys((parsed.memoryTools as any)[0]).sort(), ['env', 'headers', 'name', 'url']);
  });

  it('G2 memoryTools[].headers/env 整体 → ***（容器级脱敏），llm.apiKey → ***', () => {
    const parsed = JSON.parse(exportOf(rawConfig()).text) as any;
    // `isSensitivePath` 命中 `memoryTools[0].headers` / `.env` 本身（含其所有子键），整块变 ***。
    assert.equal(parsed.memoryTools[0].headers, '***');
    assert.equal(parsed.memoryTools[0].env, '***');
    assert.equal(parsed.llm.apiKey, '***');
    const text = JSON.stringify(parsed);
    assert.equal(text.includes('CANARY-AUTH'), false);
    assert.equal(text.includes('CANARY-ENV'), false);
    assert.equal(text.includes('sk-LEAK-abc123'), false, 'llm.apiKey 也脱敏');
  });

  it('G3 memoryTools[].url 的 userinfo → //***@（保留 host/path 诊断信息）', () => {
    const parsed = JSON.parse(exportOf(rawConfig()).text) as any;
    assert.equal(parsed.memoryTools[0].url, 'http://***@h/x');
    // `redactUrlUserinfo` 走 URL 解析（单点复用），toString 会补根路径 `/`。
    assert.equal(parsed.openviking.baseUrl, 'http://***@127.0.0.1:1933/');
  });

  it('G4 保留字段：llm.apiKeyEnv / llm.baseUrl / openviking.* / gateway.* / answer.*', () => {
    const parsed = JSON.parse(exportOf(rawConfig()).text) as any;
    assert.equal(parsed.llm.apiKeyEnv, 'SYNAPTEX_LLM_KEY');
    assert.equal(parsed.llm.baseUrl, 'https://llm.example/v1');
    assert.equal(parsed.openviking.kbUri, 'viking://kb/a');
    assert.equal(parsed.openviking.project, 'p1');
    assert.equal(parsed.gateway.topK, 8);
    assert.equal(parsed.answer.mode, 'auto');
    assert.equal(parsed.sources[0].baseUrl, 'http://127.0.0.1:1933');
    assert.equal(parsed.limits.maxBytes, 1024);
    assert.equal(parsed.limits.nullable, null);
    assert.equal(parsed.limits.flag, false);
  });

  it('G5 exists:false / JSON 语法错（invalid.path===""）→ EUNAVAILABLE（503）', () => {
    assert.throws(
      () => exportOf(rawConfig(), { exists: false }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EUNAVAILABLE',
    );
    assert.throws(
      () => exportOf(rawConfig(), { invalid: [{ path: '', message: 'Unexpected token' }] }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EUNAVAILABLE',
    );
    assert.throws(
      () => exportOf(undefined),
      (err: unknown) => err instanceof SettingsError && err.code === 'EUNAVAILABLE',
      '老假 deps 没有 raw',
    );
  });

  it('G6 字段级 invalid（真实 path）不阻断：仍按 raw 脱敏导出', () => {
    const view = exportOf(rawConfig(), { invalid: [{ path: 'llm.baseUrl', message: '不是合法 URL' }] });
    assert.equal(view.name, 'config.json');
    assert.equal(view.text.endsWith('\n'), true);
    assert.equal(JSON.parse(view.text).llm.model, 'm');
  });

  it('G7 导出文本 >1MiB → EINVALID（400 语义），不做截断', () => {
    const huge = { blob: 'x'.repeat(1024 * 1024) };
    assert.throws(
      () => exportOf(huge),
      (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
    );
  });

  it('G8 F1：__proto__ 作为 own 键保留，且不污染原型', () => {
    const raw = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    const view = exportOf(raw);
    const parsed = JSON.parse(view.text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ['__proto__', 'a'], '__proto__ 必须作为普通键导出');
    assert.deepEqual(parsed.__proto__, { polluted: true });
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), true, 'own 数据键');
    assert.equal(({} as Record<string, unknown>).polluted, undefined, '不得污染 Object.prototype');
  });

  it('G9 F2：2000 层深 / 自引用 raw → EINVALID（固定文案，不 RangeError、不 500）', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let index = 0; index < 2000; index += 1) deep = { a: deep };
    assert.throws(
      () => exportOf(deep),
      (err: unknown) => err instanceof SettingsError
        && err.code === 'EINVALID'
        && /层级过深/.test(err.message),
      '超深配置 → 400 语义（由深度上限判定，不是靠 RangeError 兜底）',
    );
    const cyclic: Record<string, unknown> = { name: 'cycle' };
    cyclic.self = cyclic;
    assert.throws(
      () => exportOf(cyclic),
      (err: unknown) => err instanceof SettingsError
        && err.code === 'EINVALID'
        && /循环引用/.test(err.message),
      '环 → 400 语义（由 WeakSet 判定）',
    );
    // 64 层以内仍可导出（不误杀正常配置）
    let shallow: Record<string, unknown> = { leaf: 1 };
    for (let index = 0; index < 60; index += 1) shallow = { a: shallow };
    assert.doesNotThrow(() => exportOf(shallow));
  });
});

describe('P4-C 诊断门面 F：备份列表与下载（plan §9.2 F 组）', () => {
  function backup(name: string, size: number, mtimeMs: number) {
    return { path: path.join('<dir>', name), name, size, mtimeMs };
  }

  function diagOf(dir: string, options: { fs?: DiagnosticsFs } = {}) {
    return createDiagnostics({
      dataDir: dir,
      buffer: createLogBuffer(),
      ...(options.fs === undefined ? {} : { fs: options.fs }),
    });
  }

  it('F1 3 条乱序 mtime → createdAt 降序 + ISO 串', () => {
    const dir = makeDir();
    const view = diagOf(dir).backups([
      backup('config.json.bak-20261209100000', 10, 1),
      backup('config.json.bak-20261209120000', 20, 2),
      backup('config.json.bak-20261209110000', 30, 3),
    ]);
    assert.deepEqual(view.map((item) => item.name), [
      'config.json.bak-20261209120000',
      'config.json.bak-20261209110000',
      'config.json.bak-20261209100000',
    ]);
    assert.equal(view[0]?.createdAt, '2026-12-09T12:00:00.000Z');
    for (const item of view) {
      assert.equal(Number.isNaN(Date.parse(item.createdAt)), false);
      assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'name', 'size'], '不得输出 path/内容');
    }
  });

  it('F2 文件名 UTC 戳优先于 mtime；解析失败回落 mtime', () => {
    const dir = makeDir();
    const view = diagOf(dir).backups([
      // 名字是 2026-12-09T12:00Z，但 mtime 更旧 → 按名字排在前
      backup('config.json.bak-20261209120000', 1, Date.UTC(2020, 0, 1)),
      // 名字解析失败 → 回落 mtime（2027 > 2026，排第一）
      backup('config.json.bak-not-a-stamp', 2, Date.UTC(2027, 0, 1)),
    ]);
    assert.deepEqual(view.map((item) => item.name), [
      'config.json.bak-not-a-stamp',
      'config.json.bak-20261209120000',
    ]);
    assert.equal(view[0]?.createdAt, new Date(Date.UTC(2027, 0, 1)).toISOString(), '回落 mtime');
    assert.equal(view[1]?.createdAt, '2026-12-09T12:00:00.000Z', '按文件名');
  });

  it('F3 0 条 → []（不是 null/404）', () => {
    assert.deepEqual(diagOf(makeDir()).backups([]), []);
  });

  it('F4 名单外 / 穿越 / 非字符串 → EINVALID', () => {
    const dir = makeDir();
    const diag = diagOf(dir);
    const list = [backup('config.json.bak-20261209120000', 3, 0)];
    const bad = (name: unknown): void => {
      assert.throws(
        () => diag.backupFile({ name, list }),
        (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
        `name=${String(name)} 应被拒绝`,
      );
    };
    bad(undefined);
    bad('');
    bad('   ');
    bad(123);
    bad('../../config.json');
    bad('other.bak-20261209120000');
  });

  it('F5 size>1MiB → EINVALID；0 字节 → EINVALID', () => {
    const dir = makeDir();
    const hugeName = 'config.json.bak-20261209120000';
    const hugeFs = fakeFs({
      dirExists: true,
      files: [{ name: hugeName, content: 'x', size: 1024 * 1024 + 1 }],
    });
    assert.throws(
      () => diagOf(dir, { fs: hugeFs }).backupFile({ name: hugeName, list: [backup(hugeName, 1024 * 1024 + 1, 0)] }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
    );
    const emptyName = 'config.json.bak-20261209130000';
    const emptyFs = fakeFs({ dirExists: true, files: [{ name: emptyName, content: '', size: 0 }] });
    assert.throws(
      () => diagOf(dir, { fs: emptyFs }).backupFile({ name: emptyName, list: [backup(emptyName, 0, 0)] }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
    );
  });

  it('F6 readFile 抛 → EUNAVAILABLE（503 语义）', () => {
    const dir = makeDir();
    const name = 'config.json.bak-20261209120000';
    const fs = fakeFs({ dirExists: true, readFileThrows: true, files: [{ name, content: 'x' }] });
    assert.throws(
      () => diagOf(dir, { fs }).backupFile({ name, list: [backup(name, 1, 0)] }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EUNAVAILABLE',
    );
  });

  it('F8（F4）backups() 过滤掉下载必 400 的不安全名（列表与下载同一闸门）', () => {
    const dir = makeDir();
    const view = diagOf(dir).backups([
      backup('config.json.bak-20261209120000', 1, 1),
      backup('config.json.bak-20261209120000"', 2, 2),
      backup('备份.json.bak-20261209120000', 3, 3),
      backup('config.json.bak-2026\n1209120000', 4, 4),
      backup('config.json.bak-20261209120000😀', 5, 5),
      backup('../config.json.bak-20261209120000', 6, 6),
      backup('config.json.bak-20261209120000-2', 7, 7),
    ]);
    assert.deepEqual(view.map((item) => item.name).sort(), [
      'config.json.bak-20261209120000',
      'config.json.bak-20261209120000-2',
    ], '不安全名不得出现在列表里（含引号/Unicode/控制符/穿越/emoji）');
    // 列表项仍是精确 3 键（不加 available 之类的新键）
    for (const item of view) assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'name', 'size']);
  });

  it('F2b 非法时间/日期不伪造 createdAt：`...229959`/`...226000` 回落 mtime', () => {
    const dir = makeDir();
    const mtime = Date.UTC(2026, 11, 30, 1, 2, 3);
    const view = diagOf(dir).backups([
      backup('config.json.bak-20261231229959', 1, mtime), // 分=99 → Date 会归一化
      backup('config.json.bak-20261231226000', 2, mtime), // 分=60
      backup('config.json.bak-20261332235959', 3, mtime), // 月=13
      backup('config.json.bak-20261231235959', 4, mtime), // 合法
    ]);
    const byName = new Map(view.map((item) => [item.name, item.createdAt]));
    assert.equal(byName.get('config.json.bak-20261231229959'), new Date(mtime).toISOString(), '非法分钟回落 mtime');
    assert.equal(byName.get('config.json.bak-20261231226000'), new Date(mtime).toISOString(), '分钟 60 回落 mtime');
    assert.equal(byName.get('config.json.bak-20261332235959'), new Date(mtime).toISOString(), '非法月份回落 mtime');
    assert.equal(byName.get('config.json.bak-20261231235959'), '2026-12-31T23:59:59.000Z', '合法时间仍按文件名');
  });

  it('F3b name 守卫：引号/控制符/Unicode → EINVALID（content-disposition 安全）', () => {
    const dir = makeDir();
    const diag = diagOf(dir);
    for (const name of [
      'config.json.bak-20261209120000"',
      'config.json.bak-2026\n1209120000',
      'config.json.bak-2026\t1209120000',
      'config.json.bak-2026\u00001209120000',
      '备份.json.bak-20261209120000',
      'config.json.bak-20261209120000😀',
    ]) {
      assert.throws(
        () => diag.backupFile({ name, list: [{ path: 'x', name, size: 1, mtimeMs: 0 }] }),
        // 断言**命中的守卫**（可打印 ASCII 闸门），而不是随后「文件不存在」的兜底错误：
        // 否则撤掉闸门后仍会因 lstat 缺失返回 EINVALID，用例就变成空转。
        (err: unknown) => err instanceof SettingsError
          && err.code === 'EINVALID'
          && /可打印 ASCII/.test(err.message),
        `name=${JSON.stringify(name)} 必须被字符闸门拒绝`,
      );
    }
  });

  it('F7 (D6b) 有界读 + 读后复核：stat 10B 但 read 1MiB+1 → 400；read 0B → 400；read 100B → 200', () => {
    const dir = makeDir();
    const name = 'config.json.bak-20261209120000';
    const list = [{ path: path.join('x', name), name, size: 10, mtimeMs: 0 }];
    const big = fakeFs({
      dirExists: true,
      files: [{ name, content: 'x', size: 10 }],
      readResult: Buffer.alloc(1024 * 1024 + 1),
    });
    assert.throws(
      () => diagOf(dir, { fs: big }).backupFile({ name, list }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
      '读到超限字节必须 400',
    );
    const empty = fakeFs({
      dirExists: true,
      files: [{ name, content: 'x', size: 10 }],
      readResult: Buffer.alloc(0),
    });
    assert.throws(
      () => diagOf(dir, { fs: empty }).backupFile({ name, list }),
      (err: unknown) => err instanceof SettingsError && err.code === 'EINVALID',
      '读到 0 字节必须 400',
    );
    const ok = fakeFs({
      dirExists: true,
      files: [{ name, content: 'x', size: 10 }],
      readResult: Buffer.alloc(100, 0x41),
    });
    const view = diagOf(dir, { fs: ok }).backupFile({ name, list });
    assert.equal(view.size, 100);
    assert.equal(view.bytes.byteLength, 100);
  });
});
