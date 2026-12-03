/**
 * 探针：总结正文的 markdown 渲染。
 *
 * 这里断言的是结构，不是外观：列表断成几个、序号从几开始、表格有几列。三件事各有
 * 一次真实事故：CRLF 正文里的列表会让外层匹配成功、内层失败，于是原地死循环；有序
 * 与无序混排被合成一个列表，序号或项目符号必有一边是错的；表格里的 `\|` 被当成列
 * 分隔符，列数随之错位。
 */
const { sandbox, createSuite } = require('./lib');

// 只做一个最薄的可检查节点；渲染器只用到 h(tag, props, ...children)。
const PREAMBLE = `
const h = (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity) });
`;

const api = sandbox(['renderInline', 'renderMarkdown'], { preamble: PREAMBLE });

const suite = createSuite('正文 markdown：列表与表格');

const render = (text) => api.renderMarkdown(text);
const tags = (nodes, tag, out = []) => {
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.tag === tag) out.push(node);
    tags(node.children ?? [], tag, out);
  }
  return out;
};
const textOf = (node) => {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children ?? []);
};

// 1. CRLF 正文里的列表（原来会把渲染线程挂死）
{
  const blocks = render('- 甲\r\n- 乙\r\n');
  const lists = tags(blocks, 'ul');
  const items = tags(blocks, 'li');
  suite.check('CRLF 列表：两个项目、一个列表', lists.length === 1 && items.length === 2, JSON.stringify(blocks).slice(0, 200));
  suite.check('CRLF 列表：文字不带 \\r', items.map(textOf).join(',') === '甲,乙', items.map(textOf).join(','));
}

// 2. 有序与无序混排 → 两个列表
{
  const blocks = render('1. 一\n2. 二\n- 甲\n- 乙\n');
  const ordered = tags(blocks, 'ol');
  const unordered = tags(blocks, 'ul');
  suite.check(
    '混排：断成 ol + ul 两个列表',
    blocks.length === 2 && ordered.length === 1 && unordered.length === 1,
    blocks.map((node) => node.tag).join(','),
  );
  suite.check('混排：ol 两项、ul 两项', tags(ordered[0]?.children ?? [], 'li').length === 2 && tags(unordered[0]?.children ?? [], 'li').length === 2);
}

// 3. 有序列表保留起始序号
{
  const blocks = render('3. 丙\n4. 丁\n');
  const ordered = tags(blocks, 'ol')[0];
  suite.check('有序列表从 3 开始', ordered?.props?.start === 3, JSON.stringify(ordered?.props ?? {}));
  suite.check('从 1 开始时不多写 start', tags(render('1. 甲\n2. 乙\n'), 'ol')[0]?.props?.start === undefined);
}

// 4. 嵌套列表
{
  const blocks = render('- 甲\n  - 子\n');
  const items = tags(blocks, 'li');
  const lists = tags(blocks, 'ul');
  suite.check('缩进两格 → 子列表', items.length === 2 && lists.length === 2, JSON.stringify(blocks).slice(0, 240));
}

// 5. 表格：转义竖线不拆列
{
  const blocks = render('| A | B |\n| --- | --- |\n| x\\|y | z |\n');
  const table = tags(blocks, 'table')[0];
  const header = tags(table?.children ?? [], 'th');
  const cells = tags(table?.children ?? [], 'td');
  suite.check('表格：表头两列', header.length === 2, header.map(textOf).join(','));
  suite.check('表格：转义竖线留在单元格里', cells.length === 2 && textOf(cells[0]) === 'x|y', cells.map(textOf).join(' | '));
}

// 6. 分隔行必须每列都有短横
{
  const blocks = render('| A | B |\n| x | y |\n');
  suite.check('分隔行没有短横 → 不当表格', tags(blocks, 'table').length === 0, JSON.stringify(blocks).slice(0, 160));
  const aligned = render('| A | B |\n| :--- | ---: |\n| 1 | 2 |\n');
  suite.check('带对齐冒号的分隔行 → 表格', tags(aligned, 'table').length === 1);
}

// 7. 行比表头宽 → 截到表头列数
{
  const blocks = render('| A | B |\n| --- | --- |\n| 1 | 2 | 3 |\n');
  const cells = tags(blocks, 'td');
  suite.check('超宽的行按表头列数截断', cells.length === 2, cells.map(textOf).join(','));
}

// 8. 普通正文不受影响
{
  const blocks = render('第一段\n\n第二段\n');
  suite.check('两段普通正文 → 两个 p', tags(blocks, 'p').length === 2);
}

// 9. 代码块 info string 只取语言 token（F-28）
{
  const titled = render('```js title="x"\ncode\n```\n');
  const titledCode = tags(titled, 'code')[0];
  suite.check('info string 里的多余词不进 className', titledCode?.props?.className === undefined, JSON.stringify(titledCode?.props));
  const upper = render('```JS\ncode\n```\n');
  const upperCode = tags(upper, 'code')[0];
  suite.check('语言名小写后成为 lang- 类名', upperCode?.props?.className === 'lang-js', JSON.stringify(upperCode?.props));
}

suite.end();
