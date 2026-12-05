import Fastify from 'fastify';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { apiRequestLogSerializer, requestLogURL } from '../src/request-log.js';
const file = '/v1/messages/11111111-1111-4111-8111-111111111111/file';
describe('scoped download URL log redaction', () => {
  it('redacts repeated capabilities while preserving other raw query values', () => {
    expect(
      requestLogURL(file + '?a=hello%20world&download=secret&b=two+words&download=another'),
    ).toBe(file + '?a=hello%20world&download=[REDACTED]&b=two+words&download=[REDACTED]');
  });
  it('also redacts encoded keys and encoded path segments accepted by routing', () => {
    expect(
      requestLogURL(file.replace('11111111', '%311111111') + '?%64ownload=secret'),
    ).not.toContain('secret');
  });
  it('leaves unrelated request paths and file requests without a capability unchanged', () => {
    expect(requestLogURL('/v1/chats?download=ordinary-value')).toBe(
      '/v1/chats?download=ordinary-value',
    );
    expect(requestLogURL(file + '?variant=original')).toBe(file + '?variant=original');
  });
  it('logs a redacted URL without changing the URL used by the handler', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const app = Fastify({ logger: { stream, serializers: { req: apiRequestLogSerializer } } });
    app.get('/v1/messages/:messageId/file', async (request) => ({ actualURL: request.url }));
    const url = file + '?download=top-secret-ticket&mode=original';
    const response = await app.inject({ url });
    expect(response.json().actualURL).toBe(url);
    await app.close();
    expect(lines.join('')).not.toContain('top-secret-ticket');
    expect(lines.join('')).toContain('[REDACTED]');
    expect(lines.join('')).toContain('mode=original');
  });
});
