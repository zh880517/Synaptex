/** HTTP 业务错误载体：`handleRequest` 的兜底按 status 转成 JSON 响应。 */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}
