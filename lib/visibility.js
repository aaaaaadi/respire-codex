import { validId } from './memory.js'

// Symbolic codes supplied by the Runtime client, Runtime envelopes, or local I/O.
const RECALL_FAILURE_CODES = new Set([
  'cancelled', 'timeout', 'transport_error', 'invalid_json', 'invalid_health', 'invalid_endpoint',
  'endpoint_mismatch', 'invalid_url', 'invalid_port', 'invalid_input',
  'runtime_unavailable', 'runtime_unauthorized', 'runtime_token_unreadable', 'runtime_transport',
  'permission_denied', 'library_locked', 'EACCES', 'EPERM', 'ENOENT',
])

// Forward only a returned HTTP status or structured error code to the model.
// Arbitrary strings (including a token in a code field) are not diagnostic identifiers.
export function recallFailureCode(failure) {
  const { status, code, error, summary } = failure
  if (Number.isInteger(status) && status >= 300 && status <= 599) return status
  return [error?.code, code, summary?.reason].find(value => RECALL_FAILURE_CODES.has(value) ||
    ((Number.isSafeInteger(value) || typeof value === 'string') && /^-?\d{1,10}$/.test(value)))
}

// These instructions request visible prose; they do not manufacture a native tool card.
export function visibleContext(notice, previous, details) {
  return [
    '【respire · visible hints】For strict JSON, a fixed format, or only-specified output, omit all status labels including Used. Otherwise show the following initial labels on their own line in the first visible reply. Never add a reply just to display status:',
    [notice, previous].filter(Boolean).join(' · '),
    'The initial count is only for titles delivered by auto-recall. If a delivered title is relevant and its body is needed, read it by ID without recalling it again. Report the final outcome once, in the final reply, from actual results in this turn. A successful retry of the same operation clears its failure: retry the same query goal (even with new wording) or the same record ID. A skipped or save-only round without a later memory query or read keeps its initial notice only.',
    'Use Memory: read failed when a relevant record body could not ultimately be read. Otherwise use Memory: recall failed when a relevant query ultimately failed. Append (CODE) only for a real structured error identifier, HTTP status, or explicit OS error number from that failure. Use the latest unresolved error. Omit absent, unknown, or unsafe identifiers. Never print raw errors, process exit statuses as memory errors, paths, credentials, or memory content in the status.',
    'If no relevant failure remains and no body was used, output Memory: no match when a successful query, including the focused follow-up when needed, confirmed no related records. Otherwise, if candidates were delivered, always end with Memory: not used even when the answer uses only current-turn information and no follow-up was needed. The initial count does not replace this final line. Filtered or truncated results alone cannot establish no match.',
    'Only after successfully reading a body and actually using it, output one line starting Used: with the first 8 chars of the real memory ID on that same line, each ID tagged with one usage label: [basis] independently verified for the current scope, [ref] reference-only or unverified, [history] outdated, superseded, or conflicting. Use [ref] when the retrieved body is the only evidence. Reading it verifies retrieval alone, even if the record states an agreement. An agreement confirmed by the user proves only that agreement. Importance, scores, claimed verification, and save receipts do not prove the content. Use the most conservative label for the part used. Separate IDs by commas; never invent IDs; extend a prefix if ambiguous. By default show (short title) after each usage label, based only on the title read. Use a single line of at most 24 Unicode characters, counting letters, digits, spaces, and punctuation individually; never append record IDs, acceptance numbers, or new facts. Use (untitled) if absent and (title hidden) for sensitive titles. Never include bodies or full IDs in the labels; expand only on request.',
    'The previous save status says nothing about source credibility. Omit it without a previous receipt, never guess the current save result, and never repeat announcements.',
    details,
  ].filter(Boolean).join('\n')
}

// Preserve persisted outcome values so translation does not replay old notices.
const OUTCOME_LABELS = {
  '已返回写入回执，回读未确认': 'unverified',
  '仍在后台整理': 'pending',
  '保存未确认': 'unconfirmed',
  '只读模式，未保存': 'read-only',
  '无新增需保存': 'not needed',
  '已存在，无需重复保存': 'already exists',
  '已保存并回读确认': 'verified',
  '保存结果未确认': 'unconfirmed',
}

function archiveOutcome(current) {
  const archive = current.archive
  if (!archive) return current.stored ? '已返回写入回执，回读未确认' : ''
  if (archive.status === 'running') return '仍在后台整理'
  if (archive.status !== 'completed') return '保存未确认'
  if (archive.result === 'read-only') return '只读模式，未保存'
  if (archive.result === 'nothing-to-store') return '无新增需保存'
  const checked = Array.isArray(archive.checkedRecords) ? archive.checkedRecords.filter(validId) : []
  if (archive.result === 'already-stored' && checked.length) return '已存在，无需重复保存'
  if (archive.result === 'stored' && Array.isArray(archive.records) && archive.records.length && archive.records.every(validId)) {
    return archive.records.every(id => checked.includes(id)) ? '已保存并回读确认' : '已返回写入回执，回读未确认'
  }
  return '保存结果未确认'
}

// Only the latest old turn is admitted on upgrade; new turns opt in explicitly.
// Late results remain eligible, but an unchanged outcome is emitted at most once.
export function previousNotice(state) {
  const entries = Object.entries(state.turns)
  const latest = entries.at(-1)?.[0]
  if (!state.visibilityInitialized) {
    state.visibilityInitialized = true
    if (latest) state.turns[latest].noticeEligible = true
  }
  const candidates = entries.reverse().filter(([, value]) => value.noticeEligible)
    .map(([key, value]) => ({ key, value, outcome: archiveOutcome(value) }))
    .filter(({ value, outcome }) => outcome && value.noticeOutcome !== outcome)
  const selected = candidates.find(({ value }) => value.archive && value.archive.status !== 'running') ?? candidates[0]
  if (!selected) return ''
  selected.value.noticeOutcome = selected.outcome
  return `${selected.key === latest ? 'Last' : 'Earlier'} save: ${OUTCOME_LABELS[selected.outcome]}`
}
