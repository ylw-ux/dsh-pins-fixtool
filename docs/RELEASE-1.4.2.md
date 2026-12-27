# 1.4.2 — 片段地图全局层悬停闪烁修复

> 从 1.4.1 升级：`dsh plugin --profile web add dsh-pins`（或更新已有的），刷新页面。
> 只改地图悬停的实现，数据格式、存储键和备份格式都不变。

## 问题

在片段地图的**全局层**里，把鼠标停到某个对话卡片上时，偶尔会出现整张地图闪烁：当前悬停的卡片、关系线，以及其他工作区块会一起反复变暗、变亮。

## 原因

地图悬停是直接改 DOM 的实现，每次重绘都会调用 `refreshOverlay()`。原来的流程每次都先：

1. `clearOverlayDom()`：移除所有卡片的 `is-dim` / `is-lit` / `is-source`，以及所有工作区块的 `is-related` 和容器的 `has-active`；
2. 读取几何位置、绘制关系线；
3. 再把上述高亮类全部加回去。

这些高亮使用 `opacity` / `border-color` / `box-shadow` 过渡。重复刷新时，“清空 → 读取布局 → 重挂”会把同一组过渡从头播放，于是高亮卡片和远处工作区一起闪烁。宿主数据刷新、React 重绘或一次重复的悬停刷新都会触发这条路径，所以它只在有时候出现。

另外，悬停离场原来只看一次 `pointerout` 的 `relatedTarget`。样式或 DOM 改变时，浏览器可能给出一次并不代表指针真的离开的 `pointerout`，导致高亮被清掉、随后又点亮。

## 修复

- **高亮改为差异更新**：不再整图清空高亮类，而是记录本轮应该保留的 `is-related` / `is-source` / `is-lit` / `is-dim`，只移除多出来的元素。重复 `refreshOverlay()` 不会再改动同一组 `classList`，也就不会重启过渡。
- `has-active` 只在关系高亮真正存在 / 消失时切换；`is-pinned` 改为 `classList.toggle`，避免每次刷新先摘再挂。
- **离场前复核指针**：`scheduleHoverClear()` 延迟结束时用 `document.elementFromPoint` 再检查指针是否仍停在原来的悬停目标上；仍停在原卡片上就不清除高亮。真的离开了才执行清除。
- 关系线 SVG 及其所有后代显式加 `pointer-events:none`，确保连线不会接管悬停。

## 验证

- `npm run check` 全部通过。
- 新增回归守卫，覆盖：
  - 高亮按差异更新、不再从 `clearOverlayDom()` 里批量移除高亮类；
  - 悬停清除前会用 `elementFromPoint` 复核指针；
  - 关系线 SVG 及后代不接管指针事件。
- 地图原有的拖动、整块拖放、关系线开关、悬停浮窗和跳转逻辑未改。
