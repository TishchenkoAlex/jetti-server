import { strict as assert } from 'assert';
import { once } from 'events';
import { generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';
import * as express from 'express';
import { AddressInfo } from 'net';
import { get, Server } from 'http';
import { confirmationFor, McpToolCall, McpToolError, serveOperationRequest } from '../server/mcp/tools';
import { createMcpRouter } from '../server/mcp/router';

interface TestContext {
  after(cleanup: () => void | Promise<void>): void;
}

const test: (name: string, run: (t: TestContext) => Promise<void>) => void = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const operationId = '11111111-1111-4111-8111-111111111111';
const actionId = '22222222-2222-4222-8222-222222222222';
const scopes = { read: 'api://pilot/documents.read', write: 'api://pilot/documents.write' };

async function listen(t: TestContext, app: express.Express, beforeClose?: () => Promise<void>) {
  const server = app.listen(0, '127.0.0.1') as Server & { closeAllConnections(): void };
  t.after(async () => {
    if (beforeClose) await beforeClose();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

async function connect(t: TestContext, call: McpToolCall) {
  const app = express();
  app.use(express.json());
  app.all('/mcp', (req, res, next) => void serveOperationRequest(req, res, call, scopes).catch(next));
  const client = new Client({ name: 'test', version: '1.0.0' });
  const url = await listen(t, app, () => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp')));
  return client;
}

test('advertises only the pilot tools with explicit write scopes', async t => {
  const client = await connect(t, async () => ({ operations: [] }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name).sort(), [
    'apply_document_action', 'find_operation_references', 'get_operation_document', 'get_operation_schema',
    'list_operations', 'prepare_document_action', 'search_operation_documents'
  ]);
  assert.equal(tools.find((tool: { name: string }) => tool.name === 'list_operations').annotations.readOnlyHint, true);
  const apply = tools.find((tool: { name: string }) => tool.name === 'apply_document_action');
  assert.equal(apply.annotations.destructiveHint, true);
  assert.deepEqual(apply._meta.securitySchemes, [{ type: 'oauth2', scopes: [scopes.write] }]);
  assert.deepEqual((await client.callTool({ name: 'list_operations', arguments: {} })).structuredContent, { operations: [] });
});

test('passes tabular fields and source locations and surfaces confirmation errors', async t => {
  const calls: unknown[] = [];
  const client = await connect(t, async (name, args, write) => {
    calls.push({ name, args, write });
    if (name === 'apply_document_action') throw new McpToolError('Approve the prepared action in Jetti first.');
    return { actionId, preview: { action: args.action } };
  });
  const input = {
    action: 'create', operationId, fields: { Amount: 0, Rows: [{ Item: 'A', Quantity: 2 }] },
    sourceLocations: [{ field: 'Rows', location: 'Sheet 1, rows 3-4' }]
  };
  const prepared = await client.callTool({ name: 'prepare_document_action', arguments: input });
  assert.equal(prepared.structuredContent.actionId, actionId);
  assert.deepEqual(calls[0], { name: 'prepare_document_action', args: input, write: true });
  const denied = await client.callTool({ name: 'apply_document_action', arguments: { actionId } });
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, 'Approve the prepared action in Jetti first.');
  const invalid = await client.callTool({
    name: 'prepare_document_action', arguments: { ...input, documents: [input, input] }
  });
  assert.equal(invalid.isError, true);
  assert.equal(calls.length, 2);
});

test('confirms only unposted creates and edits in the chat', async () => {
  assert.equal(confirmationFor('create', false), 'chat');
  assert.equal(confirmationFor('update', false), 'chat');
  assert.equal(confirmationFor('update', true), 'jetti');
  for (const action of ['post', 'unpost', 'mark_deleted', 'restore_deleted']) {
    assert.equal(confirmationFor(action, false), 'jetti');
  }
});

function request(url: string) {
  return new Promise<{ status?: number; authentication?: string; text: string }>((resolve, reject) => {
    const req = get(url, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, authentication: response.headers['www-authenticate'], text }));
    });
    req.on('error', reject);
  });
}

const env = {
  JETTI_MCP_URL: 'http://localhost:3000/mcp',
  JETTI_MCP_SIGNING_KEY: 'pilot-signing-key-'.repeat(3),
  JETTI_MCP_ENTRA_TENANT: operationId,
  JETTI_MCP_LINK_CLIENT_ID: actionId,
  JETTI_MCP_LINK_REDIRECT_URI: 'http://localhost:4200/auth-callback-v2'
};

test('mounts MCP and legacy Jetti routes on the same listener', async t => {
  const operation = async () => { throw new Error('An unauthenticated request must not execute a Jetti operation.'); };
  assert.equal(createMcpRouter({}, operation), undefined);
  const router = createMcpRouter(env, operation);
  assert.ok(router);
  const app = express();
  app.use(router);
  app.get('/api/example', (_req, res) => res.send('legacy API'));
  const url = await listen(t, app);
  assert.equal((await request(url + '/api/example')).text, 'legacy API');
  const discovery = await request(url + '/.well-known/oauth-protected-resource/mcp');
  assert.equal(discovery.status, 200);
  assert.equal(JSON.parse(discovery.text).resource, 'http://localhost:3000/mcp');
  const denied = await request(url + '/mcp');
  assert.equal(denied.status, 401);
  assert.equal(denied.authentication, 'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
  assert.equal((await request(url + '/approval/start/' + actionId)).status, 302);
});
