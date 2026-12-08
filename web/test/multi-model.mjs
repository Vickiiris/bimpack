/**
 * multi-model.mjs —— 同一场景叠加多个模型 / 拖拽替换
 *
 * 断言：
 *   - 「添加模型」按钮连续加载两个 glb 后场景里是 2 个模型（不互相顶掉），HUD / 列表合计正确
 *   - 拖 1 个文件 = 替换（旧模型被清掉并释放）；一次拖多个 = 依次叠加
 *   - 层级树「全部模型」= 两份构件的并集（分组按属性合并），选单个模型 = 只显示它
 *   - 单个模型可以隐藏 / 显示（根节点 visible），移除后释放并回退选中态
 *   - 相机取景覆盖所有模型（并集包围盒），加载第二个后不裁切
 *   - 全部移除后回到空状态（拖放区回来）
 *
 * node test/multi-model.mjs
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const URL = process.env.URL || 'http://localhost:5173/';
const A = path.resolve(HERE, 'fixture-equipment.glb');
const B = path.resolve(HERE, 'fixture-unified.glb');

let failed = 0;
const assert = (ok, msg) => {
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${msg}`);
};

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

/** 叠加：点右上角「添加模型」（同一 #fileInput，靠 dataset.mode 区分） */
const addModel = async (file, expectCount) => {
  await page.click('#btnOpen');
  await page.setInputFiles('#fileInput', file);
  await page.waitForFunction((n) => window.__bim?.models().length === n, expectCount, { timeout: 120000 });
  await page.waitForTimeout(700);   // 等相机过渡（加模型是 460ms 的平滑取景）
};

/**
 * 拖拽：真的走 drop 事件（不是调 API），验的是 window 上的那条分支。
 * 文件内容 base64 传进页面，在浏览器里拼成 File，塞进 DataTransfer。
 */
const dropModels = async (files) => {
  const items = files.map((f) => ({
    name: path.basename(f),
    b64: fs.readFileSync(f).toString('base64'),
  }));
  await page.evaluate((payload) => {
    const dt = new DataTransfer();
    for (const it of payload) {
      const bin = atob(it.b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      dt.items.add(new File([arr], it.name, { type: 'model/gltf-binary' }));
    }
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, items);
};

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__bim);

// ---- 1) 叠加两个模型 ----
await addModel(A, 1);
await addModel(B, 2);

const afterLoad = await page.evaluate(() => ({
  count: window.__bim.viewer.models.length,
  names: window.__bim.models().map((m) => m.name),
  parts: document.getElementById('hudParts').textContent,
  rows: [...document.querySelectorAll('.model-row')].map((r) => r.dataset.id),
  listHidden: document.getElementById('modelList').hidden,
}));
assert(afterLoad.count === 2, `场景里同时有 2 个模型（实际 ${afterLoad.count}）`);
assert(afterLoad.names.join('|') === 'fixture-equipment.glb|fixture-unified.glb',
  `两个模型都还在：${afterLoad.names.join(' / ')}`);
assert(afterLoad.parts === '37', `HUD 构件数是两份之和（19 + 18 = 37，实际 ${afterLoad.parts}）`);
assert(!afterLoad.listHidden && afterLoad.rows.length === 3,
  `模型列表 = 全部 + 2 行（实际 ${afterLoad.rows.length} 行）`);
assert(afterLoad.rows[0] === '__all__' && afterLoad.rows[1] !== afterLoad.rows[2],
  `首行是「全部模型」，下面每行一个模型（${afterLoad.rows.join(' / ')}）`);

// ---- 2) 层级树：全部模型 = 并集 ----
await page.evaluate(() => window.__bim.activateModel(null));
await page.waitForTimeout(200);
const allScope = await page.evaluate(() => {
  const root = window.__bim.tree.root;
  return {
    scope: window.__bim.state.treeScope?.id ?? null,
    total: document.getElementById('treeCount').textContent,
    top: root.children.map((n) => n.name),
  };
});
assert(allScope.scope === null, '「全部模型」时树的范围是 null（合并视图）');
assert(allScope.total === '37', `合并树共 37 件（实际 ${allScope.total}）`);
assert(allScope.top.includes('消防') && allScope.top.includes('安防'),
  `合并后同时有两份模型的专业（${allScope.top.join(' / ')}）`);

// 换到「专业›设备分类」再看：两份模型的一级归类也并在一起（智能化 / 管综各一份）
await page.selectOption('#treeGroup', 'discEquip');
await page.waitForTimeout(300);
const mergedEquip = await page.evaluate(() => ({
  total: document.getElementById('treeCount').textContent,
  top: window.__bim.tree.root.children.map((n) => n.name),
}));
assert(mergedEquip.total === '37' && mergedEquip.top.includes('智能化') && mergedEquip.top.includes('管综'),
  `合并视图同样并集（${mergedEquip.top.join(' / ')}）`);
await page.selectOption('#treeGroup', 'unified');
await page.waitForTimeout(250);

// ---- 3) 选单个模型：树只显示它 ----
await page.evaluate(() => {
  const id = window.__bim.models()[1].id;
  window.__bim.activateModel(id);
});
await page.waitForTimeout(250);
const oneScope = await page.evaluate(() => ({
  total: document.getElementById('treeCount').textContent,
  scopeId: window.__bim.state.treeScope?.id,
  activeId: window.__bim.state.activeId,
  name: document.getElementById('fileName').textContent,
}));
assert(oneScope.total === '18', `选单个模型后树只有 18 件（实际 ${oneScope.total}）`);
assert(oneScope.scopeId === oneScope.activeId, '树范围与选中模型一致');
assert(oneScope.name.includes('fixture-unified'), `顶栏跟着切到该模型（${oneScope.name}）`);

// ---- 4) 模型显隐 ----
const vis = await page.evaluate(async () => {
  const id = window.__bim.models()[0].id;
  window.__bim.toggleModelVisible(id);
  await new Promise((r) => setTimeout(r, 60));
  const hidden = {
    rootVisible: window.__bim.viewer.models.find((m) => m.id === id).root.visible,
    rowClass: [...document.querySelectorAll('.model-row')]
      .find((r) => r.dataset.id === id)?.className || '',
  };
  window.__bim.toggleModelVisible(id);
  await new Promise((r) => setTimeout(r, 60));
  return { hidden, shown: window.__bim.viewer.models.find((m) => m.id === id).root.visible };
});
assert(vis.hidden.rootVisible === false, '隐藏后该模型根节点 visible=false');
assert(vis.hidden.rowClass.includes('is-hidden'), '隐藏状态在列表里标出来（划线）');
assert(vis.shown === true, '再点一次恢复显示');

// ---- 4b) 3D 点选跨模型：点画面中心能选中其中一个模型的构件 ----
const canvas = await page.locator('#canvas').boundingBox();
await page.mouse.click(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
await page.waitForTimeout(300);
const selected = await page.evaluate(() => {
  const sel = window.__bim.selection;
  const rec = sel[0];
  if (!rec) return { n: 0 };
  const owner = window.__bim.models().find((m) => m.batched.objectToRecs.has(rec.object));
  return { n: sel.length, owner: owner?.name || null };
});
assert(selected.n === 1 && selected.owner,
  `3D 点选命中的构件能追溯到某个模型（${selected.owner}）`);

// ---- 5) 相机覆盖所有模型 ----
const cam = await page.evaluate(() => {
  const { viewer } = window.__bim;
  viewer.fit();
  return new Promise((resolve) => setTimeout(() => {
    const cam = viewer.camera;
    const box = viewer.modelBox;
    let maxAbs = 0;
    for (let i = 0; i < 8; i++) {
      const v = new cam.position.constructor(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z
      ).clone().project(cam);
      maxAbs = Math.max(maxAbs, Math.abs(v.x), Math.abs(v.y));
    }
    resolve({ ndc: +maxAbs.toFixed(3), models: viewer.models.length });
  }, 800));
});
assert(cam.models === 2 && cam.ndc <= 1.02,
  `适应视图能装下两个模型的并集（8 角点 NDC 最大 ${cam.ndc}）`);

// ---- 6) 移除：回退选中态、释放 ----
const removed = await page.evaluate(async () => {
  const id = window.__bim.state.activeId;
  window.__bim.removeModelById(id);
  await new Promise((r) => setTimeout(r, 700));
  return {
    left: window.__bim.viewer.models.length,
    active: window.__bim.state.activeId,
    parts: document.getElementById('hudParts').textContent,
    total: document.getElementById('treeCount').textContent,
  };
});
assert(removed.left === 1, `移除后场景剩 1 个模型（实际 ${removed.left}）`);
assert(removed.active && removed.active !== null, '选中态回退到剩下的模型（不是「全部」）');
// 上一步 3D 点选命中的是 fixture-equipment，树已自动切到它 → 移除后剩 fixture-unified 的 18 件
assert(removed.parts === '18' && removed.total === '18',
  `HUD 与树都只剩 18 件（${removed.parts} / ${removed.total}）`);

// ---- 7) 全部移除 = 空状态 ----
const empty = await page.evaluate(async () => {
  window.__bim.removeModelById(window.__bim.models()[0].id);
  await new Promise((r) => setTimeout(r, 120));
  return {
    models: window.__bim.viewer.models.length,
    dropzone: !document.getElementById('dropzone').classList.contains('hidden'),
    listHidden: document.getElementById('modelList').hidden,
    hudHidden: document.getElementById('hud').hidden,
  };
});
assert(empty.models === 0, '全部移除后场景里没有模型');
assert(empty.dropzone && empty.listHidden && empty.hudHidden,
  '空场景回到拖放区（列表 / HUD 收起）');

// ---- 8) 数量上限：第 5 个被拒绝 ----
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__bim);
for (let i = 0; i < 4; i++) await addModel(A, i + 1);
await page.click('#btnOpen');
await page.setInputFiles('#fileInput', B);
await page.waitForTimeout(900);
const capped = await page.evaluate(() => ({
  n: window.__bim.models().length,
  toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
}));
assert(capped.n === 4, `最多同时 4 个模型（实际 ${capped.n}）`);
assert(capped.toast.includes('最多同时叠加'), `第 5 个给出明确提示（${capped.toast.split(' | ').pop()}）`);

// ---- 9) 拖 1 个文件 = 替换（不叠加，旧模型清掉并释放）----
await dropModels([A]);
await page.waitForFunction(() => window.__bim.models().length === 1, null, { timeout: 120000 });
await page.waitForTimeout(700);
const replaced = await page.evaluate(() => ({
  n: window.__bim.viewer.models.length,
  names: window.__bim.models().map((m) => m.name),
  rows: document.querySelectorAll('.model-row').length,
  parts: document.getElementById('hudParts').textContent,
}));
assert(replaced.n === 1, `拖 1 个文件后场景只剩 1 个模型（原来 4 个，实际 ${replaced.n}）`);
assert(replaced.names.join('|') === 'fixture-equipment.glb', `留下的是刚拖进来的那份（${replaced.names.join(' / ')}）`);
assert(replaced.rows === 2 && replaced.parts === '19', `列表=全部+1 行、HUD=19 件（${replaced.rows} 行 / ${replaced.parts} 件）`);

// ---- 10) 一次拖多个 = 依次叠加（不是随机挑一个）----
await dropModels([A, B]);
await page.waitForFunction(() => window.__bim.models().length === 3, null, { timeout: 120000 });
await page.waitForTimeout(700);
const multiDrop = await page.evaluate(() => ({
  n: window.__bim.models().length,
  names: window.__bim.models().map((m) => m.name),
  parts: document.getElementById('hudParts').textContent,
}));
assert(multiDrop.n === 3, `一次拖 2 个 = 1 + 2（实际 ${multiDrop.n}）`);
assert(multiDrop.names.slice(1).join('|') === 'fixture-equipment.glb|fixture-unified.glb',
  `两份拖入的模型都在，顺序与拖入一致（${multiDrop.names.join(' / ')}）`);
assert(multiDrop.parts === '56', `HUD 合计 19×2 + 18 = 56（实际 ${multiDrop.parts}）`);

assert(!errors.length, `无页面报错${errors.length ? '：' + errors.slice(0, 3).join(' | ') : ''}`);

await browser.close();
console.log(failed ? `\n${failed} 条断言失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
