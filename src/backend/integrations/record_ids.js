'use strict';
// Record ids (and coordinates) for action buttons. A list answer shows business
// columns only, so the action planner would have no id to open a record with.
// For a list query compiled by the contract pipeline (FROM [schema].[table] t0,
// no GROUP BY), this re-runs the same SELECT with the root table's primary key
// and its Latitude/Longitude columns added, through the governed SQL tool
// (read-only check, table scope, the integration principal). The extra rows go
// to the action planner only; the user never sees them.
const ID_ALIAS = 'Mã bản ghi (id)';
const LAT_ALIAS = 'Vĩ độ (lat)';
const LNG_ALIAS = 'Kinh độ (lng)';
const MAX_ROWS = 50;
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function rootTable(sql) {
  const match = /\bFROM\s+\[([^\]]+)\]\.\[([^\]]+)\]\s+t0\b/i.exec(sql);
  return match ? { schemaName: match[1], tableName: match[2] } : null;
}

function isCountOnlyQuery(sql) {
  return /\bCOUNT\s*\(/i.test(sql) && !/\bGROUP\s+BY\b/i.test(sql);
}

function executionRecordCount(execution) {
  const rows = Array.isArray(execution?.rows) ? execution.rows : [];
  if (!rows.length) return 0;
  if (rows.length === 1 && typeof execution?.sql === 'string' && isCountOnlyQuery(execution.sql)) {
    const nums = Object.values(rows[0] || {}).map(Number).filter(Number.isFinite);
    if (nums.length && nums.every(value => value === 0)) return 0;
    if (nums.length) return Math.max(...nums);
  }
  return rows.length;
}

// Root tables of SQL executions that actually have records (count > 0), deduplicated in query order.
function activeTables(sqlExecutions = []) {
  const byKey = new Map();
  for (const execution of sqlExecutions) {
    if (typeof execution?.sql !== 'string') continue;
    const count = executionRecordCount(execution);
    if (count <= 0) continue;
    const root = rootTable(execution.sql);
    if (!root) continue;
    const table = `${root.schemaName}.${root.tableName}`;
    const key = table.toLowerCase();
    byKey.set(key, { table, count, execution });
  }
  return [...byKey.values()];
}

// Root table of the newest SQL answer with rows ("dbo.T_RFLicense"), or null: the table whose primary
// key the record buttons carry, used to open the host page that shows that table.
function sourceTable(sqlExecutions = []) {
  const execution = [...sqlExecutions].reverse().find(item => typeof item?.sql === 'string' && executionRecordCount(item) > 0);
  const root = execution ? rootTable(execution.sql) : null;
  return root ? `${root.schemaName}.${root.tableName}` : null;
}

function columnsFor(root, dictionary) {
  const lower = value => String(value || '').toLowerCase();
  const table = dictionary.getGroupedTables().find(item => item.isActive !== false && lower(item.tableName) === lower(root.tableName)
    && lower(item.schemaName || 'dbo') === lower(root.schemaName));
  if (!table) return null;
  const keys = (table.columns || []).filter(column => column.isPrimaryKey);
  if (keys.length !== 1 || !SAFE_NAME.test(keys[0].columnName)) return null;
  const find = pattern => (table.columns || []).find(column => pattern.test(column.columnName) && SAFE_NAME.test(column.columnName))?.columnName || null;
  return { id: keys[0].columnName, lat: find(/^(latitude|lat)$/i), lng: find(/^(longitude|lng|lon)$/i) };
}

// Returns { columns, rows } with the id (and coordinates) added, or null.
async function enrich({ sqlExecutions = [], signal, dictionary = require('../services/dictionary_service'), toolManager = require('../agent').defaultToolManager } = {}) {
  const execution = [...sqlExecutions].reverse().find(item => typeof item?.sql === 'string' && !isCountOnlyQuery(item.sql) && item.rows?.length && item.rows.length <= MAX_ROWS);
  if (!execution) return null;
  const sql = execution.sql.trim();
  if (/\bGROUP\s+BY\b/i.test(sql) || !/^SELECT\s/i.test(sql)) return null;
  const root = rootTable(sql);
  if (!root) return null;
  const names = columnsFor(root, dictionary);
  if (!names) return null;
  const extra = [`t0.[${names.id}] AS [${ID_ALIAS}]`];
  if (names.lat && names.lng) extra.push(`t0.[${names.lat}] AS [${LAT_ALIAS}]`, `t0.[${names.lng}] AS [${LNG_ALIAS}]`);
  const enriched = sql.replace(/^SELECT\s+(TOP\s+\(?\d+\)?\s+)?/i, head => `${head}${extra.join(', ')}, `);
  try {
    const result = await toolManager.executeTool('execute_sql_query', { sql: enriched }, { permissions: ['sql:read'], signal, allowedToolNames: ['execute_sql_query'] });
    if (!result?.success || !Array.isArray(result.result?.rows) || !result.result.rows.length) return null;
    const rows = result.result.rows.slice(0, MAX_ROWS);
    return { columns: Object.keys(rows[0]), rows };
  } catch {
    return null;
  }
}

module.exports = { enrich, rootTable, sourceTable, activeTables, executionRecordCount, ID_ALIAS, LAT_ALIAS, LNG_ALIAS };
