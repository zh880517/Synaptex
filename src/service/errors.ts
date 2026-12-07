/**
 * 启动/单实例错误类型：可被入口（server/main）与 CLI 判别，给出可见错误。
 *
 * 错误文案只允许拼接 host / port / url / lockFile / pid / 底层 message，
 * 绝不打印配置对象、apiKeyEnv 的值或请求头。
 */
export type ServiceErrorCode =
  | 'ECONFIG'
  | 'ELOCK'
  | 'EHOST'
  | 'ESTART'
  | 'EADDRINUSE'
  | 'EACCES'
  | 'ELISTEN';

export class ServiceStartError extends Error {
  readonly code: ServiceErrorCode;

  constructor(message: string, options: { code: ServiceErrorCode; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ServiceStartError';
    this.code = options.code;
  }
}

/** 同一 dataDir 已有活动实例（锁文件由存活 pid 持有）。 */
export class ServiceAlreadyRunningError extends ServiceStartError {
  readonly pid: number | undefined;
  readonly lockFile: string;

  constructor(message: string, options: { pid?: number; lockFile: string; cause?: unknown }) {
    super(message, { code: 'ELOCK', ...(options.cause === undefined ? {} : { cause: options.cause }) });
    this.name = 'ServiceAlreadyRunningError';
    this.pid = options.pid;
    this.lockFile = options.lockFile;
  }
}
