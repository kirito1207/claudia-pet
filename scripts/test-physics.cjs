const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const P = require('../web/dsh-physics.js');
const Motion = require('../web/pet-motion.js');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);
const bounds = { minX: 0, minY: 0, maxX: 1600, maxY: 900 };
const cfg = { ...P.DEFAULT_PHYSICS };
function harness() {
  let time = 0, seq = 0; const pending = new Map(), messages = [];
  const m = new Motion(P, p => messages.push(p), cb => { pending.set(++seq, cb); return seq; }, id => pending.delete(id), () => time);
  return { m, messages, frame(dt = 16) {
    time += dt; const callbacks = [...pending.values()]; pending.clear(); callbacks.forEach(cb => cb());
  } };
}
// A small (40px), fast horizontal stroke must retain DSH's lateral speed, not fall vertically.
for (const dir of [-1, 1]) {
  const h = harness();
  h.m.begin({ id: 1, x: 600, y: 300, downX: 700, downY: 400, px: 700, py: 400, time: 0, physics: cfg, bounds, enabled: true });
  const trail = [{ t: 0, x: 700, y: 400 }];
  for (let i = 1; i <= 4; i++) {
    const p = { id: 1, px: 700 + i * 10 * dir, py: 400, time: i * 8 };
    h.m.pointer(p); trail.push({ t: p.time, x: p.px, y: p.py }); h.frame(8);
  }
  const expected = P.estimateReleaseVelocity(trail, 33, cfg);
  assert.ok(expected && expected.vx * dir > 500);
  const actualX = Math.round(h.m.state.x), actualY = Math.round(h.m.state.y);
  h.m.end({ id: 1, x: actualX, y: actualY, time: 33 });
  near(h.m.state.x, actualX); near(h.m.state.vx, expected.vx);
  h.frame();
  assert.ok((h.m.state.x - actualX) * dir > 8, 'short horizontal fling lost its lateral motion');
  assert.ok(Math.abs(h.m.state.y - actualY) < 1, 'first step fell instead of flinging');
  h.m.stop();
}
// Host lag: 250ms of mouse motion from AFTER the real mouse-up (reversing direction) arrives before the mouse-up.
// It must be ignored, and must not push the pre-release points out of the trail.
{
  const h = harness();
  h.m.begin({ id: 3, x: 600, y: 300, downX: 700, downY: 400, px: 700, py: 400, time: 0, physics: cfg, bounds, enabled: true });
  const trail = [{ t: 0, x: 700, y: 400 }];
  for (let i = 1; i <= 10; i++) { const p = { id: 3, px: 700 + i * 12, py: 400, time: i * 8 }; h.m.pointer(p); trail.push({ t: p.time, x: p.px, y: p.py }); }
  for (let i = 1; i <= 250; i++) h.m.pointer({ id: 3, px: 820 - i * 3, py: 400 + i, time: 81 + i });
  const expected = P.estimateReleaseVelocity(P.trimTrail(trail, 81), 81, cfg);
  assert.ok(expected && expected.vx > 500);
  h.m.end({ id: 3, x: 610, y: 300, time: 81 });
  near(h.m.state.vx, expected.vx); near(h.m.state.vy, expected.vy);
  h.m.stop();
}
// Pure back-and-forth motion has no net direction: DSH puts the pet down, without starting gravity.
const h = harness();
h.m.begin({ id: 2, x: 600, y: 300, downX: 700, downY: 400, px: 700, py: 400, time: 0, physics: cfg, bounds, enabled: true });
h.m.pointer({ id: 2, px: 750, py: 400, time: 25 }); h.frame(25);
h.m.pointer({ id: 2, px: 700, py: 400, time: 50 }); h.frame(25);
h.m.end({ id: 2, x: 610, y: 300, time: 51 });
assert.equal(h.m.phase, null); h.frame(); near(h.m.state.y, 300);
assert.equal(h.messages.at(-1).phase, 'end');

// Optional numerical parity against the actual installed dsh-pet bundle, not a second homemade reference.
if (process.argv[2]) {
  const context = {}; vm.runInNewContext(fs.readFileSync(process.argv[2], 'utf8'), context);
  const R = context.PetShared;
  for (const power of [.2, 1, 2.5]) {
    const physics = { ...cfg, throwPower: power };
    for (const dt of [.008, .016, .033, .06]) {
      near(P.springStep(-210, 300, 330, Math.min(dt, 1 / 30), power), R.springStep(-210, 300, 330, Math.min(dt, 1 / 30), power));
      let a = { x: 700, y: 300, vx: 800, vy: -100 }, b = { ...a };
      for (let i = 0; i < 400; i++) {
        const na = P.throwStep(a, dt, bounds, physics), nb = R.throwStep(b, dt, bounds, physics);
        for (const key of ['x','y','vx','vy']) near(na[key], nb[key]);
        assert.equal(na.atRest, nb.atRest); a = na; b = nb;
      }
      for (const width of [10, 20, 40, 120]) {
        const trail = Array.from({ length: 6 }, (_, i) => ({ t: i * 8, x: 700 + width * i / 5, y: 400 }));
        const av = P.estimateReleaseVelocity(trail, 41, physics), bv = R.estimateReleaseVelocity(trail, 41, physics);
        assert.equal(!!av, !!bv); if (av) { near(av.vx, bv.vx); near(av.vy, bv.vy); }
      }
    }
  }
  console.log('PASS: exact numerical parity with installed dsh-pet (4,800 flight steps, spring and small-stroke release cases)');
}
// Q 弹只在落地时压（2026-11-27 照 dsh-pet）：撞左右墙、撞顶不报 landing，落到底边才报，值是往下落的速度
{
  const h = harness();
  h.m.begin({ id: 1, x: 800, y: 400, downX: 800, downY: 400, px: 800, py: 400, time: 0, physics: cfg, bounds, enabled: true });
  h.m.phase = 'flight'; h.m.state = { x: 800, y: 400, vx: 4000, vy: -3000 }; h.m.last = 0;
  for (let i = 0; i < 600 && h.m.phase; i++) h.frame(16);
  const walls = h.messages.filter(m => m.edge === 'left' || m.edge === 'right' || m.edge === 'top'), lands = h.messages.filter(m => m.landing);
  assert.ok(walls.length > 0 && walls.every(m => !m.landing || m.y === bounds.maxY), 'wall / ceiling hits must not report a landing');
  assert.ok(lands.length > 0 && lands.every(m => m.y === bounds.maxY && m.landing > 0), 'landings happen on the floor with the falling speed');
}
// 桌面模式拖到另一块显示器（follow: false）：只换范围、不平移，从屏幕 1 右边拖过去要从屏幕 2 左边进来，不能飞到屏幕 2 最右边
{
  const screen1 = { minX: 0, minY: 0, maxX: 1600, maxY: 900 }, screen2 = { minX: 1920, minY: 0, maxX: 3520, maxY: 900 };
  const h = harness();
  h.m.begin({ id: 4, x: 1500, y: 400, downX: 1600, downY: 450, px: 1600, py: 450, time: 0, physics: cfg, bounds: screen1, enabled: true });
  h.m.pointer({ id: 4, px: 1900, py: 450, time: 16 }); h.frame();
  h.m.update({ id: 4, bounds: screen2, physics: cfg, enabled: true, follow: false });
  h.m.pointer({ id: 4, px: 2200, py: 450, time: 32 }); h.frame();
  assert.ok(h.m.state.x >= screen2.minX && h.m.state.x < screen2.minX + 200, `entered screen 2 at ${h.m.state.x}, not from its left side`);
  for (let i = 0; i < 60; i++) h.frame();
  assert.ok(Math.abs(h.m.state.x - 2100) < 5, `settled at ${h.m.state.x}, not under the pointer`);
  h.m.stop();
}
// 跟着 Claude 窗口（follow 缺省）：窗口挪了，她跟着平移
{
  const h = harness();
  h.m.begin({ id: 5, x: 600, y: 300, downX: 700, downY: 400, px: 700, py: 400, time: 0, physics: cfg, bounds, enabled: true });
  h.m.update({ id: 5, bounds: { minX: 100, minY: 50, maxX: 1700, maxY: 950 }, physics: cfg, enabled: true });
  near(h.m.state.x, 700); near(h.m.state.y, 350); near(h.m.target.x, 700);
  h.m.stop();
}
// 画得慢时也按真实时间跟手（2026-12-27 有人反馈拖动延迟很高）：不能帧数越低落后越多
{
  const behind = fps => {
    const h = harness(), wide = { minX: -1e6, minY: -1e6, maxX: 1e6, maxY: 1e6 }; let t = 0;
    h.m.begin({ id: 6, x: 0, y: 0, downX: 0, downY: 0, px: 0, py: 0, time: 0, physics: cfg, bounds: wide, enabled: true });
    while (t < 1500) { t += 1000 / fps; h.m.pointer({ id: 6, px: t, py: 0, time: t }); h.frame(1000 / fps); }
    const lag = t - h.m.state.x;   // 1000 像素 / 秒：落后几像素就是几毫秒
    for (let i = 0; i < fps; i++) h.frame(1000 / fps);
    assert.ok(Math.abs(h.m.state.x - t) < 1, `${fps} fps: not under the pointer a second after it stopped`);
    h.m.stop(); return lag;
  };
  const normal = behind(60);
  for (const fps of [30, 20, 15, 10, 5]) assert.ok(behind(fps) <= normal + 10, `${fps} fps: ${behind(fps)} ms behind the pointer, ${normal} ms at 60 fps`);
}
console.log('PASS: small fast horizontal fling, continuous release and no-gravity gentle put-down, landing-only squash signal, monitor switch without shift, no extra lag when the page draws slowly');
