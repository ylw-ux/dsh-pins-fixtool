/**
 * 探针：片段地图的手感数学（弹簧 + 落点分离）。
 *
 * 这些是「拖动跟手 + 落点回弹」的全部数学，必须保证：
 * - 一定收敛（不能永远在动，否则 rAF 永不停）；
 * - 帧率无关（120Hz/144Hz 的手感与 60Hz 一致）；
 * - 过冲有界（不能弹成弹簧床）；
 * - 落点不能压在别的块上，块高不同也成立，负坐标四个方向都自由。
 *
 * 浏览器里的动画在组件里用 ref + rAF 驱动，但数学本身是纯函数，这里能在 Node 里跑几千帧。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(['springStep', 'neighborDisplacement', 'settleBlockPosition'], { constants: ['NEIGHBOR_AMPLITUDE'] });

const suite = createSuite('片段地图：手感数学');

/** Run frames toward a target; returns the final state, the peak x and the convergence frame. */
const run = (target, frames, options) => {
  let state = { x: 0, y: 0, vx: 0, vy: 0 };
  let peak = 0;
  let convergedAt = null;
  for (let frame = 0; frame < frames; frame += 1) {
    const next = api.springStep(state, target, 1, options);
    state = { x: next.x, y: next.y, vx: next.vx, vy: next.vy };
    if (next.x > peak) peak = next.x;
    if (next.done && convergedAt === null) convergedAt = frame + 1;
  }
  return { state, peak, convergedAt };
};

// 1. 会停：60 帧内收敛，且最后确实在目标上
{
  const { state, convergedAt } = run({ x: 100, y: 40 }, 120);
  suite.check('60 帧内收敛到目标', convergedAt !== null && convergedAt <= 60, `convergedAt=${convergedAt}`);
  suite.check('收敛后位置误差 < 0.5px', Math.abs(state.x - 100) < 0.5 && Math.abs(state.y - 40) < 0.5, JSON.stringify(state));
  suite.check('收敛后速度归零', Math.abs(state.vx) < 0.05 && Math.abs(state.vy) < 0.05, `vx=${state.vx}`);
}

// 2. 过冲有界：默认参数下不超过目标 8%
{
  const { peak } = run({ x: 100, y: 0 }, 120);
  suite.check('过冲 < 8%（不会弹成弹簧床）', peak <= 108, `peak=${peak.toFixed(2)}`);
}

// 3. 帧率无关：一步 dt=2 与两步 dt=1 应基本一致
{
  let a = { x: 0, y: 0, vx: 0, vy: 0 };
  const one = api.springStep(a, { x: 100, y: 0 }, 2);
  const step1 = api.springStep(a, { x: 100, y: 0 }, 1);
  const two = api.springStep(step1, { x: 100, y: 0 }, 1);
  suite.check('dt 归一：一帧 32ms ≈ 两帧 16ms', Math.abs(one.x - two.x) < 2, `one=${one.x.toFixed(2)} two=${two.x.toFixed(2)}`);
  suite.check('dt 归一后方向一致', one.x > 0 && two.x > 0);
}

// 4. 已在目标：一步就 done，不抖
{
  const next = api.springStep({ x: 50, y: 50, vx: 0, vy: 0 }, { x: 50, y: 50 }, 1);
  suite.check('已在目标 → 立即静止', next.done === true && Math.abs(next.x - 50) < 0.01, JSON.stringify(next));
}

// 5. 参数边界：过大的 dt 被夹住，不会一步飞出去
{
  const next = api.springStep({ x: 0, y: 0, vx: 0, vy: 0 }, { x: 100, y: 0 }, 999);
  suite.check('dt 被夹到安全范围', Number.isFinite(next.x) && next.x > 0 && next.x <= 100, `x=${next.x}`);
}

// 6. 坏输入不产生 NaN
{
  const next = api.springStep(undefined, undefined, undefined);
  suite.check('空状态/空目标不产生 NaN', Number.isFinite(next.x) && Number.isFinite(next.y) && Number.isFinite(next.vx));
}


// 7. 邻居位移：方向、上限、随拖动距离增长、随距离衰减、scale=0 归零
{
  const none = api.neighborDisplacement(0, 0, {});
  suite.check('无方向 → 位移 0', none.dx === 0 && none.dy === 0, JSON.stringify(none));
  const near = api.neighborDisplacement(100, 0, { dragDistance: 200, scale: 1 });
  suite.check('幅度不超过上限', Math.hypot(near.dx, near.dy) <= 16 + 1e-9, JSON.stringify(near));
  suite.check('方向与邻居同向', near.dx > 0 && Math.abs(near.dy) < 1e-9, JSON.stringify(near));
  const small = api.neighborDisplacement(100, 0, { dragDistance: 20 });
  const big = api.neighborDisplacement(100, 0, { dragDistance: 200 });
  suite.check('拖得越远，邻居让得越多', Math.hypot(big.dx, big.dy) > Math.hypot(small.dx, small.dy), JSON.stringify({ big, small }));
  const far = api.neighborDisplacement(2000, 0, { dragDistance: 200 });
  suite.check('邻居越远，衰减越多', far.dx < big.dx, JSON.stringify({ far, big }));
  const zero = api.neighborDisplacement(100, 0, { dragDistance: 200, scale: 0 });
  suite.check('松手归零（scale=0）', zero.dx === 0 && zero.dy === 0, JSON.stringify(zero));
}

// 8. 落点分离：块大小可变，任何两张块都不能重叠
{
  const overlaps = (left, width, height, other) => {
    const overlapX = Math.min(left.x + width, other.x + other.width) - Math.max(left.x, other.x);
    const overlapY = Math.min(left.y + height, other.y + other.height) - Math.max(left.y, other.y);
    return overlapX > 0 && overlapY > 0;
  };
  const free = api.settleBlockPosition({ x: 300, y: 200 }, { width: 440, height: 300 }, []);
  suite.check('没有其它块 → 原地不动', free && free.x === 300 && free.y === 200, JSON.stringify(free));

  const negative = api.settleBlockPosition({ x: -500, y: -300 }, { width: 440, height: 300 }, []);
  suite.check('负坐标四个方向都自由（不钳到 0）', negative && negative.x === -500 && negative.y === -300, JSON.stringify(negative));

  const touching = api.settleBlockPosition({ x: 0, y: 0 }, { width: 100, height: 100 }, [{ x: 116, y: 0, width: 100, height: 100 }]);
  suite.check('只隔 16px 且不重叠 → 不动', touching && touching.x === 0 && touching.y === 0, JSON.stringify(touching));

  const horizontal = api.settleBlockPosition({ x: 500, y: 100 }, { width: 440, height: 300 }, [{ x: 700, y: 100, width: 440, height: 300 }]);
  suite.check(
    '宽块横向重叠 → 沿较小的 x 轴让开',
    horizontal && !overlaps(horizontal, 440, 300, { x: 700, y: 100, width: 440, height: 300 }),
    JSON.stringify(horizontal),
  );

  const vertical = api.settleBlockPosition({ x: 0, y: 100 }, { width: 440, height: 300 }, [{ x: 0, y: 300, width: 440, height: 120 }]);
  suite.check(
    '高块纵向重叠 → 沿较小的 y 轴让开',
    vertical && !overlaps(vertical, 440, 300, { x: 0, y: 300, width: 440, height: 120 }),
    JSON.stringify(vertical),
  );

  const obstacles = [
    { x: 80, y: 0, width: 100, height: 200 },
    { x: 0, y: 80, width: 200, height: 100 },
  ];
  const crowded = api.settleBlockPosition({ x: 0, y: 0 }, { width: 100, height: 100 }, obstacles);
  suite.check(
    '多块夹住时结果与所有块都不重叠',
    crowded && obstacles.every((other) => !overlaps(crowded, 100, 100, other)),
    JSON.stringify(crowded),
  );

  const surrounded = api.settleBlockPosition(
    { x: 0, y: 0 },
    { width: 100, height: 100 },
    [...obstacles, { x: -120, y: -80, width: 100, height: 100 }],
  );
  suite.check('找不到空位 → 返回 null（调用方回退到原偏移，不硬接受重叠）', surrounded === null, JSON.stringify(surrounded));

  const bad = api.settleBlockPosition({ x: 10, y: 20 }, { width: 0, height: 0 }, [{ x: 0, y: 0, width: 0, height: 0 }]);
  suite.check('零尺寸障碍不产生 NaN', bad && Number.isFinite(bad.x) && Number.isFinite(bad.y), JSON.stringify(bad));
}
suite.end();
