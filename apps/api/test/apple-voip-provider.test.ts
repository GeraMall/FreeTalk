import { generateKeyPairSync, verify } from 'node:crypto';
import {
  connect,
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
} from 'node:http2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppleVoipProvider,
  APPLE_VOIP_TOPIC,
  type IncomingAppleCall,
} from '../src/apple-voip-provider.js';

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const config = {
  teamId: 'TEAM123456',
  keyId: 'KEY1234567',
  privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  topic: APPLE_VOIP_TOPIC,
} as const;
let now = Date.now();
const call = (): IncomingAppleCall => ({
  type: 'incoming-call',
  invitationId: '11111111-1111-4111-8111-111111111111',
  callUUID: '11111111-1111-4111-8111-111111111111',
  recipientId: '22222222-2222-4222-8222-222222222222',
  roomId: 'ABCDEFGHJKLM',
  inviter: { id: '33333333-3333-4333-8333-333333333333', displayName: 'Алексей', avatarUrl: null },
  expiresAt: new Date(now + 30_000).toISOString(),
});
const providers: AppleVoipProvider[] = [];
const servers: Http2Server[] = [];
const sessions = new Set<ServerHttp2Session>();
afterEach(async () => {
  providers.splice(0).forEach((provider) => provider.close());
  for (const session of sessions) session.destroy();
  sessions.clear();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function lab(status = 200, body = '', respond = true) {
  const requests: Array<{ headers: IncomingHttpHeaders; payload: Record<string, unknown> }> = [];
  const authorities: string[] = [];
  const server = createServer();
  servers.push(server);
  server.on('session', (session) => {
    sessions.add(session);
    session.on('error', () => undefined);
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => undefined);
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
    });
    stream.on('end', () => {
      requests.push({ headers, payload: JSON.parse(data) });
      if (respond) {
        stream.respond({ ':status': status });
        stream.end(body);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No lab port');
  const provider = new AppleVoipProvider(
    config,
    (authority) => {
      authorities.push(authority);
      return connect(`http://127.0.0.1:${address.port}`);
    },
    () => now,
  );
  providers.push(provider);
  return { provider, requests, authorities };
}

describe('Apple VoIP HTTP/2 provider', () => {
  it('sends a minimal initial call with correct APNs headers and a verifiable ES256 JWT', async () => {
    const { provider, requests, authorities } = await lab();
    const event = call();
    expect(await provider.send('aa'.repeat(32), 'sandbox', event, async () => true)).toEqual({
      kind: 'sent',
      status: 200,
    });
    expect(authorities).toEqual(['https://api.sandbox.push.apple.com:443']);
    const { headers, payload } = requests[0]!;
    expect(headers).toMatchObject({
      ':method': 'POST',
      ':path': `/3/device/${'aa'.repeat(32)}`,
      'apns-topic': 'com.trlka.ios.voip',
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': '0',
      'apns-id': event.invitationId,
    });
    expect(payload).toEqual({ aps: { 'content-available': 1 }, ...event });
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(5120);
    const [header, claims, signature] = String(headers.authorization)
      .slice('bearer '.length)
      .split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: config.keyId,
    });
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({
      iss: config.teamId,
      iat: Math.floor(now / 1000),
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        { key: keys.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
  });
  it('uses production authority and caches JWT until its bounded refresh time', async () => {
    const { provider, requests, authorities } = await lab();
    await provider.send('ab'.repeat(40), 'production', call(), async () => true);
    now += 1000;
    await provider.send('ab'.repeat(40), 'production', call(), async () => true);
    expect(requests[1]!.headers.authorization).toBe(requests[0]!.headers.authorization);
    now += 50 * 60_000;
    await provider.send('ab'.repeat(40), 'production', call(), async () => true);
    expect(requests[2]!.headers.authorization).not.toBe(requests[1]!.headers.authorization);
    expect(authorities).toEqual(['https://api.push.apple.com:443']);
  });
  it('never sends an expired call or a call whose session was revoked while connecting', async () => {
    const { provider, requests } = await lab();
    const auth = vi.fn(async () => false);
    expect(
      await provider.send(
        'aa'.repeat(32),
        'sandbox',
        { ...call(), expiresAt: new Date(now - 1).toISOString() },
        auth,
      ),
    ).toEqual({ kind: 'skipped' });
    expect(auth).not.toHaveBeenCalled();
    expect(await provider.send('aa'.repeat(32), 'sandbox', call(), auth)).toEqual({
      kind: 'skipped',
    });
    expect(auth).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });
  it('checks expiry again after asynchronous authorization', async () => {
    const { provider, requests } = await lab();
    expect(
      await provider.send('aa'.repeat(32), 'sandbox', call(), async () => {
        now += 31_000;
        return true;
      }),
    ).toEqual({ kind: 'skipped' });
    expect(requests).toEqual([]);
  });
  it.each([
    [400, '{"reason":"BadDeviceToken"}', true, undefined],
    [400, '{"reason":"DeviceTokenNotForTopic"}', true, undefined],
    [410, '{"reason":"Unregistered","timestamp":1234567890000}', true, 1234567890000],
    [503, '{"reason":"ServiceUnavailable"}', false, undefined],
    [400, 'null', false, undefined],
    [400, 'malformed', false, undefined],
  ])(
    'bounds and interprets APNs response %s %s',
    async (status, body, invalidToken, invalidatedAt) => {
      const { provider, requests } = await lab(status, body);
      expect(await provider.send('aa'.repeat(32), 'sandbox', call(), async () => true)).toEqual({
        kind: 'rejected',
        status,
        invalidToken,
        invalidatedAt,
      });
      expect(requests).toHaveLength(1);
    },
  );
  it('refreshes rejected provider credentials on the next call without retrying this call', async () => {
    const { provider, requests } = await lab(403, '{"reason":"ExpiredProviderToken"}');
    await provider.send('aa'.repeat(32), 'sandbox', call(), async () => true);
    expect(requests).toHaveLength(1);
    now += 1000;
    await provider.send('aa'.repeat(32), 'sandbox', call(), async () => true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers.authorization).not.toBe(requests[0]!.headers.authorization);
  });
  it('ends an unresponsive APNs stream without queuing a retry', async () => {
    const { provider, requests } = await lab(200, '', false);
    expect(await provider.send('aa'.repeat(32), 'sandbox', call(), async () => true)).toEqual({
      kind: 'failed',
    });
    expect(requests).toHaveLength(1);
  }, 10_000);
  it('rejects another topic, invalid tokens and oversized call payloads', async () => {
    expect(() => new AppleVoipProvider({ ...config, topic: 'other.voip' as never })).toThrow(
      'configuration is invalid',
    );
    const { provider, requests } = await lab();
    expect(await provider.send('bad-token', 'sandbox', call(), async () => true)).toEqual({
      kind: 'skipped',
    });
    expect(
      await provider.send(
        'aa'.repeat(32),
        'sandbox',
        { ...call(), inviter: { ...call().inviter, displayName: 'x'.repeat(6000) } },
        async () => true,
      ),
    ).toEqual({ kind: 'skipped' });
    expect(requests).toEqual([]);
  });
});
