/* =====================================================================================
   3_Export_Procedures.sql  ->  Procedures.csv
   Columns: ProcedureName, SQLStructure, AdditionalInfo
   Read-only, no temp tables. SQL Server 2016+ (any compatibility level).
   Run in the database you want to document, then export the single result set to CSV.
   ===================================================================================== */
-- USE [YourDatabase];

SET NOCOUNT ON;
SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

DECLARE @SchemaList           nvarchar(max) = NULL; -- e.g. N'dbo,sales' (comma separated, no spaces in names). NULL = all schemas
DECLARE @IncludeSchemaInNames bit           = 1;    -- 1 => 'dbo.usp_Load', 0 => 'usp_Load'
DECLARE @IncludeDescriptions  bit           = 1;    -- 1 => append MS_Description extended property
DECLARE @SchemaFilter         nvarchar(max) = N',' + REPLACE(ISNULL(@SchemaList, N''), N' ', N'') + N',';

SELECT
    ProcedureName = CASE WHEN @IncludeSchemaInNames = 1 THEN s.name + N'.' + p.name ELSE p.name END,

    SQLStructure  = ISNULL(m.[definition],
                        N'-- definition unavailable: ' + CASE WHEN m.[object_id] IS NULL THEN N'CLR procedure' ELSE N'encrypted module' END),

    AdditionalInfo = N'Last modified ' + CONVERT(nchar(10), p.modify_date, 120)
        + ISNULL(N'; Parameters: ' + STUFF((
              SELECT N', ' + pr.name + N' ' + ty.name
              FROM sys.parameters AS pr
              JOIN sys.types AS ty ON ty.user_type_id = pr.user_type_id
              WHERE pr.[object_id] = p.[object_id] AND pr.parameter_id > 0
              ORDER BY pr.parameter_id
              FOR XML PATH(N''), TYPE).value(N'(./text())[1]', N'nvarchar(max)'), 1, 2, N''), N'')
        + CASE WHEN m.[definition] IS NULL THEN N'; Definition unavailable (CLR or encrypted), lineage cannot be derived' ELSE N'' END
        + CASE WHEN @IncludeDescriptions = 1 AND d.Descr IS NOT NULL THEN N'; Description: ' + d.Descr ELSE N'' END
FROM sys.procedures AS p
JOIN sys.schemas AS s ON s.[schema_id] = p.[schema_id]
LEFT JOIN sys.sql_modules AS m ON m.[object_id] = p.[object_id]
OUTER APPLY (
    SELECT Descr = REPLACE(REPLACE(REPLACE(CAST(ep.value AS nvarchar(max)), CHAR(13) + CHAR(10), N' '), CHAR(13), N' '), CHAR(10), N' ')
    FROM sys.extended_properties AS ep
    WHERE ep.class = 1 AND ep.major_id = p.[object_id] AND ep.minor_id = 0 AND ep.name = N'MS_Description'
) AS d
WHERE p.is_ms_shipped = 0
  AND (@SchemaList IS NULL OR CHARINDEX(N',' + s.name + N',', @SchemaFilter) > 0)
ORDER BY ProcedureName;
