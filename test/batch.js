/**
 * 探针：批量选择与批量写入。
 *
 * 多选之后的「加同一个标签」「一起引用」「一起取消固定」都建立在两件事上：选中集合的
 * 顺序要稳定（引用按勾选顺序落进输入框），写入要是一次提交（中途失败不能只改一半）。
 * 这里把 createStore 和选择层的纯逻辑真正跑起来，钉住这两点。
 */
const fs = require('fs');
const { functionSource, constantSource, createSuite, CLIENT } = require('./lib');

const src = fs.readFileSync(CLIENT, 'utf8');

const STORE_PREAMBLE = `
const EXTRA_TAGS_KEY = 'dsh-pins/extra-tags';
const MODE_KEY = 'dsh-pins/mode';
let lastPinAdded = null;
const PINS_EVENTS = new EventTarget();
const STORE = { __calls: '0' };
const fakeStorage = {
  getItem: (key) => (key in STORE ? STORE[key] : null),
  setItem: (key, value) => {
    STORE[key] = String(value);
    STORE.__calls = String(Number(STORE.__calls) + 1);
  },
  removeItem: (key) => { delete STORE[key]; },
  get length() { return Object.keys(STORE).length; },
  key: (index) => Object.keys(STORE)[index] ?? null,
};
const globalThis = { localStorage: fakeStorage };
`;

const STORE_FUNCTIONS = [
  'readJson', 'writeJson', 'normalizeData', 'normalizeSort', 'compactData', 'compactAnchor', 'compactPin',
  'sortPins', 'anchorQuote', 'rawInterval', 'quoteInterval', 'intervalsIntersect', 'sameAnchor', 'pinQuote',
  'anchorDistance', 'normalizeTag', 'normalizeExtraTags', 'noteNewPin', 'newId', 'createStore',
  'quoteBlock', 'buildQuote', 'buildQuoteBundle',
];
const STORE_CONSTANTS = ['STATE_KEY', 'SORT_MODES', 'MAX_EXTRA_TAGS'];

const parts = [STORE_PREAMBLE];
for (const name of STORE_CONSTANTS) parts.push(constantSource(src, name));
for (const name of STORE_FUNCTIONS) parts.push(functionSource(src, name));
parts.push('return { createStore, STORE, buildQuoteBundle };');
const { createStore, STORE, buildQuoteBundle } = new Function(parts.join('\n'))();

const suite = createSuite('批量选择与批量写入');

// ── 引用块拼接：顺序、来源行、分隔、跳过空段 ─────────────────────────
{
  const bundle = buildQuoteBundle([
    { text: '第一行\n第二行', origin: '对话 A · 第 1 轮' },
    { text: '   ', origin: '空段不应出现' },
    { text: '尾段', origin: '' },
  ]);
  const expected = '> 对话 A · 第 1 轮\n> 第一行\n> 第二行\n\n> 尾段\n';
  suite.check('多条引用按给定顺序拼接，来源行与空行分隔正确', bundle === expected, JSON.stringify(bundle));
  suite.check('空文本被跳过而不是留一行空引用', !bundle.includes('空段不应出现') && !bundle.includes('>   ') && !bundle.includes('> \n'));
  suite.check('没有可引用内容 → 空串', buildQuoteBundle([]) === '' && buildQuoteBundle([{ text: '' }]) === '');
}

// ── 批量写入：计数、单次提交、空操作不写盘 ───────────────────────────
const store = createStore();
const mk = (offset, quote) => ({
  text: quote,
  tags: [],
  anchor: { sessionId: 's1', flowKey: `k${offset}`, node: `n${offset}`, rawOffset: offset, rawLength: quote.length, rawQuote: quote },
});
const p1 = store.add('s1', mk(0, 'AAAA'));
const p2 = store.add('s1', mk(10, 'BBBB'));
const p3 = store.add('s2', mk(20, 'CCCC'));
store.addTag('s1', p1.id, '甲');
store.addTag('s2', p3.id, '乙');
const callCount = () => Number(STORE.__calls);

const baseline = callCount();
const added = store.addTagMany(
  [
    { sessionId: 's1', pinId: p1.id },
    { sessionId: 's1', pinId: p2.id },
    { sessionId: 's2', pinId: p3.id },
    { sessionId: 's2', pinId: 'gone' },
  ],
  ' #新 ',
);
suite.check(
  '批量加标签：三条新增、一条缺失，标签按 normalizeTag 落到每条',
  added.added === 3 && added.skipped === 0 && added.missing === 1 &&
    p1.tags.includes('新') && p2.tags.includes('新') && p3.tags.includes('新'),
  JSON.stringify(added),
);
suite.check('批量加标签只提交一次（两次 key 写入）', callCount() - baseline === 2, String(callCount() - baseline));
suite.check('批量加标签落盘与内存一致', JSON.parse(STORE['dsh-pins/v1']).sessions.s1.pins.every((pin) => pin.tags.includes('新')));

const beforeRepeat = callCount();
const repeat = store.addTagMany(
  [
    { sessionId: 's1', pinId: p1.id },
    { sessionId: 's1', pinId: p2.id },
    { sessionId: 's2', pinId: p3.id },
  ],
  '新',
);
suite.check('已经都有该标签 → 全部 skipped，不重复加', repeat.added === 0 && repeat.skipped === 3);
suite.check('没有变化就不写盘', callCount() === beforeRepeat);
const emptyTag = store.addTagMany([{ sessionId: 's1', pinId: p1.id }], '  #  ');
suite.check('空标签不写入任何东西', emptyTag.added === 0 && emptyTag.skipped === 0 && callCount() === beforeRepeat);
suite.check('批量加标签后 lastPersisted 为真', store.lastPersisted === true);

const beforeRemove = callCount();
const removed = store.removeMany([
  { sessionId: 's1', pinId: p1.id },
  { sessionId: 's1', pinId: p2.id },
  { sessionId: 's1', pinId: 'gone' },
]);
suite.check('批量取消固定：返回真正删掉的条数', removed === 2, String(removed));
suite.check('被清空的会话整条消失', store.count('s1') === 0 && store.get('s1', p1.id) === undefined);
suite.check('没有动到的会话保持原样', store.count('s2') === 1 && store.get('s2', p3.id) !== undefined);
suite.check('批量取消固定只提交一次', callCount() - beforeRemove === 2, String(callCount() - beforeRemove));
suite.check('取消固定不碰原文与另一个会话的标签', p3.tags.includes('乙') && p3.tags.includes('新'));
suite.check('批量取消固定落盘后会话已删除', JSON.parse(STORE['dsh-pins/v1']).sessions.s1 === undefined);

const beforeNoop = callCount();
suite.check('不存在/空输入 → 0 且不写盘', store.removeMany([{ sessionId: 's1', pinId: p1.id }]) === 0 && callCount() === beforeNoop);
suite.check('条目缺字段被忽略而不抛异常', store.removeMany([null, {}, { sessionId: 's2' }]) === 0 && store.count('s2') === 1);

// ── 选择层：一次通知、勾选顺序、清理已删除的 id ─────────────────────
{
  const ROWS = [
    ['s1', { pins: [{ id: 'a' }, { id: 'b' }] }],
    ['s2', { pins: [{ id: 'c' }] }],
  ];
  const selectionApi = (() => {
    const memory = [`const store = { sessions: () => ROWS };`];
    memory.push(constantSource(src, 'selectionState'));
    memory.push(constantSource(src, 'selectionListeners'));
    for (const name of [
      'selectionActive', 'selectedIds', 'isSelectedId', 'setSelectionActive', 'toggleSelectedId',
      'setSelectedIds', 'forgetSelectedIds', 'subscribeSelection', 'selectedPinEntries',
    ]) {
      memory.push(functionSource(src, name));
    }
    memory.push('return { selectionState, selectionListeners, selectionActive, selectedIds, isSelectedId, setSelectionActive, toggleSelectedId, setSelectedIds, forgetSelectedIds, subscribeSelection, selectedPinEntries };');
    return new Function('ROWS', memory.join('\n'))(ROWS);
  })();

  let notices = 0;
  selectionApi.subscribeSelection(() => { notices += 1; });
  selectionApi.setSelectedIds(['c', 'a'], true);
  suite.check('一次全选只通知一次', notices === 1, String(notices));
  suite.check('全选会进入选择模式并保留给定顺序', selectionApi.selectionActive() === true && [...selectionApi.selectedIds()].join(',') === 'c,a');
  const rows = selectionApi.selectedPinEntries();
  suite.check('选中条目按勾选顺序返回（不按 store 顺序）', rows.map((row) => row.pin.id).join(',') === 'c,a', rows.map((row) => row.pin.id).join(','));
  selectionApi.setSelectedIds(['c'], false);
  suite.check('取消全选只清掉给定的那些，仍停在选择模式', [...selectionApi.selectedIds()].join(',') === 'a' && selectionApi.selectionActive() === true);
  selectionApi.toggleSelectedId('b');
  selectionApi.forgetSelectedIds(['a', 'not-there']);
  suite.check('forgetSelectedIds 清掉已删除的 id', [...selectionApi.selectedIds()].join(',') === 'b');
  selectionApi.setSelectionActive(false);
  suite.check('退出选择模式清空全部勾选', selectionApi.selectionActive() === false && selectionApi.selectedIds().size === 0);
  suite.check('空 ids 的全选也能进入选择模式', (() => {
    selectionApi.setSelectedIds([], true);
    return selectionApi.selectionActive() === true && selectionApi.selectedIds().size === 0;
  })());
}

// ── 接线守卫：别让批量按钮绕过确认弹窗，也别让全选只留在「全部」视图 ──
suite.check(
  '确认弹窗接在 shell.overlay 里',
  src.includes("h(SummaryModal),\n                  h(BatchDialog)") || /h\(SummaryModal\),\s*\n\s*h\(BatchDialog\)/.test(src),
);
suite.check(
  '三个批量动作都必须先开确认弹窗',
  ["openBatch('tag')", "openBatch('quote')", "openBatch('unpin')"].every((needle) => src.includes(needle)) &&
    src.includes('先勾选片段，再执行批量操作'),
);
suite.check(
  '每个会话标题都有全选复选框，点击不触发折叠',
  src.includes("className: 'group-pick'") &&
    src.includes("setSelectedIds(groupIds, !groupAllPicked)") &&
    /onClick: \(event\) => \{\s*\n\s*event\.stopPropagation\(\);\s*\n\s*setSelectedIds\(groupIds, !groupAllPicked\);/.test(src),
);
suite.check(
  '「本对话」与「全部」都能进入选择模式',
  src.includes("title: '进入选择模式：批量加标签、引用、取消固定，或生成总结'") &&
    /h\(\s*\n\s*'button',\s*\n\s*\{\s*\n\s*type: 'button',\s*\n\s*className: 'tool',\s*\n\s*title: '进入选择模式/.test(src),
);
suite.check(
  '批量引用走 markdown 通道，面板优先使用它',
  src.includes('requestQuoteMarkdown(markdown, sessionId, wake)') &&
    src.includes("typeof detail.markdown === 'string'") &&
    src.includes('buildQuoteBundle(entries.map((row) => ({ text: row.text, origin: row.origin })))'),
);
suite.check(
  '批量取消固定后清掉选择里的已删除 id',
  src.includes('forgetSelectedIds(entries.map((row) => row.pinId))'),
);
suite.check(
  '没有勾选时批量按钮禁用',
  (src.match(/disabled: selectedEntries\.length === 0/g) || []).length >= 3,
);

suite.end();
