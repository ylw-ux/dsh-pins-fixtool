/**
 * 探针：文本投影一致性（F-01）。
 *
 * 一条硬约束：`indexText(row).raw` 必须等于 `Range.toString()` 在同一行上返回的字符串。
 * 存下来的引文就是后者产出的——只要索引比它少一段文字，后面所有偏移都会错位，同一段话
 * 就再也匹配不上。历史上缺的正是「aria-hidden（KaTeX 的屏幕阅读器副本）」与「折叠内容」
 * 这两类文字，公式句与折叠块里的固定项因此永远「原文未找到」。
 *
 * 这里用一个最小 DOM（只实现 createTreeWalker 与 closest）把两件事固定下来：
 * 1. 投影里包含 aria-hidden 与 hidden="until-found" 的文字，且切出来的区间正好是引文；
 * 2. 「这段文字在折叠块里吗」按 range 的容器算，而不是按整行算。
 */
const { sandbox, createSuite } = require('./lib');

// 只提供 indexText 真正用到的两个宿主接口；元素由下面手写的最小节点表示。
const PREAMBLE = `
const NodeFilter = { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3, SHOW_TEXT: 4 };

const document = {
  createTreeWalker(root, what, filter) {
    const texts = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        texts.push(node);
        return;
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(root);
    const accepted = filter ? texts.filter((node) => filter.acceptNode(node) === NodeFilter.FILTER_ACCEPT) : texts;
    let index = 0;
    return { nextNode: () => (index < accepted.length ? accepted[index++] : null) };
  },
};
`;

const api = sandbox(['indexText', 'isFoldedRange'], { preamble: PREAMBLE });

const ATTR_SELECTORS = {
  '[hidden]': (node) => node.getAttribute('hidden') !== null,
  '[aria-hidden="true"]': (node) => node.getAttribute('aria-hidden') === 'true',
};
const matches = (node, selector) =>
  node.nodeType === 1 &&
  selector.split(',').some((part) => {
    const check = ATTR_SELECTORS[part.trim()];
    return check ? check(node) : false;
  });

const text = (value) => ({ nodeType: 3, nodeValue: value, parentElement: null });
const el = (tagName, attributes, children) => {
  const node = {
    nodeType: 1,
    tagName,
    attributes: attributes ?? {},
    childNodes: [],
    parentElement: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    closest(selector) {
      let current = this;
      while (current) {
        if (matches(current, selector)) return current;
        current = current.parentElement;
      }
      return null;
    },
  };
  for (const child of children ?? []) {
    child.parentElement = node;
    node.childNodes.push(child);
  }
  return node;
};

const suite = createSuite('文本投影：索引等于 Range 的字符串');

// 一个典型的"公式 + 折叠推理"行：KaTeX 的屏幕阅读器副本是 aria-hidden，推理是 until-found。
const reasoning = el('span', { hidden: 'until-found' }, [text('推导：x=1')]);
const row = el('div', { 'data-chat-flow-key': 'k1' }, [
  el('span', {}, [text('当 ')]),
  el('span', { 'aria-hidden': 'true' }, [el('span', {}, [text('x=1')])]),
  el('span', {}, [text(' 时，')]),
  reasoning,
]);

const index = api.indexText(row);

suite.check('投影包含 aria-hidden 与折叠文字（等于 Range 的字符串）', index.raw === '当 x=1 时，推导：x=1', JSON.stringify(index.raw));
suite.check('按存下来的偏移切片，切出来的正好是引文', index.raw.slice(2, 5) === 'x=1', JSON.stringify(index.raw.slice(2, 5)));
suite.check('折叠内容的偏移也正确', index.raw.slice(8) === '推导：x=1', JSON.stringify(index.raw.slice(8)));
suite.check('同一段文字出现两次时，第一次命中在公式里', index.raw.indexOf('x=1') === 2, String(index.raw.indexOf('x=1')));

// isFoldedRange：按 range 的容器判断，而不是按整行
suite.check('range 落在折叠块里 → 折叠', api.isFoldedRange({ commonAncestorContainer: reasoning.childNodes[0] }) === true);
suite.check('range 落在可见文字里 → 不折叠', api.isFoldedRange({ commonAncestorContainer: row.childNodes[0].childNodes[0] }) === false);
suite.check('拿不到 range → 不折叠', api.isFoldedRange(null) === false);

// 整行被折叠时，索引照样给出文字（否则跳转连区间都算不出来）
const foldedRow = el('div', { hidden: 'until-found' }, [el('span', {}, [text('整行都在折叠里')])]);
suite.check('整行折叠：索引仍然可用', api.indexText(foldedRow).raw === '整行都在折叠里');

suite.end();
