/**
 * 重叠判定探针：抽出 client.js 里的 findOverlappingPin + countOverlappingPins 真跑。
 * 重点是"首尾相接不算重叠"与"读不到偏移时不拦"。
 * 用法：node overlap-probe.js <client.js>
 */
const fs = require('fs');
const path = require('path');

/** Default target: the repo's client.js; override with argv[2]. */
const CLIENT = process.argv[2] || path.join(__dirname, '..', 'client.js');
const src = fs.readFileSync(CLIENT, 'utf8');

function extract(name) {
  const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
  if (!m) throw new Error(`找不到 ${name}`);
  const open = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`${name} 没有闭合`);
}

const factory = new Function(
  `${extract('anchorQuote')}\n${extract('rawInterval')}\n${extract('quoteInterval')}\n${extract('intervalsIntersect')}\n${extract('sameAnchor')}\n${extract('findOverlappingPin')}\n${extract('countOverlappingPins')}\nreturn { sameAnchor, findOverlappingPin, countOverlappingPins };`,
);
const { sameAnchor, findOverlappingPin, countOverlappingPins } = factory();

const results = [];
const check = (name, ok, detail = '') => results.push([name, ok, detail]);

/** 造一条 pin 或候选锚点。 */
const mk = (flowKey, offset, quote, node) => ({ id: `${flowKey}#${offset}`, anchor: { flowKey, node: node ?? flowKey, offset, quote } });
const cand = (flowKey, offset, quote, node) => ({ flowKey, node: node ?? flowKey, offset, quote });

// —— 应当拦下 ——
check('完全同一段 → 拦', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r1', 10, 'abcdef')) !== null);
check('部分重叠 → 拦', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r1', 13, 'defghi')) !== null);
check('候选被包含 → 拦', findOverlappingPin([mk('r1', 10, 'abcdefgh')], cand('r1', 12, 'cd')) !== null);
check('候选包含旧的 → 拦', findOverlappingPin([mk('r1', 12, 'cd')], cand('r1', 10, 'abcdefgh')) !== null);

// —— 应当放行 ——
check('首尾相接（候选在后）→ 放行', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r1', 16, 'ghij')) === null);
check('首尾相接（候选在前）→ 放行', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r1', 4, 'wxyz')) === null);
check('中间有间隔 → 放行', findOverlappingPin([mk('r1', 10, 'abcd')], cand('r1', 20, 'xyz')) === null);
check('不同行 → 放行', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r2', 10, 'abcdef')) === null);
check('同一行但不同节点 → 放行', findOverlappingPin([mk('r1', 10, 'abcdef', 'n1')], cand('r1', 10, 'abcdef', 'n2')) === null);
check('旧片段偏移读不到 → 放行', findOverlappingPin([mk('r1', -1, 'abcdef')], cand('r1', 10, 'abcdef')) === null);
check('候选偏移读不到 → 放行', findOverlappingPin([mk('r1', 10, 'abcdef')], cand('r1', -1, 'abcdef')) === null);
check('空 quote → 放行', findOverlappingPin([mk('r1', 10, '')], cand('r1', 10, 'abc')) === null);
check('截断片段之后紧接的选区 → 放行', findOverlappingPin([mk('r1', 0, 'x'.repeat(2000))], cand('r1', 2000, 'yy')) === null);

// —— 测量空间：raw 优先（F-19 / F-20）——
// 同一对记录，在 raw 空间不相交、在折叠空间相交。判定必须跟阴影用同一个空间。
{
  const foldedPin = { anchor: { flowKey: 'r1', node: 'n1', offset: 10, quote: 'abc', rawOffset: 20, rawLength: 3 } };
  const foldedCand = { flowKey: 'r1', node: 'n1', offset: 10, quote: 'xy', rawOffset: 10, rawLength: 2 };
  check('raw 空间不相交 → 放行（折叠空间里会误判重叠）', findOverlappingPin([foldedPin], foldedCand) === null);
}
{
  const legacy = { anchor: { flowKey: 'r1', node: 'n1', offset: 10, quote: 'abcdef' } };
  const fresh = { flowKey: 'r1', node: 'n1', offset: 10, quote: 'abcdef', rawOffset: 100, rawLength: 6 };
  check('一边没有 raw → 两边都用折叠空间（不混单位）', findOverlappingPin([legacy], fresh) !== null);
}
{
  // 旧数据的 quote 与 rawQuote 折叠后不同：按 raw 长度算，长度 4 而不是 quote 的 7。
  const legacyQuote = { anchor: { flowKey: 'r1', node: 'n1', offset: 0, quote: 'abcd', rawOffset: 0, rawLength: 4, rawQuote: 'a b c d' } };
  const next = { flowKey: 'r1', node: 'n1', offset: 5, quote: 'efg', rawOffset: 4, rawLength: 3 };
  check('旧数据 quote 与 raw 长度分歧时按 raw 区间比较', findOverlappingPin([legacyQuote], next) === null);
}
{
  const a = { anchor: { flowKey: 'r1', node: 'n1', offset: 0, quote: 'abcde', rawOffset: 0, rawLength: 10 } };
  const b = { anchor: { flowKey: 'r1', node: 'n1', offset: 0, quote: 'fghij', rawOffset: 5, rawLength: 10 } };
  check('计数同样按 raw 区间：一对重叠 → 1', countOverlappingPins([a, b]) === 1);
  const c = { anchor: { flowKey: 'r1', node: 'n1', offset: 0, quote: 'abcde', rawOffset: 0, rawLength: 10 } };
  const d = { anchor: { flowKey: 'r1', node: 'n1', offset: 10, quote: 'fghij', rawOffset: 10, rawLength: 10 } };
  check('计数：raw 首尾相接 → 0', countOverlappingPins([c, d]) === 0);
}

// —— 身份：同一段文字的两处不是同一段（F-18）——
const ident = (over) => ({ flowKey: 'r1', node: 'n1', rawQuote: '相同的话', rawOffset: 0, rawLength: 4, ...over });
check('同文同区间 → 同一段', sameAnchor(ident({}), ident({})) === true);
check('同文不同区间（第二处）→ 不是同一段', sameAnchor(ident({}), ident({ rawOffset: 50 })) === false);
check('同文相交的区间 → 同一段', sameAnchor(ident({ rawOffset: 0 }), ident({ rawOffset: 2 })) === true);
check('同文不同节点 → 不是同一段', sameAnchor(ident({}), ident({ node: 'n2' })) === false);
check('同文、另一方没有区间 → 视为同一段（旧数据）', sameAnchor(ident({}), { flowKey: 'r1', node: 'n1', rawQuote: '相同的话' }) === true);
check('不同文 → 不是同一段', sameAnchor(ident({}), ident({ rawQuote: '别的话' })) === false);

// —— 计数 ——
check('无重叠 → 0', countOverlappingPins([mk('r1', 0, 'abcd'), mk('r1', 10, 'efgh')]) === 0);
check('一对重叠 → 1', countOverlappingPins([mk('r1', 0, 'abcdef'), mk('r1', 4, 'ghij')]) === 1);
check('三条：第三条与第二条首尾相接 → 只算 1', countOverlappingPins([mk('r1', 0, 'abcdefghij'), mk('r1', 5, 'abcdefghij'), mk('r1', 15, 'abcdefghij')]) === 1);
check('三条：第三条咬进第二条 → 算 2', countOverlappingPins([mk('r1', 0, 'abcdefghij'), mk('r1', 5, 'abcdefghij'), mk('r1', 14, 'abcdefghij')]) === 2);
check('嵌套三条 → 2', countOverlappingPins([mk('r1', 0, 'x'.repeat(100)), mk('r1', 10, 'x'.repeat(10)), mk('r1', 30, 'x'.repeat(10))]) === 2);
check('不同行各自独立 → 0', countOverlappingPins([mk('r1', 0, 'abcdef'), mk('r2', 4, 'abcdef')]) === 0);
check('计数忽略读不到偏移的记录', countOverlappingPins([mk('r1', -1, 'abcdef'), mk('r1', 0, 'abc')]) === 0);

for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + detail}`);
const failed = results.filter(([, ok]) => !ok).length;
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);



