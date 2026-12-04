import * as express from 'express';
import { CookieOptions, Request, RequestHandler, Response } from 'express';
import { createHash, randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { McpToolError, serveOperationRequest, ToolFields } from './tools';
import { base64Url, createClientRegistry, mcpBrowserFlows, McpBrowserFlows, McpIdentity, trustedRedirect } from './authorization';
import { readMcpLoginConfig } from '../routes/utils/mcp-login';

export type McpOperationHandler = (tenantId: string, objectId: string, method: string, args: ToolFields) => Promise<ToolFields>;

interface Grant {
  typ: 'access' | 'refresh';
  tid: string;
  oid: string;
  scope: string;
  client_id: string;
}

interface ApprovalSession {
  identity: McpIdentity;
  actionId: string;
  csrf: string;
  expires: number;
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const scopes = { read: 'documents.read', write: 'documents.write' };
const allScopes = [scopes.read, scopes.write];
const accessTtl = 3600;
const refreshTtl = 30 * 24 * 3600;

function readPublicUrl(value: string) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username || url.password || url.pathname !== '/mcp' || url.search || url.hash) {
    throw new Error('JETTI_MCP_URL must be the canonical HTTPS or loopback /mcp URL.');
  }
  return url;
}

function readCookie(req: Request, name: string) {
  return (req.get('cookie') || '').split(/;\s*/)
    .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function escapeHtml(text: string) {
  const replacements: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, char => replacements[char]);
}

const nonce = () => base64Url(randomBytes(32));
const text = (value: unknown) => typeof value === 'string' ? value : undefined;

function handleAsync(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => { void handler(req, res).catch(next); };
}

/**
 * Jetti is the OAuth authorization server for its MCP resource. Microsoft Entra only proves who the user is,
 * through the existing Jetti sign-in, so no Entra registration beyond the Jetti SPA is needed.
 */
export function createMcpRouter(env: NodeJS.ProcessEnv, callOperation: McpOperationHandler, flows: McpBrowserFlows = mcpBrowserFlows) {
  if (!env.JETTI_MCP_URL) return;
  const publicUrl = readPublicUrl(env.JETTI_MCP_URL);
  const login = readMcpLoginConfig(env);
  if (!login) throw new Error('Jetti MCP requires JETTI_MCP_ENTRA_TENANT, JETTI_MCP_LINK_CLIENT_ID and JETTI_MCP_LINK_REDIRECT_URI.');
  const secret = env.JETTI_MCP_SIGNING_KEY;
  if (!secret || secret.length < 32) throw new Error('JETTI_MCP_SIGNING_KEY must contain at least 32 characters.');

  const issuer = publicUrl.origin;
  const tokenEndpoint = issuer + '/oauth/token';
  const signInPage = new URL('/mcp-authorize', login.redirectUri);
  const resourceMetadata = new URL('/.well-known/oauth-protected-resource/mcp', publicUrl);
  const clients = createClientRegistry(secret);

  const audience = (typ: Grant['typ']) => typ === 'access' ? publicUrl.href : tokenEndpoint;
  function sign(grant: Omit<Grant, 'typ'>, typ: Grant['typ']) {
    return jwt.sign({ ...grant, typ }, secret!, {
      algorithm: 'HS256', issuer, audience: audience(typ), subject: grant.oid, expiresIn: typ === 'access' ? accessTtl : refreshTtl
    });
  }
  function verify(token: string, typ: Grant['typ']): Grant {
    const claims = jwt.verify(token, secret!, { algorithms: ['HS256'], issuer, audience: audience(typ) }) as Grant;
    if (claims.typ !== typ || !uuid.test(claims.tid) || !uuid.test(claims.oid) ||
      typeof claims.scope !== 'string' || typeof claims.client_id !== 'string') {
      throw new Error('Invalid Jetti MCP token.');
    }
    return claims;
  }
  function issue(grant: Omit<Grant, 'typ'>) {
    const { tid, oid, scope, client_id } = grant;
    return {
      access_token: sign({ tid, oid, scope, client_id }, 'access'), token_type: 'Bearer', expires_in: accessTtl,
      refresh_token: sign({ tid, oid, scope, client_id }, 'refresh'), scope
    };
  }
  function signIn(res: Response, request: string) {
    const target = new URL(signInPage);
    target.searchParams.set('request', request);
    return res.set('Cache-Control', 'no-store').redirect(target.href);
  }

  const router = express.Router();
  router.get(resourceMetadata.pathname, (_req, res) => res.json({
    resource: publicUrl.href, authorization_servers: [issuer], scopes_supported: allScopes, bearer_methods_supported: ['header']
  }));

  router.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({
    issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: tokenEndpoint,
    registration_endpoint: issuer + '/oauth/register', scopes_supported: allScopes, response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none']
  }));

  router.post('/oauth/register', express.json({ limit: '16kb' }), (req, res) => {
    const body = req.body || {};
    const redirectUris: unknown = body.redirect_uris;
    if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 5 || !redirectUris.every(trustedRedirect)) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Use a Claude, ChatGPT or loopback callback address.' });
    }
    const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'MCP client';
    return res.status(201).set('Cache-Control', 'no-store').json({
      client_id: clients.issue(name, redirectUris), client_name: name, redirect_uris: redirectUris,
      client_id_issued_at: Math.floor(Date.now() / 1000), grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none'
    });
  });

  router.get('/oauth/authorize', (req, res) => {
    const query = req.query as Record<string, unknown>;
    const clientId = text(query.client_id);
    const client = clients.read(clientId);
    const redirectUri = text(query.redirect_uri);
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
      return res.status(400).send('Unknown MCP client or callback address.');
    }
    if (query.resource !== undefined && query.resource !== publicUrl.href) return res.status(400).send('Unknown MCP resource.');
    const state = text(query.state);
    const fail = (error: string) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      if (state !== undefined) target.searchParams.set('state', state);
      target.searchParams.set('iss', issuer);
      return res.redirect(target.href);
    };
    const codeChallenge = text(query.code_challenge);
    if (query.response_type !== 'code') return fail('unsupported_response_type');
    if (query.code_challenge_method !== 'S256' || !codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
      return fail('invalid_request');
    }
    const requested = (text(query.scope) || '').split(' ').filter(scope => allScopes.includes(scope));
    const scope = (requested.length ? allScopes.filter(item => requested.includes(item)) : allScopes).join(' ');
    try {
      return signIn(res, flows.begin({
        kind: 'authorize', clientId: clientId!, clientName: client.name, redirectUri, state, codeChallenge, scope, issuer
      }));
    } catch {
      return res.status(503).send('Too many pending Jetti sign-ins. Try again shortly.');
    }
  });

  router.post('/oauth/token', express.urlencoded({ extended: false, limit: '16kb' }), express.json({ limit: '16kb' }), (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    const body = req.body || {};
    const invalid = (error = 'invalid_grant') => res.status(400).json({ error });
    if (!clients.read(body.client_id)) return res.status(401).json({ error: 'invalid_client' });
    if (body.resource !== undefined && body.resource !== publicUrl.href) return invalid('invalid_target');
    if (body.grant_type === 'authorization_code') {
      const code = flows.takeCode(body.code);
      const verifier = text(body.code_verifier);
      if (!code || !verifier || code.clientId !== body.client_id || code.redirectUri !== body.redirect_uri ||
        base64Url(createHash('sha256').update(verifier).digest()) !== code.codeChallenge) {
        return invalid();
      }
      return res.json(issue({ tid: code.identity.tenantId, oid: code.identity.objectId, scope: code.scope, client_id: body.client_id }));
    }
    if (body.grant_type === 'refresh_token') {
      let grant: Grant;
      try {
        grant = verify(String(body.refresh_token || ''), 'refresh');
      } catch {
        return invalid();
      }
      if (grant.client_id !== body.client_id) return invalid();
      return res.json(issue(grant));
    }
    return invalid('unsupported_grant_type');
  });

  router.all(publicUrl.pathname, express.json({ limit: '256kb' }), handleAsync(async (req, res) => {
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    let grant: Grant;
    try {
      if (!token) throw new Error('Missing bearer token.');
      grant = verify(token, 'access');
    } catch {
      const error = token ? 'error="invalid_token", ' : '';
      return res.set('WWW-Authenticate', `Bearer ${error}resource_metadata="${resourceMetadata.href}"`).status(401).end();
    }
    const granted = grant.scope.split(' ');

    await serveOperationRequest(req, res, async (name, args, write) => {
      if (!granted.includes(write ? scopes.write : scopes.read)) {
        throw new McpToolError('Reconnect Jetti with permission for this action.');
      }
      const result = await callOperation(grant.tid, grant.oid, name, args);
      if (name === 'prepare_document_action' && result.confirmation === 'jetti') {
        return { ...result, approvalUrl: new URL('/approval/start/' + result.actionId, publicUrl).href };
      }
      return result;
    }, scopes);
  }));

  const browser = new Map<string, ApprovalSession>();
  const browserTtl = 600_000;
  const cookieOptions: CookieOptions = {
    httpOnly: true, secure: publicUrl.protocol === 'https:', sameSite: 'lax', path: '/approval', maxAge: browserTtl
  };
  const clearOptions = { ...cookieOptions };
  delete clearOptions.maxAge;
  const unavailable = 'Действие недоступно или срок подтверждения истёк.';

  router.use('/approval', express.urlencoded({ extended: false, limit: '8kb' }), (_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    });
    next();
  });

  router.get('/approval/start/:id', (req, res) => {
    if (!uuid.test(req.params.id)) return res.sendStatus(404);
    try {
      return signIn(res, flows.begin({ kind: 'approval', actionId: req.params.id.toLowerCase(), reviewBase: issuer + '/approval/review/' }));
    } catch {
      return res.sendStatus(503);
    }
  });

  router.get('/approval/review/:ticket', handleAsync(async (req, res) => {
    const ticket = flows.takeTicket(req.params.ticket);
    if (!ticket) return res.status(403).send(unavailable);
    for (const [id, entry] of browser) {
      if (entry.expires <= Date.now()) browser.delete(id);
    }
    if (browser.size >= 1000) return res.sendStatus(503);
    try {
      const { identity, actionId } = ticket;
      const preview = await callOperation(identity.tenantId, identity.objectId, 'review_action', { actionId });
      const sessionId = nonce();
      const csrf = nonce();
      browser.set(sessionId, { identity, actionId, csrf, expires: Date.now() + browserTtl });
      return res.cookie('jetti_approval_session', sessionId, cookieOptions).type('html').send(`<!doctype html>
<html lang="ru"><meta charset="utf-8"><title>Подтверждение Jetti</title>
<h1>Проверьте действие с документом Jetti</h1>
<pre>${escapeHtml(JSON.stringify(preview, null, 2))}</pre>
<form action="/approval/confirm" method="post"><input type="hidden" name="csrf" value="${csrf}"><button>Подтвердить действие</button></form></html>`);
    } catch {
      return res.status(403).send(unavailable);
    }
  }));

  router.post('/approval/confirm', handleAsync(async (req, res) => {
    const sessionId = readCookie(req, 'jetti_approval_session');
    const entry = sessionId ? browser.get(sessionId) : undefined;
    if (!sessionId || !entry || entry.expires <= Date.now() || entry.csrf !== req.body?.csrf ||
      req.get('origin') !== publicUrl.origin) return res.sendStatus(403);
    browser.delete(sessionId);
    res.clearCookie('jetti_approval_session', clearOptions);
    try {
      await callOperation(entry.identity.tenantId, entry.identity.objectId, 'approve_action', { actionId: entry.actionId });
      return res.send('Действие подтверждено. Вернитесь в чат и попросите применить его.');
    } catch {
      return res.status(403).send(unavailable);
    }
  }));

  const handleError: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error?.status === 400 || error?.status === 413 ? error.status : 500;
    res.status(status).json({ error: 'Jetti MCP could not complete the request.' });
  };
  router.use(handleError);
  return router;
}
