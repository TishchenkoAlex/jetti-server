import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

export interface McpIdentity {
  tenantId: string;
  objectId: string;
}

interface AuthorizeRequest {
  kind: 'authorize';
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scope: string;
  issuer: string;
}

interface ApprovalRequest {
  kind: 'approval';
  actionId: string;
  reviewBase: string;
}

export type McpBrowserRequest = AuthorizeRequest | ApprovalRequest;

export interface McpAuthorizationCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  identity: McpIdentity;
}

export interface McpApprovalTicket {
  actionId: string;
  identity: McpIdentity;
}

type Expiring<T> = T & { expires: number };

export const base64Url = (bytes: Buffer) => bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => base64Url(randomBytes(32));
const requestTtl = 10 * 60_000;
const grantTtl = 5 * 60_000;

/**
 * Browser steps that wait for a Jetti sign-in: an MCP client authorization or a write approval.
 * Kept in memory; after a restart the user starts the step again.
 */
export function createMcpBrowserFlows(now = Date.now) {
  const requests = new Map<string, Expiring<McpBrowserRequest>>();
  const codes = new Map<string, Expiring<McpAuthorizationCode>>();
  const tickets = new Map<string, Expiring<McpApprovalTicket>>();

  function put<T>(map: Map<string, Expiring<T>>, value: T, ttl: number) {
    const time = now();
    for (const [key, entry] of map) {
      if (entry.expires <= time) map.delete(key);
    }
    if (map.size >= 1000) throw new Error('Too many pending Jetti MCP requests.');
    const key = random();
    map.set(key, { ...value, expires: time + ttl });
    return key;
  }

  function take<T>(map: Map<string, Expiring<T>>, key: unknown): Expiring<T> | undefined {
    if (typeof key !== 'string') return;
    const entry = map.get(key);
    if (!entry) return;
    map.delete(key);
    return entry.expires > now() ? entry : undefined;
  }

  return {
    begin(request: McpBrowserRequest) {
      return put(requests, request, requestTtl);
    },
    describe(id: unknown): { kind: 'authorize'; clientName: string } | { kind: 'approval' } | undefined {
      const entry = typeof id === 'string' ? requests.get(id) : undefined;
      if (!entry || entry.expires <= now()) return;
      return entry.kind === 'authorize' ? { kind: 'authorize', clientName: entry.clientName } : { kind: 'approval' };
    },
    /** Called once Jetti has verified the Entra identity; returns where the browser goes next. */
    complete(id: unknown, identity: McpIdentity): string | undefined {
      const request = take(requests, id);
      if (!request) return;
      if (request.kind === 'approval') {
        return request.reviewBase + put(tickets, { actionId: request.actionId, identity }, grantTtl);
      }
      const code = put(codes, {
        clientId: request.clientId, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge,
        scope: request.scope, identity
      }, grantTtl);
      const target = new URL(request.redirectUri);
      target.searchParams.set('code', code);
      if (request.state !== undefined) target.searchParams.set('state', request.state);
      target.searchParams.set('iss', request.issuer);
      return target.href;
    },
    takeCode(code: unknown) {
      return take(codes, code);
    },
    takeTicket(ticket: unknown) {
      return take(tickets, ticket);
    }
  };
}

export type McpBrowserFlows = ReturnType<typeof createMcpBrowserFlows>;

/** Shared by the MCP router and the Jetti sign-in route. */
export const mcpBrowserFlows = createMcpBrowserFlows();

/** Stateless dynamic client registration: the client ID carries its own signed metadata. */
export function createClientRegistry(secret: string) {
  const sign = (payload: string) => base64Url(createHmac('sha256', secret).update('jetti-mcp-client:' + payload).digest());
  return {
    issue(name: string, redirectUris: string[]) {
      const payload = base64Url(Buffer.from(JSON.stringify({ n: name, r: redirectUris })));
      return payload + '.' + sign(payload);
    },
    read(clientId: unknown): { name: string; redirectUris: string[] } | undefined {
      if (typeof clientId !== 'string' || clientId.length > 8192) return;
      const [payload, mac, extra] = clientId.split('.');
      if (!payload || !mac || extra !== undefined) return;
      const expected = Buffer.from(sign(payload));
      const actual = Buffer.from(mac);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;
      try {
        const { n, r } = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
        return { name: n, redirectUris: r };
      } catch {
        return;
      }
    }
  };
}

const trustedHosts = new Set(['claude.ai', 'claude.com', 'chatgpt.com', 'chat.openai.com']);
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** MCP clients may only receive codes at known chat callbacks or on the user's own machine. */
export function trustedRedirect(value: unknown) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  return (url.protocol === 'https:' && trustedHosts.has(url.hostname)) ||
    (url.protocol === 'http:' && loopbackHosts.has(url.hostname));
}
