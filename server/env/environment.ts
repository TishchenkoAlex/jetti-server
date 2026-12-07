import { config as dotenv } from 'dotenv';
import { ConnectionConfig } from 'tedious';

dotenv();
export type ConnectionConfigAndPool = ConnectionConfig & { pool: { min: number, max: number, idleTimeoutMillis: number } };

export const APP_VERSION = process.env.APP_VERSION || '1.0.12';
export const CONTOUR = parseInt(process.env.CONTOUR || "1");
export const DB_NAME = process.env.DB_NAME!;
export const JETTI_IS_HOST = process.env.JETTI_IS_HOST || 'http://localhost:3500';
export const JTW_KEY = process.env.JTW_KEY!;
export const bpApiHost = 'https://bp.x100-group.com/JettiProcesses/hs';
export const LOGIC_USECASHREQUESTAPPROVING = '0';
export const REGISTER_ACCUMULATION_SOURCE = process.env.REGISTER_ACCUMULATION_SOURCE || '';
export const TRANSFORMED_REGISTER_MOVEMENTS_TABLE = '[dbo].[Register.Accumulation.Balance.RC]';
export const ARCH_USER = process.env.ARCH_USER || 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA';
export const COMMON_COMPANY = process.env.COMMON_COMPANY || '00000000-0000-0000-0000-000000000000';
export const HOLDING_COMPANY = process.env.HOLDING_COMPANY || '9F00DDE0-F043-11E9-9115-B72821305A00';
export const EXCHANGE_SERVICE_USER = process.env.EXCHANGE_SERVICE_USER || '63C8AE00-5985-11EA-B2B2-7DD8BECCDACF';
export const DEBUG_MODE = process.env.DEBUG_MODE === 'true';
export const DEBUG_EXCLUDED_ROLES = (process.env.DEBUG_EXCLUDED_ROLES || '').split(',').map(e => e.trim());
export const DEBUG_EXCLUDE_ALL_ROLES = process.env.DEBUG_EXCLUDE_ALL_ROLES === 'true';
export const COMPANY_BY_CONTOUR_CACHE_TTL_SECONDS = parseInt(process.env.COMPANY_BY_CONTOUR_CACHE_TTL_SECONDS || '3600', undefined);
export const DEFAULT_POST_QUEUE_FLOW = parseInt(process.env.DEFAULT_POST_QUEUE_FLOW as string) || 25;
export const SERVICE_ACCOUNTS = (process.env.SERVICE_ACCOUNTS || 'exchange@sushi-master.net,kolpakov.d@sushi-master.net,setka.service.account@sushi-master.net,exchange@sushi-m.net').split(',');
export const CONTOUR_EDIT_ALLOWED_EMAILS = (process.env.CONTOUR_EDIT_ALLOWED_EMAILS ?? '')
  .split(',').map(email => email.trim().toLowerCase()).filter(Boolean);

export const MCP_ENV ={
  JETTI_MCP_URL: 'https://sm.jetti-app.com/mcp',
  JETTI_MCP_SIGNING_KEY: 'xExwpu0ZnYEihaGIwpAVbPyGcjxl9hpQYL9YPFQFBqLFEPpguzAZ1kJgL5uhXYDG',
  JETTI_MCP_ENTRA_TENANT: 'b91c98b1-d543-428b-9469-f5f8f25bc37b',
  JETTI_MCP_LINK_CLIENT_ID: '8497b6af-a0c3-4b55-9e60-11bc8ff237e4',
  JETTI_MCP_LINK_REDIRECT_URI: 'https://x100-jetti.web.app/auth-callback-v2',
};

const DB_PORT = parseInt(process.env.DB_PORT as string, undefined);
export let LINK = process.env.LINK || "https://x100-jetti.web.app";
export let REDIS_DB_HOST = process.env.REDIS_DB_HOST!;
export let REDIS_DB_AUTH = process.env.REDIS_DB_AUTH;
export let REDIS_DB_PORT = parseInt(process.env.REDIS_DB_PORT as string, undefined) || 6379;
export let DB_HOST_MIRROR_CONTOUR = process.env.DB_HOST_MIRROR_CONTOUR || 'sql-jetti-db.sushi-m.net';
export let DB_USER_MIRROR_CONTOUR = process.env.DB_USER_MIRROR_CONTOUR || process.env.DB_USER;
export let DB_PASSWORD_MIRROR_CONTOUR = process.env.DB_PASSWORD_MIRROR_CONTOUR || process.env.DB_PASSWORD;
export let DB_PORT_MIRROR_CONTOUR = parseInt(process.env.DB_PORT_MIRROR_CONTOUR as string, undefined) || 1433;

if (!DEBUG_MODE && CONTOUR !== 1) {
  throw new Error(`Contour ${CONTOUR} is not supported`);
};

export const portal1CApiConfig = {
  baseURL: process.env.PORTAL1C_API_HOST,
  auth: {
    username: process.env.PORTAL1C_API_USER,
    password: process.env.PORTAL1C_API_PASSWORD
  }
};

export const sqlConfig: ConnectionConfigAndPool = {
  server: process.env.DB_HOST!,
  authentication: {
    type: 'default',
    options: {
      userName: process.env.DB_USER,
      password: process.env.DB_PASSWORD
    }
  },
  options: {
    encrypt: false,
    database: DB_NAME,
    port: DB_PORT,
    requestTimeout: 5 * 60 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};


export const sqlConfigX100DATA: ConnectionConfigAndPool = {
  server: process.env.DB_HOST!,
  authentication: {
    type: 'default',
    options: {
      userName: process.env.DB_USER,
      password: process.env.DB_PASSWORD
    }
  },
  options: {
    encrypt: false,
    database: 'x100-DATA',
    port: DB_PORT,
    requestTimeout: 5 * 60 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};

export const sqlConfigTask: ConnectionConfigAndPool = {
  server: process.env.DB_HOST!,
  authentication: {
    type: 'default',
    options: {
      userName: process.env.DB_TASK_USER,
      password: process.env.DB_TASK_PASSWORD
    }
  },
  options: {
    encrypt: false,
    database: DB_NAME,
    port: DB_PORT,
    requestTimeout: 3 * 60 * 60 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};

export const sqlConfigMeta: ConnectionConfigAndPool = {
  server: process.env.DB_HOST!,
  authentication: {
    type: 'default',
    options: {
      userName: process.env.DB_TASK_USER,
      password: process.env.DB_TASK_PASSWORD
    }
  },
  options: {
    encrypt: false,
    database: DB_NAME,
    port: DB_PORT,
    requestTimeout: 120 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};

export const sqlConfigExchange: ConnectionConfigAndPool = {
  server: '34.91.140.192',
  authentication: {
    type: 'default',
    options: {
      userName: process.env.DB_USER,
      password: process.env.DB_PASSWORD
    }
  },
  options: {
    encrypt: false,
    database: 'Exchange',
    port: DB_PORT,
    requestTimeout: 20 * 60 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};

export const sqlConfigMirrorContour: ConnectionConfigAndPool = {
  server: DB_HOST_MIRROR_CONTOUR,
  authentication: {
    type: 'default',
    options: {
      userName: DB_USER_MIRROR_CONTOUR,
      password: DB_PASSWORD_MIRROR_CONTOUR
    }
  },
  options: {
    encrypt: false,
    database: DB_NAME,
    port: DB_PORT_MIRROR_CONTOUR,
    requestTimeout: 3 * 60 * 60 * 1000,
    rowCollectionOnRequestCompletion: true,
  },
  pool: {
    min: 0,
    max: 1000,
    idleTimeoutMillis: 20 * 60 * 1000
  }
};


export function getEnvironment() {
  return {
    APP_VERSION,
    CONTOUR,
    DB: {
      DB_NAME,
      DB_PORT
    },
    JETTI_IS_HOST,
    LOGIC_USECASHREQUESTAPPROVING,
    REGISTER_ACCUMULATION_SOURCE,
    TRANSFORMED_REGISTER_MOVEMENTS_TABLE,
    ARCH_USER,
    COMMON_COMPANY,
    SERVICE_ACCOUNTS,
    LINK,
    REDIS: {
      REDIS_DB_HOST,
      REDIS_DB_AUTH,
      REDIS_DB_PORT
    },
    MIRROR_CONTOUR_DB: {
      DB_HOST_MIRROR_CONTOUR,
      DB_USER_MIRROR_CONTOUR,
      DB_PASSWORD_MIRROR_CONTOUR,
      DB_PORT_MIRROR_CONTOUR
    },
    SQL_CONFIGS: {
      sqlConfig,
      sqlConfigX100DATA,
      sqlConfigTask,
      sqlConfigMeta,
      sqlConfigExchange,
      sqlConfigMirrorContour
    }
  }
}
