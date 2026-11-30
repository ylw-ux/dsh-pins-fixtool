/**
 * 探针：`anchor.quote` 的推导与安全压缩（P15 / 2.0.0 瘦身）。
 *
 * 三件事必须同时成立：
 *   1. 读：带 quote 的旧记录与不带的新记录，读到同一个规范化结果；
 *   2. 写：只有"quote 恰好等于可推导值"时才删，否则保留（旧版本的归一化可能不同）；
 *   3. 判重：旧记录与其压缩副本必须是**同一段**，不能因为少了字段被判成冲突。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(
  [
    'anchorQuote',
    'pinQuote',
    'compactAnchor',
    'compactPin',
    'compactData',
    'normalizeTag',
    'normalizeSort',
    'backupObject',
    'backupNumber',
    'backupString',
    'backupTags',
    'backupAnchor',
    'backupPin',
    'backupSession',
    'parseBackup',
    'contentSignatureOf',
    'slotKeyOf',
    'textKeyOf',
    'diffPins',
    'queueTagUnion',
    'planImport',
  ],
  {
    constants: [
      'BACKUP_FORMAT',
      'BACKUP_VERSION',
      'BACKUP_MAX_BYTES',
      'BACKUP_MAX_PINS',
      'BACKUP_MAX_SESSIONS',
      'BACKUP_MAX_TEXT',
      'BACKUP_MAX_TAGS_PER_PIN',
      'BACKUP_MAX_EXTRA_TAGS',
      'BACKUP_MAX_TITLE',
      'ANCHOR_FIELDS',
      'CONTENT_FIELDS',
      'BACKUP_ANCHOR_NUMBERS',
      'BACKUP_ANCHOR_FLAGS',
      'SORT_MODES',
      'BAR_MODES',
    ],
  },
);

const suite = createSuite('quote 推导与安全压缩');

/** 一条"旧版"记录：quote 已存。 */
function legacyPin() {
  return {
    id: 'p1',
    text: '第一行\n第二行',
    tags: ['甲'],
    pinnedAt: 1,
    anchor: {
      sessionId: 's1',
      flowKey: 'f1',
      node: 'n1',
      kind: 'assistant',
      turn: 1,
      offset: 3,
      rawOffset: 3,
      rawLength: 7,
      quote: '第一行 第二行',
      rawQuote: '第一行\n第二行',
      msgOrder: 1,
      msgKey: 'k1',
      block: 'prose',
    },
  };
}

// 1. 读：两种形态读到同一个结果
suite.check('有 quote：原样返回', api.anchorQuote(legacyPin().anchor) === '第一行 第二行');
suite.check('无 quote：由 rawQuote 推导（折叠空白）', api.anchorQuote({ rawQuote: '第一行\n第二行' }) === '第一行 第二行');
suite.check('两者都没有：空串', api.anchorQuote({}) === '');
suite.check('pinQuote 走 anchor', api.pinQuote(legacyPin()) === '第一行 第二行');

// 2. 压缩：只在可证明等价时删
{
  const compacted = api.compactAnchor(legacyPin().anchor);
  suite.check('值相等 → 删掉 quote', !('quote' in compacted) && compacted.rawQuote === '第一行\n第二行');
  suite.check('压缩后读到的 quote 不变', api.anchorQuote(compacted) === '第一行 第二行');
  suite.check('其他锚点字段一字不少', compacted.rawOffset === 3 && compacted.msgOrder === 1 && compacted.block === 'prose');
  suite.check('原始对象未被修改', 'quote' in legacyPin().anchor);
}
{
  const odd = { rawQuote: 'a\n\n b', quote: 'a  b' };
  const compacted = api.compactAnchor(odd);
  suite.check('归一化不同 → 保留原字段（不冒险）', compacted.quote === 'a  b');
}
{
  const onlyQuote = { quote: '只有归一化的旧记录' };
  const compacted = api.compactAnchor(onlyQuote);
  suite.check('没有 rawQuote → 保留 quote（否则什么都没了）', compacted.quote === '只有归一化的旧记录');
}
{
  const pin = legacyPin();
  const compacted = api.compactPin(pin);
  suite.check('compactPin 保留 id/text/tags/pinnedAt', compacted.id === pin.id && compacted.text === pin.text && compacted.pinnedAt === pin.pinnedAt && compacted.tags.join(',') === '甲');
  suite.check('压缩后更小', JSON.stringify(compacted).length < JSON.stringify(pin).length);
}

// 3. compactData：只在需要时重写
{
  const clean = { sessions: { s1: { pins: [{ id: 'a', text: 't', anchor: { flowKey: 'f', quote: 'q', rawQuote: 'q' } }], firstAt: 1 } } };
  const compacted = api.compactData(clean);
  suite.check('可压缩时，quote 被删', !('quote' in compacted.sessions.s1.pins[0].anchor));
  const already = { sessions: { s1: { pins: [{ id: 'a', text: 't', anchor: { flowKey: 'f', rawQuote: 'q' } }], firstAt: 1 } } };
  suite.check('已压缩：返回同一个对象（零开销）', api.compactData(already) === already);
  suite.check('非对象 / 无 sessions：原样返回', api.compactData(null) === null && api.compactData({}) !== undefined);
}

// 4. 判重：旧记录与压缩副本是同一段
{
  const legacy = api.compactPin(legacyPin());
  const fresh = { ...legacy, anchor: api.compactAnchor(legacyPin().anchor) };
  suite.check('内容签名一致（不会误判冲突）', api.contentSignatureOf(legacyPin()) === api.contentSignatureOf(fresh));
  suite.check('diffPins 没有差异', api.diffPins(legacyPin(), fresh).length === 0);
  const plan = api.planImport({ data: { sessions: { s1: { pins: [fresh] } } } }, { sessions: { s1: { pins: [legacyPin()] } } });
  suite.check('导入同一段：判重复，不加也不冲突', plan.add.length === 0 && plan.conflicts.length === 0 && plan.duplicates === 1, JSON.stringify({ add: plan.add.length, conflicts: plan.conflicts.length, dup: plan.duplicates }));
}

// 5. 导出文件仍然写全 quote（旧版本要读）
{
  const parsed = api.parseBackup(JSON.stringify({
    format: 'dsh-pins-backup',
    version: 1,
    data: { sessions: { s1: { pins: [api.compactPin(legacyPin())] } } },
  }));
  const pin = parsed.ok ? parsed.backup.data.sessions.s1.pins[0] : null;
  suite.check('文件里的片段带 quote', Boolean(pin) && pin.anchor.quote === '第一行 第二行');
}

suite.end();

