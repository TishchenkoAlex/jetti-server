-- Run in the selected Jetti database before enabling MCP.
-- Run as a standalone batch with no open transaction.
IF @@TRANCOUNT <> 0 OR (2 & @@OPTIONS) = 2
  THROW 50001, N'Run the MCP migration with no open or implicit transaction.', 1;

BEGIN TRY
  BEGIN TRANSACTION;

  IF OBJECT_ID(N'dbo.McpOperationIdentity', N'U') IS NOT NULL
     OR OBJECT_ID(N'dbo.McpOperationAction', N'U') IS NOT NULL
    THROW 50002, N'An MCP table already exists. Verify its schema before proceeding.', 1;

  CREATE TABLE dbo.McpOperationIdentity (
    tenantId uniqueidentifier NOT NULL,
    objectId uniqueidentifier NOT NULL,
    userId uniqueidentifier NOT NULL,
    CONSTRAINT PK_McpOperationIdentity PRIMARY KEY (tenantId, objectId)
  );

  CREATE TABLE dbo.McpOperationAction (
    id uniqueidentifier NOT NULL PRIMARY KEY,
    tenantId uniqueidentifier NOT NULL,
    objectId uniqueidentifier NOT NULL,
    userId uniqueidentifier NOT NULL,
    documentId uniqueidentifier NOT NULL,
    operationId uniqueidentifier NOT NULL,
    action nvarchar(24) NOT NULL,
    expectedVersion varchar(64) NULL,
    payload nvarchar(max) NOT NULL,
    preview nvarchar(max) NOT NULL,
    expiresAt datetime2(3) NOT NULL,
    approvedAt datetime2(3) NULL,
    completedAt datetime2(3) NULL,
    result nvarchar(max) NULL
  );

  COMMIT TRANSACTION;
END TRY
BEGIN CATCH
  IF XACT_STATE() <> 0
    ROLLBACK TRANSACTION;
  THROW;
END CATCH;

SELECT
  DB_NAME() AS CurrentDatabase,
  OBJECT_ID(N'dbo.McpOperationIdentity', N'U') AS IdentityTable,
  OBJECT_ID(N'dbo.McpOperationAction', N'U') AS ActionTable;
