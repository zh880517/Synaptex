// 为 Actions 摘要补充失败定位。只输出测试名、仓库内位置和错误类别，不公开响应体或环境值。
import path from 'node:path';

export default async function* annotations(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:fail') continue;
    const error = data.details?.error;
    if (error?.failureType === 'subtestsFailed') continue;
    const cause = error?.cause ?? error;
    const file = path.relative(process.cwd(), data.file ?? '').replaceAll('\\', '/');
    const location = file.startsWith('dist/tests/') ? file + ':' + data.line : 'test';
    const frame = String(cause?.stack ?? '').match(/dist[\\/]tests[\\/][\w./\\-]+\.js:\d+:\d+/)?.[0];
    const kind = [cause?.name, cause?.code, cause?.operator].filter(Boolean).join(' ');
    const comparison = [cause?.actual, cause?.expected].every(v => ['boolean', 'number'].includes(typeof v))
      ? 'actual=' + cause.actual + ' expected=' + cause.expected : '';
    const message = [location, data.name, kind, comparison, frame].filter(Boolean).join(' | ');
    yield '::error::' + message.replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D') + '\n';
  }
}
