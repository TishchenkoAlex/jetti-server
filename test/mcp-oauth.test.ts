import { strict as assert } from 'assert';
import { once } from 'events';
import { createHash } from 'crypto';
import * as express from 'express';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { createMcpRouter, McpOperationHandler } from '../server/mcp/router';
import { createMcpBrowserFlows, McpBrowserFlows } from '../server/mcp/authorization';

interface TestContext {
  after(cleanup: () => void | Promise<void>): void;
}

const test: (name: string, run: (t: TestContext) => Promise<void>) => void = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const tenant = '11111111-1111-4111-8111-111111111111';
const objectId = '44444444-4444-4444-8444-444444444444';
const actionId = '22222222-2222-4222-8222-222222222222';
const identity = { tenantId: tenant, objectId };
const publicUrl = 'http://localhost:3000/mcp';
const issuer = 'http://localhost:3000';
const claudeCallback = 'https://claude.ai/api/mcp/auth_callback';
const env = {
  JETTI_MCP_URL: publicUrl,
  JETTI_MCP_SIGNING_KEY: 'pilot-signing-key-'.repeat(3),
  JETTI_MCP_ENTRA_TENANT: tenant,
  JETTI_MCP_LINK_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
  JETTI_MCP_LINK_REDIRECT_URI: 'http://localhost:4200/auth-callback-v2'
};
const verifier = 'pilot-code-verifier-'.repeat(4);
const base64Url = (bytes: Buffer) => bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const challenge = base64Url(createHash('sha256').update(verifier).digest());

interface Started { url: string; flows: McpBrowserFlows; calls: unknown[] }

async function start(t: TestContext, respond: (name: string) => Record<string, unknown> = () => ({ operations: [] })): Promise<Started> {
  const calls: unknown[] = [];
  const call: McpOperationHandler = async (tenantId, oid, name, args) => {
    calls.push({ tenantId, oid, name, args });
    return respond(name);
  };
  const flows = createMcpBrowserFlows();
  const router = createMcpRouter(env, call, flows);
  assert.ok(router);
  const app = express();
  app.use(router);
  const server = app.listen(0, '127.0.0.1') as Server & { closeAllConnections(): void };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, flows, calls };
}

async function register(url: string, redirectUris = [claudeCallback]) {
  return fetch(url + '/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: redirectUris })
  });
}

async function authorize(started: Started, clientId: string, scope?: string) {
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: claudeCallback, state: 'chat-state',
    code_challenge: challenge, code_challenge_method: 'S256', resource: publicUrl, ...(scope ? { scope } : {})
  });
  const response = await fetch(started.url + '/oauth/authorize?' + query, { redirect: 'manual' });
  assert.equal(response.status, 302);
  const signIn = new URL(response.headers.get('location')!);
  assert.equal(signIn.origin + signIn.pathname, 'http://localhost:4200/mcp-authorize');
  const request = signIn.searchParams.get('request')!;
  assert.deepEqual(started.flows.describe(request), { kind: 'authorize', clientName: 'Claude' });
  const back = new URL(started.flows.complete(request, identity)!);
  assert.equal(back.origin + back.pathname, claudeCallback);
  assert.equal(back.searchParams.get('state'), 'chat-state');
  assert.equal(back.searchParams.get('iss'), issuer);
  assert.equal(started.flows.complete(request, identity), undefined);
  return back.searchParams.get('code')!;
}

function exchange(url: string, form: Record<string, string>) {
  return fetch(url + '/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form)
  });
}

async function tokensFor(started: Started, scope?: string) {
  const { client_id } = await (await register(started.url)).json();
  const code = await authorize(started, client_id, scope);
  const response = await exchange(started.url, {
    grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: claudeCallback
  });
  assert.equal(response.status, 200);
  return { client_id, ...(await response.json()) };
}

async function mcp(t: TestContext, url: string, token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } }
  }));
  return client;
}

test('publishes Jetti as the authorization server for the MCP resource', async t => {
  const { url } = await start(t);
  const resource = await (await fetch(url + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, publicUrl);
  assert.deepEqual(resource.authorization_servers, [issuer]);
  assert.deepEqual(resource.scopes_supported, ['documents.read', 'documents.write']);
  const server = await (await fetch(url + '/.well-known/oauth-authorization-server')).json();
  assert.equal(server.issuer, issuer);
  assert.equal(server.authorization_endpoint, issuer + '/oauth/authorize');
  assert.equal(server.token_endpoint, issuer + '/oauth/token');
  assert.equal(server.registration_endpoint, issuer + '/oauth/register');
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ['none']);
});

test('registers MCP clients only with trusted callback addresses', async t => {
  const { url } = await start(t);
  const trusted = await register(url);
  assert.equal(trusted.status, 201);
  const client = await trusted.json();
  assert.equal(typeof client.client_id, 'string');
  assert.deepEqual(client.redirect_uris, [claudeCallback]);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.equal((await register(url, ['http://localhost:33418/callback'])).status, 201);
  const untrusted = await register(url, ['https://attacker.test/callback']);
  assert.equal(untrusted.status, 400);
  assert.equal((await untrusted.json()).error, 'invalid_redirect_uri');
});

test('signs in through Jetti and issues tokens for the linked Entra user', async t => {
  const started = await start(t);
  const { client_id } = await (await register(started.url)).json();
  const wrong = await authorize(started, client_id);
  const denied = await exchange(started.url, {
    grant_type: 'authorization_code', client_id, code: wrong, code_verifier: 'x'.repeat(64), redirect_uri: claudeCallback
  });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, 'invalid_grant');

  const code = await authorize(started, client_id);
  const form = { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: claudeCallback };
  const issued = await exchange(started.url, form);
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get('cache-control'), 'no-store');
  const tokens = await issued.json();
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.scope, 'documents.read documents.write');
  assert.equal((await exchange(started.url, form)).status, 400);

  const client = await mcp(t, started.url, tokens.access_token);
  assert.deepEqual((await client.callTool({ name: 'list_operations', arguments: {} })).structuredContent, { operations: [] });
  assert.deepEqual(started.calls, [{ tenantId: tenant, oid: objectId, name: 'list_operations', args: {} }]);

  const refreshed = await exchange(started.url, { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  const renewed = await refreshed.json();
  const renewedClient = await mcp(t, started.url, renewed.access_token);
  await renewedClient.callTool({ name: 'list_operations', arguments: {} });
  assert.equal(started.calls.length, 2);
  const otherClient = await exchange(started.url, {
    grant_type: 'refresh_token', client_id: (await (await register(started.url, ['http://localhost:33418/callback'])).json()).client_id, refresh_token: tokens.refresh_token
  });
  assert.equal(otherClient.status, 400);
});

test('rejects unknown tokens and other resources', async t => {
  const started = await start(t);
  const denied = await fetch(started.url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer forged' } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'),
    'Bearer error="invalid_token", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
  const { client_id } = await (await register(started.url)).json();
  const query = new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: claudeCallback, code_challenge: challenge,
    code_challenge_method: 'S256', resource: 'https://other.test/mcp'
  });
  assert.equal((await fetch(started.url + '/oauth/authorize?' + query, { redirect: 'manual' })).status, 400);
  assert.equal((await fetch(started.url + '/oauth/authorize?' + new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: 'https://claude.ai/other', code_challenge: challenge, code_challenge_method: 'S256'
  }), { redirect: 'manual' })).status, 400);
});

test('a read-only grant cannot write', async t => {
  const started = await start(t);
  const tokens = await tokensFor(started, 'documents.read');
  assert.equal(tokens.scope, 'documents.read');
  const client = await mcp(t, started.url, tokens.access_token);
  const denied = await client.callTool({ name: 'apply_document_action', arguments: { actionId } });
  assert.equal(denied.isError, true);
  assert.equal(started.calls.length, 0);
});

test('adds a Jetti approval link only to actions that need it', async t => {
  let confirmation = 'chat';
  const started = await start(t, () => ({ actionId, preview: {}, confirmation }));
  const client = await mcp(t, started.url, (await tokensFor(started)).access_token);
  const args = { action: 'create', operationId: actionId };
  const chat = await client.callTool({ name: 'prepare_document_action', arguments: args });
  assert.equal(chat.structuredContent.approvalUrl, undefined);
  confirmation = 'jetti';
  const jetti = await client.callTool({ name: 'prepare_document_action', arguments: { ...args, action: 'post' } });
  assert.equal(jetti.structuredContent.approvalUrl, issuer + '/approval/start/' + actionId);
});

test('confirms an action in the browser after a Jetti sign-in', async t => {
  const started = await start(t, name => name === 'review_action' ? { preview: { action: 'post' }, approved: false } : { approved: true });
  const begin = await fetch(started.url + '/approval/start/' + actionId, { redirect: 'manual' });
  assert.equal(begin.status, 302);
  const request = new URL(begin.headers.get('location')!).searchParams.get('request')!;
  assert.deepEqual(started.flows.describe(request), { kind: 'approval' });
  const review = new URL(started.flows.complete(request, identity)!);
  assert.equal(review.origin, issuer);
  assert.match(review.pathname, /^\/approval\/review\/[\w-]{43}$/);

  const page = await fetch(started.url + review.pathname);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /&quot;action&quot;: &quot;post&quot;/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
  const cookie = page.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(started.url + review.pathname)).status, 403);

  const confirmed = await fetch(started.url + '/approval/confirm', {
    method: 'POST', body: new URLSearchParams({ csrf }),
    headers: { Cookie: cookie, Origin: issuer, 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(started.calls, [
    { tenantId: tenant, oid: objectId, name: 'review_action', args: { actionId } },
    { tenantId: tenant, oid: objectId, name: 'approve_action', args: { actionId } }
  ]);
});
