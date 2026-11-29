import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';

export type ApplePushEnvironment = 'sandbox' | 'production';
export const APPLE_VOIP_TOPIC = 'com.trlka.ios.voip';
export interface IncomingAppleCall {
  type: 'incoming-call';
  invitationId: string;
  callUUID: string;
  recipientId: string;
  roomId: string;
  inviter: { id: string; displayName: string; avatarUrl: string | null };
  expiresAt: string;
}
export interface ApplePushResult {
  kind: 'sent' | 'rejected' | 'skipped' | 'failed';
  status?: number;
  invalidToken?: boolean;
  invalidatedAt?: number;
}
interface ProviderConfig {
  teamId: string;
  keyId: string;
  privateKey: string;
  topic: typeof APPLE_VOIP_TOPIC;
}

// The injected connector is for an isolated HTTP/2 test server. Production
// authorities are fixed; tokens/credentials can never choose a destination.
export class AppleVoipProvider {
  private readonly key: KeyObject;
  private token?: { value: string; issuedAt: number };
  private readonly sessions = new Map<ApplePushEnvironment, ClientHttp2Session>();

  constructor(
    private readonly config: ProviderConfig,
    private readonly connector: (authority: string) => ClientHttp2Session = connect,
    private readonly now = Date.now,
  ) {
    try {
      if (
        !/^[A-Z0-9]{10}$/.test(config.teamId) ||
        !/^[A-Z0-9]{10}$/.test(config.keyId) ||
        config.topic !== APPLE_VOIP_TOPIC
      )
        throw new Error('Invalid configuration');
      this.key = createPrivateKey(config.privateKey);
      if (
        this.key.asymmetricKeyType !== 'ec' ||
        this.key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      )
        throw new Error('Invalid key');
    } catch {
      throw new Error('Apple VoIP provider configuration is invalid');
    }
  }

  private authorization() {
    const issuedAt = Math.floor(this.now() / 1000);
    if (
      !this.token ||
      issuedAt < this.token.issuedAt ||
      issuedAt - this.token.issuedAt >= 50 * 60
    ) {
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const message = `${encode({ alg: 'ES256', kid: this.config.keyId })}.${encode({ iss: this.config.teamId, iat: issuedAt })}`;
      const signature = sign('sha256', Buffer.from(message), {
        key: this.key,
        dsaEncoding: 'ieee-p1363',
      });
      this.token = { value: `${message}.${signature.toString('base64url')}`, issuedAt };
    }
    return `bearer ${this.token.value}`;
  }

  private async session(environment: ApplePushEnvironment) {
    let session = this.sessions.get(environment);
    if (!session || session.closed || session.destroyed) {
      session = this.connector(
        environment === 'sandbox'
          ? 'https://api.sandbox.push.apple.com:443'
          : 'https://api.push.apple.com:443',
      );
      this.sessions.set(environment, session);
      const current = session;
      const forget = () => {
        if (this.sessions.get(environment) === current) this.sessions.delete(environment);
      };
      current.on('error', forget);
      current.on('close', forget);
      current.on('goaway', () => {
        forget();
        current.close();
      });
    }
    if (session.connecting) {
      const current = session;
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => {
          clearTimeout(timer);
          current.off('connect', connected);
          current.off('error', failed);
          if (error) reject(error);
          else resolve();
        };
        const connected = () => done();
        const failed = () => done(new Error('APNs connection failed'));
        const timer = setTimeout(() => {
          current.destroy();
          failed();
        }, 3_000);
        current.once('connect', connected);
        current.once('error', failed);
      });
    }
    return session;
  }

  async send(
    token: string,
    environment: ApplePushEnvironment,
    call: IncomingAppleCall,
    stillAuthorized: () => Promise<boolean>,
  ): Promise<ApplePushResult> {
    const expiresAt = Date.parse(call.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return { kind: 'skipped' };
    if (!/^[0-9a-f]{32,512}$/.test(token) || token.length % 2) return { kind: 'skipped' };
    const payload = JSON.stringify({ aps: { 'content-available': 1 }, ...call });
    if (Buffer.byteLength(payload) > 5 * 1024) return { kind: 'skipped' };
    try {
      const session = await this.session(environment);
      if (!(await stillAuthorized()) || expiresAt <= this.now()) return { kind: 'skipped' };
      return await new Promise<ApplePushResult>((resolve) => {
        let status = 0;
        let response = '';
        let settled = false;
        const request = session.request({
          ':method': 'POST',
          ':path': `/3/device/${token}`,
          authorization: this.authorization(),
          'apns-topic': this.config.topic,
          'apns-push-type': 'voip',
          'apns-priority': '10',
          'apns-expiration': '0',
          'apns-id': call.callUUID,
          'content-type': 'application/json',
        });
        const finish = (result: ApplePushResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          finish({ kind: 'failed' });
          request.close();
        }, 5_000);
        request.setEncoding('utf8');
        request.on('response', (headers) => {
          status = Number(headers[':status']);
        });
        request.on('data', (chunk: string) => {
          response += chunk;
          if (Buffer.byteLength(response) > 4096) {
            finish({ kind: 'failed' });
            request.close();
          }
        });
        request.on('error', () => finish({ kind: 'failed' }));
        request.on('close', () => finish({ kind: 'failed' }));
        request.on('end', () => {
          if (status === 200) return finish({ kind: 'sent', status });
          let detail: { reason?: string; timestamp?: number } = {};
          try {
            const parsed: unknown = JSON.parse(response);
            if (typeof parsed === 'object' && parsed !== null) detail = parsed;
          } catch {
            /* Do not log APNs bodies. */
          }
          if (
            status === 403 &&
            ['ExpiredProviderToken', 'InvalidProviderToken'].includes(detail.reason ?? '')
          )
            this.token = undefined; // Refresh on the next real call, never retry this call.
          const invalidToken =
            (status === 410 && detail.reason === 'Unregistered') ||
            (status === 400 &&
              ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(detail.reason ?? ''));
          finish({
            kind: 'rejected',
            status,
            invalidToken,
            invalidatedAt:
              status === 410 && Number.isSafeInteger(detail.timestamp)
                ? detail.timestamp
                : undefined,
          });
        });
        request.end(payload);
      });
    } catch {
      return { kind: 'failed' };
    }
  }

  close() {
    for (const session of this.sessions.values()) session.destroy();
    this.sessions.clear();
  }
}
