/**
 * 探针：合并固定的计划（`planMerge`）。
 *
 * 这一层只回答"这次固定该怎么处理已经存在的片段"，不碰 DOM、不碰存储。四种结果必须都钉住：
 * 同一段（取消固定）、被包含（什么也不做）、相交（并成一段）、旧片段无法合并（维持拒绝）。
 * 另外两条边界最容易错：**首尾相接不算合并**，以及**区间来自两个空间（raw / 折叠）时绝不混比**。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(['normalizeTag', 'anchorQuote', 'rawInterval', 'quoteInterval', 'intervalsIntersect', 'planMerge'], {
  constants: ['MAX_CHARS'],
});

const suite = createSuite('合并固定：planMerge');

/** 一条已有片段：raw 区间 + 标签 + 固定时间。 */
const pin = (id, start, length, extra = {}) => ({
  id,
  text: `正文-${id}`,
  tags: extra.tags ?? [],
  pinnedAt: extra.pinnedAt ?? 1,
  anchor: { sessionId: 's1', flowKey: extra.flowKey ?? 'k', node: extra.node ?? 'n', rawOffset: start, rawLength: length, rawQuote: `原文-${id}` },
});

/** 一个新选区。 */
const cand = (start, length, extra = {}) => ({
  sessionId: 's1',
  flowKey: extra.flowKey ?? 'k',
  node: extra.node ?? 'n',
  rawOffset: start,
  rawLength: length,
  rawQuote: extra.rawQuote ?? '新选区',
  tags: extra.tags ?? [],
});

// 1. 基本四态
suite.check('没有已固定片段 → 新建', api.planMerge([], cand(0, 5)).kind === 'none');
suite.check('同一区间 → same（浮条据此显示取消固定）', api.planMerge([pin('a', 10, 4)], cand(10, 4)).kind === 'same');
suite.check('候选向后扩展 → merge', api.planMerge([pin('a', 0, 10)], cand(8, 6)).kind === 'merge');
suite.check('候选完全被包含 → contained', api.planMerge([pin('a', 0, 10)], cand(2, 3)).kind === 'contained');
suite.check('首尾相接 → 两段，不合并', api.planMerge([pin('a', 0, 10)], cand(10, 5)).kind === 'none');

// 2. 作用域：只看同一行同一节点
suite.check('不同 node → 无关', api.planMerge([pin('a', 0, 10, { node: 'n2' })], cand(2, 3)).kind === 'none');
suite.check('不同 flowKey → 无关', api.planMerge([pin('a', 0, 10, { flowKey: 'k2' })], cand(2, 3)).kind === 'none');

// 3. 并集与级联
{
  const plan = api.planMerge([pin('a', 0, 10), pin('b', 14, 4)], cand(8, 8));
  suite.check('跨越缝隙：两条都被吸收', plan.kind === 'merge' && plan.absorbed.length === 1 && plan.union.start === 0 && plan.union.end === 18, JSON.stringify(plan));
}
{
  const plan = api.planMerge([pin('a', 0, 10), pin('b', 12, 4), pin('c', 15, 5)], cand(8, 5));
  suite.check('传递级联：并集扩大后又碰到第三条', plan.kind === 'merge' && plan.absorbed.length === 2 && plan.union.start === 0 && plan.union.end === 20, JSON.stringify(plan));
}
{
  const plan = api.planMerge([pin('a', 5, 5)], cand(0, 20));
  suite.check('候选包含已有片段 → 仍是 merge，区间取候选', plan.kind === 'merge' && plan.union.start === 0 && plan.union.end === 20);
}

// 4. 旧片段：没有 raw 区间就不合并
{
  const legacy = { id: 'old', text: '旧', tags: [], pinnedAt: 1, anchor: { flowKey: 'k', node: 'n', offset: 0, quote: 'abcdef' } };
  const plan = api.planMerge([legacy], { ...cand(2, 3), offset: 2, quote: 'cde' });
  suite.check('旧片段重叠但无法合并 → refuse', plan.kind === 'refuse' && plan.blocked.id === 'old', JSON.stringify(plan));
}
{
  const legacy = { id: 'old', text: '旧', tags: [], pinnedAt: 1, anchor: { flowKey: 'k', node: 'n', offset: 100, quote: 'abc' } };
  suite.check('旧片段不重叠 → 正常新建', api.planMerge([legacy], cand(0, 5)).kind === 'none');
}
suite.check('候选没有区间 → 不计划', api.planMerge([pin('a', 0, 10)], { flowKey: 'k', node: 'n' }).kind === 'none');

// 5. 截断：并集按上限从起点截
{
  const plan = api.planMerge([pin('a', 0, api.MAX_CHARS)], cand(1500, 900));
  suite.check(
    `并集超过 ${api.MAX_CHARS} 字 → 从起点截断并标记`,
    plan.kind === 'merge' && plan.truncated === true && plan.union.start === 0 && plan.union.end === api.MAX_CHARS,
    JSON.stringify(plan),
  );
}

// 6. 存活者与标签
{
  const plan = api.planMerge(
    [pin('a', 0, 10, { tags: ['甲'], pinnedAt: 5 }), pin('b', 6, 10, { tags: ['乙'], pinnedAt: 1 })],
    cand(8, 4, { tags: ['丙'] }),
  );
  suite.check('保留 pinnedAt 最早的那条', plan.champion.id === 'b', JSON.stringify(plan.champion));
  suite.check('absorbed 不含存活者', plan.absorbed.length === 1 && plan.absorbed[0].id === 'a');
  suite.check(
    '标签取并集（含候选带来的标签）',
    plan.kind === 'merge' && [...plan.tags].sort().join(',') === ['丙', '乙', '甲'].sort().join(','),
    JSON.stringify(plan.tags),
  );
}
{
  // 被包含、但候选带来一个新标签 → 不是 contained，是一次只改标签的 merge
  const plan = api.planMerge([pin('a', 0, 10, { tags: ['甲'] })], cand(2, 3, { tags: ['乙'] }));
  suite.check(
    '被包含但带来新标签 → merge（只改标签）',
    plan.kind === 'merge' && plan.absorbed.length === 0 && plan.union.start === 0 && plan.union.end === 10 && plan.tags.includes('乙'),
    JSON.stringify(plan),
  );
}
{
  // 区间完全相同 → same：给已有片段加标签走浮条原有的那条路径，planner 不重复处理
  suite.check('同一区间即使带标签 → 仍是 same', api.planMerge([pin('a', 0, 10, { tags: ['甲'] })], cand(0, 10, { tags: ['乙'] })).kind === 'same');
}

suite.end();
