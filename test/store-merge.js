/**
 * 探针：`store.merge` —— 合并固定的写入层。
 *
 * 合并要"改一条、删几条"，必须是一次提交：分成 update + remove 两步写，第二步失败就会留下
 * 一条被拉长的存活者加几条没删掉的邻居，正好是合并想消灭的重叠状态。这里用一个假 localStorage
 * 把 createStore 真正跑起来，断言内存与落盘都只剩存活者，且 id / pinnedAt 不会被覆盖。
 */
const fs = require('fs');
const path = require('path');
const { functionSource, constantSource, createSuite, CLIENT } = require('./lib');

const src = fs.readFileSync(CLIENT, 'utf8');

const PREAMBLE = `
const EXTRA_TAGS_KEY = 'dsh-pins/extra-tags';
const MODE_KEY = 'dsh-pins/mode';
let lastPinAdded = null;
const PINS_EVENTS = new EventTarget();
const STORE = {};
const fakeStorage = {
  getItem: (key) => (key in STORE ? STORE[key] : null),
  setItem: (key, value) => { STORE[key] = String(value); },
  removeItem: (key) => { delete STORE[key]; },
  get length() { return Object.keys(STORE).length; },
  key: (index) => Object.keys(STORE)[index] ?? null,
};
const globalThis = { localStorage: fakeStorage };
`;

const FUNCTIONS = [
  'readJson', 'writeJson', 'normalizeData', 'normalizeSort', 'compactData', 'compactAnchor', 'compactPin',
  'sortPins', 'anchorQuote', 'rawInterval', 'quoteInterval', 'intervalsIntersect', 'sameAnchor', 'pinQuote',
  'anchorDistance', 'normalizeTag', 'normalizeExtraTags', 'noteNewPin', 'newId', 'createStore',
];
const CONSTANTS = ['STATE_KEY', 'SORT_MODES', 'MAX_EXTRA_TAGS'];

const parts = [PREAMBLE];
for (const name of CONSTANTS) parts.push(constantSource(src, name));
for (const name of FUNCTIONS) parts.push(functionSource(src, name));
parts.push('return { createStore, STORE };');
const { createStore, STORE } = new Function(parts.join('\n'))();

const suite = createSuite('合并固定：store.merge');

const store = createStore();
const mk = (offset, quote) => ({
  text: quote,
  tags: [],
  anchor: { sessionId: 's1', flowKey: 'k', node: 'n', rawOffset: offset, rawLength: quote.length, rawQuote: quote },
});
const a = store.add('s1', mk(0, 'AAAA'));
const b = store.add('s1', mk(6, 'BBBB'));
const c = store.add('s1', mk(12, 'CCCC'));

suite.check('三条基础写入都在', store.list('s1').length === 3 && store.lastPersisted === true, JSON.stringify(store.list('s1').map((pin) => pin.id)));

const merged = store.merge(
  's1',
  b.id,
  {
    text: 'AAAA··BBBB··CCCC',
    tags: ['甲'],
    anchor: { sessionId: 's1', flowKey: 'k', node: 'n', rawOffset: 0, rawLength: 16, rawQuote: 'AAAA··BBBB··CCCC' },
    id: 'hijack',
    pinnedAt: 1,
  },
  [a.id, c.id],
);

suite.check('返回存活者本身', merged && merged.id === b.id, JSON.stringify(merged?.id));
suite.check('被吸收的片段从内存消失', store.get('s1', a.id) === undefined && store.get('s1', c.id) === undefined);
suite.check('只剩存活者一条', store.list('s1').length === 1);
suite.check('正文、标签、锚点被写入', merged.text === 'AAAA··BBBB··CCCC' && merged.tags.join(',') === '甲' && merged.anchor.rawQuote === 'AAAA··BBBB··CCCC');
suite.check('id 与 pinnedAt 不被覆盖', merged.id === b.id && merged.pinnedAt === b.pinnedAt);
suite.check('合并是一次提交（落盘与内存一致）', store.lastPersisted === true && JSON.parse(STORE['dsh-pins/v1']).sessions.s1.pins.length === 1, String(store.lastPersisted));

suite.check('未知存活者 → 返回 null 且不改数据', store.merge('s1', 'nope', { text: 'x' }, []) === null && store.list('s1').length === 1);

// absorbedIds 里混入存活者自己：不能把它删掉
const keep = store.add('s1', mk(40, 'DDDD'));
const again = store.merge('s1', keep.id, { text: 'DDDD' }, [keep.id]);
suite.check('存活者出现在吸收列表里时被忽略', again && store.get('s1', keep.id) !== undefined && store.list('s1').length === 2);

suite.end();
