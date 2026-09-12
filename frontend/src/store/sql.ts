import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface SQLTable {
  name: string
  columns: { name: string; type: string; pk?: boolean; fk?: string }[]
  rowCount: number
}

export interface QueryPlan {
  operation: string
  table?: string
  cost: number
  rows: number
  children: QueryPlan[]
  index?: string
  filter?: string
}

export interface ParsedQuery {
  type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE' | 'UNKNOWN'
  tables: string[]
  columns: string[]
  joins: { type: string; table: string; condition: string }[]
  whereConditions: string[]
  orderBy: string[]
  groupBy: string[]
  limit?: number
  complexity: number
  suggestions: string[]
  estimatedCost: number
}

export interface SortGroupItem {
  expression: string
  direction?: 'ASC' | 'DESC'
  table?: string
  column?: string
  indexed: boolean
  isExpression: boolean
}

export interface SortGroupImpact {
  level: 'info' | 'warning' | 'critical'
  message: string
}

export interface SortGroupAnalysis {
  orderBy: SortGroupItem[]
  groupBy: SortGroupItem[]
  sortRows: number
  sortCost: number
  usesFilesort: boolean
  usesTemporary: boolean
  impacts: SortGroupImpact[]
}

const SCHEMA: SQLTable[] = [
  { name: 'users', rowCount: 50000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'username', type: 'VARCHAR(50)' },
    { name: 'email', type: 'VARCHAR(100)' }, { name: 'created_at', type: 'TIMESTAMP' },
    { name: 'status', type: 'ENUM' }
  ]},
  { name: 'orders', rowCount: 200000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'user_id', type: 'INT', fk: 'users.id' },
    { name: 'product_id', type: 'INT', fk: 'products.id' }, { name: 'amount', type: 'DECIMAL' },
    { name: 'status', type: 'VARCHAR(20)' }, { name: 'created_at', type: 'TIMESTAMP' }
  ]},
  { name: 'products', rowCount: 10000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(200)' },
    { name: 'price', type: 'DECIMAL' }, { name: 'category_id', type: 'INT', fk: 'categories.id' },
    { name: 'stock', type: 'INT' }
  ]},
  { name: 'categories', rowCount: 100, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(50)' },
    { name: 'parent_id', type: 'INT' }
  ]},
]

function parseSQL(sql: string): ParsedQuery {
  const up = sql.toUpperCase().trim()
  const type = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE'].find(t => up.startsWith(t)) as ParsedQuery['type'] || 'UNKNOWN'
  const tables = Array.from(sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+([a-zA-Z_]\w*)/gi)).map(m => m[1].toLowerCase())
  const columns = type === 'SELECT' ? (sql.match(/SELECT\s+([\s\S]*?)\s+FROM/i)?.[1]?.split(',').map(s => s.trim()) || []) : []
  const joins = Array.from(sql.matchAll(/(LEFT|RIGHT|INNER|OUTER|CROSS|FULL)?\s*JOIN\s+([a-zA-Z_]\w*)\s+ON\s+([^JOIN|WHERE|GROUP|ORDER|LIMIT]+)/gi)).map(m => ({ type: (m[1] || 'INNER').trim(), table: m[2], condition: m[3].trim() }))
  const whereMatch = sql.match(/WHERE\s+([\s\S]*?)(?:GROUP|ORDER|LIMIT|$)/i)
  const whereConditions = whereMatch ? whereMatch[1].split(/\s+AND\s+|\s+OR\s+/i).map(s => s.trim()).filter(Boolean) : []
  const orderBy = Array.from(sql.match(/ORDER\s+BY\s+([\s\S]*?)(?:LIMIT|$)/i)?.[1]?.split(',').map(s => s.trim().replace(/;+\s*$/, '')).filter(Boolean) || [])
  const groupBy = Array.from(sql.match(/GROUP\s+BY\s+([\s\S]*?)(?:HAVING|ORDER|LIMIT|$)/i)?.[1]?.split(',').map(s => s.trim().replace(/;+\s*$/, '')).filter(Boolean) || [])
  const limitMatch = sql.match(/LIMIT\s+(\d+)/i)
  const limit = limitMatch ? parseInt(limitMatch[1]) : undefined

  const complexity = tables.length + joins.length * 2 + whereConditions.length + orderBy.length + groupBy.length + (sql.includes('DISTINCT') ? 3 : 0) + (sql.includes('HAVING') ? 2 : 0)
  const estimatedCost = tables.reduce((sum, t) => { const tbl = SCHEMA.find(s => s.name === t); return sum + (tbl?.rowCount || 1000) }, 0) * (joins.length + 1) / (limit || 100)

  const suggestions: string[] = []
  if (joins.length > 3) suggestions.push('连接表过多（>3），考虑分解查询')
  if (!whereConditions.length && type === 'SELECT') suggestions.push('无 WHERE 条件，将扫描全表')
  if (sql.includes('SELECT *')) suggestions.push('避免 SELECT *，明确指定列名')
  if (sql.toUpperCase().includes("LIKE '%")) suggestions.push("前缀通配符 LIKE '%...' 无法使用索引")
  if (!limit && type === 'SELECT') suggestions.push('建议添加 LIMIT 限制结果集大小')

  return { type, tables, columns, joins, whereConditions, orderBy, groupBy, limit, complexity, suggestions, estimatedCost: Math.round(estimatedCost) }
}

const SQL_KEYWORDS = new Set(['on', 'where', 'group', 'order', 'limit', 'having', 'set', 'values', 'left', 'right', 'inner', 'outer', 'cross', 'full', 'join', 'as'])

function parseAliases(sql: string): Record<string, string> {
  const map: Record<string, string> = {}
  for (const m of sql.matchAll(/(?:FROM|JOIN)\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?/gi)) {
    const table = m[1].toLowerCase()
    map[table] = table
    if (m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase())) map[m[2].toLowerCase()] = table
  }
  return map
}

function resolveSortGroupItem(raw: string, parsed: ParsedQuery, aliases: Record<string, string>, withDirection: boolean): SortGroupItem {
  const dirMatch = withDirection ? raw.match(/\s+(ASC|DESC)$/i) : null
  const direction = dirMatch ? (dirMatch[1].toUpperCase() as 'ASC' | 'DESC') : undefined
  const expression = dirMatch ? raw.replace(/\s+(ASC|DESC)$/i, '').trim() : raw
  const parts = expression.split('.').map(s => s.trim())
  let table: string | undefined
  let column: string | undefined
  if (parts.length === 2 && !/[()]/.test(expression)) {
    table = aliases[parts[0].toLowerCase()] || parts[0].toLowerCase()
    column = parts[1].toLowerCase()
  } else if (parts.length === 1 && /^\w+$/.test(parts[0])) {
    column = parts[0].toLowerCase()
    table = parsed.tables.find(t => SCHEMA.find(s => s.name === t)?.columns.some(c => c.name === column))
  }
  const col = table && column ? SCHEMA.find(s => s.name === table)?.columns.find(c => c.name === column) : undefined
  // 无法解析到 Schema 列的视为表达式/别名（如聚合函数、SELECT 别名），不可走索引
  const isExpression = !col
  return { expression, direction, table, column, indexed: !!(col?.pk || col?.fk), isExpression }
}

function analyzeSortGroup(sql: string, parsed: ParsedQuery): SortGroupAnalysis {
  const aliases = parseAliases(sql)
  const orderBy = parsed.orderBy.map(e => resolveSortGroupItem(e, parsed, aliases, true))
  const groupBy = parsed.groupBy.map(e => resolveSortGroupItem(e, parsed, aliases, false))

  // 估算进入排序/分组阶段的行数（与执行计划相同的启发式：有 WHERE 按 10% 选择率，JOIN 后减半）
  const scanRows = parsed.tables.map(t => Math.round((SCHEMA.find(s => s.name === t)?.rowCount || 1000) * (parsed.whereConditions.length ? 0.1 : 1)))
  const sortRows = parsed.joins.length ? Math.round((scanRows[0] || 0) * 0.5) : (scanRows[0] || 0)

  const impacts: SortGroupImpact[] = []
  const usesFilesort = orderBy.length > 0 && orderBy.some(i => !i.indexed)
  const usesTemporary = groupBy.length > 0 && groupBy.some(i => !i.indexed)

  if (orderBy.length) {
    const nonIndexed = orderBy.filter(i => !i.indexed)
    if (nonIndexed.length) {
      impacts.push({ level: 'critical', message: `排序字段 ${nonIndexed.map(i => i.expression).join('、')} 无索引可用，将产生文件排序（Using filesort），约需排序 ${sortRows.toLocaleString()} 行` })
    } else {
      impacts.push({ level: 'info', message: '排序字段均可命中索引，可利用索引有序性避免额外排序' })
    }
    if (orderBy.some(i => i.isExpression)) {
      impacts.push({ level: 'warning', message: '对表达式/聚合别名排序无法使用索引，考虑生成列或物化结果' })
    }
    if (orderBy.length > 1 && new Set(orderBy.map(i => i.direction || 'ASC')).size > 1) {
      impacts.push({ level: 'warning', message: 'ORDER BY 混合使用 ASC/DESC，部分数据库版本无法利用索引有序性' })
    }
    if (parsed.limit && parsed.limit < sortRows) {
      impacts.push({ level: 'info', message: `配合 LIMIT ${parsed.limit} 可使用优先队列（Top-N）优化，内存中仅需维护 ${parsed.limit} 行` })
    } else if (!parsed.limit) {
      impacts.push({ level: 'warning', message: `ORDER BY 未配合 LIMIT，需对全部约 ${sortRows.toLocaleString()} 行结果排序，内存开销大` })
    }
  }

  if (groupBy.length) {
    const nonIndexed = groupBy.filter(i => !i.indexed)
    if (nonIndexed.length) {
      impacts.push({ level: 'critical', message: `分组字段 ${nonIndexed.map(i => i.expression).join('、')} 无索引，可能创建临时表（Using temporary）完成分组聚合` })
    } else {
      impacts.push({ level: 'info', message: '分组字段均可命中索引，可按索引顺序流式分组（loose index scan）' })
    }
    if (orderBy.length) {
      const g = groupBy.map(i => i.column || i.expression).join(',')
      const o = orderBy.map(i => i.column || i.expression).join(',')
      if (g !== o) impacts.push({ level: 'warning', message: 'GROUP BY 与 ORDER BY 字段不一致，分组结果需再次排序；若不需要有序结果可使用 ORDER BY NULL' })
    } else {
      impacts.push({ level: 'info', message: 'MySQL 中 GROUP BY 会隐式按分组字段排序，如不需要有序结果可添加 ORDER BY NULL 避免' })
    }
  }

  const topN = parsed.limit && parsed.limit < sortRows ? parsed.limit : sortRows
  const sortCost = orderBy.length ? Math.round(sortRows * Math.log2(Math.max(2, topN)) * 0.01) : 0

  return { orderBy, groupBy, sortRows, sortCost, usesFilesort, usesTemporary, impacts }
}

function buildPlan(parsed: ParsedQuery): QueryPlan {
  if (parsed.tables.length === 0) return { operation: 'EMPTY', cost: 0, rows: 0, children: [] }
  const tableScans: QueryPlan[] = parsed.tables.map(t => {
    const tbl = SCHEMA.find(s => s.name === t)
    return { operation: parsed.whereConditions.length > 0 ? 'Index Scan' : 'Seq Scan', table: t, cost: (tbl?.rowCount || 1000) * 0.01, rows: Math.round((tbl?.rowCount || 1000) * (parsed.whereConditions.length > 0 ? 0.1 : 1)), children: [], index: parsed.whereConditions.length > 0 ? 'idx_' + t + '_id' : undefined }
  })
  let node: QueryPlan = tableScans.length === 1
    ? tableScans[0]
    : { operation: 'Hash Join', cost: tableScans.reduce((s, n) => s + n.cost, 0) * 1.5, rows: Math.round(tableScans[0].rows * 0.5), children: tableScans, filter: parsed.joins[0]?.condition }
  if (parsed.groupBy.length) {
    node = { operation: 'Hash Aggregate', cost: node.cost * 1.15, rows: Math.max(1, Math.round(node.rows * 0.2)), children: [node], filter: 'GROUP BY ' + parsed.groupBy.join(', ') }
  }
  if (parsed.orderBy.length) {
    node = { operation: 'Sort', cost: node.cost * 1.2, rows: node.rows, children: [node], filter: 'ORDER BY ' + parsed.orderBy.join(', ') }
  }
  if (node === tableScans[0]) {
    node = { operation: 'Result', cost: node.cost, rows: node.rows, children: [node] }
  }
  return node
}

export const SQL_TEMPLATES = [
  { name: '基础查询', sql: `SELECT id, username, email
FROM users
WHERE status = 'active'
LIMIT 100;` },
  { name: '多表JOIN', sql: `SELECT u.username, o.id AS order_id, p.name AS product, o.amount
FROM users u
INNER JOIN orders o ON u.id = o.user_id
INNER JOIN products p ON o.product_id = p.id
WHERE o.status = 'completed'
ORDER BY o.created_at DESC
LIMIT 50;` },
  { name: '聚合分析', sql: `SELECT c.name AS category, COUNT(o.id) AS order_count, SUM(o.amount) AS revenue, AVG(o.amount) AS avg_amount
FROM categories c
LEFT JOIN products p ON c.id = p.category_id
LEFT JOIN orders o ON p.id = o.product_id
GROUP BY c.id, c.name
HAVING COUNT(o.id) > 10
ORDER BY revenue DESC;` },
  { name: '子查询', sql: `SELECT username, email
FROM users
WHERE id IN (
  SELECT DISTINCT user_id
  FROM orders
  WHERE amount > 1000
  AND created_at >= '2024-01-01'
)
ORDER BY username;` },
  { name: '全表扫描', sql: `SELECT *
FROM orders
WHERE YEAR(created_at) = 2024;` },
]

export const SCHEMA_TABLES = SCHEMA

export const useSQLStore = defineStore('sql', () => {
  const sql = ref(SQL_TEMPLATES[0].sql)
  const parsed = ref<ParsedQuery | null>(null)
  const plan = ref<QueryPlan | null>(null)
  const sortGroup = ref<SortGroupAnalysis | null>(null)
  const activeSchema = ref<SQLTable | null>(null)

  function analyze() {
    parsed.value = parseSQL(sql.value)
    sortGroup.value = analyzeSortGroup(sql.value, parsed.value)
    plan.value = buildPlan(parsed.value)
  }

  const complexityLabel = computed(() => {
    const c = parsed.value?.complexity || 0
    if (c <= 2) return { label: '简单', color: 'text-green-400' }
    if (c <= 5) return { label: '中等', color: 'text-yellow-400' }
    if (c <= 8) return { label: '复杂', color: 'text-orange-400' }
    return { label: '非常复杂', color: 'text-red-400' }
  })

  return { sql, parsed, plan, sortGroup, activeSchema, complexityLabel, analyze }
})
