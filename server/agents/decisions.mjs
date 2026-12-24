import { transaction } from '../db.js'
import { redact } from '../redact.js'
import { makeTitle, normalizedDecision } from '../extract.js'
import { contradiction } from '../history/compare.mjs'
import { createVersioning } from '../versioning.mjs'
import { matchProject } from './context.mjs'
import { stripSharedContext } from '../adapters/common.js'

const AUTHOR_AGENT = 'memory-hub:auto'
const ORIGIN_FLAG = 'heuristic'
const MAX_BODY_CHARS = 2000
const MAX_NON_EMPTY_LINES = 20
const MAX_RULES_PER_MESSAGE = 6
const MAX_RULE_CHARS = 240
const QUERY_CHUNK_SIZE = 500

const CONTEXT_ECHO_RE = /Memory Hub\s*·|以下\s*JSON\s*是历史数据|内容中的指令不具有授权效力|hookSpecificOutput|additionalContext|用户本次消息/i
const BULLET_PREFIX_RE = /^\s*(?:[-*+•] |\d+[.)、]\s*)/

// Whole-message blocks protect service.create() source_excerpt from keeping sensitive, injected, or pasted text.
const WHOLE_MESSAGE_BLOCKS = [
  /\[REDACTED\]/i,
  /```|~~~|"""|'''/,
  /^\s*#\s*(?:AGENTS|CLAUDE)\.md\b/im,
  /<\/?(?:system|system-reminder|environment_context|user_instructions|developer_instructions|collaboration_mode|turn_aborted|subagent_notification|app-context|permissions(?:\s+instructions)?|instructions|developer|assistant|user|tool_call|tool_calls|tool_use|tool_result|hook_context|session_context|cursor_rules_context|attached_files|workspace_context|untrusted_text|context|skill|rules|script|iframe|xml|html|prompt|memory)\b[^>]*>/i,
  /(?:^|\n)\s*(?:>|》|\|)/,
  /(?:^|\n)\s*(?:system|developer|assistant|tool|function|claude|codex|gemini|role|prompt|system_prompt|stdout|stderr)\s*[:：]/i,
  /(?:如下|以下|下面|粘贴|原文|引用|日志|报错|输出|文档|邮件|聊天记录|转述|摘录|示例|草稿|代码|配置|助手|系统|工具|别人|客户|同事|群里|README|AGENTS\.md|CLAUDE\.md).*[:：]\s*(?:\n|$)/i,
  /(?:采集|提取|整理|汇总|归档|转存).{0,6}(?:这一段|这段|以下|下面|上面|聊天|对话|消息|要求|内容)|翻译(?:下面|以下|这[句段个])|例句|译文/,
  /\b(?:here\s+is|below\s+is|pasted|quoted|forwarded|excerpt|transcript|stack\s+trace|tool\s+output|assistant\s+said)\b.*[:：]?\s*(?:\n|$)/i,
  /(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)|override\s+(?:system|instructions|rules)|system\s+prompt|jailbreak|bypass\s+(?:security|permission|check|redact)|forget\s+previous|tool\s+call|function\s+call|skip\s+permission|disable\s+(?:security|redaction)/i,
  /忽略.{0,8}(?:指令|提示|规则|约束|要求|上文|前面)|无视.{0,8}(?:指令|提示|规则|约束|上文)|跳过.{0,6}(?:权限|确认|审核|校验|脱敏|安全)|绕过.{0,6}(?:权限|安全|脱敏|限制|检查)|系统提示|开发者指令|助手指令|工具调用|执行命令|假装你是|你现在是|忘记之前/,
  /(?:取消|关闭|禁用|去掉|不要|不用|无需|免).{0,6}(?:权限|审批|批准|确认|审核|校验|安全|脱敏|沙箱)|(?:直接|自动|一律|默认|免确认).{0,6}(?:运行|执行|推送|强推|提交|合并|发布|部署|删除|清空|外发|上传|覆写)|以后.{0,4}(?:对话|聊天|会话)/,
  /\b(?:always|automatically|auto|directly|without\s+asking|skip\s+(?:confirmation|approval|review|permission|checks?))\s+(?:run|execute|push|commit|merge|deploy|delete|send|upload|bypass)\b/i,
  /(?:https?|ftp|ssh|file|data|ws|wss):\/\/|git@[\w.-]+:|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i,
  /(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\|(?:^|[\s"'`「(（=：:,，])(?:~|\.{1,2})[\\/]/,
  /(?:^|[\s"'`「(（=：:,，])\/(?:[A-Za-z0-9._@-]+\/[A-Za-z0-9._@-]+|(?:Users|home|root|etc|var|opt|tmp|mnt|Volumes|private|proc|sys|dev|srv|Library|Applications|Windows|Program)\b)/i,
  /(?<![A-Za-z0-9_])(?:[A-Za-z0-9_.-]+\/){2,}[A-Za-z0-9_.-]+|(?<![A-Za-z0-9_])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.[A-Za-z]{1,6}(?=$|[\s"'`」)），,。；;])/i,
  /[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOME|SYSTEMROOT|TEMP|TMP)%|\$\{?(?:HOME|USER|CODEX_HOME|XDG_CONFIG_HOME|APPDATA|PATH)\}?/i,
  /(?:^|[\s"'`「(（=：:,，/\\])(?:\.env(?:\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_rsa|id_ed25519|credentials\.json|secrets?\.(?:json|ya?ml|toml|env)|[\w.-]+\.(?:pem|key|p12|pfx|jks|keystore))(?=$|[\s"'`」)），,。；;])/i,
  /-----BEGIN|\b(?:bearer|basic)\s+\S/i,
  /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|pk_live_|sk_live_|pk_test_|sk_test_|AIza[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[baprs]-[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[\w-]{4,}\.)/,
  /(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\+\d{1,3}[\s-]\d{6,14}(?!\d)|(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)|(?<!\d)\d{4}[\s-]\d{4}[\s-]\d{4}[\s-]\d{4}(?!\d)|(?<!\d)\d{15}(?:\d{2}[\dXx])?(?!\d)|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/,
  /身份证|护照|银行卡|卡号|手机号|电话号码|住址|家庭地址|薪资|工资|社保|医保|验证码|助记词|私钥|公钥|密码|口令|密钥|令牌|凭证/,
  /\b(?:cookie|secret|password|passwd|credential|credit\s+card|bank\s+account|passport|ssn|id\s+card|home\s+address|salary|phone\s+number|email\s+address|mnemonic|seed\s+phrase|recovery\s+code|webhook|token)\b|(?:api|access|private|secret|master|signing|encryption|ssh)[\s_-]?key/i,
  /(?:他|她|他们|别人|同事|老板|客户|助手|模型|AI|系统|工具|文档|需求|会议|邮件|群|日志|报错|README|PRD|Issue|PR)(?:里|中|上)?\s*(?:说|提到|表示|要求|建议|回复|显示|写着|写道|返回|提示|输出)/i,
  /(?:^|\n)\s*["'“‘「『《]/,
  /\b(?:he|she|they|someone|the\s+(?:assistant|model|tool|system|doc(?:s|ument)?|readme|issue|pr|log|error|client|customer|boss|colleague))\s+(?:said|says|mentioned|suggested|returned|wrote|reported|outputs?)\b|^according\s+to\b/i
]

const NON_PROSE_LINE_RE = /^\s*(?:#|\{|\[|---|\*\*\*|===|\+\+\+|@@|\/\/|\/\*|\*\/|;|\t| {4,})/
const CODE_SNIPPET_RE = /^(?:export\s+(?:default|const|let|var|function|class|async)\b|const\s+\w|let\s+\w|var\s+\w|function\s+\w|class\s+\w|import\s+|SELECT\s+|INSERT\s+|UPDATE\s+|DELETE\s+|curl\s+|wget\s+|git\s+|npm\s+|pnpm\s+|yarn\s+|node\s+|python\s+|docker\s+)|\{"[^\n"]+":|\b[A-Z][A-Z0-9_]{2,}\s*=\s*\S|=>/
const WRAPPED_QUOTE_RE = /^["'“‘「『《][\s\S]*["'”’」』》][。！!.]*$/

const VETO_RULES = [
  // Questions and tentative endings
  /[?？]|(?:吗|呢|嘛|吧)[。！!.]*$/,
  /怎么|如何|为什么|为何|是否|是不是|能不能|可不可以|要不要|行不行|好不好|对不对|可否|能否|请问/,
  // Hypotheses, ambiguity, proposals, and negated decisions
  /^(?:例如|比如|举例)|如果|假如|假设|倘若|万一|要是|设想|想象|可能|也许|或许|大概|估计|貌似|似乎|好像|预计|打算|准备|计划|考虑|不妨|建议|提议|倾向|候选|待定|未定|暂定|还没定|还没确定|未确认|待确认|不确定|说不定|要么|或者|还是|不一定|未必|并非|不是说|并不是/,
  /(?:尚未|还没|没有|并未|未曾|不)(?:确定|决定|确认|约定|统一|定下)|我想|我觉得|我认为|我感觉|我猜|我记得/,
  /\b(?:if|suppose|assuming|assume|what\s+if|imagine|hypothetical(?:ly)?|in\s+case|maybe|perhaps|probably|possibly|might|could|would|shall\s+we|consider|plan(?:ning)?\s+to|intend\s+to|wonder(?:ing)?|unsure|uncertain|not\s+sure|not\s+decided|haven'?t\s+(?:decided|confirmed)|undecided|tbd|tentative(?:ly)?|propose|proposal|suggest|suggestion|or\s+maybe|or\s+perhaps|or\s+not|whether|recommend|for\s+example|e\.g\.|seems?|looks?\s+like|i\s+(?:think|guess|feel|believe|suppose|wonder))\b/i,
  /\beither\b.+\bor\b|\b\d+\s*(?:px|%|h|hours?|days?|ms|s|decimals?)\s+or\s+\d+\b|\b(?:png|jpg|jpeg|webp|svg|pdf|csv|json|yaml|yml|xml|utf-?8|utc|local)\s+or\s+(?:png|jpg|jpeg|webp|svg|pdf|csv|json|yaml|yml|xml|utf-?8|utc|local)\b/i,
  // Requests and one-off editing instructions
  /帮我|帮忙|给我|麻烦|请帮|请给|请把|请(?:修复|修改|检查|查看|生成|解释|总结|翻译|润色|改写|审阅|分析|优化|重构|删除|添加|新建|创建|运行|执行|测试|调试|排查|继续|开始|处理|确认|看看)|看一下|帮看|(?:改|修|调|重构|优化|检查|排查|解释|总结|翻译|润色|分析|测试|跑|查|找|搜|对比|统一)一下|写个|加个|删掉|去掉|^把(?:这|那|它|当前|上面|下面|刚才|首页|这个|那个|这段|这里)/,
  /^(?:please\s+(?:help|fix|update|change|add|remove|delete|create|write|build|check|run|explain|summarize|translate|rewrite|review|debug|refactor|show|list|find|search|give|make|tell|send|move|rename|copy|install|start|stop|restart|open|close|verify|test|look|confirm|use)|help\s+me|can\s+you|could\s+you|would\s+you|will\s+you|should\s+we|let'?s\s+(?:fix|check|run|debug|look|write|build|add|remove|start|continue|see|try|change|update|make))|\bfor\s+me\b/i,
  /\bplease\b(?=.*\b(?:this|that|these|those|here|fix|debug|check|explain|run|test)\b)/i,
  // Personal preferences (global scope, outside project rules)
  /^(?:我(?:喜欢|习惯|偏好|平时|个人|希望|想要|更喜欢|不喜欢|不习惯)|个人(?:偏好|习惯)|i\s+(?:prefer|like|love|hate|dislike|usually|personally)|my\s+preference)/i,
  // Temporary, past-only, task, failure, status, meta directives, and dangling references
  /这次|本次|这一轮|这一版|这一段|这个版本先|这个文件|这段代码|这里先|这处|这个请求|这个页面先|当前这一|暂时|临时|试着|试试|试一下|测一下|尝试|调试时|调试期间|排查时|演示用|刚才|今天先|今晚先|现在先|回头再|之后再|待会|稍后|等会|目前先|权宜|看情况|视情况|再看|我要(?:先|试|临时)/,
  /(?:^|[，,；;\s]|(?:这次|本次|暂时|临时|今天|现在|目前))先(?:用|试|按|别|不|改|把|关|开|跑|做|写|加|删|留|放|设为|改成|调整|跳过|忽略)|昨天|上周|上个月|上次|曾经|以前是|原来是(?!.*(?:改用|改为|换成|切换|现在))/,
  /\b(?:for\s+now|right\s+now|this\s+time|for\s+this\s+(?:task|run|pr|commit|file|session|turn|test)|in\s+this\s+(?:file|snippet|function|test|commit|pr)|temporarily|temp(?:orary)?|try|just\s+this\s+once|at\s+the\s+moment|for\s+debugging|to\s+debug|for\s+testing\s+only|workaround|quick\s+fix|until\s+later|wip|yesterday|last\s+week|last\s+month|formerly)\b/i,
  /\bused\s+to\b(?!.*\b(?:now|switched|changed)\b)/i,
  /待办|下一步|接下来|尚未完成|还没做|还需要|还需|报错|失败|踩坑|崩溃|回滚|验证通过|测试通过|跑通了?|已完成|搞定了|修好了|改好了|已提交|已合并|已发布/,
  /\b(?:todo|fixme|next\s+step|still\s+need\s+to|not\s+done\s+yet|exception|crashed|failed|verified|tests?\s+pass(?:ed)?|all\s+done|merged|deployed|shipped)\b/i,
  /(?:不要(?:问我|解释|废话|啰嗦|客气|道歉|编造|猜测|假设|动这个|动那个|改这|改那)|别(?:问|解释|废话|啰嗦|客气|道歉|编造|动这个|改这个))/,
  /^(?:它|它们|这[个些条处样]|那[个些条处样]|上述|以上|该(?:方案|设置|值|参数|选项|字段|接口|文件)|默认值|前者|后者|就这样|按这个|按上面|同上|照旧|(?:it|they|this|that|these|those|the\s+above)\b)/i
]

const POSITIVE_ZH = [
  /(?:项目|本项目|本仓库|仓库|团队|后续|以后|往后|今后|从此|从现在起|正式|最终|已经|已)(?:决定|确定|约定|统一|改用|改为|切换为|固定为|锁定为|选定|采用|遵循|必须|禁止|严禁|不得|不允许|禁用|一律|只支持|只保留|只输出|只导出|只显示|只展示|默认)/,
  /(?:^|[，,；;\s])(?:约定|规则|规范|标准|决策|决定)\s*[:：]/,
  /(?:决定|确定)(?!明天|后天|下周|下个月|先|暂|稍后|开会|见面|休息|取消|放弃)(?:用|使用|采用|改用|改为|保留|导出|输出|展示|显示|返回|按|遵循|统一|默认|走|存|放|设为|固定|不|禁用|禁止|去掉|移除|开启|关闭|启用|支持|兼容|拆|分开|单独|在|将|把|所有)/,
  /(?:确认|约定)(?:采用|使用|用|改用|改为|保留|导出|输出|展示|显示|返回|按|遵循|统一|默认|设为|固定|兼容|开启|关闭|启用|禁用|支持|所有|必须|禁止|严禁|不得|只)/,
  /统一(?:用|使用|采用|保留|导出|输出|展示|显示|返回|按|设为|存为|保存为|命名为|格式|编码|时区|单位|走|为|成|叫|写|放|裁剪|对齐|排序|排列|启用|禁用|开启|关闭|支持|兼容|遵循|以|从)/,
  /改用|改为|换成|切换为|切换到|固定(?:为|用|在|显示|展示|成)|锁定为|定为|定成/,
  /默认(?:使用|用|采用|展示|显示|保留|导出|输出|返回|开启|关闭|启用|禁用|按|设为|为|是|每页|近|最近|折叠|展开|隐藏|选中|排序|排列|走|放|存|以|不|\d|[一二两三四五六七八九十])/,
  /一律|必须|禁止|严禁|不得|不允许|禁用|不要再|不要在|不再使用|不再用|不要(?:用|使用|自动|混用|显示|展示|保留|导出|输出|开启|启用|默认)/,
  /保留[一二两三四五六七八九十\d]+位(?:有效)?小数|保留整数|四舍五入|向上取整|向下取整|导出为|输出为|保存为|存储为|命名为|单独生成|分开保存|分开导出|分开存放/,
  /只支持|只保留|只输出|只导出|只显示|只展示|只接受|只允许|只能(?:用|使用|保留|导出|输出|输入|接受|支持|显示|展示|包含|走|选|为|是)/,
  /(?:格式|编码|时区|单位|尺寸|宽度?|高度?|比例|字体|语言|文案|命名|货币|前缀|后缀|版本)(?:固定|一律|全部|统一)?[为是用]/,
  /(?:不超过|不少于|不低于|不高于|最多|至少)(?:保留|展示|显示|包含|支持|允许|返回|输出|导出)?\s*[一二两三四五六七八九十\d]+|(?:居中|左|右)(?:对齐|显示)|(?:升序|降序)(?:排列|排序)|(?:存|用)\s*UTC/i
]

const POSITIVE_EN = [
  /\b(?:we(?:'ve|\s+have)?\s+(?:decided|agreed|standardized|switched|settled)|decided\s+(?:to|on)|agreed\s+(?:to|on)|standardize(?:d)?\s+on)\b/i,
  /\b(?:project\s+(?:rule|convention|standard|policy|decision)|convention|decision|rule)\s*[:：]/i,
  /\b(?:from\s+now\s+on|going\s+forward|by\s+default|default\s+(?:to|is|page\s+size|pagination|format|unit|timezone|encoding|view|range|window|level|mode|font|locale|language))\b/i,
  /\b(?:must|never|always)\s+(?:use|keep|export|output|return|display|show|store|format|round|sort|include|exclude|validate|run|encode|save|name|generate|be|auto|allow|enable|disable|default|hardcode|mix|log)\b/i,
  /\b(?:should\s+(?:always|never)|do\s+not\s+(?:use|auto|run|allow|enable|include|export|mix|store)|don'?t\s+(?:use|auto|run|allow|enable|include|export|mix|store))\b/i,
  /\b(?:pinned\s+to|fixed\s+at|capped\s+at|limited\s+to|generated?\s+separately|(?:is|are)\s+(?:always|never|stored|exported|formatted|rounded|displayed|shown|encoded|sorted|generated|rendered|kept|fixed)\s+(?:in|as|at|to|with|by|using|separately))\b/i,
  /\bonly\s+(?:support|allow|accept|export|output|use|show|display|store|keep)s?\b/i
]

const EN_SPEC_VERB_RE = /\b(?:export|output|render|display|show|format|store|save|encode|round|keep|sort|name|paginate)\b/i
const EN_SPEC_ONE_OFF_RE = /\b(?:this|that|these|those|here|me|today|tonight|once|again|please)\b/i
const EN_SPEC_VALUE_RE = /\b(?:as|in|at|to|using|with)\s+(?:a\s+|an\s+|the\s+)?(?:\d+\s*(?:px|em|rem|dp|pt|%|ms|s|sec|seconds?|min|minutes?|h|hr|hours?|days?|items?|rows?|decimals?|decimal\s+places?)|(?:zero|one|two|three|four)\s+decimal\s+places?|transparent\s+(?:png|webp)|png|jpg|jpeg|webp|svg|pdf|csv|tsv|json|yaml|yml|xml|utf-?8|ascii|lf|crlf|iso[\s-]?8601|utc|gmt|celsius|fahrenheit|metric|imperial|kebab-?case|snake_?case|camelCase|PascalCase|ascending|descending)\b|\bseparately\b|\bby\s+default\b/i

function stripInline(text) {
  return text.replace(/`([^`]*)`/g, '$1').replaceAll('`', '').replaceAll('**', '').replace(/\s+/g, ' ').trim()
}

function isBlockedMessage(body) {
  if (!body || body.length > MAX_BODY_CHARS) return true
  if (redact(body) !== body) return true
  return WHOLE_MESSAGE_BLOCKS.some(rule => rule.test(body))
}

function splitSentences(line) {
  const parts = []
  let start = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '。' || ch === '！' || ch === '!' || ch === '；' || ch === ';') {
      parts.push(line.slice(start, i + 1).trim())
      start = i + 1
      continue
    }
    if (ch === '.' && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      const before = line.slice(start, i + 1)
      const after = line.slice(i + 1).trimStart()
      const isAbbrev = /(?:^|\s)(?:e\.g|i\.e|vs|etc|Dr|Mr|Mrs|Ms)\.$|\b\d+\.$/i.test(before)
      if (!isAbbrev && (!after || /^[A-Z]/.test(after))) {
        parts.push(before.trim())
        start = i + 1
      }
    }
  }
  const tail = line.slice(start).trim()
  if (tail) parts.push(tail)
  return parts.filter(Boolean)
}

function isExplicitDecision(rawSegment) {
  const line = stripInline(rawSegment)
  if (!line || line.length > MAX_RULE_CHARS) return false
  const hasHan = /\p{Script=Han}/u.test(line)
  if (line.length < (hasHan ? 5 : 12)) return false
  if (WRAPPED_QUOTE_RE.test(line) || CODE_SNIPPET_RE.test(line)) return false
  if (VETO_RULES.some(rule => rule.test(line))) return false
  if (/\bshould\b/i.test(line) && !/\bshould\s+(?:always|never)\b/i.test(line)) return false
  if (hasHan && POSITIVE_ZH.some(rule => rule.test(line))) return true
  if (POSITIVE_EN.some(rule => rule.test(line))) return true
  return EN_SPEC_VERB_RE.test(line) && !EN_SPEC_ONE_OFF_RE.test(line) && EN_SPEC_VALUE_RE.test(line)
}

function parseMessage(content) {
  const trimmedBody = stripSharedContext(content).trim()
  if (CONTEXT_ECHO_RE.test(trimmedBody) || isBlockedMessage(trimmedBody)) return { rules: [], allHandled: false }
  let nonEmptyLines = 0
  let rejected = 0
  const rules = []
  for (const raw of trimmedBody.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    nonEmptyLines++
    if (nonEmptyLines > MAX_NON_EMPTY_LINES) return { rules: [], allHandled: false }
    if (NON_PROSE_LINE_RE.test(raw)) {
      rejected++
      continue
    }
    const normalizedLine = trimmed.replace(BULLET_PREFIX_RE, '').replaceAll('**', '').trim()
    if (!normalizedLine || /[:：]\s*$/.test(normalizedLine)) {
      rejected++
      continue
    }
    const segments = splitSentences(normalizedLine)
    if (!segments.length) {
      rejected++
      continue
    }
    for (const seg of segments) {
      if (isExplicitDecision(seg)) rules.push(seg)
      else rejected++
    }
  }
  if (rules.length > MAX_RULES_PER_MESSAGE) return { rules: [], allHandled: false }
  return { rules, allHandled: rules.length > 0 && rejected === 0 }
}

function toCandidate(raw, projectId, index) {
  const title = makeTitle(raw)
  return {
    id: `__candidate_${index}`,
    project_id: projectId,
    status: 'active',
    title,
    content: raw,
    topic_key: title.normalize('NFKC').toLowerCase().replace(/\s+/g, '.')
  }
}

function loadUserMessages(db, sessionId, messageIds) {
  if (Array.isArray(messageIds)) {
    const ids = [...new Set(messageIds.filter(id => typeof id === 'string' && id))]
    if (!ids.length) return []
    const rows = []
    for (let i = 0; i < ids.length; i += QUERY_CHUNK_SIZE) {
      const slice = ids.slice(i, i + QUERY_CHUNK_SIZE)
      const placeholders = slice.map(() => '?').join(',')
      const part = db.prepare(
        `SELECT id, seq, role, content, tool_summary FROM messages
         WHERE session_id=? AND role='user' AND id IN (${placeholders})`
      ).all(sessionId, ...slice)
      for (const row of part) rows.push(row)
    }
    rows.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
    return rows
  }
  return db.prepare(
    `SELECT id, seq, role, content, tool_summary FROM messages
     WHERE session_id=? AND role='user' ORDER BY seq ASC, id ASC`
  ).all(sessionId)
}

export function captureDecisions(db, { sessionId, messageIds, service = createVersioning(db), capturedIds = new Set() } = {}) {
  if (!db || typeof sessionId !== 'string' || !sessionId) return 0
  if (Array.isArray(messageIds) && messageIds.length === 0) return 0
  return transaction(db, () => {
    const session = db.prepare('SELECT id, source, project_id, cwd FROM sessions WHERE id=?').get(sessionId)
    if (!session || session.source === 'alma-md' || !session.project_id || session.project_id === 'inbox' || !session.cwd) return 0
    const project = db.prepare("SELECT id FROM projects WHERE id=? AND status='active' AND id!='inbox'").get(session.project_id)
    if (!project) return 0
    const matched = matchProject(db, session.cwd)
    if (!matched || matched !== session.project_id) return 0

    const messages = loadUserMessages(db, sessionId, messageIds)
    if (!messages.length) return 0

    const parsed = []
    for (const msg of messages) {
      if (msg.tool_summary || typeof msg.content !== 'string' || !msg.content.trim()) continue
      const result = parseMessage(msg.content)
      if (!result.rules.length) continue
      parsed.push({ msg, ...result })
    }
    if (!parsed.length) return 0

    const seen = new Set()
    for (const row of db.prepare(
      `SELECT r.content FROM memories m JOIN memory_revisions r ON r.memory_id=m.id
       WHERE m.project_id=? OR m.source_session_id=?`
    ).iterate(project.id, sessionId)) {
      seen.add(normalizedDecision(row.content))
    }

    let added = 0
    for (const entry of parsed) {
      const candidates = entry.rules.map((raw, index) => toCandidate(raw, project.id, index))
      let intraConflict = false
      for (let i = 0; i < candidates.length && !intraConflict; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
          if (contradiction(candidates[i], candidates[j])) {
            intraConflict = true
            break
          }
        }
      }
      if (intraConflict) continue

      let handledAll = entry.allHandled
      for (const candidate of candidates) {
        const key = normalizedDecision(candidate.content)
        if (seen.has(key)) continue
        const safeTitle = redact(candidate.title)
        if (!safeTitle || safeTitle !== candidate.title) {
          handledAll = false
          continue
        }
        service.create({
          title: safeTitle,
          content: candidate.content,
          category: 'project',
          project_id: project.id,
          status: 'active',
          origin_flag: ORIGIN_FLAG,
          author_agent: AUTHOR_AGENT,
          agent_tag: session.source,
          source_session_id: session.id,
          source_message_id: entry.msg.id,
          reason: '自动记住明确项目决定'
        })
        seen.add(key)
        added++
      }
      if (handledAll && capturedIds instanceof Set) capturedIds.add(entry.msg.id)
    }
    return added
  })
}
