const names = [
  'JETTI_MCP_URL', 'JETTI_MCP_SIGNING_KEY', 'JETTI_MCP_ENTRA_TENANT', 'JETTI_MCP_LINK_CLIENT_ID', 'JETTI_MCP_LINK_REDIRECT_URI'
] as const;

export type McpEnv = Partial<Record<typeof names[number], string>>;

/** Values for the production sm instance that are not secret; the environment overrides each of them. */
const productionDefaults: McpEnv = {
  JETTI_MCP_URL: 'https://sm.jetti-app.com/mcp',
  JETTI_MCP_ENTRA_TENANT: 'b91c98b1-d543-428b-9469-f5f8f25bc37b',
  JETTI_MCP_LINK_CLIENT_ID: '8497b6af-a0c3-4b55-9e60-11bc8ff237e4',
  JETTI_MCP_LINK_REDIRECT_URI: 'https://x100-jetti.web.app/auth-callback-v2'
};

/**
 * MCP configuration shared by the MCP router and the Jetti sign-in route.
 * The signing key is only read from the environment; without it MCP stays disabled.
 */
export function readMcpEnv(env: NodeJS.ProcessEnv): McpEnv {
  if (!env.JETTI_MCP_SIGNING_KEY) return {};
  const result: McpEnv = { ...productionDefaults };
  for (const name of names) {
    if (env[name]) result[name] = env[name];
  }
  return result;
}
