/**
 * 探针：片段地图的对话间关系（`buildConversationGraph`）。
 *
 * 规则必须钉死：
 * - 全局层只画**真实的对话间关系**——同一条总结同时引用了两边；没有关系就不连线，也不许为了
 *   "好看"补弱连接。一条总结覆盖超过 6 个对话时只计数不连线（C(k,2) 会把图撑成毛球）。
 * - 分组 / 排序 / 颜色 / Tag 块副本由 `test/map-blocks.js` 另外钉住。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(['normalizeTag', 'buildConversationGraph']);

const suite = createSuite('片段地图：对话间关系');

const session = (id, count, title = `标题-${id}`, updatedAt = 0) => ({
  id,
  title,
  updatedAt,
  pins: Array.from({ length: count }, (_, index) => ({ id: `${id}-${index}` })),
});
const summary = (id, sessionIds) => ({
  id,
  sources: sessionIds.map((sessionId) => ({ sessionId, sessionTitle: `来源标题-${sessionId}`, pinId: `p-${sessionId}`, excerpt: '…' })),
});
const edgeKeys = (graph) => graph.edges.map((edge) => `${edge.a}~${edge.b}:${edge.weight}`).join(' ');

// 1. 全局层：节点与空图
{
  const graph = api.buildConversationGraph([], [session('a', 2), session('b', 0), session('c', 1)]);
  suite.check('只有有片段的对话成为节点', graph.nodes.map((node) => node.id).join(',') === 'a,c', JSON.stringify(graph.nodes.map((node) => node.id)));
  suite.check('没有跨对话总结 → 一条边都没有', graph.edges.length === 0 && graph.oversized === 0);
  suite.check('节点带片段数与时间', graph.nodes[0].pinCount === 2 && graph.nodes[0].updatedAt === 0);
}

// 2. 跨对话总结成边，同一条总结重复引用同一对话不重复计
{
  const graph = api.buildConversationGraph([summary('s1', ['a', 'b', 'a'])], [session('a', 1), session('b', 1)]);
  suite.check('一条跨对话总结 → 一条边，权重 1', edgeKeys(graph) === 'a~b:1', edgeKeys(graph));
}
{
  const graph = api.buildConversationGraph([summary('s1', ['a', 'b']), summary('s2', ['b', 'a'])], [session('a', 1), session('b', 1)]);
  suite.check('两条总结连接同一对 → 权重 2', edgeKeys(graph) === 'a~b:2', edgeKeys(graph));
}
{
  const graph = api.buildConversationGraph([summary('s1', ['a', 'b', 'c'])], [session('a', 1), session('b', 1), session('c', 1)]);
  suite.check('三个对话 → 三条两两边', edgeKeys(graph) === 'a~b:1 a~c:1 b~c:1', edgeKeys(graph));
}

// 3. 阈值与不存在的对话
{
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const graph = api.buildConversationGraph(
    [summary('big', ids)],
    ids.map((id) => session(id, 1)),
  );
  suite.check('一条总结覆盖 7 个对话 → 只计数不连线', graph.edges.length === 0 && graph.oversized === 1);
}
{
  const graph = api.buildConversationGraph([summary('s1', ['a', 'ghost'])], [session('a', 1)]);
  suite.check('引用没有片段的对话 → 不成边', graph.edges.length === 0);
  suite.check('没有片段的对话不成为节点', graph.nodes.length === 1 && graph.nodes[0].id === 'a');
}
{
  const graph = api.buildConversationGraph([summary('s1', ['a'])], [session('a', 1)]);
  suite.check('只引用一个对话 → 无边，也不算超大', graph.edges.length === 0 && graph.oversized === 0);
}

// 4. 标题：会话记录没有标题时，用总结里的快照补
{
  const graph = api.buildConversationGraph([summary('s1', ['a', 'b'])], [session('a', 1), session('b', 1, '')]);
  suite.check('缺标题的节点用来源快照补上', graph.nodes.find((node) => node.id === 'b').title === '来源标题-b', JSON.stringify(graph.nodes));
}

suite.end();
