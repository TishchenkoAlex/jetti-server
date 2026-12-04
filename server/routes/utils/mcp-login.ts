import axios from 'axios';
import { createPublicKey, randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';

const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const scope = 'openid profile https://graph.microsoft.com/User.Read';

export interface McpLoginConfig {
  tenant: string;
  clientId: string;
  authority: string;
  redirectUri: string;
}

export interface EntraIdentity {
  tenantId: string;
  objectId: string;
}

interface EntraKey {
  kid: string;
  kty: string;
  n: string;
  e: string;
  use?: string;
  alg?: string;
  issuer?: string;
}

export function readMcpLoginConfig(env: NodeJS.ProcessEnv): McpLoginConfig | undefined {
  const values = [env.JETTI_MCP_LINK_CLIENT_ID, env.JETTI_MCP_LINK_REDIRECT_URI];
  if (values.every(value => !value)) return;
  const [clientId, redirectUri] = values;
  const tenant = env.JETTI_MCP_ENTRA_TENANT?.toLowerCase();
  if (!tenant || !guid.test(tenant) || !clientId || !guid.test(clientId) || !redirectUri) {
    throw new Error('Invalid Entra configuration for Jetti MCP login binding.');
  }
  const callback = new URL(redirectUri);
  if ((callback.protocol !== 'https:' && !(callback.protocol === 'http:' && callback.hostname === 'localhost')) ||
      callback.username || callback.password || callback.search || callback.hash || callback.pathname !== '/auth-callback-v2') {
    throw new Error('Use the registered Jetti SPA auth-callback-v2 redirect URI.');
  }
  return { tenant, clientId: clientId.toLowerCase(), authority: 'https://login.microsoftonline.com/' + tenant, redirectUri: callback.href };
}

export function createMcpLoginChallenges(config: McpLoginConfig, now = Date.now) {
  const validFor = 5 * 60_000;
  const pending = new Map<string, { nonce: string; expiresAt: number; request?: string }>();
  const random = () => randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  return {
    create(codeChallenge: unknown, request?: string) {
      if (typeof codeChallenge !== 'string' || !challengePattern.test(codeChallenge)) return;
      const time = now();
      for (const [state, request] of pending) {
        if (request.expiresAt <= time) pending.delete(state);
      }
      if (pending.size >= 1000) throw new Error('Too many pending Jetti sign-ins.');
      const state = 'jetti-mcp-' + random();
      const nonce = random();
      pending.set(state, { nonce, expiresAt: time + validFor, request });
      const authorizeUrl = new URL(config.authority + '/oauth2/v2.0/authorize');
      authorizeUrl.search = new URLSearchParams({
        client_id: config.clientId, response_type: 'code', response_mode: 'fragment', redirect_uri: config.redirectUri,
        scope, state, nonce, code_challenge_method: 'S256', code_challenge: codeChallenge
      }).toString();
      return {
        state, authorizeUrl: authorizeUrl.href, tokenEndpoint: config.authority + '/oauth2/v2.0/token',
        clientId: config.clientId, redirectUri: config.redirectUri, scope
      };
    },
    consume(state: unknown): { nonce: string; request?: string } | undefined {
      if (typeof state !== 'string') return;
      const request = pending.get(state);
      if (!request) return;
      pending.delete(state);
      if (request.expiresAt > now()) return { nonce: request.nonce, request: request.request };
    }
  };
}

async function downloadKeys(authority: string): Promise<EntraKey[]> {
  const response = await axios.get<{ keys: EntraKey[] }>(authority + '/discovery/v2.0/keys', {
    timeout: 5000, maxContentLength: 256 * 1024, maxRedirects: 0
  });
  return response.data.keys;
}

export function createMcpLoginVerifier(config: McpLoginConfig, getKeys = downloadKeys) {
  const issuer = config.authority + '/v2.0';
  let keys: EntraKey[] = [];
  let fetchedAt = 0;
  let refresh: Promise<void> | undefined;
  async function findKey(kid: string) {
    if (Date.now() - fetchedAt >= 3_600_000 ||
        (Date.now() - fetchedAt >= 60_000 && !keys.some(key => key.kid === kid))) {
      if (!refresh) {
        refresh = getKeys(config.authority).then(result => {
          keys = result;
          fetchedAt = Date.now();
        }).finally(() => { refresh = undefined; });
      }
      await refresh;
    }
    return keys.find(key => key.kid === kid && key.kty === 'RSA' &&
      (!key.use || key.use === 'sig') && (!key.alg || key.alg === 'RS256') &&
      (!key.issuer || key.issuer.replace('{tenantid}', config.tenant) === issuer));
  }

  return async (token: string, graphObjectId: string, nonce: string): Promise<EntraIdentity> => {
    const decoded = jwt.decode(token, { complete: true }) as { header?: { kid?: string; alg?: string } } | null;
    const kid = decoded?.header?.kid;
    if (decoded?.header?.alg !== 'RS256' || typeof kid !== 'string' || kid.length > 200) {
      throw new Error('Invalid Entra token header.');
    }
    const key = await findKey(kid);
    if (!key) throw new Error('Unknown Entra signing key.');
    const publicKey = createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' } as any)
      .export({ type: 'spki', format: 'pem' });
    const claims = jwt.verify(token, publicKey, {
      issuer, audience: config.clientId, algorithms: ['RS256']
    }) as { tid?: string; oid?: string; sub?: string; exp?: number; iat?: number; ver?: string; nonce?: string };
    const now = Math.floor(Date.now() / 1000);
    if (claims.ver !== '2.0' || claims.tid !== config.tenant || typeof claims.exp !== 'number' ||
        typeof claims.iat !== 'number' || claims.iat > now + 60 || now - claims.iat > 360 ||
        !claims.sub || !nonce || claims.nonce !== nonce ||
        typeof claims.oid !== 'string' || !guid.test(claims.oid) || typeof graphObjectId !== 'string' ||
        claims.oid.toLowerCase() !== graphObjectId.toLowerCase()) {
      throw new Error('Entra ID token does not match the Jetti sign-in.');
    }
    return { tenantId: config.tenant, objectId: claims.oid.toLowerCase() };
  };
}

export interface McpBindingTransaction {
  oneOrNone<T>(sql: string, params: string[]): Promise<T | null>;
  none(sql: string, params: string[]): Promise<void>;
}

export async function bindMcpLoginIdentity(tx: McpBindingTransaction, identity: EntraIdentity, userId: string): Promise<boolean> {
  const params = [identity.tenantId, identity.objectId];
  const existing = await tx.oneOrNone<{ userId: string }>(`
    SELECT userId FROM dbo.McpOperationIdentity WITH (UPDLOCK, HOLDLOCK)
    WHERE tenantId = @p1 AND objectId = @p2`, params);
  if (existing) return existing.userId.toLowerCase() === userId.toLowerCase();
  await tx.none(`
    INSERT INTO dbo.McpOperationIdentity (tenantId, objectId, userId)
    VALUES (@p1, @p2, @p3)`, [...params, userId]);
  return true;
}
