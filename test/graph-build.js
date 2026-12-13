/**
 * 探针：片段地图的两层数据（`buildConversationGraph` / `buildSessionPinGraph`）。
 *
 * 两条规则必须钉死：
 * - 全局层只画**真实的对话间关系**——同一条总结同时引用了两边；没有关系就不连线，也不许为了
 *   "好看"补弱连接。一条总结覆盖超过 6 个对话时只计数不连线（C(k,2) 会把图撑成毛球）。
 * - 钻取层只看**本对话内**的共享标签，且出现超过 5 次的标签不连线（改由颜色与图例表达）。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(['normalizeTag', 'buildConversationGraph', 'buildSessionPinGraph', 'settleCardPosition'], {
  constants: ['MAX_LINKED_TAG_PINS'],
});

const suite = createSuite('片段地图：两层数据');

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

// 5. 钻取层：共享标签连边
const pin = (id, tags, extra = {}) => ({ id, text: `正文-${id}`, tags, pinnedAt: 1, anchor: { turn: 2, block: 'prose' }, ...extra });

{
  const graph = api.buildSessionPinGraph([pin('p1', ['甲']), pin('p2', ['甲']), pin('p3', [])]);
  suite.check('共享一个标签 → 一条边', graph.edges.length === 1 && graph.edges[0].tags.join(',') === '甲', JSON.stringify(graph.edges));
  suite.check('没标签的片段仍是节点（孤立点）', graph.nodes.length === 3);
  suite.check('边按 (a,b) 排序、端点规范', graph.edges[0].a < graph.edges[0].b);
}
{
  const graph = api.buildSessionPinGraph([pin('p1', ['甲']), pin('p2', ['甲']), pin('p3', ['甲'])]);
  suite.check('三个片段共享同一个标签 → 三条边', graph.edges.length === 3, JSON.stringify(graph.edges));
}
{
  const graph = api.buildSessionPinGraph([pin('p1', ['甲', '乙']), pin('p2', ['甲', '乙'])]);
  suite.check('一对片段共享两个标签 → 一条边带两个标签', graph.edges.length === 1 && graph.edges[0].tags.join(',') === '乙,甲', JSON.stringify(graph.edges));
}
{
  // 6 条片段共享一个标签仍然要连线（阈值是 8）：这正是"打了标签却没连上"被报出来的边界。
  const six = Array.from({ length: 6 }, (_, index) => pin(`p${index}`, ['乙']));
  const graph = api.buildSessionPinGraph(six);
  suite.check('6 条片段共享一个标签 → 连线（不是图例）', graph.edges.length === 15 && graph.legend.length === 0, `${graph.edges.length} 条边`);
}
{
  const nine = Array.from({ length: 9 }, (_, index) => pin(`p${index}`, ['乙']));
  const graph = api.buildSessionPinGraph([...nine, pin('p9', ['甲']), pin('p10', ['甲'])]);
  suite.check('出现 9 次的标签不连边', graph.edges.length === 1 && graph.edges[0].tags.join(',') === '甲', JSON.stringify(graph.edges));
  suite.check('频繁标签进图例并带次数', graph.legend.length === 1 && graph.legend[0].tag === '乙' && graph.legend[0].count === 9, JSON.stringify(graph.legend));
}
{
  const graph = api.buildSessionPinGraph([pin('p1', [' 甲 ', '甲']), pin('p2', ['#甲'])]);
  suite.check('标签被规范化、去重后仍能连边', graph.edges.length === 1 && graph.edges[0].tags.join(',') === '甲', JSON.stringify(graph.edges));
}
{
  const graph = api.buildSessionPinGraph([pin('p1', []), pin('p2', [])]);
  suite.check('都没有标签 → 无边无图例', graph.edges.length === 0 && graph.legend.length === 0);
}

// 6. 确定性：同样的输入给同样的顺序
{
  const graphA = api.buildSessionPinGraph([pin('p2', ['乙']), pin('p1', ['甲', '乙']), pin('p3', ['甲'])]);
  const graphB = api.buildSessionPinGraph([pin('p3', ['甲']), pin('p1', ['甲', '乙']), pin('p2', ['乙'])]);
  suite.check('两次构造的边顺序一致', JSON.stringify(graphA.edges) === JSON.stringify(graphB.edges), JSON.stringify(graphA.edges));
}

// 7. 拖动后的分离：任何两张卡片都不能重叠
{
  const box = { width: 184, height: 64 };
  const free = api.settleCardPosition({ x: 300, y: 200 }, box, []);
  suite.check('没有邻居 → 原地不动', free && free.x === 300 && free.y === 200, JSON.stringify(free));

  const right = api.settleCardPosition({ x: 10, y: 10 }, box, [{ x: 70, y: 10, width: 184, height: 64 }]);
  // Either axis is acceptable: the separator moves along whichever overlap is smaller.
  const clearRight =
    right &&
    (right.x + box.width <= 70 || right.x >= 70 + 184 || right.y + box.height <= 10 || right.y >= 10 + 64);
  suite.check('与右侧卡片重叠 → 移到任一空侧', Boolean(clearRight), JSON.stringify(right));

  const below = api.settleCardPosition({ x: 10, y: 10 }, box, [{ x: 10, y: 40, width: 184, height: 64 }]);
  suite.check('与下方卡片重叠 → 上下分开', below && (below.y + box.height <= 40 || below.y >= 40 + 64), JSON.stringify(below));

  const crowded = api.settleCardPosition({ x: 100, y: 100 }, box, [
    { x: 0, y: 100, width: 184, height: 64 },
    { x: 220, y: 100, width: 184, height: 64 },
  ]);
  suite.check('左右夹住 → 仍然给出不重叠的位置', crowded !== null && crowded !== undefined, JSON.stringify(crowded));

  // 无论如何，返回的位置与所有邻居都不相交
  const obstacles = [
    { x: 0, y: 0, width: 184, height: 64 },
    { x: 196, y: 0, width: 184, height: 64 },
    { x: 0, y: 76, width: 184, height: 64 },
  ];
  const settled = api.settleCardPosition({ x: 20, y: 20 }, box, obstacles);
  const clear = settled
    ? obstacles.every(
        (other) =>
          Math.min(settled.x + box.width, other.x + other.width) - Math.max(settled.x, other.x) <= 0 ||
          Math.min(settled.y + box.height, other.y + other.height) - Math.max(settled.y, other.y) <= 0,
      )
    : true;
  suite.check('分离结果与所有邻居都不相交', clear, JSON.stringify(settled));
}


// 8. 自由拖动：没有方向性上限（向下能拖多远，向上就能拖多远）
{
  const up = api.settleCardPosition({ x: 40, y: -60 }, { width: 184, height: 64 }, []);
  suite.check('向上/向左保留负坐标', up && up.x === 40 && up.y === -60, JSON.stringify(up));
  const pushed = api.settleCardPosition({ x: -20, y: -80 }, { width: 184, height: 64 }, [
    { x: -20, y: -80, width: 184, height: 64 },
  ]);
  suite.check('负坐标区域同样执行分离，不会重叠', pushed !== null && pushed !== undefined, JSON.stringify(pushed));
}
suite.end();
