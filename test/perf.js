/**
 * 性能不变量探针：源码级断言，防这些优化被后续改动悄悄退回。
 *
 * 这些都不是"有没有功能"，而是"每帧/每次重绘做多少工作"，肉眼很难发现退化。
 *
 * 用法：node perf-probe.js <client.js>
 */
const fs = require('fs');
const path = require('path');

/** Default target: the repo's client.js; override with argv[2]. */
const CLIENT = process.argv[2] || path.join(__dirname, '..', 'client.js');
const src = fs.readFileSync(CLIENT, 'utf8');

const results = [];
const check = (name, ok, detail = '') => results.push([name, ok, detail]);

// 1) 行查找不再是对每个 pin 扫所有行
check('绘制用 byKey 查找表定位行', src.includes('const byKey = new Map();') && src.includes('byKey.get(pin.anchor?.flowKey)'));
check('连线跟随拖动后的位置', /const from = positionOf\(edge\.a\)/.test(src) && /const to = positionOf\(edge\.b\)/.test(src));
check(
  '总结视图不渲染片段专用控件',
  src.includes("mode !== 'summaries' && tags.length > 0") && src.includes("creating && mode !== 'summaries'"),
);
check('悬停浮窗跟随拖动后的位置', /const position = positionOf\(hoverNode\.id\)/.test(src));
check(
  '总结视图的导出被显式拒绝，不会悄悄导出片段',
  src.includes("if (input?.mode === 'summaries')") && src.includes('总结视图暂时不支持导出'),
);
check('绘制里不再有 rows.find 的 O(片段×行) 扫描', !/const row = rows\.find\(/.test(src));

// 2) 行查询限定在会话滚动容器内（找不到时回退 document）
check('markedRows 优先限定会话容器', /document\.querySelector\('\[data-conversation-scroll\]'\) \?\? document/.test(src));

// 3) 已定位 Range 复用
check('存在 located 缓存', /located: new Map\(\)/.test(src));
check('绘制复用缓存（行相同即复用）', /const reusable =/.test(src) && /cached\.row === row/.test(src));
check('缓存复用前校验 Range 仍在 DOM 上', /cached\.range\.startContainer\?\.isConnected !== false/.test(src));
check('被改动的行会丢弃缓存', /function dropLocatedFor\(row\)/.test(src) && /dropLocatedFor\(owner\)/.test(src));
check('删除的 pin 会从缓存修剪', /markerState\.located\.delete\(id\)/.test(src));
check('合并后丢弃该行的定位缓存', /store\.merge\([\s\S]{0,600}dropLocatedFor\(row\)/.test(src));
check('切换会话清空缓存', /markerState\.located\.clear\(\)/.test(src));

// 4) 集合未变时跳过高亮重绘
check('存在 painted 快照', /painted: \[\]/.test(src));
check('按身份比较后跳过 registry.set', /const unchanged =/.test(src) && /if \(!unchanged\) \{/.test(src));

// 5) 指针层：关闭时不排帧、微小移动不排帧
check('指针层受开关门控（不排帧）', /if \(!pinHoverOn\) return;/.test(src));
check('微小移动不重新排帧', /Math\.abs\(previous\.clientX - event\.clientX\) < 2/.test(src));
check('指针路径只在有标记时工作', /markerState\.ranges\.size === 0/.test(src));

// 6) 绘制节流：非立即的重绘走 120ms 合并，立即的抢占计时器（F-22）
check('非立即重绘有合并延迟', /urgent \? 0 : 120/.test(src));
check(
  '立即重绘不被合并计时器吞掉',
  /if \(!urgent && \(markerState\.refreshSoon === true \|\| markerState\.refreshTimer !== null\)\) return;/.test(src) &&
    /if \(markerState\.refreshTimer !== null\) window\.clearTimeout\(markerState\.refreshTimer\);/.test(src),
);

// 7) 划选读取：按帧合并 + 拖动期间跳过
check('选区读取按帧合并', /if \(readFrame === 0\) readFrame = window\.requestAnimationFrame\(readNow\)/.test(src));
check('拖动期间跳过读取', /if \(dragging\) return;/.test(src) && /let dragging = false;/.test(src));
check('松手时读一次', /const onPointerUp = \(\) => \{\s*\r?\n\s*if \(!dragging\) return;\s*\r?\n\s*dragging = false;/.test(src));
check('窗口失焦重置拖动状态', /dragging = false;\s*\r?\n\s*if \(!stateRef\.current\) return;/.test(src));
// 7) 声明顺序：presenceById 依赖 sessionGroups，必须声明在后面（否则 TDZ 崩溃）
const orderIndex = (needle) => src.indexOf(needle);
check(
  'presenceById 在 sessionGroups 之后声明',
  orderIndex('const sessionGroups = React.useMemo') >= 0 &&
    orderIndex('const presenceById = React.useMemo') > orderIndex('const sessionGroups = React.useMemo'),
);

// 8) 片段地图手感：逐帧直写、不产生 React 提交
check('卡片改 transform 定位（不写 left/top）', src.includes('translate3d(${x}px, ${y}px, 0)') && src.includes('left:0;top:0;display:flex'));
check('拖动位置不再进 React state', !/setDragPos\(/.test(src) && !/dragPosRef/.test(src));
check(
  '拖动与平移的逐帧写入走 rAF',
  /state\.frame = window\.requestAnimationFrame/.test(src) && /pan\.frame = window\.requestAnimationFrame/.test(src),
);
check('连线端点可被直写（data-edge/端点）', src.includes("'data-edge':") && src.includes("getAttribute('data-a')"));
check(
  '平移不在 pointermove 里 setView',
  (() => {
    const block = src.match(/const onPointerMove = \(event\) => \{[\s\S]*?\n      \};/);
    return Boolean(block) && !/setView\(/.test(block[0]);
  })(),
);
check('弹簧用解析解（帧率无关）', /const wd = omega \* Math\.sqrt\(1 - zeta \* zeta\)/.test(src));
check(
  '手势提交后恢复实时位置',
  /useLayoutEffect\(\(\) => \{[\s\S]{0,220}movingRef\.current/.test(src),
);
check(
  '邻居位移是纯视觉量且有归零分支',
  /function neighborDisplacement\(/.test(src) && /state\.neighborScale = 0;/.test(src),
);
check(
  '邻居的连线也在同一帧被直写',
  src.includes('const affectedLines =') && /for \(const line of state\.affectedLines\)/.test(src),
);

// 9) 模型管理：列表 + 详情，按 id 编辑不改变默认模型
check('模型保存支持按 id 编辑且不改变默认', /function saveApiConfig\(patch, modelId\)/.test(src) && /function saveApiKey\(value, remember, modelId\)/.test(src) && /selectedId: state\.selectedId/.test(src));
check('模型管理是卡片列表 + 进入编辑页', src.includes("className: 'model-list'") && src.includes("className: 'model-editor-top'") && /model-card\$\{selected \? ' is-active' : ''\}/.test(src));
check('模型卡片有启用 / 复制 / 未配置提示', src.includes("'＋ 新建模型'") && src.includes("'启用这个模型'") && src.includes('不复制 Key'));
check('模型变更广播到面板与设置', /PINS_EVENTS\.dispatchEvent\(new Event\('models-changed'\)\)/.test(src) && (src.match(/addEventListener\('models-changed'/g) || []).length >= 2);
check('模型写入统一走 writeModelsFile（只此一处 writeJson）', (src.match(/writeJson\(MODELS_KEY/g) || []).length === 1 && /function writeModelsFile\(state\)/.test(src));
check('所有 key 查询走 apiKeyFor', !/modelKeyFor\(model\.id\) \|\| \(model\.id === LEGACY_MODEL_ID/.test(src));
for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + detail}`);
const failed = results.filter(([, ok]) => !ok).length;
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);



