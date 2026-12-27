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
check(
  '总结视图不渲染片段专用控件',
  src.includes("mode !== 'summaries' && tags.length > 0") && src.includes("creating && mode !== 'summaries'"),
);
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

// 8) 片段地图：分块模型 + 逐帧直写、不产生 React 提交
const mapStart = src.indexOf('function PinsMapView(props) {');
// The summary editor also reads the store; stop before it (and the modal) so this slice
// remains the map component only.
const mapEnd = src.indexOf('function SummaryEditor(', mapStart);
const map = mapStart >= 0 && mapEnd > mapStart ? src.slice(mapStart, mapEnd) : '';
check('地图组件边界可定位', Boolean(map));
check('旧环形/四列布局已退休，布局交给三列块网格 CSS', !/function layoutConversationMap|function layoutPinRing|function buildSessionPinGraph/.test(src) && src.includes('grid-template-columns:repeat(3,440px)') && src.includes('align-items:start'));
check('块拖动用 transform 直写（不改 left/top）', map.includes('blockEl.style.transform = `translate(${state.x}px, ${state.y}px)`') && !/setDragPos\(/.test(src) && !/dragPosRef/.test(src));
check('悬停不触发 React 渲染（hover 只写 ref + overlay）', map.includes('hoverRef.current = focus;') && map.includes('api.activateHover(focus)') && !/setHovered\(/.test(src) && !/setHover\(/.test(map));
check('拖动/平移的逐帧写入走 rAF', /state\.frame = window\.requestAnimationFrame/.test(map) && /frame = window\.requestAnimationFrame\(\(\) =>/.test(map));
check('地图平移/缩放不经过 React state', Boolean(map) && !/setView\(/.test(map) && map.includes('viewRef.current = {') && map.includes('world.style.transform ='));
check('拖块每帧跳过基础线，只刷 active overlay', /refreshOverlay\(\{ skipBase: true \}\)/.test(map) && /function frameDrag\(state, now\)/.test(map));
check('地图是纯读取视图（不写 localStorage / store / summaryStore）', Boolean(map) && !/localStorage|setItem|writeJson|store\.(?:add|remove|merge|addTag|removeTag|update)\(|summaryStore\.(?:add|remove|update|reload)\(/.test(map));
check(
  '悬停离场有 pointermove / pointerleave 兜底',
  map.includes('pointerMove(event)') &&
    map.includes('pointerLeave()') &&
    map.includes('scheduleHoverClear(hoverRef.current, { x: event.clientX, y: event.clientY })'),
);
check(
  '全局层悬停高亮按差异更新，不整图清空重挂',
  map.includes('function markOverlay(') &&
    map.includes('function pruneOverlayClasses(') &&
    !/function clearOverlayDom\(\)[\s\S]{0,1400}classList\.remove\('is-dim'/.test(map) &&
    !/function clearOverlayDom\(\)[\s\S]{0,1400}classList\.remove\('has-active'/.test(map),
);
check(
  '悬停清除前检查指针是否仍停在原目标（防止假 pointerout 闪烁）',
  map.includes('function pointerStillOnFocus(') &&
    map.includes('document.elementFromPoint(point.x, point.y)') &&
    map.includes('if (pointerStillOnFocus(point, current)) return;') &&
    map.includes('scheduleHoverClear(focus, { x: event.clientX, y: event.clientY })') &&
    map.includes('scheduleHoverClear(hoverRef.current, { x: event.clientX, y: event.clientY })'),
);
check('关系线 SVG 及其后代不接管指针事件', src.includes('.dsh-pins-map-edges *{pointer-events:none}'));
check('初始取景允许三列网格放大到 1.3，不被旧 1.05 上限卡住', map.includes('Math.min(1.3, availW / bw, availH / bh)'));
check('拖块时邻居在同一帧被带动并重画', /for \(const neighbor of state\.neighbors\)[\s\S]{0,600}refreshOverlay\(\{ skipBase: true \}\)/.test(map));
check('手势结束后提交偏移并恢复实时位置', map.includes('if (!dragRef.current) {') && map.includes('applyOffsets();') && map.includes('offsetsRef.current.set(state.offsetKey'));
check('拖放落点先经过块级防重叠（找不到空位回退原偏移）', map.includes('resolveBlockDrop(state)') && map.includes('settleBlockPosition(') && map.includes('const committed = offsetsRef.current.get(state.offsetKey)'));
check('布局变化后会重新避让已有偏移', map.includes('settleOffsetsAfterLayout();') && map.includes('function settleOffsetsAfterLayout()'));
check(
  '设置入口适配 DSH 0.3：settings.section + 插件行配置，并保留 0.2 旧页签',
  src.includes("slots.inject('settings.section'") &&
    src.includes("slots.inject('plugins.row.config'") &&
    src.includes("slots.inject('settings.plugins.tab'"),
);
check(
  '总结可编辑：Markdown 原文、按需预览、保存与取消',
  src.includes('function SummaryEditor(') &&
    src.includes("'预览修改后内容'") &&
    src.includes("'保存修改'") &&
    src.includes("openSummaryModal({ kind: 'edit'") &&
    src.includes('const cleanBody = body.trim()'),
);
check(
  'AI 回复首行拆标题，生成与粘贴路径都使用',
  (src.match(/splitSummaryReply\(reply\)/g) || []).length >= 2 &&
    src.includes('第一行只写一个概括全文主题的短标题'),
);
check('弹簧用解析解（帧率无关）', /const wd = omega \* Math\.sqrt\(1 - zeta \* zeta\)/.test(src));
check(
  '邻居位移是纯视觉量且有归零分支',
  /function neighborDisplacement\(/.test(src) && /state\.neighborScale <= 0\.02 \? 0 : state\.neighborScale \* 0\.82/.test(map),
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
