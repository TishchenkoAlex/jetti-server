import { strict as assert } from 'assert';
import { generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';
import {
  bindMcpLoginIdentity, createMcpLoginChallenges, createMcpLoginVerifier, readMcpLoginConfig, McpBindingTransaction
} from '../server/routes/utils/mcp-login';

const test: (name: string, run: () => void | Promise<void>) => void = require('node:test');

const config = readMcpLoginConfig({
  JETTI_MCP_ENTRA_TENANT: '11111111-1111-4111-8111-111111111111',
  JETTI_MCP_LINK_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
  JETTI_MCP_LINK_REDIRECT_URI: 'http://localhost:4200/auth-callback-v2'
})!;
const objectId = '44444444-4444-4444-8444-444444444444';
const userId = '55555555-5555-4555-8555-555555555555';
const nonce = 'one-time-sign-in-nonce';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: unrelatedKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...((publicKey as any).export({ format: 'jwk' }) as { kty: string; n: string; e: string }), kid: 'pilot', use: 'sig', alg: 'RS256' };
const options: jwt.SignOptions = {
  keyid: key.kid, algorithm: 'RS256', issuer: config.authority + '/v2.0',
  audience: config.clientId, expiresIn: 120
};

function token(claims: Record<string, unknown> = {}, overrides: jwt.SignOptions = {}, signingKey = privateKey) {
  return jwt.sign({ tid: config.tenant, oid: objectId, sub: 'entra-subject', ver: '2.0', nonce, ...claims },
    signingKey.export({ type: 'pkcs8', format: 'pem' }), { ...options, ...overrides });
}

test('linking uses the existing Entra SPA redirect and remains optional', () => {
  assert.equal(readMcpLoginConfig({}), undefined);
  assert.throws(() => readMcpLoginConfig({ JETTI_MCP_LINK_REDIRECT_URI: config.redirectUri }));
  assert.throws(() => readMcpLoginConfig({
    JETTI_MCP_ENTRA_TENANT: config.tenant, JETTI_MCP_LINK_CLIENT_ID: config.clientId,
    JETTI_MCP_LINK_REDIRECT_URI: 'http://example.test/auth-callback-v2'
  }));
});

test('issues a fresh nonce and consumes each PKCE sign-in challenge once', () => {
  let now = 100;
  const challenges = createMcpLoginChallenges(config, () => now);
  const challenge = 'A'.repeat(43);
  assert.equal(challenges.create('invalid'), undefined);
  const first = challenges.create(challenge);
  assert.ok(first);
  const url = new URL(first.authorizeUrl);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), challenge);
  assert.equal(url.searchParams.get('redirect_uri'), config.redirectUri);
  assert.equal(url.searchParams.get('state'), first.state);
  assert.equal(url.searchParams.get('scope'), 'openid profile https://graph.microsoft.com/User.Read');
  assert.deepEqual(challenges.consume(first.state), { nonce: url.searchParams.get('nonce'), request: undefined });
  assert.equal(challenges.consume(first.state), undefined);

  const forMcp = challenges.create(challenge, 'mcp-request');
  assert.equal(challenges.consume(forMcp!.state)?.request, 'mcp-request');

  const expired = challenges.create(challenge);
  assert.ok(expired);
  assert.notEqual(expired.state, first.state);
  now += 5 * 60_000;
  assert.equal(challenges.consume(expired.state), undefined);
});

test('accepts a signed ID token for the existing Jetti app and the same Graph user', async () => {
  let requests = 0;
  const verify = createMcpLoginVerifier(config, async authority => {
    assert.equal(authority, config.authority);
    requests++;
    return [key];
  });
  const expected = { tenantId: config.tenant, objectId };
  assert.deepEqual(await verify(token(), objectId, nonce), expected);
  assert.deepEqual(await verify(token(), objectId.toUpperCase(), nonce), expected);
  assert.equal(requests, 1);
});

test('rejects mismatched proof, wrong tenant, audience or issuer, invalid signature and expired ID token', async () => {
  const verify = createMcpLoginVerifier(config, async () => [key]);
  await assert.rejects(verify(token(), userId, nonce));
  await assert.rejects(verify(token(), objectId, 'another-sign-in'));
  await assert.rejects(verify(token({ nonce: null }), objectId, nonce));
  await assert.rejects(verify(token({ tid: userId }), objectId, nonce));
  await assert.rejects(verify(token({}, { audience: userId }), objectId, nonce));
  await assert.rejects(verify(token({}, { issuer: 'https://example.test/other/v2.0' }), objectId, nonce));
  await assert.rejects(verify(token({}, {}, unrelatedKey), objectId, nonce));
  await assert.rejects(verify(token({}, { expiresIn: -1 }), objectId, nonce));
});

test('a repeated login keeps the existing binding and a conflicting login does not overwrite it', async () => {
  const identity = { tenantId: config.tenant, objectId };
  let saved: string | undefined;
  let writes = 0;
  const tx: McpBindingTransaction = {
    async oneOrNone<T>(sql: string, params: string[]): Promise<T | null> {
      assert.match(sql, /UPDLOCK, HOLDLOCK/);
      assert.deepEqual(params, [identity.tenantId, objectId]);
      return saved ? { userId: saved } as unknown as T : null;
    },
    async none(sql, params) {
      assert.match(sql, /INSERT INTO dbo\.McpOperationIdentity/);
      writes++;
      saved = params[2];
    }
  };
  assert.equal(await bindMcpLoginIdentity(tx, identity, userId), true);
  assert.equal(await bindMcpLoginIdentity(tx, identity, userId.toUpperCase()), true);
  assert.equal(await bindMcpLoginIdentity(tx, identity, config.clientId), false);
  assert.equal(saved, userId);
  assert.equal(writes, 1);
});
