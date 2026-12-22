import { createHash } from 'node:crypto';
import { getStatement } from './sqb-worker';

describe('statement response transport', () => {
  const env = process.env;
  const day = '2026-12-21';
  const file = Buffer.from('mock workbook');
  const content = { 'content-type': 'application/octet-stream' };
  beforeEach(() => {
    process.env = {
      ...env,
      SQB_SYNC_MODE: 'import',
      SQB_STORE_NO: 'test',
      SQB_WORKER_SECRET: 'x'.repeat(32),
      SQB_WORKER_URL: 'https://example.invalid',
    };
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('unexpected request'));
  });
  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });
  it('supports chunked files and validates decompressed bytes instead of compressed length', async () => {
    const hash = createHash('sha256').update(file).digest('hex');
    for (const headers of [
      content,
      {
        ...content,
        'content-length': String(file.length),
        'content-encoding': 'identity',
      },
      {
        ...content,
        'content-length': '48',
        'content-encoding': 'gzip',
        'x-sqb-sha256': hash,
      },
    ]) {
      jest.mocked(fetch).mockResolvedValueOnce(new Response(file, { headers }));
      await expect(getStatement(day)).resolves.toEqual(file);
    }
  });
  it('rejects partial, oversized, corrupted or non-file responses before parsing', async () => {
    for (const data of [
      new Response(file, { headers: { ...content, 'content-length': '100' } }),
      new Response(file, { headers: { ...content, 'x-sqb-sha256': 'wrong' } }),
      new Response(new Uint8Array(5242881), { headers: content }),
      new Response('html error'),
      new Response(null, { headers: content }),
    ]) {
      jest.mocked(fetch).mockResolvedValueOnce(data);
      await expect(getStatement(day)).rejects.toMatchObject({ status: 502 });
    }
  });
  it.each([
    [409, '', true],
    [401, '', false],
    [502, 'LOGIN_REQUIRED', false],
    [502, 'EXPORT_FAILED', false],
    [504, '', true],
  ] as const)(
    'classifies %s %s without exposing provider data',
    async (status, stage, retryable) => {
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(
          new Response('private', {
            status,
            headers: { 'x-sqb-error': stage },
          }),
        );
      await expect(getStatement(day)).rejects.toMatchObject({
        retryable,
        message: expect.not.stringContaining('private'),
      });
    },
  );
});
