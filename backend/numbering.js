// 编号规则引擎（site-spec 第 7.1 节）
// 集合：data.numberingRules —— id = newId('nrl')
// 种子 5 条 builtin 规则（不可删可改）；next() 先 persist 后返回：崩溃最多少号，绝不重号。
const { data, persist, newId } = require('./store');
const { httpError } = require('./notify'); // 共享错误助手集中在 notify.js（依赖方向单向，无循环）

const DOC_TYPES = ['ORDER', 'QUOTE', 'BILL', 'WRITEOFF', 'CONTRACT'];
const DATE_TOKENS = ['NONE', 'YYYY', 'YYYYMM', 'YYMMDD'];
const RESET_MODES = ['NONE', 'YEAR', 'MONTH'];
const DEFAULT_FORMAT = '{prefix}{date}{seq}';

function seedRules() {
  const now = Date.now();
  const mk = (docType, prefix, name) => ({
    id: newId('nrl'), docType, name,
    prefix, dateToken: 'YYYYMM', seqDigits: 4, resetMode: 'MONTH',
    format: DEFAULT_FORMAT, currentSeq: 0, lastResetKey: '',
    enabled: true, builtin: true, createdBy: 'system', createdAt: now, updatedAt: now
  });
  const list = [
    mk('ORDER', 'CYT', '订单编号-默认'),
    mk('QUOTE', 'CYT-Q', '报价编号-默认'),
    mk('BILL', 'CYT-B', '账单编号-默认'),
    mk('WRITEOFF', 'CYT-W', '核销编号-默认'),
    mk('CONTRACT', 'CYT-C', '合同编号-默认')
  ];
  const out = {};
  list.forEach(r => { out[r.id] = r; });
  return out;
}

/** 启动种子（与 price.ensureRules() 同模式）：集合为空时写入 5 条 */
function ensureNumbering() {
  if (!data.numberingRules) data.numberingRules = {};
  if (Object.keys(data.numberingRules).length === 0) {
    data.numberingRules = seedRules();
    persist();
    console.log('[seed] 已写入 5 条编号规则（ORDER/QUOTE/BILL/WRITEOFF/CONTRACT）');
  }
}

/** 某单据类型下启用中的规则（多条取 updatedAt 最新的一条）；无则 null */
function enabledRuleOf(docType) {
  return Object.values(data.numberingRules || {})
    .filter(r => r && r.docType === docType && r.enabled && !r.deleted)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
}

/** 周期键：YEAR→'2026'；MONTH→'2026-10'；NONE→''（服务端本地时间） */
function periodKey(resetMode, now) {
  const d = new Date(now == null ? Date.now() : now);
  if (resetMode === 'YEAR') return String(d.getFullYear());
  if (resetMode === 'MONTH') return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  return '';
}

/** 日期段：NONE→''；YYYY→'2026'；YYYYMM→'202610'；YYMMDD→'261008' */
function renderDate(dateToken, now) {
  const d = new Date(now == null ? Date.now() : now);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  if (dateToken === 'YYYY') return y;
  if (dateToken === 'YYYYMM') return y + m;
  if (dateToken === 'YYMMDD') return y.slice(2) + m + day;
  return '';
}

/** 渲染单据号：{prefix}/{date}/{seq} 三段「全局」替换（格式里重复出现的占位符都要替换），
 *  seq 按位数左补零。split/join 不走正则，占位符里的 {} 无需转义。 */
function renderDocNo(rule, seq, now) {
  const dateSeg = renderDate(rule.dateToken, now);
  let s = String(rule.format || DEFAULT_FORMAT);
  s = s.split('{prefix}').join(rule.prefix == null ? '' : String(rule.prefix));
  s = s.split('{date}').join(dateSeg);
  s = s.split('{seq}').join(String(seq).padStart(rule.seqDigits, '0'));
  return s;
}

/** 预览下一号：与 next 相同演算，但不写任何状态 */
function preview(docType) {
  if (!DOC_TYPES.includes(docType)) throw httpError(400, 'invalid_doc_type');
  const rule = enabledRuleOf(docType);
  if (!rule) throw httpError(404, 'no_rule');
  const now = Date.now();
  const period = periodKey(rule.resetMode, now);
  const seq = (period !== (rule.lastResetKey || '') ? 0 : (rule.currentSeq || 0)) + 1;
  if (String(seq).length > rule.seqDigits) throw httpError(409, 'seq_overflow');
  // 用同一个 now 渲染周期与日期段，避免跨月/跨年临界点出现「seq 已按新月归零、日期仍是旧月」。
  return { docNo: renderDocNo(rule, seq, now), seq };
}

/** 取号：周期变归零 → seq 递增 → overflow 校验 → 渲染 → persist 后返回 */
function next(docType) {
  if (!DOC_TYPES.includes(docType)) throw httpError(400, 'invalid_doc_type');
  const rule = enabledRuleOf(docType);
  if (!rule) throw httpError(404, 'no_rule');
  const now = Date.now();
  const period = periodKey(rule.resetMode, now);
  if (period !== (rule.lastResetKey || '')) {
    rule.currentSeq = 0;
    rule.lastResetKey = period; // 换周期自动归零
  }
  rule.currentSeq = (rule.currentSeq || 0) + 1;
  const seq = rule.currentSeq;
  if (String(seq).length > rule.seqDigits) {
    // 未 persist，仅回滚内存中的递增，避免同进程内连续超限越滚越大
    rule.currentSeq = seq - 1;
    throw httpError(409, 'seq_overflow');
  }
  // 与 preview 共用同一时刻，保证「归零周期」和「号码日期段」始终一致。
  const docNo = renderDocNo(rule, seq, now);
  persist(); // 先落库后返回：崩溃最多少号，不重号
  return { docNo, seq, ruleId: rule.id };
}

module.exports = {
  DOC_TYPES, DATE_TOKENS, RESET_MODES, DEFAULT_FORMAT,
  ensureNumbering, enabledRuleOf, periodKey, renderDate, renderDocNo, next, preview
};
