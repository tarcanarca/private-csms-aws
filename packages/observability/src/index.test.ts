import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './index.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, logger: createLogger('test', 'info', stream) };
}

describe('createLogger redaction', () => {
  it('redacts idTag at the top level and nested up to two levels', () => {
    const { lines, logger } = capture();
    logger.info({ idTag: 'RAW1', req: { idTag: 'RAW2' }, payload: { idTag: 'RAW3' }, a: { b: { idTag: 'RAW4' } } }, 'x');
    const out = lines.join('');
    for (const raw of ['RAW1', 'RAW2', 'RAW3', 'RAW4']) expect(out).not.toContain(raw);
    expect(out).toContain('[redacted]');
  });
  it('redacts passwords and authorization headers', () => {
    const { lines, logger } = capture();
    logger.info({ password: 'pw', req: { headers: { authorization: 'Bearer t' } } }, 'x');
    expect(lines.join('')).not.toMatch(/"pw"|Bearer t/);
  });
});
