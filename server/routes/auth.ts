import { LOGIC_USECASHREQUESTAPPROVING } from './../env/environment';
import { getUserRoles } from './../fuctions/UsersPermissions';
import * as express from 'express';
import axios from 'axios';
import * as jwt from 'jsonwebtoken';
import { JTW_KEY, MCP_ENV } from '../env/environment';
import { authHTTP } from './middleware/check-auth';
import { CatalogUser } from '../models/Catalogs/Catalog.User';
import { MSSQL } from '../mssql';
import { JETTI_POOL } from '../sql.pool.jetti';
import { lib } from '../std.lib';
import { CatalogSubSystem } from '../models/Catalogs/Catalog.SubSystem';
import { createDocument } from '../models/documents.factory';
import { DocumentOptions, INoSqlDocument, IJWTPayload } from 'jetti-middle';
import { createForm } from '../models/Forms/form.factory';
import { CatalogOperationGroup } from '../models/Catalogs/Catalog.Operation.Group';
import { Contour } from '../models/contour';
import {
  bindMcpLoginIdentity, createMcpLoginChallenges, createMcpLoginVerifier, EntraIdentity, readMcpLoginConfig
} from './utils/mcp-login';
import { mcpBrowserFlows } from '../mcp/authorization';

export const router = express.Router();
const mcpLoginConfig = readMcpLoginConfig(MCP_ENV);
const verifyMcpIdToken = mcpLoginConfig && createMcpLoginVerifier(mcpLoginConfig);
const mcpLoginChallenges = mcpLoginConfig && createMcpLoginChallenges(mcpLoginConfig);

function getUserEnviroment(user: CatalogUser) {
  return {
    view: { id: user.id, code: user.code, type: user.type, value: user.description },
    settings: { LOGIC_USECASHREQUESTAPPROVING: LOGIC_USECASHREQUESTAPPROVING },
    contour: Contour.contour,
    link: lib.env.link()
  };
}

const sdba = new MSSQL(JETTI_POOL, {
  email: 'service@service.com',
  isAdmin: true,
  description: 'service account',
  env: {},
  roles: []
});

export async function getUser(email: string): Promise<CatalogUser | null> {
  let user: CatalogUser | null = null;
  const userId = await getUserIdByEmail(email);
  if (userId)
    user = await lib.doc.byIdT<CatalogUser>(userId, sdba);
  if (user?.isDisabled) return null;
  return user;
}

async function getUserIdByEmail(email: string) {
  return await lib.doc.byCode('Catalog.User', email, sdba) || await getUserIdByAccountEntraID(email);
}

async function getUserIdByAccountEntraID(id: string) {
  if (!id) return null;
  const entraAccount = /#ext#@/i.test(id) ? id : `${id.replace('@', '_')}#ext#@sushimasternet.onmicrosoft.com`;
  const query = `
  SELECT TOP 1
    u.id 
  FROM 
    [dbo].[Catalog.User.v] u WITH (NOEXPAND) 
    INNER JOIN dbo.[Catalog.Person.v] pers WITH (NOEXPAND) 
      ON u.[Person] = pers.id AND
      pers.AccountEntraID = @p1`;
  const qRes = await sdba.oneOrNone<{ id: string }>(query, [entraAccount]);

  return qRes?.id ?? null;
}

router.get('/mcp-login', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ enabled: !!mcpLoginConfig });
});

router.post('/mcp-login', (req, res) => {
  if (!mcpLoginChallenges) return res.sendStatus(404);
  const request = req.body?.request;
  const mcpRequest = request === undefined ? undefined : mcpBrowserFlows.describe(request);
  if (request !== undefined && !mcpRequest) {
    return res.status(410).json({ message: 'The MCP request has expired. Start it again from the chat.' });
  }
  try {
    const challenge = mcpLoginChallenges.create(req.body?.codeChallenge, mcpRequest ? request : undefined);
    if (!challenge) return res.status(400).json({ message: 'A valid PKCE challenge is required.' });
    return res.set('Cache-Control', 'no-store').json({ ...challenge, mcpRequest });
  } catch {
    return res.status(429).json({ message: 'Too many pending Jetti sign-ins. Try again shortly.' });
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { token: graphToken, mcpIdToken, mcpLoginState, timezoneOffset } = req.body || {};
    if (typeof graphToken !== 'string' || !graphToken || graphToken.length > 24000) {
      return res.status(401).json({ message: 'Auth failed' });
    }
    const graph = axios.create({ baseURL: 'https://graph.microsoft.com', timeout: 5000, maxRedirects: 0 });
    graph.defaults.headers.common['Authorization'] = `Bearer ${graphToken}`;
    let me: { id: string; userPrincipalName: string; displayName: string };
    try {
      me = (await graph.get('/v1.0/me', { params: { $select: 'id,userPrincipalName,displayName' } })).data;
    } catch (error) {
      if (error?.response?.status === 401 || error?.response?.status === 403) {
        return res.status(401).json({ message: 'Auth failed' });
      }
      return res.status(503).json({ message: 'Microsoft Entra sign-in is unavailable.' });
    }
    if (typeof me?.userPrincipalName !== 'string' || !me.userPrincipalName) {
      return res.status(401).json({ message: 'Auth failed' });
    }
    let identity: EntraIdentity | undefined;
    let mcpRequest: string | undefined;
    if (mcpLoginState !== undefined || mcpIdToken !== undefined) {
      if (!verifyMcpIdToken || typeof mcpIdToken !== 'string' || !mcpIdToken || mcpIdToken.length > 24000) {
        return res.status(401).json({ message: 'MCP identity verification failed.' });
      }
      const challenge = mcpLoginChallenges?.consume(mcpLoginState);
      if (!challenge) return res.status(401).json({ message: 'The MCP sign-in challenge has expired.' });
      mcpRequest = challenge.request;
      try {
        identity = await verifyMcpIdToken(mcpIdToken, me.id, challenge.nonce);
      } catch {
        return res.status(401).json({ message: 'MCP identity verification failed.' });
      }
    }
    const user = await getUser(me.userPrincipalName);
    if (!user || user.type !== 'Catalog.User' || user.deleted || user.isfolder || !user.code) {
      return res.status(401).json({ message: 'Auth failed' });
    }

    let photo;
    try {
      const photoArraybuffer = (await graph.get('/v1.0/me/photos/48x48/$value', { responseType: 'arraybuffer' })).data;
      photo = Buffer.from(photoArraybuffer, 'binary').toString('base64');
    } catch { }

    const payload: IJWTPayload = {
      timezoneOffset,
      email: user.code,
      description: me.displayName,
      isAdmin: user.isAdmin === true,
      roles: await getUserRoles(user),
      env: getUserEnviroment(user),
    };

    const token = jwt.sign(payload, JTW_KEY, { expiresIn: '72h' });

    if (identity) {
      const confirmedIdentity = identity;
      let linked = false;
      const db = new MSSQL(JETTI_POOL, { redactSqlErrors: true });
      try {
        await db.tx(async tx => { linked = await bindMcpLoginIdentity(tx, confirmedIdentity, user.id); });
      } catch {
        return res.status(503).json({ message: 'Jetti MCP identity binding is unavailable.' });
      }
      if (!linked) return res.status(409).json({ message: 'This Entra identity is already linked to another Jetti account.' });
    }
    let mcpRedirect: string | undefined;
    if (identity && mcpRequest) {
      mcpRedirect = mcpBrowserFlows.complete(mcpRequest, identity);
      if (!mcpRedirect) return res.status(410).json({ message: 'The MCP request has expired. Start it again from the chat.' });
    }
    return res.json({ account: payload, token, photo, ...(mcpRedirect ? { mcpRedirect } : {}) });
  } catch (err) { next(err); }
});

router.get('/account', authHTTP, async (req, res, next) => {
  try {
    const user = await getUser((<any>req).user.email);
    if (!user) { return res.status(401).json({ message: 'Auth failed' }); }
    const payload: IJWTPayload = {
      timezoneOffset: req.body.timezoneOffset,
      email: user.code,
      description: user.description,
      isAdmin: user.isAdmin === true,
      roles: await getUserRoles(user),
      env: getUserEnviroment(user),
    };
    res.json(payload);
  } catch (err) { next(err); }
});


router.post('/refresh', authHTTP, async (req, res, next) => {
  try {
    const payload: IJWTPayload = (<any>req).user;
    const user = await getUser(payload.email);
    if (!user) { return res.status(401).json({ message: 'Auth failed' }); }
    const new_payload: IJWTPayload = {
      timezoneOffset: req.body.timezoneOffset,
      email: user.id,
      description: user.description,
      isAdmin: user.isAdmin === true,
      roles: await getUserRoles(user),
      env: getUserEnviroment(user),
    };
    const token = jwt.sign(new_payload, JTW_KEY, { expiresIn: '72h' });
    return res.json({ account: user, token });
  } catch (err) { next(err); }
});

const RolesQuery = `
  DROP TABLE IF EXISTS #UserOrGroup;
  SELECT @p1 id INTO #UserOrGroup
  UNION ALL
  SELECT id FROM Documents
  CROSS APPLY OPENJSON (doc, N'$.Users')
  WITH
  (
    [UsersGroup.User] UNIQUEIDENTIFIER N'$.User'
  ) AS Users
  WHERE (1=1) AND
    type = 'Catalog.UsersGroup' AND
    [UsersGroup.User] = @p1;

  DROP TABLE IF EXISTS #Roles;
  SELECT [Role] INTO #Roles FROM Documents
  CROSS APPLY OPENJSON (doc, N'$.RoleList')
  WITH
  (
    [Role] UNIQUEIDENTIFIER N'$.Role'
  ) AS Roles
  INNER JOIN #UserOrGroup ON #UserOrGroup.id = CAST(JSON_VALUE(doc, N'$.UserOrGroup') AS UNIQUEIDENTIFIER)
  WHERE (1=1) AND
  posted = 1 AND
  type = 'Document.UserSettings';

  DROP TABLE IF EXISTS #Subsystems;
  SELECT SubSystem INTO #Subsystems FROM Documents r
  CROSS APPLY OPENJSON (doc, N'$.Subsystems')
  WITH
  (
    SubSystem  UNIQUEIDENTIFIER N'$.SubSystem'
  ) AS Subsystems
  WHERE (1=1) AND
    type = 'Catalog.Role' AND
    id IN (SELECT [Role] FROM #Roles);

  SELECT * FROM Documents r
  WHERE (1=1) AND
    type = 'Catalog.SubSystem' AND posted = 1 AND
  (id IN (SELECT SubSystem FROM #Subsystems) OR @p2 = 1)
  ORDER BY code;
`;

interface MenuItem { type: string; icon: string; label: string; items?: MenuItem[]; routerLink?: string[]; }
router.get('/subsystems', authHTTP, async (req, res, next) => {
  try {
    const payload: IJWTPayload = (<any>req).user;
    const existing = await getUser(payload.email);
    if (!existing) { return res.status(401).json({ message: 'Auth failed' }); }
    const SubSystemsRaw = await sdba.manyOrNone<INoSqlDocument>(RolesQuery, [existing.id, existing.isAdmin]);
    const result = SubSystemsRaw.map(s => lib.doc.flatDocument(s));
    res.json(result);
  } catch (err) { next(err); }
});

router.get('/subsystems/menu', authHTTP, async (req, res, next) => {
  try {
    const payload: IJWTPayload = (<any>req).user;
    const existing = await getUser(payload.email);
    if (!existing) { return []; }
    const result = await buildMenu(existing);
    res.json(result || []);
  } catch (err) { next(err); }
});

export async function buildMenu(user: CatalogUser): Promise<MenuItem[]> {
  const SubSystemsRaw = await sdba.manyOrNone<INoSqlDocument>(RolesQuery, [user.id, user.isAdmin]);
  const sub = SubSystemsRaw.map(async (s) => {
    const flat = lib.doc.flatDocument(s)!;
    const SubSystem = createDocument<CatalogSubSystem>('Catalog.SubSystem', flat);
    return {
      type: SubSystem.type,
      icon: SubSystem.icon,
      label: SubSystem.description,
      items: await Promise.all([
        ...SubSystem.Documents.map(async el => {
          const Group = await lib.doc.byIdT<CatalogOperationGroup>(el.Group, sdba);
          if (Group) {
            return {
              type: el.Document as string, icon: Group.icon,
              routerLink: [`/${el.Document}/group/${Group.id}`], label: Group.menu
            };
          } else {
            const prop = createDocument(el.Document as string).Prop() as DocumentOptions;
            return { type: prop.type, icon: prop.icon, routerLink: ['/' + prop.type], label: prop.menu };
          }
        }),
        ...SubSystem.Catalogs.map(async el => {
          const prop = createDocument(el.Catalog as string).Prop() as DocumentOptions;
          return { type: prop.type, icon: prop.icon, routerLink: ['/' + prop.type], label: prop.menu };
        }),
        ...SubSystem.Forms.filter(el => el.Form).map(async el => {
          const prop = createForm({ type: el.Form as any }).Prop() as DocumentOptions;
          return { type: prop.type, icon: prop.icon, routerLink: ['/' + prop.type], label: prop.menu };
        }),
      ])
    };
  });
  const subs = await Promise.all(sub);
  return subs;
}
