import { strict as assert } from 'assert';
import { readMcpEnv } from '../server/mcp/config';

const test: (name: string, run: () => void | Promise<void>) => void = require('node:test');
const key = 'k'.repeat(40);

test('keeps MCP disabled until a signing key comes from the environment', () => {
  assert.deepEqual(readMcpEnv({}), {});
  assert.deepEqual(readMcpEnv({ JETTI_MCP_URL: 'https://sm.jetti-app.com/mcp', JETTI_MCP_ENTRA_TENANT: 'x' }), {});
});

test('fills the production values that are not secret once the key is set', () => {
  const env = readMcpEnv({ JETTI_MCP_SIGNING_KEY: key });
  assert.equal(env.JETTI_MCP_SIGNING_KEY, key);
  assert.equal(env.JETTI_MCP_URL, 'https://sm.jetti-app.com/mcp');
  assert.equal(env.JETTI_MCP_LINK_REDIRECT_URI, 'https://x100-jetti.web.app/auth-callback-v2');
  assert.ok(env.JETTI_MCP_ENTRA_TENANT && env.JETTI_MCP_LINK_CLIENT_ID);
});

test('lets the environment override every value', () => {
  const env = readMcpEnv({
    JETTI_MCP_SIGNING_KEY: key, JETTI_MCP_URL: 'http://localhost:3000/mcp',
    JETTI_MCP_LINK_REDIRECT_URI: 'http://localhost:4200/auth-callback-v2'
  });
  assert.equal(env.JETTI_MCP_URL, 'http://localhost:3000/mcp');
  assert.equal(env.JETTI_MCP_LINK_REDIRECT_URI, 'http://localhost:4200/auth-callback-v2');
});
