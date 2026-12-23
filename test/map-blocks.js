/**
 * 探针：片段地图的分块模型。
 *
 * 全局层按宿主 Workspace 把对话聚成项目块（没有 Workspace 服务时退回 cwd），块内把当前
 * 对话与有跨项目关联的对话排在前面；钻取层按 Tag 分块，多标签片段在每个所属块里都有一份，
 * `copies` 保持同一 pinId 的副本身份，`relations` 记录标签之间共享了几条片段。
 * 这些都是纯函数，不依赖 React 或宿主，直接在这里钉住。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(
  [
    'normalizeTag',
    'stableHash',
    'assignBlockColors',
    'mapPathTitle',
    'normalizeMapPath',
    'buildProjectBlocks',
    'buildTagBlocks',
  ],
  {
    constants: [
      'MAP_BLOCK_PALETTE',
      'MAP_BLOCK_NEUTRAL',
      'MAP_TAG_UNTAGGED',
      'MAP_PAGE_PROJECTS',
      'MAP_PAGE_TAGS',
    ],
  },
);

const suite = createSuite('片段地图：分块模型');

const node = (id, pinCount, updatedAt, title = `对话-${id}`) => ({ id, title, pinCount, updatedAt });
const graphOf = (nodes, edges) => ({ nodes, edges: edges.map(([a, b, weight]) => ({ a, b, weight })), oversized: 0 });

// 1. 按 Workspace 分组；空 Workspace 不产生空块；缺失来源与未分组各有归处
{
  const workspace = [
    { id: 'A', title: '项目甲', path: 'D:\\work\\a', sessionIds: ['a', 'b', 'c'] },
    { id: 'B', title: '', path: 'C:\\src\\proj-b', sessionIds: ['d'] },
    { id: 'empty', title: '空项目', path: 'C:\\empty', sessionIds: ['ghost'] },
  ];
  const rows = [
    { id: 'a', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'b', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'c', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'd', cwd: 'C:\\src\\proj-b', presence: 'present' },
    { id: 'e', cwd: '', presence: 'present' },
    { id: 'u', cwd: '', presence: 'present' },
    { id: 'm', cwd: '', presence: 'missing' },
  ];
  const graph = graphOf(
    [node('a', 2, 1), node('b', 3, 2), node('c', 1, 3), node('d', 4, 4), node('e', 1, 5), node('u', 1, 6), node('m', 1, 7)],
    [['a', 'b', 2], ['a', 'd', 3], ['b', 'd', 1], ['c', 'u', 1], ['e', 'u', 1], ['d', 'u', 2], ['m', 'd', 1]],
  );
  const built = api.buildProjectBlocks({ graph, rows, workspaces: workspace, currentSessionId: 'b' });
  const blocks = built.blocks;
  suite.check(
    '项目块按 Workspace 顺序，空 Workspace 不出现，未分组/缺失在最后',
    blocks.map((block) => block.kind).join(',') === 'workspace,workspace,ungrouped,missing' &&
      blocks.map((block) => block.title).join(',') === '项目甲,proj-b,未分组,原会话不在本机',
    JSON.stringify(blocks.map((block) => [block.kind, block.title])),
  );
  suite.check('Workspace 标题为空时回退到路径末段', blocks[1].title === 'proj-b' && blocks[1].path === 'C:\\src\\proj-b');
  suite.check('成员按 sessionIds 归属', blocks[0].conversations.map((each) => each.id).sort().join(',') === 'a,b,c');
  suite.check('未分组包含工作区外且在本机的会话', blocks[2].conversations.map((each) => each.id).sort().join(',') === 'e,u');
  suite.check('缺失会话单独成块', blocks[3].conversations.map((each) => each.id).join(',') === 'm');
  suite.check('当前对话排在本块第一', blocks[0].conversations[0].id === 'b');
  suite.check(
    '跨项目关联优先、再按最近活跃排序（b 当前 → a 关联权重 3 → c 权重 1）',
    blocks[0].conversations.map((each) => each.id).join(',') === 'b,a,c',
    JSON.stringify(blocks[0].conversations.map((each) => [each.id, each.current])),
  );
  suite.check(
    '未分组里 u 的跨块关联高于 e',
    blocks[2].conversations.map((each) => each.id).join(',') === 'u,e',
    JSON.stringify(blocks[2].conversations.map((each) => each.id)),
  );
  suite.check('块片段数是成员片段数之和', blocks[0].totalPins === 6 && blocks[1].totalPins === 4);
  suite.check(
    '节点归属与查找表一致',
    built.conversationBlock.get('a') === blocks[0].id &&
      built.conversationBlock.get('d') === blocks[1].id &&
      built.conversationBlock.get('m') === blocks[3].id &&
      built.blocksById.get(blocks[0].id) === blocks[0],
  );
  suite.check(
    '项目间权重只统计跨块边并双向累计',
    built.blockRelations.get(blocks[0].id).get(blocks[1].id) === 4 &&
      built.blockRelations.get(blocks[1].id).get(blocks[0].id) === 4 &&
      built.blockRelations.get(blocks[2].id).get(blocks[0].id) === 1 &&
      built.blockRelations.get(blocks[0].id).get(blocks[2].id) === 1,
    JSON.stringify([...built.blockRelations].map(([id, map]) => [id, [...map]])),
  );
  suite.check(
    '同块边不计入块间关系，但出现在邻居表里',
    built.neighbors.get('a').get('b') === 2 &&
      built.neighbors.get('a').get('d') === 3 &&
      !built.blockRelations.get(blocks[0].id).has(blocks[0].id),
  );
}

// 2. Workspace 服务存在但用户没有 Workspace：全部进未分组（不偷偷按 cwd 分）
{
  const graph = graphOf([node('a', 1, 1), node('b', 1, 2)], []);
  const rows = [
    { id: 'a', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'b', cwd: 'D:\\work\\b', presence: 'present' },
  ];
  const built = api.buildProjectBlocks({ graph, rows, workspaces: [], currentSessionId: 'a' });
  suite.check(
    '空 Workspace 列表 → 只有一个未分组块（不能按 cwd 冒充项目）',
    built.blocks.length === 1 && built.blocks[0].id === 'project:ungrouped' && built.blocks[0].kind === 'ungrouped',
    JSON.stringify(built.blocks.map((block) => block.id)),
  );
}

// 3. 没有 Workspace 服务（老宿主）：按 cwd 路径分组，空 cwd 进未分组，缺失单列
{
  const graph = graphOf(
    [node('a', 1, 1), node('b', 1, 2), node('c', 1, 3), node('d', 1, 4), node('e', 1, 5), node('u', 1, 6), node('m', 1, 7)],
    [],
  );
  const rows = [
    { id: 'a', cwd: 'D:\\work\\b', presence: 'present' },
    { id: 'b', cwd: 'D:\\work\\b', presence: 'present' },
    { id: 'c', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'd', cwd: '', presence: 'present' },
    { id: 'e', cwd: '', presence: 'unknown' },
    { id: 'u', cwd: 'C:\\tmp', presence: 'present' },
    { id: 'm', cwd: 'D:\\work\\b', presence: 'missing' },
  ];
  const built = api.buildProjectBlocks({ graph, rows, workspaces: null, currentSessionId: 'a' });
  suite.check(
    'cwd 分块按标题排序，然后未分组、缺失',
    built.blocks.map((block) => block.kind).join(',') === 'cwd,cwd,cwd,ungrouped,missing' &&
      built.blocks.slice(0, 3).map((block) => block.title).join(',') === 'a,b,tmp',
    JSON.stringify(built.blocks.map((block) => [block.kind, block.title])),
  );
  suite.check(
    '同一 cwd 的对话在同一块；空 cwd/unknown 进未分组；missing 不被 cwd 拉走',
    built.conversationBlock.get('a') === built.conversationBlock.get('b') &&
      built.conversationBlock.get('d') === built.conversationBlock.get('e') &&
      built.blocks.find((block) => block.kind === 'missing').conversations.map((each) => each.id).join(',') === 'm',
  );
}

// 4. 不在任何 Workspace 的会话即使 cwd 命中某个 Workspace 路径也不冒充成员
{
  const workspace = [{ id: 'A', title: '项目甲', path: 'D:\\work\\a', sessionIds: ['a'] }];
  const rows = [
    { id: 'a', cwd: 'D:\\work\\a', presence: 'present' },
    { id: 'b', cwd: 'D:\\work\\a', presence: 'present' },
  ];
  const built = api.buildProjectBlocks({
    graph: graphOf([node('a', 1, 1), node('b', 1, 2)], []),
    rows,
    workspaces: workspace,
    currentSessionId: '',
  });
  suite.check(
    '成员以 Workspace.sessionIds 为准，不按 cwd 反推',
    built.blocks.length === 2 &&
      built.blocks[0].conversations.map((each) => each.id).join(',') === 'a' &&
      built.blocks[1].id === 'project:ungrouped',
  );
}

// 5. 声明为缺失、但仍在 Workspace 成员表里的会话：跟随 Workspace（成员表优先）
{
  const workspace = [{ id: 'A', title: '项目甲', path: '', sessionIds: ['a'] }];
  const built = api.buildProjectBlocks({
    graph: graphOf([node('a', 1, 1)], []),
    rows: [{ id: 'a', cwd: '', presence: 'missing' }],
    workspaces: workspace,
    currentSessionId: '',
  });
  suite.check('Workspace 成员优先于 missing 兜底', built.blocks.length === 1 && built.blocks[0].kind === 'workspace');
}

// 6. Tag 块：多标签片段在每个所属块里都有一份；未打标签块最后；共享数按片段计
{
  const pins = [
    { id: 'p1', text: '一', tags: ['a', 'b'] },
    { id: 'p2', text: '二', tags: ['a'] },
    { id: 'p3', text: '三', tags: [] },
    { id: 'p4', text: '四', tags: [' b ', 'b', '#c'] },
    { id: 'p5', text: '五', tags: ['c'] },
  ];
  const built = api.buildTagBlocks(pins);
  const ids = built.blocks.map((block) => block.id);
  suite.check(
    'Tag 块按片段数降序，未打标签永远最后',
    ids.join(',') === 'tag:a,tag:b,tag:c,!untagged' || ids.join(',') === 'tag:b,tag:a,tag:c,!untagged',
    JSON.stringify(ids),
  );
  suite.check('未打标签块 id 固定为 !untagged', built.blocks[built.blocks.length - 1].id === api.MAP_TAG_UNTAGGED);
  suite.check(
    '多标签片段 copies 记录所有所属块（去重、规范化）',
    built.copies.get('p1').join(',') === 'tag:a,tag:b' &&
      built.copies.get('p4').join(',') === 'tag:b,tag:c' &&
      built.copies.get('p3').join(',') === '!untagged',
    JSON.stringify([...built.copies]),
  );
  suite.check(
    '每个块内保持传入的 pin 顺序',
    built.blocks.find((block) => block.id === 'tag:a').pinIds.join(',') === 'p1,p2' &&
      built.blocks.find((block) => block.id === 'tag:b').pinIds.join(',') === 'p1,p4' &&
      built.blocks.find((block) => block.id === 'tag:c').pinIds.join(',') === 'p4,p5',
  );
  suite.check(
    '标签交集只统计多标签片段，且关系双向',
    built.overlaps.length === 2 &&
      built.overlaps.some((row) => row.a === 'tag:a' && row.b === 'tag:b' && row.count === 1) &&
      built.overlaps.some((row) => row.a === 'tag:b' && row.b === 'tag:c' && row.count === 1) &&
      built.relations.get('tag:a').get('tag:b') === 1 &&
      built.relations.get('tag:b').get('tag:c') === 1 &&
      !built.relations.get('tag:a')?.has('tag:c'),
    JSON.stringify(built.overlaps),
  );
  suite.check(
    '标签对共享两条片段时计数为 2',
    (() => {
      const more = api.buildTagBlocks([
        { id: 'q1', tags: ['x', 'y'] },
        { id: 'q2', tags: ['x', 'y'] },
        { id: 'q3', tags: ['x'] },
      ]);
      return more.relations.get('tag:x').get('tag:y') === 2 && more.blocks.find((block) => block.id === 'tag:x').pinIds.length === 3;
    })(),
  );
  suite.check('返回值带 pinById（悬浮/跳转取原文用）', built.pinById.get('p5').text === '五');
  suite.check(
    '非法/重复 pin 被忽略且不破坏副本身份',
    (() => {
      const odd = api.buildTagBlocks([
        { id: 'ok', tags: ['x'] },
        { id: '', tags: ['x'] },
        { id: 'ok', tags: ['y'] },
        { tags: ['y'] },
        null,
      ]);
      return odd.pinById.size === 1 && odd.copies.get('ok').join(',') === 'tag:x' && odd.blocks.length === 1;
    })(),
  );
  suite.check('没有标签的多个片段共用一个未打标签块', (() => {
    const empty = api.buildTagBlocks([{ id: 'e1', tags: [] }, { id: 'e2', tags: [''] }, { id: 'e3' }]);
    return empty.blocks.length === 1 && empty.blocks[0].id === '!untagged' && empty.blocks[0].pinIds.join(',') === 'e1,e2,e3';
  })());
}

// 7. 块主题色：稳定、可重复，但相邻有色块不撞色；中性块（未打标签/缺失）单独用灰
{
  const ids = Array.from({ length: 24 }, (_, index) => `tag:item-${index}`);
  const colors = api.assignBlockColors(ids, new Set());
  let adjacentSame = 0;
  for (let index = 1; index < colors.length; index += 1) if (colors[index] === colors[index - 1]) adjacentSame += 1;
  suite.check('相邻有色块不撞色', adjacentSame === 0, JSON.stringify(colors));
  suite.check('颜色都来自调色板', colors.every((color) => api.MAP_BLOCK_PALETTE.includes(color)));
  suite.check('颜色允许在色板用完后重复', colors.length > api.MAP_BLOCK_PALETTE.length && new Set(colors).size <= api.MAP_BLOCK_PALETTE.length);
  suite.check('同一输入稳定（hash，不用随机数）', api.assignBlockColors(ids, new Set()).join(',') === colors.join(','));
  suite.check('同一 key 在同一位置得到相同颜色', api.assignBlockColors(['tag:a', 'tag:b'], new Set())[0] === api.assignBlockColors(['tag:a', 'tag:b'], new Set())[0]);
  const mixed = api.assignBlockColors(['tag:a', '!untagged', 'tag:b', 'project:missing'], new Set(['!untagged', 'project:missing']));
  suite.check(
    '中性块用中性色，并且不影响有色块的相邻避让',
    mixed[1] === api.MAP_BLOCK_NEUTRAL && mixed[3] === api.MAP_BLOCK_NEUTRAL && mixed[0] !== api.MAP_BLOCK_NEUTRAL && mixed[2] !== api.MAP_BLOCK_NEUTRAL,
    JSON.stringify(mixed),
  );
  suite.check('分页大小仍是设计值（项目 6 / Tag 8）', api.MAP_PAGE_PROJECTS === 6 && api.MAP_PAGE_TAGS === 8);
}

suite.end();
