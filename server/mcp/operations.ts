import { IFlatDocument, PropOptions } from 'jetti-middle';
import { createHash } from 'crypto';
import { v4 as uuid } from 'uuid';
import { Contour } from '../models/contour';
import { CatalogUser } from '../models/Catalogs/Catalog.User';
import { DocumentServer } from '../models/document.server';
import { DocumentBaseServer, createDocumentServer } from '../models/documents.factory.server';
import { getIndexedOperationType } from '../models/indexedOperation';
import { getUserPermissions, UserPermissions } from '../fuctions/UsersPermissions';
import { MSSQL } from '../mssql';
import { JETTI_POOL } from '../sql.pool.jetti';
import { lib } from '../std.lib';
import { checkReadonlyPeriod } from '../routes/utils/post-rules/readonly';
import { confirmationFor, McpToolError } from './tools';

const actions = ['create', 'update', 'post', 'unpost', 'mark_deleted', 'restore_deleted'];
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const internalFields = new Set([
  'id', 'type', 'code', 'user', 'posted', 'deleted', 'isfolder', 'parent', 'workflow', 'timestamp',
  'Group', 'Operation', 'f1', 'f2', 'f3', 'serverModule', 'serverModuleProto', 'constructor', '__proto__', 'prototype'
]);

interface Actor {
  tenant: string;
  oid: string;
  permissions: UserPermissions;
  groupGrants: Array<{ groupId: string; canRead: boolean; canWrite: boolean }>;
  readableCatalogs: Set<string>;
  db: MSSQL;
}

interface Operation {
  id: string;
  code: string;
  description: string;
  groupId: string;
  type: string;
}

interface StoredAction {
  id: string;
  action: string;
  documentId: string;
  operationId: string;
  expectedVersion: string | null;
  payload: string;
  preview: string;
  approvedAt: Date | null;
  result: string | null;
}

type Fields = Record<string, unknown>;
interface Field extends Pick<PropOptions, 'type' | 'label' | 'required' | 'maxLength'> {
  editable: boolean;
  columns?: Record<string, Field>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new McpToolError('A valid Jetti ID is required.');
  return value.toLowerCase();
}

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new McpToolError('Expected a fields object.');
  return value as Fields;
}

function term(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : '';
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(Math.max(value, 1), 50) : 20;
}

async function actorFor(tenant: string, oid: string): Promise<Actor> {
  const identityDb = new MSSQL(JETTI_POOL, { redactSqlErrors: true });
  const binding = await identityDb.oneOrNone<{ userId: string }>(
    'SELECT userId FROM dbo.McpOperationIdentity WHERE tenantId = @p1 AND objectId = @p2', [tenant, oid]);
  const user = binding && await lib.doc.byIdT<CatalogUser>(binding.userId, identityDb);
  if (!user || user.type !== 'Catalog.User' || user.isDisabled || user.deleted || user.isfolder || !user.code) {
    throw new McpToolError('The Entra account is not linked to an active Jetti user.');
  }
  const permissions = await getUserPermissions(user);
  const db = new MSSQL(JETTI_POOL, {
    email: user.code, redactSqlErrors: true, isAdmin: permissions.User.isAdmin, roles: permissions.Roles,
    description: user.description, env: { view: { id: user.id, code: user.code, type: user.type, value: user.description }, contour: Contour.contour }
  });
  const groupGrants = permissions.RoleIds.length ? await db.manyOrNone<Actor['groupGrants'][number]>(`
    SELECT g.groupId, g.canRead, g.canWrite FROM dbo.Documents r
    INNER JOIN OPENJSON(@p1) ids ON TRY_CONVERT(uniqueidentifier, ids.value) = r.id
    CROSS APPLY OPENJSON(r.doc, '$.OperationGroups') WITH (
      groupId uniqueidentifier '$.Group', canRead bit '$.read', canWrite bit '$.write'
    ) g
    WHERE r.type = 'Catalog.Role' AND r.posted = 1 AND r.deleted = 0`, [JSON.stringify(permissions.RoleIds)]) : [];
  const catalogGrants = permissions.RoleIds.length ? await db.manyOrNone<{ type: string }>(`
    SELECT DISTINCT catalog.type FROM dbo.Documents r
    INNER JOIN OPENJSON(@p1) ids ON TRY_CONVERT(uniqueidentifier, ids.value) = r.id
    CROSS APPLY OPENJSON(COALESCE(JSON_QUERY(r.doc, '$.Cataogs'), JSON_QUERY(r.doc, '$.Catalogs'))) WITH (
      type nvarchar(100) '$.Catalog', legacyType nvarchar(100) '$.Catalogs', canRead bit '$.read'
    ) grants
    CROSS APPLY (SELECT COALESCE(grants.type, grants.legacyType) AS type) catalog
    WHERE r.type = 'Catalog.Role' AND r.posted = 1 AND r.deleted = 0 AND grants.canRead = 1`, [JSON.stringify(permissions.RoleIds)]) : [];
  return { tenant, oid, permissions, db, groupGrants, readableCatalogs: new Set(catalogGrants.map(row => row.type)) };
}

function allowed(actor: Actor, operation: Operation, write = false): boolean {
  const mode = write ? 'write' : 'read';
  return actor.db.isAdmin || (
    actor.permissions.Documents.some(doc => (doc.DocType === 'Document.Operation' || doc.DocType === operation.type) && doc[mode]) &&
    actor.groupGrants.some(group => group.groupId?.toLowerCase() === operation.groupId?.toLowerCase() &&
      (write ? group.canWrite : group.canRead))
  );
}

const operationSelect = `
  SELECT d.id, d.code, d.description, JSON_VALUE(d.doc, '$.Group') AS groupId
  FROM dbo.Documents d
  WHERE d.type = 'Catalog.Operation' AND d.posted = 1 AND d.deleted = 0 AND d.isfolder = 0`;

function resolveType(operation: Omit<Operation, 'type'>): Operation {
  return { ...operation, type: getIndexedOperationType(operation.id) || 'Document.Operation' };
}

async function getOperation(operationId: string, actor: Actor, tx: MSSQL): Promise<Operation> {
  const row = await tx.oneOrNone<Operation>(operationSelect + ' AND d.id = @p1', [operationId]);
  if (!row) throw new McpToolError('Operation unavailable.');
  const operation = resolveType(row);
  if (!allowed(actor, operation)) throw new McpToolError('Operation unavailable.');
  return operation;
}

const companyFilter = `(@p1 = 1 OR EXISTS (
  SELECT 1 FROM [rls].[company] a WHERE a.company = d.company AND a.[user] = @p2
))`;
const contourFilter = `(@p3 = 1 OR dbo.ContourByCompany(d.company) <> @p4)`;

function companyArgs(tx: MSSQL) {
  return [tx.isAdmin, tx.email, Contour.isCommonDataEditor(tx), Contour.contourMirror];
}

async function companyAccess(companyId: string, tx: MSSQL, write: boolean) {
  const row = await tx.oneOrNone<{ description: string }>(`
    SELECT d.description FROM dbo.Documents d WHERE d.id = @p5
      AND d.type = 'Catalog.Company' AND d.deleted = 0 AND d.isfolder = 0
      AND (@p1 = 1 OR EXISTS (SELECT 1 FROM [rls].[company] a WHERE a.company = d.id AND a.[user] = @p2))
      AND (@p3 = 1 OR dbo.ContourByCompany(d.id) <> @p4)`, [...companyArgs(tx), companyId]);
  if (!row || (write && await Contour.isReadOnlyContourCompany(companyId, tx))) {
    throw new McpToolError('Company unavailable for this action.');
  }
  return row.description;
}

async function getDocument(documentId: string, tx: MSSQL, lock = false): Promise<IFlatDocument> {
  const row = await tx.oneOrNone<{ id: string }>(`
    SELECT d.id FROM dbo.Documents d ${lock ? 'WITH (UPDLOCK, HOLDLOCK)' : ''}
    WHERE d.type = 'Document.Operation' AND d.isfolder = 0 AND d.id = @p5
      AND ${companyFilter} AND ${contourFilter}`, [...companyArgs(tx), documentId]);
  const document = row && await lib.doc.byId(row.id, tx, true);
  if (!document) throw new McpToolError('Document unavailable.');
  return document;
}

function schemaFrom(props: Record<string, PropOptions>, values: object, table = false): Record<string, Field> {
  const output: Record<string, Field> = Object.create(null);
  for (const [name, prop] of Object.entries(props)) {
    if (internalFields.has(name) || prop.hidden || prop.hiddenInForm || prop.type === 'javascript') continue;
    const field: Field = {
      type: prop.type, label: prop.label, required: !!prop.required, maxLength: prop.maxLength,
      editable: !prop.readOnly && !prop.isProtected && (table || name !== 'description')
    };
    if (prop.type === 'table') {
      const rows = (values as Fields)[name];
      const row = Array.isArray(rows) ? rows[0] : undefined;
      const columns = (prop as any)[name] || row?.Props?.();
      if (columns && !table) field.columns = schemaFrom(columns, {}, true);
      if (!field.columns || Object.keys(field.columns).length === 0) field.editable = false;
    }
    output[name] = field;
  }
  return output;
}

async function model(operation: Operation, tx: MSSQL, document?: IFlatDocument, newId?: string) {
  const data = document || { id: newId || uuid(), Operation: operation.id, Group: operation.groupId } as unknown as IFlatDocument;
  return createDocumentServer('Document.Operation', { ...data, Operation: operation.id } as IFlatDocument, tx, { metadataOnly: true });
}

function exposedValues(values: object, schema: Record<string, Field>): Fields {
  const output: Fields = Object.create(null);
  for (const [name, field] of Object.entries(schema)) {
    const value = (values as Fields)[name];
    if (field.type === 'table') {
      if (field.columns && Array.isArray(value)) output[name] = value.map(row => exposedValues(row || {}, field.columns!));
    } else if (value === null || ['string', 'number', 'boolean'].includes(typeof value) || value instanceof Date) {
      output[name] = value;
    }
  }
  return output;
}

function version(document: IFlatDocument) {
  return createHash('sha256').update(JSON.stringify(document)).digest('hex');
}

function available(document: IFlatDocument) {
  return document.deleted ? ['restore_deleted'] : ['update', document.posted ? 'unpost' : 'post', 'mark_deleted'];
}

function header(document: IFlatDocument) {
  return {
    id: document.id, code: document.code, date: document.date, description: document.description,
    company: document.company, posted: document.posted, deleted: document.deleted, version: version(document)
  };
}

function searchDate(value: unknown, followingDay = false): Date | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new McpToolError('Use YYYY-MM-DD for search dates.');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw new McpToolError('Invalid search date.');
  }
  if (followingDay) date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

function catalogAllowed(type: string, actor: Actor) {
  return type === 'Catalog.Company' || actor.db.isAdmin || actor.readableCatalogs.has(type);
}

async function validateValue(name: string, value: unknown, field: Field, actor: Actor, tx: MSSQL): Promise<unknown> {
  if (value === null) return null;
  if (field.type === 'table' && field.columns && Array.isArray(value) && value.length <= 200) {
    const result: Fields[] = [];
    for (const row of value) {
      const validated = await validateFields(fields(row), field.columns, actor, tx);
      checkRequired(validated, field.columns);
      result.push(validated);
    }
    return result;
  }
  if (['string', 'text'].includes(field.type) && typeof value === 'string' && value.length <= (field.maxLength || 4000)) return value;
  if (field.type === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  if (field.type === 'boolean' && typeof value === 'boolean') return value;
  if ((field.type === 'date' || field.type === 'datetime') && typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value)) {
    const date = new Date(value);
    if (!isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value.slice(0, 10)) {
      date.setUTCMilliseconds(0);
      return date;
    }
  }
  if (field.type.startsWith('Catalog.') && catalogAllowed(field.type, actor)) {
    const reference = id(value);
    if (field.type === 'Catalog.Company') await companyAccess(reference, tx, false);
    else if (!await tx.oneOrNone(`
      SELECT d.id FROM dbo.Documents d WHERE d.id = @p5 AND d.type = @p6 AND d.deleted = 0 AND d.isfolder = 0
        AND (d.company IS NULL OR (${companyFilter} AND ${contourFilter}))`, [...companyArgs(tx), reference, field.type])) {
      throw new McpToolError('Reference unavailable for ' + name + '.');
    }
    return reference;
  }
  throw new McpToolError('Invalid or unsupported value for ' + name + '.');
}

async function validateFields(input: Fields, schema: Record<string, Field>, actor: Actor, tx: MSSQL) {
  const result: Fields = Object.create(null);
  for (const [name, value] of Object.entries(input)) {
    if (!schema[name]?.editable) throw new McpToolError('Field is not editable: ' + name + '.');
    result[name] = await validateValue(name, value, schema[name], actor, tx);
  }
  return result;
}

function checkRequired(values: object, schema: Record<string, Field>) {
  for (const [name, field] of Object.entries(schema)) {
    const value = (values as Fields)[name];
    if (field.required && (value == null || value === '' || (Array.isArray(value) && !value.length))) {
      throw new McpToolError('Required field missing: ' + name + '.');
    }
  }
}

async function buildAction(actor: Actor, tx: MSSQL, action: string, operation: Operation,
  existing: IFlatDocument | undefined, documentId: string, input: Fields, createdDate?: Date) {
  if (!allowed(actor, operation, true)) throw new McpToolError('Operation is read-only for this user.');
  if (existing && !available(existing).includes(action)) throw new McpToolError('Document status changed or action is unavailable.');
  if (existing) await companyAccess(id(existing.company), tx, true);
  const base = await model(operation, tx, existing, documentId);
  const schema = schemaFrom(base.Props(), base);
  if (action !== 'create' && action !== 'update' && Object.keys(input).length) {
    throw new McpToolError('Only create and update accept field changes.');
  }
  const values = await validateFields(input, schema, actor, tx);
  const document = Object.assign(base, values) as DocumentBaseServer;
  if (!existing) {
    if (!Object.prototype.hasOwnProperty.call(values, 'date') && createdDate) document.date = createdDate;
    document.posted = false;
    document.deleted = false;
    document.isfolder = false;
    document.user = tx.userId();
  }
  const companyDescription = await companyAccess(id(document.company), tx, true);
  if (!(document.date instanceof Date) || isNaN(document.date.valueOf())) throw new McpToolError('A valid document date is required.');
  if ((action === 'create' || action === 'update' || action === 'post')) checkRequired(document, schema);
  try {
    if (existing) checkReadonlyPeriod(existing.type, existing.date, tx.user.roles);
    checkReadonlyPeriod(document.type, document.date, tx.user.roles);
  } catch {
    throw new McpToolError('Accounting period is closed for this action.');
  }
  const after = exposedValues(document, schema);
  const before = existing ? exposedValues(existing, schema) : {};
  const changes: Fields = Object.create(null);
  for (const [name, value] of Object.entries(after)) {
    if (JSON.stringify(before[name]) !== JSON.stringify(value)) changes[name] = { before: before[name] ?? null, after: value };
  }
  const data = { ...existing, ...values, id: documentId, type: 'Document.Operation', date: document.date,
    company: document.company, user: document.user, Operation: operation.id, Group: operation.groupId } as IFlatDocument;
  return { document, data, preview: {
    action, operation: { id: operation.id, description: operation.description }, documentId,
    code: existing?.code, company: document.company, companyDescription, date: document.date,
    posted: action === 'post' || (action === 'update' && document.posted),
    deleted: action === 'mark_deleted',
    changes: action === 'create' || action === 'update' ? changes : {}
  } };
}

async function storedAction(actor: Actor, tx: MSSQL, actionId: string, lock = false) {
  const row = await tx.oneOrNone<StoredAction>(`
    SELECT id, action, documentId, operationId, expectedVersion,
      N':' + payload AS payload, N':' + preview AS preview, approvedAt, N':' + result AS result
    FROM dbo.McpOperationAction ${lock ? 'WITH (UPDLOCK, HOLDLOCK)' : ''}
    WHERE id = @p1 AND tenantId = @p2 AND objectId = @p3 AND userId = @p4
      AND (expiresAt > SYSUTCDATETIME() OR completedAt IS NOT NULL)`,
  [actionId, actor.tenant, actor.oid, actor.db.userId()]);
  if (!row) throw new McpToolError('Prepared action unavailable or expired.');
  return row;
}

async function documentOperation(document: IFlatDocument, actor: Actor, tx: MSSQL) {
  return getOperation(id(document['Operation'] || document['operation']), actor, tx);
}

async function execute(method: string, args: Fields, actor: Actor, tx: MSSQL): Promise<Fields> {
  switch (method) {
    case 'list_operations': {
      const query = term(args.query);
      const rows = await tx.manyOrNone<Operation>(operationSelect +
        ' AND (@p1 = N\'\' OR CHARINDEX(@p1,d.description) > 0 OR CHARINDEX(@p1,d.code) > 0) ORDER BY d.description,d.id', [query]);
      return { operations: rows.map(resolveType).filter(operation => allowed(actor, operation)).slice(0, count(args.limit)) };
    }
    case 'get_operation_schema': {
      const operation = await getOperation(id(args.operationId), actor, tx);
      const base = await model(operation, tx);
      const schema = schemaFrom(base.Props(), base);
      return { operation, fields: schema, defaults: exposedValues(base, schema), canCreate: allowed(actor, operation, true) };
    }
    case 'find_operation_references': {
      const operation = await getOperation(id(args.operationId), actor, tx);
      const base = await model(operation, tx);
      const schema = schemaFrom(base.Props(), base);
      const field = schema[term(args.field)];
      const target = args.column ? field?.columns?.[term(args.column)] : field;
      if (!target?.type.startsWith('Catalog.') || !catalogAllowed(target.type, actor)) throw new McpToolError('Reference lookup unavailable.');
      return { references: await tx.manyOrNone(`
        SELECT TOP (CONVERT(int,@p5)) d.id,d.code,d.description FROM dbo.Documents d
        WHERE d.type = @p6 AND d.deleted = 0 AND d.isfolder = 0
          AND (@p7 = N'' OR CHARINDEX(@p7,d.description) > 0 OR CHARINDEX(@p7,d.code) > 0)
          AND ((d.type <> 'Catalog.Company' AND (d.company IS NULL OR (${companyFilter} AND ${contourFilter}))) OR
               (d.type = 'Catalog.Company' AND (@p1 = 1 OR EXISTS (SELECT 1 FROM [rls].[company] a
                WHERE a.company = d.id AND a.[user] = @p2)) AND (@p3 = 1 OR dbo.ContourByCompany(d.id) <> @p4)))
        ORDER BY d.description,d.id`, [...companyArgs(tx), count(args.limit), target.type, term(args.query)]) };
    }
    case 'search_operation_documents': {
      const operation = await getOperation(id(args.operationId), actor, tx);
      const from = searchDate(args.dateFrom);
      const until = searchDate(args.dateTo, true);
      const status = args.status === undefined ? null : args.status;
      if ((from && until && from >= until) || ![null, 'draft', 'posted', 'deleted'].includes(status as any)) {
        throw new McpToolError('Invalid search date range or status.');
      }
      return { documents: await tx.manyOrNone(`
        SELECT TOP (CONVERT(int,@p5)) d.id,d.code,d.description,d.date,d.company,d.posted,d.deleted FROM dbo.Documents d
        WHERE d.type = 'Document.Operation' AND d.isfolder = 0 AND d.Operation = @p6
          AND ${companyFilter} AND ${contourFilter} AND (@p7 IS NULL OR d.company = @p7)
          AND (@p8 = N'' OR CHARINDEX(@p8,d.description) > 0 OR CHARINDEX(@p8,d.code) > 0)
          AND (@p9 IS NULL OR d.date >= @p9) AND (@p10 IS NULL OR d.date < @p10)
          AND (@p11 IS NULL OR (@p11 = 'draft' AND d.posted = 0 AND d.deleted = 0)
            OR (@p11 = 'posted' AND d.posted = 1 AND d.deleted = 0) OR (@p11 = 'deleted' AND d.deleted = 1))
        ORDER BY d.date DESC,d.id`, [...companyArgs(tx), count(args.limit), operation.id, args.companyId ? id(args.companyId) : null,
          term(args.query), from, until, status]) };
    }
    case 'get_operation_document': {
      const document = await getDocument(id(args.documentId), tx);
      const operation = await documentOperation(document, actor, tx);
      const base = await model(operation, tx, document);
      const canChange = allowed(actor, operation, true) && !base.readonly;
      let periodOpen = true;
      try { checkReadonlyPeriod(document.type, document.date, tx.user.roles); } catch { periodOpen = false; }
      return { document: header(document), operation, fields: exposedValues(document, schemaFrom(base.Props(), base)),
        actions: canChange && periodOpen ? available(document) : [] };
    }
    case 'prepare_document_action': {
      const requested = args.action;
      if (typeof requested !== 'string' || !actions.includes(requested) ||
        (requested === 'create' ? !!args.documentId || !args.operationId : !args.documentId || !!args.operationId)) {
        throw new McpToolError('Choose one operation for creation or one existing document for another action.');
      }
      const existing = requested === 'create' ? undefined : await getDocument(id(args.documentId), tx);
      const operation = existing ? await documentOperation(existing, actor, tx) : await getOperation(id(args.operationId), actor, tx);
      const documentId = existing ? id(existing.id) : uuid();
      const input = args.fields === undefined ? {} : fields(args.fields);
      const createdDate = existing ? undefined : new Date(Math.floor(Date.now() / 1000) * 1000);
      const { preview } = await buildAction(actor, tx, requested, operation, existing, documentId, input, createdDate);
      const actionId = uuid();
      await tx.none(`
        INSERT INTO dbo.McpOperationAction
          (id, tenantId, objectId, userId, documentId, operationId, action, expectedVersion, payload, preview, expiresAt)
        VALUES (@p1,@p2,@p3,@p4,@p5,@p6,@p7,@p8,@p9,@p10,DATEADD(minute,15,SYSUTCDATETIME()))`,
      [actionId, actor.tenant, actor.oid, tx.userId(), documentId, operation.id, requested, existing ? version(existing) : null,
        JSON.stringify({ input, createdDate }), JSON.stringify(preview)]);
      return { actionId, preview, confirmation: confirmationFor(requested, !!preview.posted),
        ...(Array.isArray(args.sourceLocations) ? { sourceLocations: args.sourceLocations } : {}) };
    }
    case 'review_action':
    case 'approve_action': {
      const plan = await storedAction(actor, tx, id(args.actionId), method === 'approve_action');
      if (plan.result) throw new McpToolError('Action already applied.');
      if (method === 'approve_action') await tx.none(
        'UPDATE dbo.McpOperationAction SET approvedAt = SYSUTCDATETIME() WHERE id = @p1 AND approvedAt IS NULL', [plan.id]);
      return { preview: JSON.parse(plan.preview.slice(1)), approved: method === 'approve_action' || !!plan.approvedAt };
    }
    case 'apply_document_action': {
      const plan = await storedAction(actor, tx, id(args.actionId), true);
      if (!plan.result && !plan.approvedAt &&
        confirmationFor(plan.action, !!JSON.parse(plan.preview.slice(1)).posted) === 'jetti') {
        throw new McpToolError('Approve the prepared action in Jetti first.');
      }
      const operation = await getOperation(plan.operationId, actor, tx);
      if (plan.result) {
        const document = await getDocument(plan.documentId, tx);
        await documentOperation(document, actor, tx);
        return JSON.parse(plan.result.slice(1));
      }
      const existing = plan.action === 'create' ? undefined : await getDocument(plan.documentId, tx, true);
      if (existing && version(existing) !== plan.expectedVersion) throw new McpToolError('Document changed. Prepare it again.');
      const { input, createdDate } = JSON.parse(plan.payload.slice(1));
      const { document, data, preview } = await buildAction(actor, tx, plan.action, operation, existing, plan.documentId, input,
        createdDate ? new Date(createdDate) : undefined);
      if (JSON.stringify(preview) !== JSON.stringify(JSON.parse(plan.preview.slice(1)))) {
        throw new McpToolError('The proposed result changed. Prepare it again.');
      }
      if (!existing && await tx.oneOrNone('SELECT id FROM dbo.Documents WITH (UPDLOCK, HOLDLOCK) WHERE id = @p1', [plan.documentId])) {
        throw new McpToolError('The prepared document ID is unavailable.');
      }
      const live = await createDocumentServer('Document.Operation', data, tx);
      const schema = schemaFrom(document.Props(), document);
      if (live.id.toLowerCase() !== plan.documentId.toLowerCase() || live.company !== document.company ||
        live.type !== document.type || live.posted !== document.posted || live.deleted !== document.deleted ||
        live['Operation'] !== operation.id ||
        JSON.stringify(exposedValues(live, schema)) !== JSON.stringify(exposedValues(document, schema))) {
        throw new McpToolError('Jetti changed the approved fields while initializing the document.');
      }
      const server = new DocumentServer(live, tx);
      switch (plan.action) {
        case 'create':
        case 'update': await server.save(); break;
        case 'post': await server.post(); break;
        case 'unpost': await server.unPost(); break;
        case 'mark_deleted': await server.setDeleted(true); break;
        case 'restore_deleted': await server.setDeleted(false); break;
        default: throw new McpToolError('Unsupported document action.');
      }
      const persisted = await getDocument(plan.documentId, tx);
      if (persisted.posted !== preview.posted || persisted.deleted !== preview.deleted ||
        id(persisted.company) !== id(preview.company) || id(persisted['Operation'] || persisted['operation']) !== id(operation.id)) {
        throw new McpToolError('Jetti did not reach the approved status.');
      }
      const savedValues = exposedValues(persisted, schema);
      const approvedValues = exposedValues(document, schema);
      for (const name of Object.keys(input)) {
        const saved = name === 'company' ? id(savedValues[name]) : savedValues[name];
        const approved = name === 'company' ? id(approvedValues[name]) : approvedValues[name];
        if (JSON.stringify(saved) !== JSON.stringify(approved)) {
          throw new McpToolError('Jetti did not save the approved value for ' + name + '.');
        }
      }
      const result = { action: plan.action, document: header(persisted) };
      await tx.none(`UPDATE dbo.McpOperationAction SET result = @p2, completedAt = SYSUTCDATETIME(), payload = N'{}', preview = N'{}' WHERE id = @p1`,
        [plan.id, JSON.stringify(result)]);
      return result;
    }
    default: throw new McpToolError('Unknown operation tool.');
  }
}

export async function executeMcpOperation(tenant: string, oid: string, method: string, args: Fields): Promise<Fields> {
  try {
    const actor = await actorFor(tenant, oid);
    let result: Fields = {};
    await actor.db.tx(async tx => { result = await execute(method, args, actor, tx); });
    return result;
  } catch (error) {
    if (error instanceof McpToolError) throw error;
    const code = error instanceof Error && 'code' in error ? String((error as Error & { code: unknown }).code) : 'internal';
    console.error('Jetti MCP operation failed', { code });
    throw new McpToolError('Jetti could not complete this action.');
  }
}
