import { CatalogUser } from './../models/Catalogs/Catalog.User';
import { DocumentTypes, CatalogTypes } from './../models/documents.types';
import { MSSQL } from '../mssql';
import { JETTI_POOL } from '../sql.pool.jetti';
import { Ref } from 'jetti-middle';
import { DEBUG_EXCLUDE_ALL_ROLES, DEBUG_EXCLUDED_ROLES, DEBUG_MODE } from '../env/environment';

const sdba = new MSSQL(JETTI_POOL,
    { email: 'service@service.com', isAdmin: true, description: 'service account', env: {}, roles: [] });

export class UserPermissions {
    User: CatalogUser;
    Subsystems: { id: Ref, description: string }[];
    Roles: string[];
    RoleIds: Ref[];
    UserGroups: Ref[];
    Documents: { DocType: DocumentTypes, read: boolean, write: boolean }[];
    Catalogs: { DocType: CatalogTypes, read: boolean, write: boolean }[];
}

class UserPermissionsRow {
    id: Ref;
    kind: string;
    description: string;
    DocType: DocumentTypes | CatalogTypes | null;
    read: boolean | null;
    write: boolean | null;
}

export const getUserPermissions = async (user: CatalogUser): Promise<UserPermissions> => {

    const result = new UserPermissions;
    // const userId = await lib.doc.byCode('Catalog.User', (tx.user.email as string).substring(0, 36), tx);
    // if (!userId) throw new Error('Unknow user: ' + tx.user.email);
    // const user = await lib.doc.byIdT<CatalogUser>(userId as any, tx);
    // if (!user) throw new Error('Unknow user: ' + tx.user.email);
    const excludeAdmin = DEBUG_MODE && DEBUG_EXCLUDE_ALL_ROLES && user.isAdmin;

    if (excludeAdmin) {
        console.log(`DEBUG_MODE: Excluding admin privileges for user ${user.code}`);
        result.User = {...user, isAdmin: false } as CatalogUser;
    } else {
        result.User = user;
    }

    const PermissionsData = await sdba.manyOrNone<UserPermissionsRow>(PermissionsQuery, [result.User.id, result.User.isAdmin]);
    result.Subsystems = PermissionsData.filter(e => e.kind === 'Subsystem').map(k => ({ id: k.id, description: k.description }));
    result.UserGroups = PermissionsData.filter(e => e.kind === 'UserOrGroup' && e.id !== user.id).map(k => k.id);
    const roles = PermissionsData.filter(e => e.kind === 'Role');
    result.Roles = roles.map(role => role.description);
    result.Documents = PermissionsData.filter(e => e.kind === 'Document').map(k => (
        { DocType: k.DocType as DocumentTypes, read: !!k.read, write: !!k.write }
    ));
    result.Catalogs = PermissionsData.filter(e => e.kind === 'Catalog').map(k => (
        { DocType: k.DocType as CatalogTypes, read: !!k.read, write: !!k.write }
    ));

    if (DEBUG_MODE) {
        const rolesBeforeFilter = result.Roles;
        result.Roles = result.Roles.filter(e => !DEBUG_EXCLUDED_ROLES.includes(e));
        if (DEBUG_EXCLUDE_ALL_ROLES) {
            result.Roles = [];
        }
        if (result.Roles.length !== rolesBeforeFilter.length) {
            console.log(`DEBUG_MODE: Excluding roles for user ${user.code}. Before: ${rolesBeforeFilter.join(', ')}. After: ${result.Roles.join(', ')}`);
        }
    }

    result.RoleIds = roles.filter(role => result.Roles.includes(role.description)).map(role => role.id);
    return result;
};

export const getUserRoles = async (user: CatalogUser): Promise<string[]> => {
    return (await getUserPermissions(user)).Roles;
};

const PermissionsQuery = `
DROP TABLE IF EXISTS #UserOrGroup;
SELECT @p1 id
INTO #UserOrGroup
UNION ALL
SELECT id
FROM Documents
CROSS APPLY OPENJSON (doc, N'$.Users')
WITH
(
[UsersGroup.User] UNIQUEIDENTIFIER N'$.User'
) AS Users
WHERE (1=1) AND
    type = 'Catalog.UsersGroup' AND
    [UsersGroup.User] = @p1;
DROP TABLE IF EXISTS #Roles1;
SELECT [Role]
INTO #Roles1
FROM Documents
CROSS APPLY OPENJSON (doc, N'$.RoleList')
WITH
(
[Role] UNIQUEIDENTIFIER N'$.Role'
) AS Roles
INNER JOIN #UserOrGroup ON #UserOrGroup.id = CAST(JSON_VALUE(doc, N'$.UserOrGroup') AS UNIQUEIDENTIFIER)
WHERE (1=1) AND
posted = 1 AND
type = 'Document.UserSettings';
DROP TABLE IF EXISTS #Subsystems1;
SELECT SubSystem, [read] N'read'
INTO #Subsystems1
FROM Documents r
CROSS APPLY OPENJSON (doc, N'$.Subsystems')
WITH
(
SubSystem  UNIQUEIDENTIFIER N'$.SubSystem',
[read]  BIT N'$.read'
) AS Subsystems
WHERE (1=1) AND
type = 'Catalog.Role' AND
id IN (SELECT [Role]
FROM #Roles1);
DROP TABLE IF EXISTS #Subsystems;
SELECT r.id, r.description
INTO #Subsystems
FROM Documents r
WHERE (1=1) AND
type = 'Catalog.SubSystem' AND posted = 1 AND
(id IN (SELECT SubSystem
FROM #Subsystems1) OR @p2 = 1)
ORDER BY code;
DROP TABLE IF EXISTS #Roles;
SELECT r.id [Role], r.description
INTO #Roles
FROM Documents r
WHERE (1=1) AND
type = 'Catalog.Role' AND posted = 1 AND
id IN (SELECT [Role]
FROM #Roles1);
DROP TABLE IF EXISTS #Documents;
SELECT Document DocType, [read] N'read', [write] N'write'
INTO #Documents
FROM Documents r
CROSS APPLY OPENJSON (doc, N'$.Documents')
WITH
(
Document  VARCHAR(MAX) N'$.Document',
[read]  BIT N'$.read',
[write]  BIT N'$.write'
) AS Document
WHERE (1=1) AND
type = 'Catalog.Role' AND
id IN (SELECT [Role]
FROM #Roles);

DROP TABLE IF EXISTS #Catalogs;
SELECT Catalog DocType, [read] N'read', [write] N'write'
INTO #Catalogs
FROM Documents r
CROSS APPLY OPENJSON (doc, N'$.Catalogs')
WITH
(
Catalog  VARCHAR(MAX) N'$.Catalogs',
[read]  BIT N'$.read',
[write]  BIT N'$.write'
) AS Document
WHERE (1=1) AND
type = 'Catalog.Role' AND
id IN (SELECT [Role]
FROM #Roles);

SELECT 'UserOrGroup' kind, *
from #UserOrGroup;
SELECT 'Subsystem' kind, *
from #Subsystems;
SELECT 'Catalog' kind, *
from #Catalogs;
SELECT 'Document' kind, *
from #Documents;
SELECT 'Role' kind, [Role] id, description
from #Roles;`;
