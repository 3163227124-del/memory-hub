import { allSources as sources } from '../db.js'

type Field = { type: 'string', minLength: number, maxLength: number, enum?: string[] } |
  { type: 'integer', minimum: number, maximum: number, default: number }
type Fields = Record<string, Field>
const text = (maxLength = 256) => ({ type: 'string' as const, minLength: 1, maxLength })
const choices = (...values: string[]): Field => ({ ...text(), enum: values })
const limit: Field = { type: 'integer', minimum: 1, maximum: 100, default: 20 }
const offset: Field = { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 }
const id = text(500)
const project = { project_id: id }
const category = choices('personal', 'project', 'workflow', 'failure', 'task')
const status = choices('active', 'candidate', 'superseded', 'forgotten')
const filters = { ...project, status, category, source: choices(...sources), limit, offset }
const details = { title: text(500), content: text(65536), topic_key: text(), category }
const changes = { id, expected_rev_id: id, reason: text(2048) }

function tool<T extends string>(name: T, description: string, properties: Fields, required: string[] = [], write = false) {
  return {
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: !write, openWorldHint: false }
  }
}

export const tools = [
  tool('memory_search', '全文检索记忆，默认只召回正式记忆。支持一两个中文字，命中会更新使用统计。',
    { query: text(500), ...filters }, ['query']),
  tool('memory_list', '开始工作时只传当前工作目录 cwd，读取已确认且无冲突的全局与本项目记忆摘要。省略 cwd 时按更新时间列出记忆，可用其他条件筛选。', { ...filters, cwd: text(4096) }),
  tool('memory_add', '创建一条记忆和首个版本。省略 project_id 为全局记忆，默认正式。',
    { ...project, ...details, status: choices('active', 'candidate'), reason: changes.reason,
      source_session_id: id, source_message_id: id, source_excerpt: text(2048) }, ['title', 'content'], true),
  tool('memory_update', '编辑记忆并追加版本。至少提供一项修改，可用 expected_rev_id 防止覆盖并行修改。',
    { ...changes, ...details }, ['id'], true),
  tool('memory_supersede', '用同范围的 replacement_id 替代旧记忆。也可同时提供 title 和 content 创建替代项。',
    { ...changes, replacement_id: id, ...details }, ['id'], true),
  tool('memory_conflicts', '查看相互矛盾的记忆及原因，默认仅未解决项。',
    { ...project, status: choices('open', 'resolved', 'dismissed'), limit, offset }),
  tool('project_list', '列出本机项目及其 ID、会话和记忆数量。', { limit, offset }),
  tool('project_resume_pack', '生成指定项目的接续包，包含任务、决策、踩坑和来源。', project, ['project_id']),
  tool('session_search', '在已导入的历史会话中搜索消息片段。',
    { query: text(256), ...project, source: choices(...sources), limit, offset }, ['query']),
  tool('coverage_report', '查看本地数据源覆盖率、脱敏统计和诊断告警。', {})
]

export type Call = { name: typeof tools[number]['name'], args: Record<string, string | number> }

// The same primitive constraints are published by tools/list and enforced before dispatch.
export function parseCall(params: Record<string, unknown>): Call | undefined {
  const tool = tools.find(t => t.name === params.name)
  const { arguments: args = {} } = params
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) return
  const { required, properties } = tool.inputSchema
  if (required.some(key => !Object.hasOwn(args, key))) return
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) return
    const field = properties[key]
    if (field.type === 'integer') {
      if (!Number.isInteger(value) || value < field.minimum || value > field.maximum) return
    } else if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > field.maxLength ||
      (field.enum && !field.enum.includes(value))) return
  }
  const a = args as Call['args']
  if (tool.name === 'memory_list' && a.cwd && Object.keys(a).length !== 1) return
  const changed = Object.keys(details).some(k => Object.hasOwn(a, k))
  if (tool.name === 'memory_update' && !changed) return
  if (tool.name === 'memory_supersede') {
    if (a.replacement_id ? changed || a.replacement_id === a.id : !a.title || !a.content) return
  }
  return { name: tool.name, args: a }
}
