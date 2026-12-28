/**
 * main.js —— 页面编排：拖入 → 体检 → （可选）压缩 → 渲染 → 层级树/属性联动 → 下载
 *
 * 多模型：默认**替换**（拖 1 个、或点空状态区选文件 → 先清空再加载），
 * 只有「添加模型」按钮和「一次拖入多个」才**叠加**（上限 MAX_MODELS 个）。
 * 左侧模型列表负责区分与切换；「全部模型」时层级树是各模型的并集，
 * 压缩 / 下载只作用于选中的单个模型（它们本来就是按单份字节做的）。
 *
 * 两条路径刻意分开：
 *   「直接查看」：只修 asset.version，不动几何，秒开；
 *   「压缩处理」：meshopt 重编码 + 19 项属性校验，慢但能出交付级文件。
 *
 * 交互约定（按使用反馈定的）：
 *   单击构件 = 高亮 + 出属性，**相机不动**；双击才移动相机，而且**能原路返回**：
 *   · 双击树节点 / 3D 里的构件 → 平滑飞过去（第一轮会记下当前视角当返回点）
 *   · 再双击同一个目标、按 Esc、双击空白处、点「适应视图」→ 平滑飞回初始视角
 *   这样就不必为了恢复视角去点「适应视图」（这是之前的槽点）。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

import { MeshoptDecoder } from 'meshoptimizer';
import { fixAssetVersion, readJSON, download } from './core/glb.js';
import { auditMaterialExtensions, convertSpecGloss } from './core/material.js';
import { inspect as inspectBytes, compressGeometry, getIO, heapMB } from './core/process.js';
import { compareJSON, compareGeometry } from './core/verify.js';
import { createViewer } from './viewer/scene.js';
import { batchGLTFScene, setHighlight, unionBox } from './viewer/bim-batch.js';
import { createTree, GROUP_MODES } from './viewer/tree.js';

const $ = (id) => document.getElementById(id);
const BASE = import.meta.env.BASE_URL || './';

const mb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB');
const num = (n) => Number(n || 0).toLocaleString('en-US');

const state = {
  /** 已加载的模型（可叠加多个）：见 attachModel / activateModel */
  models: [],
  /** 当前选中的模型 id；null = 全部模型（树的「全部」范围） */
  activeId: null,
  /** 层级树当前的数据范围 { id, root, recs }，搜索复位要用 */
  treeScope: null,

  // 下面这些是「当前模型」的快捷字段（压缩、下载、顶栏、属性都用它们）。
  // 多模型时由 activateModel() 指到选中的那一个，避免到处改签名。
  fileName: '',
  rawBytes: null,      // 原始文件
  fixedBytes: null,    // 修过 asset.version
  info: null,          // inspect 结果
  batched: null,       // batchGLTFScene 返回值
  sceneRoot: null,     // gltf.scene（给层级树用）
  currentBytes: null,  // 当前渲染的是哪份字节（用于下载）
  processed: null,     // 处理结果 { bytes, params, verify }
  busy: false,
  loadedOnce: false,
  inputCompressed: false, // 当前渲染的文件是否已压缩过（Draco / meshopt）
};

/** 一个场景里最多叠几个：再多就是显存与操作的双重负担（每份都是一套 BatchedMesh） */
const MAX_MODELS = 4;
const MODEL_COLORS = ['#2b6cff', '#e07a3c', '#2f9e6f', '#b3529b'];
let modelSeq = 0;

// ---------- 面板开关 ----------
// 三栏布局靠 #layout 上的 no-left / no-right 两个类控制，
// 顶栏按钮、面板右上角 ×、快捷键 1/2 都走这里，避免状态两处维护。
const layout = { left: false, right: false };

function applyLayout() {
  $('panelLeft').hidden = !layout.left;
  $('panelRight').hidden = !layout.right;
  const el = $('layout');
  el.classList.toggle('no-left', !layout.left);
  el.classList.toggle('no-right', !layout.right);
  $('btnTree').classList.toggle('active', layout.left);
  $('btnProps').classList.toggle('active', layout.right);
  // 视口宽度变了：让 renderer/camera 跟上；没被用户动过相机会自动重新取景
  requestAnimationFrame(() => viewer.resize());
}

function setPanel(which, on) {
  if (which === 'left') layout.left = on; else layout.right = on;
  applyLayout();
}

function togglePanel(which) {
  if (!state.loadedOnce) return;
  setPanel(which, !(which === 'left' ? layout.left : layout.right));
}

$('btnTree').onclick = () => togglePanel('left');
$('btnProps').onclick = () => togglePanel('right');
$('btnCloseLeft').onclick = () => setPanel('left', false);
$('btnShowAll').onclick = () => {
  if (!state.loadedOnce) return;
  tree.showAll();
  toast('已显示全部构件');
};
$('btnCloseRight').onclick = () => setPanel('right', false);

// ---------- 主题（深色 / 浅色） ----------
const THEME_KEY = 'bimpack-theme';
const BG_LIGHT = 0xd9dee6;
const BG_DARK = 0x1b1f27;

/** 应用主题：html[data-theme] 驱动 CSS 变量，视口背景同步换色，并记住选择 */
function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const ico = $('themeIco'), label = $('themeLabel');
  if (ico) ico.textContent = dark ? '☀' : '☾';
  if (label) label.textContent = dark ? '浅色' : '深色';
  viewer.setBackground(dark ? BG_DARK : BG_LIGHT);
  try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch { /* 隐私模式下忽略 */ }
}
function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* 忽略 */ }
  applyTheme(saved === 'dark' ? 'dark' : 'light');
  $('btnTheme').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
}

// ---------- 视口 ----------
const viewer = createViewer($('canvas'));
initTheme();
const dracoLoader = new DRACOLoader()
  .setDecoderPath(`${BASE}draco/`)
  .setDecoderConfig({ type: 'js' }) // 我们只放了 asm.js 版 decoder，别让 three 去找 wasm
  .setWorkerLimit(2);

// 输出文件用 EXT_meshopt_compression，读回来需要给 loader 装上 decoder
await MeshoptDecoder.ready;
const loader = new GLTFLoader().setDRACOLoader(dracoLoader).setMeshoptDecoder(MeshoptDecoder);

// ---------- 层级树 ----------
const tree = createTree($('tree'), {
  onSelect: (node) => selectNode(node, { zoom: false }),
  onZoom: (node) => selectNode(node, { zoom: true }),
});

// 分组方式下拉：五种视图平铺（顺序即 GROUP_MODES 的键序，第一个是默认值）。
// 不分 optgroup —— 就这几条，分两级反而多占一行、还让人以为是两套并行的树。
const treeGroupEl = $('treeGroup');
for (const [id, m] of Object.entries(GROUP_MODES)) {
  const opt = document.createElement('option');
  opt.value = id;
  opt.textContent = m.label;
  treeGroupEl.appendChild(opt);
}
const syncModeHint = () => {
  const m = GROUP_MODES[treeGroupEl.value];
  treeGroupEl.title = m?.hint || '分组方式';
};
treeGroupEl.value = tree.mode;
treeGroupEl.onchange = (e) => {
  if (!state.treeScope) return;
  const res = tree.setMode(e.target.value);
  syncModeHint();
  // 树重建后旧节点对象失效：只清「同一目标再双击」的身份，相机返回点仍由 viewer 保留
  focusTarget = null;
  if (res) updateTreeCount(res);
  // 树重建后选中态丢了，重新按当前选中回填
  if (lastRec?.object) tree.reveal(lastRec.object);
};
syncModeHint();

function updateTreeCount(res) {
  const el = $('treeCount');
  el.textContent = num(res.total);
  el.title = `${num(res.total)} 个构件${res.groups ? ` · ${res.groups} 个分组` : ''}`;
}

function collectRecs(node) {
  if (node.recs?.length) return node.recs;
  const out = [];
  const walk = (n) => {
    if (n.recs) out.push(...n.recs);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

// ---------- 多模型：注册表 / 切换 / 列表 ----------
const activeModel = () => state.models.find((m) => m.id === state.activeId) || null;
const modelById = (id) => state.models.find((m) => m.id === id) || null;

/** 所有模型的「Object3D → rec[]」并起来，给「全部模型」那棵树用 */
function mergedRecs() {
  const all = new Map();
  for (const m of state.models) {
    for (const [obj, recs] of m.batched.objectToRecs) all.set(obj, recs);
  }
  return all;
}

/**
 * 「全部模型」这棵树挂哪儿。
 *
 * 注意不能拿 viewer.modelGroup：那里面是批处理后的 BatchedMesh，
 * 而 recs 的键是 gltf.scene 里的原始 Object3D。所以单独造一个**不在场景里**的
 * 容器，把各模型的 sceneRoot 挂进去 —— 只用于 traverse，不参与渲染。
 */
let treeAllRoot = null;
function treeRootAll() {
  if (!treeAllRoot) {
    treeAllRoot = new THREE.Group();
    treeAllRoot.name = '全部模型';
  }
  for (const m of state.models) {
    if (m.sceneRoot.parent !== treeAllRoot) treeAllRoot.add(m.sceneRoot);
  }
  return treeAllRoot;
}

/**
 * 切换层级树的数据范围。
 * @param {string|null} id 模型 id；null = 全部模型（在 viewer.modelGroup 上 traverse，各模型按属性合并展示）
 */
function useTreeScope(id) {
  if (!state.models.length) {
    state.treeScope = null;
    const empty = tree.setModel(null, new Map());   // 树会显示「没有可显示的层级」
    updateTreeCount(empty);
    return empty;
  }
  const m = id ? modelById(id) : null;
  const scope = m
    ? { id: m.id, root: m.sceneRoot, recs: m.batched.objectToRecs }
    : { id: null, root: treeRootAll(), recs: mergedRecs() };
  state.treeScope = scope;
  const res = tree.setModel(scope.root, scope.recs);
  updateTreeCount(res);
  return res;
}

/**
 * 选中一个模型（null = 全部）。
 *
 * 同时把 state 里那批「当前模型」快捷字段指过去 —— 压缩、下载、顶栏、属性面板
 * 都读这几个字段，多模型下它们必须跟着选择走，而不是跟着「最后一次加载」走。
 */
function activateModel(id) {
  const m = id ? modelById(id) : null;
  state.activeId = m ? m.id : null;

  if (m) {
    state.sceneRoot = m.sceneRoot;
    state.batched = m.batched;
    state.info = m.info;
    state.rawBytes = m.rawBytes;
    state.fixedBytes = m.fixedBytes;
    state.currentBytes = m.currentBytes;
    state.processed = m.processed;
    state.inputCompressed = m.inputCompressed;
    state.fileName = m.name;
    updateTopbar(m.processed ? `${m.name}（已压缩）` : m.name, m.currentBytes?.length || m.size);
  } else if (state.models.length) {
    state.sceneRoot = null;
    state.batched = null;
    state.fileName = '';
    summarizeTopbar();
  } else {
    // 全部移除：回到空状态，别留着一个指向已删模型的顶栏
    state.sceneRoot = null;
    state.batched = null;
    state.fileName = '';
    $('fileInfo').hidden = true;
    $('hud').hidden = true;
    $('dropzone').classList.remove('hidden');
  }

  renderModelList();
  updateProcessButton();
  useTreeScope(state.activeId);
  updateHud();
  focusTarget = null;   // 换范围 = 换树，旧节点身份作废
}

/** 「全部模型」时的顶栏：名字写数量，尺寸/顶点/压缩状态给合计 */
function summarizeTopbar() {
  $('fileInfo').hidden = !state.models.length;
  const total = state.models.reduce((s, m) => s + (m.currentBytes?.length || m.size || 0), 0);
  const verts = state.models.reduce((s, m) => s + (m.info?.vertices || 0), 0);
  $('fileName').textContent = `全部模型 · ${state.models.length} 个`;
  $('fileName').title = state.models.map((m) => m.name).join('\n');
  $('chipSize').textContent = mb(total);
  $('chipVerts').textContent = `${(verts / 1e6).toFixed(2)}M 顶点`;
  const anyDraco = state.models.some((m) => m.info?.hasDraco || m.processed);
  const chip = $('chipDraco');
  chip.textContent = anyDraco ? '混合压缩' : '未压缩';
  chip.className = 'chip ' + (anyDraco ? 'accent' : 'warn');
}

/** 左侧模型列表：一行一个模型（可显隐 / 移除）+ 顶部「全部模型」 */
function renderModelList() {
  const box = $('modelList');
  if (!box) return;
  if (!state.models.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;

  const allCount = state.models.reduce((s, m) => s + (m.batched?.stats.meshes || 0), 0);
  const allRow = `
    <div class="model-row${state.activeId === null ? ' active' : ''}" data-id="__all__" title="层级树显示全部模型，按专业 / 系统合并">
      <span class="model-dot" style="--c:#8b93a1"></span>
      <span class="model-name">全部模型</span>
      <span class="model-sub">${num(allCount)} 件</span>
    </div>`;

  const rows = state.models.map((m, i) => {
    const color = MODEL_COLORS[i % MODEL_COLORS.length];
    const on = m.visible !== false;
    return `
    <div class="model-row${state.activeId === m.id ? ' active' : ''}${on ? '' : ' is-hidden'}" data-id="${m.id}" title="${esc(m.name)}">
      <span class="model-dot" style="--c:${color}"></span>
      <span class="model-name">${esc(m.name)}</span>
      <span class="model-sub">${num(m.batched?.stats.meshes || 0)} 件</span>
      <button class="model-eye${on ? ' on' : ''}" data-act="eye" title="${on ? '在场景中隐藏' : '在场景中显示'}">${on ? '◉' : '○'}</button>
      <button class="model-x" data-act="remove" title="从场景移除（释放显存）">×</button>
    </div>`;
  }).join('');

  box.innerHTML = allRow + rows;
  box.querySelectorAll('.model-row').forEach((el) => {
    const id = el.dataset.id;
    el.onclick = (e) => {
      const act = e.target.closest('button')?.dataset.act;
      if (act === 'eye') {
        e.stopPropagation();
        toggleModelVisible(id);
        return;
      }
      if (act === 'remove') {
        e.stopPropagation();
        removeModelById(id);
        return;
      }
      activateModel(id === '__all__' ? null : id);
      // 「全部模型」时树是合并的；选单个时告诉用户压缩/下载作用于它
      if (id !== '__all__') toast(`层级树与压缩/下载已切到「${modelById(id)?.name}」`);
    };
  });
}

/** 单个模型在 3D 里显隐（层级树的勾选是「按分类隐藏」，这里是「按模型隐藏」） */
function toggleModelVisible(id) {
  const m = modelById(id);
  if (!m) return;
  const next = !(m.visible !== false);
  viewer.setModelVisible(id, next);
  m.visible = next;
  renderModelList();
  toast(next ? `已显示「${m.name}」` : `已隐藏「${m.name}」（仍占用内存，移除才会释放）`);
}

/** 从场景移除一个模型并释放它那份显存 */
function removeModelById(id) {
  const m = modelById(id);
  if (!m) return;
  const wasActive = state.activeId === id;
  viewer.removeModel(id);
  disposeBatched(m.batched);
  if (treeAllRoot && m.sceneRoot?.parent === treeAllRoot) treeAllRoot.remove(m.sceneRoot);
  state.models.splice(state.models.indexOf(m), 1);

  // 选中态：移除的是当前模型 → 退到剩下的第一个；否则保持不变
  const nextId = wasActive ? (state.models[0]?.id ?? null) : state.activeId;
  activateModel(nextId);
  toast(`已移除「${m.name}」${state.models.length ? '' : '，场景已清空'}`);
}


/**
 * 清空场景里的全部模型（「替换加载」用）。
 *
 * 三件事必须一起做，否则会留下看不见的垃圾：
 *   ① 从 viewer 的 modelGroup 摘掉根节点（不摘就还渲染着）；
 *   ② 释放每份 BatchedMesh 的大缓冲（每份都有自己的 batch）；
 *   ③ 把 sceneRoot 从「全部模型」的合并树根上摘掉（否则合并树还挂着旧构件）。
 * 相机不在这里重新取景 —— 紧接着加载的新模型会按自己的包围盒 fit 一次，
 * 中途 fit 旧包围盒只会让相机白飞一趟。
 */
function clearAllModels() {
  const n = state.models.length;
  if (!n) return 0;
  viewer.clearModels();
  for (const m of state.models) {
    disposeBatched(m.batched);
    if (treeAllRoot && m.sceneRoot?.parent === treeAllRoot) treeAllRoot.remove(m.sceneRoot);
  }
  state.models.length = 0;
  state.activeId = null;
  state.batched = null;
  state.sceneRoot = null;
  state.processed = null;
  state.currentBytes = null;
  renderModelList();
  return n;
}


// ---------- 选中 ----------
let selectedRecs = [];
let lastRec = null;
/**
 * 当前双击聚焦的目标（树节点或 3D 构件的 Object3D）。
 * 只用于「再双击同一目标 = 返回」，判断用对象身份；相机真正的返回点由 viewer 侧记。
 */
let focusTarget = null;

/**
 * @param {object} node 树节点
 * @param {{zoom:boolean}} opts 只有 zoom=true 才移动相机
 */
function selectNode(node, opts = {}) {
  const recs = collectRecs(node);

  for (const r of selectedRecs) setHighlight(r, false);
  selectedRecs = recs;
  for (const r of recs) setHighlight(r, true);
  lastRec = recs[0] || null;

  if (opts.zoom) {
    const box = recs.length ? unionBox(recs) : (node.obj ? new THREE.Box3().setFromObject(node.obj) : null);
    focusCamera(box, node);
  }

  showProps(recs, node);
}

/**
 * 双击跳转的统一入口（树节点与 3D 构件都走这里）。
 *
 * 同一个目标再双击 = 取消聚焦、飞回初始视角；换目标则继续放大，
 * 但**返回点仍是第一次聚焦之前的位置**（viewer 侧只在没有返回点时记录）。
 */
function focusCamera(box, key) {
  if (!box || box.isEmpty()) return;
  if (key && key === focusTarget) {
    viewer.restoreView();
    focusTarget = null;
    toast('已回到初始视角');
    return;
  }
  if (!viewer.focusOn(box)) return;
  focusTarget = key || null;
  toast('已定位 · 再双击同一目标或按 Esc 回到初始视角', 'ok');
}

/** 回到初始视角（Esc / 双击空白共用）。没有返回点时退化为整体取景，不会「按了没反应」 */
function backToStart() {
  focusTarget = null;
  return viewer.restoreView();
}

/** 3D 里点选：只高亮 + 出属性 + 在树里定位，相机保持不动 */
function selectRec(rec) {
  for (const r of selectedRecs) setHighlight(r, false);
  selectedRecs = [rec];
  setHighlight(rec, true);
  lastRec = rec;
  // 树当前只看某个模型、而点的是另一个模型的构件 → 先把树切过去，否则 reveal 找不到节点
  const owner = ownerOf(rec);
  if (owner && state.treeScope?.id && state.treeScope.id !== owner.id) {
    activateModel(owner.id);
  }
  if (rec.object) tree.reveal(rec.object);
  showProps([rec], null);
}

/** 取消全部高亮 + 清树选中 + 属性面板复位（点空白处 / Esc） */
function clearSelection() {
  if (!selectedRecs.length && !lastRec) return;
  for (const r of selectedRecs) setHighlight(r, false);
  selectedRecs = [];
  lastRec = null;
  tree.clearSelection();
  showProps([], null);
}

// ---------- 属性面板 ----------
function showProps(recs, node) {
  const box = $('props');
  if (!recs || !recs.length) {
    const nm = node?.name ?? '';
    box.innerHTML =
      `<div class="prop-section"><div class="prop-section-title">分组</div>` +
      `<div class="prop-row"><span class="prop-key">名称</span><span class="prop-val">${esc(nm)}</span></div>` +
      `<div class="prop-row"><span class="prop-key">构件数</span><span class="prop-val num">${num(node?.count ?? 0)}</span></div>` +
      `</div>` +
      `<div class="empty">点选组内构件查看 BIM 属性</div>`;
    $('propCount').textContent = '';
    return;
  }

  const rec = recs[0];
  const props = rec.props || {};
  const keys = Object.keys(props);
  const v = rec.object?.geometry?.attributes?.position?.count ?? 0;

  const base = [
    ['构件名称', rec.name],
    ['顶点数', num(v)],
    ['材质', rec.batch.material?.name || '(默认)'],
    ['选中数量', recs.length > 1 ? `${num(recs.length)} 个` : '1 个'],
  ];

  let html = '<div class="prop-section"><div class="prop-section-title">基本信息</div>';
  for (const [k, val] of base) {
    html += `<div class="prop-row"><span class="prop-key">${k}</span><span class="prop-val${typeof val === 'number' ? ' num' : ''}">${esc(String(val))}</span></div>`;
  }
  html += '</div>';

  if (keys.length) {
    html += `<div class="prop-section"><div class="prop-section-title">BIM 属性 · ${keys.length} 条</div>`;
    for (const k of keys) {
      const val = props[k];
      const text = val === null || val === undefined ? '' : String(val);
      html += `<div class="prop-row"><span class="prop-key">${esc(k)}</span><span class="prop-val">${esc(text)}</span></div>`;
    }
    html += '</div>';
  } else {
    html += '<div class="empty">该构件没有 user 属性（extras）</div>';
  }

  box.innerHTML = html;
  box.scrollTop = 0;
  $('propCount').textContent = keys.length ? `${keys.length} 条` : '';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---------- 3D 点选 ----------
/**
 * 在**所有可见模型**里拾取最近的构件。
 *
 * 不能只问 state.batched —— 那只代表当前选中的模型；叠加看的时候
 * 点到另一个模型上的构件也得能选中，所以逐个模型 pick 再比距离。
 */
function pickRec(x, y) {
  if (!state.models.length) return null;
  return viewer.pick(x, y, (raycaster) => {
    let best = null;
    for (const m of state.models) {
      if (!m.batched || m.visible === false) continue;
      const hit = m.batched.pick(raycaster);
      if (hit && (!best || hit.distance < best.distance)) best = hit;
    }
    return best;
  });
}

/** 这个构件属于哪个模型（点选后要判断树要不要跟着切） */
function ownerOf(rec) {
  if (!rec?.object) return null;
  for (const m of state.models) {
    if (m.batched?.objectToRecs?.has(rec.object)) return m;
  }
  return null;
}

viewer.onClick((x, y) => {
  if (!state.models.length) return;
  const hit = pickRec(x, y);
  if (hit?.rec) selectRec(hit.rec);
  else clearSelection(); // 点到空白处 = 取消高亮
});

/** 3D 里双击构件：选中 + 平滑飞过去；双击空白 = 回初始视角 */
viewer.onDblClick((x, y) => {
  if (!state.models.length) return;
  const hit = pickRec(x, y);
  if (hit?.rec) {
    selectRec(hit.rec);
    focusCamera(unionBox([hit.rec]), hit.rec.object);
    tree.reveal(hit.rec.object);
    return;
  }
  if (backToStart()) toast('已回到初始视角');
});

viewer.onFrame((fps) => {
  $('hudFps').textContent = fps;
});

// ---------- 视图工具 ----------
$('btnFit').onclick = () => {
  if (!viewer.fit()) return;
  focusTarget = null;   // 回到全景即初始状态，清掉聚焦目标
  toast('已适应视图');
};
$('btnTop').onclick = () => viewer.topView();
$('btnGrid').onclick = () => {
  const on = viewer.setGrid(!viewer.gridVisible);
  $('btnGrid').classList.toggle('on', on);
};

// ---------- 压缩按钮状态 ----------
// 压过头的文件不再让压：量化解回 float32 再编码必然变大（实测 63.63 → 115.34 MB）。
// 要更小只能回到原始导出重压，或换更低位深 —— 那是本地 Draco 工具的活。
const LOCAL_TOOL_HINT =
  'Draco 极限压缩请用本机的本地工具（不在本仓库）：local-tools\\draco-tool\\ 双击 start.cmd，拖入 3ds Max 导出的原始 .glb 即可。';

/**
 * 「已经压到极限，不该再压」的判据。
 *
 * 不能只看有没有 Draco：3ds Max 的原始导出本身就带 Draco，但用的是低压缩设置
 * （实测 25.5 字节/顶点），浏览器重压到 11 B/顶点是有收益的 —— 这正是主流程。
 * 真正压过的文件只有 4.5 B/顶点，再编码必然膨胀（实测 63.63 MB → 115.34 MB）。
 * 所以看的是每顶点字节数，不是扩展名。
 */
function isAlreadyTight(info) {
  if (!info) return false;
  if (info.hasMeshopt) return true;               // 本工具的产物，同算法重压无收益
  const bpv = info.bytesPerVertex || 0;
  return !!info.hasDraco && bpv > 0 && bpv <= 8;  // Draco 极限约 4.5 B
}

function tightReason(info) {
  if (!info) return '';
  if (info.hasMeshopt) return '这份文件已经用 meshopt 压过，同样算法再压一次没有收益。';
  return `这份文件已经压到 ${info.bytesPerVertex} 字节/顶点（Draco 极限约 4.5），再编码只会变大。`;
}

function updateProcessButton() {
  const btn = $('btnProcess');
  if (!state.loadedOnce) return;
  // 「全部模型」不是一个可压缩的对象：压缩/下载都是对单份文件做的
  if (!state.activeId && state.models.length) {
    btn.textContent = '压缩处理';
    btn.classList.remove('is-done');
    btn.title = '先在左上角的模型列表里选一个模型 —— 压缩与下载都是对单份文件做的';
    btn.disabled = true;
    return;
  }
  const info = state.info;
  const compressed = state.inputCompressed;

  if (compressed) {
    btn.textContent = '已压缩';
    btn.classList.add('is-done');
    btn.title = `${tightReason(info)}\n${LOCAL_TOOL_HINT}`;
  } else {
    btn.textContent = '压缩处理';
    btn.classList.remove('is-done');
    btn.title = `在浏览器里做「重排 + meshopt FILTER 编码」，不动顶点精度和材质（约 −45%）。当前 ${info?.bytesPerVertex ?? '?'} 字节/顶点`;
  }
  btn.disabled = state.busy || compressed;
}

// ---------- 进度 ----------
function progress(title, pct, log) {
  const card = $('progressCard');
  card.hidden = false;
  if (title) $('pcTitle').textContent = title;
  if (pct !== undefined) {
    $('pcPct').textContent = Math.round(pct) + '%';
    $('pcFill').style.width = Math.max(2, Math.min(100, pct)) + '%';
  }
  if (log) {
    const el = $('pcLog');
    el.textContent += (el.textContent ? '\n' : '') + log;
    el.scrollTop = el.scrollHeight;
  }
}

function progressDone(delay = 900) {
  setTimeout(() => {
    $('progressCard').hidden = true;
    $('pcLog').textContent = '';
    $('pcFill').style.width = '0%';
  }, delay);
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

// ---------- 加载入口：三条路径，行为不互相影响 ----------
//   1) 拖拽 1 个文件        → replace（清空场景再加载，默认行为）
//   2) 拖拽多个文件          → add（依次叠加，最多 MAX_MODELS 个）
//   3) 右上角「添加模型」    → add（文件选择框，叠加到当前场景）
//   4) 空状态区点击          → replace（此时场景本来就是空的，等同首次加载）
// 同一个 <input type=file> 被 3/4 共用，靠 dataset.mode 区分这次选中的文件按哪种模式加载；
// 选完立刻复位成 replace，避免下一次误叠加。
function openPicker(mode) {
  const input = $('fileInput');
  input.dataset.mode = mode;
  input.click();
}

$('btnOpen').onclick = () => openPicker('add');
$('dropzone').onclick = () => openPicker('replace');
$('fileInput').onchange = (e) => {
  const input = e.target;
  const mode = input.dataset.mode === 'add' ? 'add' : 'replace';
  input.dataset.mode = 'replace';
  const f = input.files?.[0];
  if (f) loadFile(f, mode);
  input.value = '';
};

let dragDepth = 0;
const dz = $('dropzone');
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (++dragDepth === 1) dz.classList.add('hover');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  if (--dragDepth <= 0) {
    dragDepth = 0;
    dz.classList.remove('hover');
  }
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dz.classList.remove('hover');
  const all = [...(e.dataTransfer?.files || [])];
  if (!all.length) return;
  const files = all.filter((f) => /\.(glb|gltf)$/i.test(f.name));
  if (!files.length) return toast('只能拖入 .glb / .gltf 文件', 'err');

  // 拖 1 个 = 替换（默认）；一次拖多个 = 叠加 —— 用户明确拖来多份时是想一起看
  if (files.length === 1) loadFile(files[0], 'replace');
  else addFiles(files);
});

/**
 * 一次叠加多个文件（拖拽多选 / 控制台 API 走这里）。
 *
 * 顺序 await：loadFile 内部有 busy 闸门，并发调用会互相挡掉，只能一串一串来。
 * 超出上限的部分直接跳过并说明，不做“随机丢一个”这种用户猜不到的行为。
 */
async function addFiles(files) {
  const room = MAX_MODELS - state.models.length;
  if (room <= 0) {
    toast(`最多同时叠加 ${MAX_MODELS} 个模型，请先在左侧移除一个再添加`, 'err');
    return 0;
  }
  const batch = files.slice(0, room);
  if (files.length > room) {
    toast(`最多同时 ${MAX_MODELS} 个模型，本次只加载前 ${room} 个（其余 ${files.length - room} 个已跳过）`, 'err');
  }
  let ok = 0;
  for (const f of batch) {
    if (await loadFile(f, 'add')) ok++;
  }
  return ok;
}

/**
 * @param {File} file
 * @param {'replace'|'add'} mode replace = 清空场景再加载；add = 叠加到当前场景
 * @returns {Promise<boolean>} 是否真的加载成功（批量叠加靠它报数）
 */
async function loadFile(file, mode = 'replace') {
  if (state.busy) return toast('正在处理上一个文件，稍候…', 'err');
  if (!/\.(glb|gltf)$/i.test(file.name)) return toast('请选择 .glb 文件', 'err');
  if (mode === 'add' && state.models.length >= MAX_MODELS) {
    return toast(`最多同时叠加 ${MAX_MODELS} 个模型，请先在左侧移除一个再加载`, 'err');
  }
  /** 替换模式下要清掉的旧模型数（在新文件解析完之前不清，失败也不至于白丢） */
  const replacing = mode === 'replace' ? state.models.length : 0;

  state.busy = true;
  const baseName = file.name.replace(/\.(glb|gltf)$/i, '');
  /** 出错时报给用户看是哪一步挂的 —— 光看 three 的原始报错根本猜不到 */
  let stage = '读取文件';

  try {
    progress(
      '读取文件…',
      4,
      `文件：${file.name}（${mb(file.size)}）` +
        (replacing ? `，将替换当前 ${replacing} 个模型` : mode === 'add' && state.models.length ? `，将叠加到已有 ${state.models.length} 个模型上` : '')
    );
    const raw = new Uint8Array(await file.arrayBuffer());
    state.rawBytes = raw;

    // 1) 体检（只读 JSON，不解码几何）
    stage = '解析 GLB 结构';
    progress('解析 GLB 结构…', 12);
    state.info = inspectBytes(raw);
    state.inputCompressed = isAlreadyTight(state.info);

    // 2) 修版本 + 清掉非法的 null 字段（3ds Max 常写 2.1 和 "targets": null）
    stage = '修正元数据';
    progress('检查 asset.version…', 20);
    const fixed = fixAssetVersion(raw);
    state.fixedBytes = fixed.bytes;
    if (fixed.changed) progress(null, undefined, `已修正元数据（asset.version ${fixed.from} → 2.0${fixed.removedNulls ? `，清掉 ${fixed.removedNulls} 处 null` : ''}）`);

    // 2.5) 材质扩展：three 不认旧版高光-光泽度材质，就地转成金属-粗糙度
    stage = '修补材质';
    state.matNote = '';
    try {
      state.matAudit = auditMaterialExtensions(readJSON(state.fixedBytes));
      if (state.matAudit.specGloss) {
        progress('转换旧版高光材质…', 26, 'KHR_materials_pbrSpecularGlossiness → 金属-粗糙度');
        const conv = await convertSpecGloss(state.fixedBytes);
        state.fixedBytes = conv.bytes;
        state.matNote = `已把 ${conv.converted} 个旧版高光材质转为金属-粗糙度`;
        progress(null, undefined, state.matNote);
      }
    } catch (err) {
      console.warn('材质修补失败，按原样渲染', err);
      state.matNote = '旧版高光材质转换失败，显示可能偏暗';
    }

    // 3) 渲染
    //   replace：先清掉旧模型（新文件已经解析完、解码马上要挂场景了，此刻才清 ——
    //            中途失败时用户原来的模型还在，不至于白丢）；
    //   add：直接叠加，旧模型不受影响。
    if (replacing) {
      progress(null, 30, `替换：移除场景里原有的 ${replacing} 个模型，释放显存`);
      clearAllModels();
    }
    stage = '解码并渲染';
    progress('解码并渲染…', 30);
    const model = await renderBytes(state.fixedBytes, baseName, {
      name: file.name,
      size: file.size,
      rawBytes: raw,
      info: state.info,
      inputCompressed: state.inputCompressed,
    });

    progressDone();
    activateModel(model.id);
    if (state.matNote) toast(state.matNote, 'ok');
    if (state.matAudit?.unsupported?.length) {
      toast(`材质扩展未支持：${state.matAudit.unsupported.join('、')}（会按默认材质显示）`, 'err');
    }
    /** 替换 / 叠加在提示里说清楚，否则「模型还剩几个」全靠自己数 */
    const modeNote = replacing
      ? `（已替换原有 ${replacing} 个模型）`
      : state.models.length > 1 ? `（叠加中，共 ${state.models.length} 个模型）` : '';
    if (state.inputCompressed) {
      toast(
        `已加载${modeNote}。${tightReason(state.info)}不用再压 —— 想更小请用本地 Draco 工具处理 3ds Max 原始导出`,
        'ok'
      );
    } else if (state.info.flatHierarchy) {
      toast(`已加载${modeNote}。源文件节点是平铺的（无层级），已按 BIM 属性合成层级树`, 'ok');
    } else {
      toast(`已加载${modeNote}，可直接查看或点「压缩处理」`, 'ok');
    }
    return true;
  } catch (err) {
    console.error(err);
    progressDone(0);
    toast(`加载失败（${stage}）：${err?.message || err}`, 'err');
    return false;
  } finally {
    state.busy = false;
    // 按钮在 renderBytes 里被设置过一次，那时 busy 还是 true；
    // 这里必须再刷一次，否则加载完按钮仍是禁用状态
    updateProcessButton();
  }
}

/**
 * GLTFLoader 会按 PropertyBinding 规则改写节点名（空格→下划线、去掉方括号等），
 * 层级树上就和 3ds Max 对不上了。用 parser.associations 找回 GLB 里的原始名。
 */
function makeNameResolver(gltf) {
  const assoc = gltf.parser?.associations;
  const json = gltf.parser?.json;
  if (!assoc || !json?.nodes) return null;
  const cache = new WeakMap();
  return (obj) => {
    if (cache.has(obj)) return cache.get(obj);
    let name;
    const a = assoc.get(obj);
    if (a && a.nodes !== undefined) {
      const raw = json.nodes[a.nodes]?.name;
      if (raw) name = String(raw).replace(/\s+/g, ' ').trim();
    }
    cache.set(obj, name);
    return name;
  };
}

/** 把字节渲染出来：GLTFLoader → 批处理 → 挂到场景 → 建树 */
async function renderBytes(bytes, baseName, opts = {}) {
  // 独占 buffer 时零拷贝；否则才 slice（slice 会复制整个文件，200MB 文件上很致命）
  const ab = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const gltf = await new Promise((resolve, reject) => {
    loader.parse(ab, '', resolve, reject);
  });

  progress(null, 46, `节点 ${num(gltf.scene.children.length)} 个根 · 开始批处理…`);

  const nameOf = makeNameResolver(gltf);
  const batched = await batchGLTFScene(gltf.scene, {
    onProgress: ({ done, total, phase }) => {
      if (phase === 'batch') progress(null, 46 + (done / Math.max(1, total)) * 44);
    },
    chunk: 200,
    nameOf,
    envMap: viewer.envMap,
  });

  // 同一模型重渲染（压缩后用新几何替换）：先把旧根摘掉、旧 BatchedMesh 释放，
  // 否则每压一次就多占一份显存
  const prev = opts.modelId ? modelById(opts.modelId) : null;
  const oldBatched = prev?.batched || null;

  const id = prev ? prev.id : `m${++modelSeq}`;
  const model = prev || {
    id,
    name: opts.name || `${baseName}.glb`,
    size: opts.size || bytes.length,
    visible: true,
  };
  model.sceneRoot = gltf.scene;
  model.batched = batched;
  model.box = batched.box.clone();
  model.info = opts.info || prev?.info || state.info;
  model.rawBytes = opts.rawBytes || prev?.rawBytes || state.rawBytes;
  model.fixedBytes = bytes;      // 渲染用的字节（修过元数据 / 材质）
  model.currentBytes = bytes;
  model.size = opts.size || model.size || bytes.length;
  model.inputCompressed = opts.inputCompressed ?? prev?.inputCompressed ?? false;
  model.processed = opts.processed ?? prev?.processed ?? null;
  if (!prev) state.models.push(model);

  // 先把面板摆好再取景：面板开合会改宽高比，早了会按旧视口算距离
  if (!state.loadedOnce) {
    layout.left = true;
    layout.right = true;
    applyLayout();
    state.loadedOnce = true;
  }

  // 叠加到场景（内部会按同一 id 先摘旧根，并对并集重新取景）
  viewer.addModel({ id, root: batched.group, box: batched.box });
  warnScaleMismatch(model);
  if (oldBatched) disposeBatched(oldBatched);
  focusTarget = null;

  $('dropzone').classList.add('hidden');
  $('hud').hidden = false;
  $('viewTools').hidden = false;
  $('btnTree').hidden = false;
  $('btnProps').hidden = false;
  $('btnProcess').hidden = false;
  $('btnDownload').hidden = false;
  updateProcessButton();

  const instNote = batched.stats.instanced
    ? `，另有 ${num(batched.stats.instanced)} 组实例化网格（${num(batched.stats.instances)} 个实例）原样渲染`
    : '';
  progress(null, 92, `批处理完成：${batched.stats.meshes} 个几何 → ${batched.stats.drawCalls} 个 draw call${instNote}（${batched.stats.buildMs} ms）`);
  return model;
}

/**
 * 尺度不一致的提醒。
 *
 * BIM 导出常见事故：一份按毫米、一份按米。两者放进同一场景不会报错，
 * 但小的那栋会缩成看不见的一点（反过来大的会把视距拉到几十万）。
 * 这里只提醒、不自动缩放 —— 缩放哪一份、缩放多少，必须由人确认。
 */
function warnScaleMismatch(model) {
  const diag = (b) => (b && !b.isEmpty() ? b.getSize(new THREE.Vector3()).length() : 0);
  const dNew = diag(model.box);
  if (!dNew) return;
  for (const m of state.models) {
    if (m === model) continue;
    const d = diag(m.box);
    if (!d) continue;
    const ratio = dNew / d;
    if (ratio > 50 || ratio < 1 / 50) {
      const text = ratio > 1 ? `${Math.round(ratio)} 倍` : `1/${Math.round(1 / ratio)}`;
      toast(`「${model.name}」与「${m.name}」尺度相差约 ${text}（可能一份按 mm、一份按 m 导出），叠加后会一大一小`, 'err');
      return;
    }
  }
}

/** 释放一份批处理结果占的显存（BatchedMesh 的大缓冲 + 实例化网格的几何/材质/贴图） */
function disposeBatched(batched) {
  if (!batched) return;
  for (const b of batched.batches || []) {
    try { b.batch.dispose(); } catch { /* 已经释放过 */ }
  }
  // 实例化网格（绿化树等）不归 BatchedMesh 管，要单独释放
  for (const inst of batched.instanced || []) {
    try { inst.geometry?.dispose(); } catch { /* 已经释放过 */ }
    const mats = Array.isArray(inst.material) ? inst.material : [inst.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const k of Object.keys(mat)) {
        const v = mat[k];
        if (v && v.isTexture) { try { v.dispose(); } catch { /* 已经释放过 */ } }
      }
      try { mat.dispose(); } catch { /* 已经释放过 */ }
    }
  }
  if (batched.instanced) batched.instanced.length = 0;
}

/** HUD 统计按「所有已加载模型」合计（叠加看的时候要的是总量） */
function updateHud() {
  const list = state.models.length ? state.models : (state.batched ? [{ batched: state.batched, info: state.info }] : []);
  const sum = (fn) => list.reduce((s, m) => s + (fn(m) || 0), 0);
  $('hudDraw').textContent = num(sum((m) => m.batched?.stats.drawCalls));
  $('hudTri').textContent = num(sum((m) => m.info?.triangles));
  $('hudParts').textContent = num(sum((m) => m.batched?.stats.meshes));
  $('hudBatch').textContent = `${num(sum((m) => m.batched?.stats.meshes))} → ${num(sum((m) => m.batched?.stats.drawCalls))}`;
}

function updateTopbar(name, size) {
  $('fileInfo').hidden = false;
  $('fileName').textContent = name;
  $('fileName').title = name;
  $('chipSize').textContent = mb(size);

  const info = state.info;
  if (info) {
    $('chipVerts').textContent = `${(info.vertices / 1e6).toFixed(2)}M 顶点`;
    const chip = $('chipDraco');
    if (info.hasDraco) {
      chip.textContent = '已含 Draco';
      chip.className = 'chip accent';
    } else {
      chip.textContent = '未压缩';
      chip.className = 'chip warn';
    }
  }
}

// ---------- 压缩处理 ----------
$('btnProcess').onclick = async () => {
  if (state.busy || !state.fixedBytes) return;
  const target = activeModel();
  if (!target) return toast('先在模型列表里选一个模型 —— 压缩是对单份文件做的', 'err');

  // 已压缩的文件不让再压：量化后再解回 float32 只会更大（实测 63.6 → 115 MB）
  if (state.inputCompressed) {
    toast(`${tightReason(state.info)}${LOCAL_TOOL_HINT}`, 'err');
    return;
  }

  state.busy = true;
  updateProcessButton();

  const t0 = performance.now();
  try {
    progress('准备编码器…', 4, '模式：reorder + FILTER（不动顶点精度、不动材质）');

    const tEnc = performance.now();
    const { bytes: out, params } = await compressGeometry(state.fixedBytes, {
      preset: 'standard',
      onProgress: (m) => progress(null, undefined, m),
    });
    const encMs = performance.now() - tEnc;

    progress(null, 55, `编码完成：${mb(state.fixedBytes.length)} → ${mb(out.length)}（${(encMs / 1000).toFixed(1)} s）`);

    // 校验
    progress('校验 BIM 属性…', 66);
    const verify = compareJSON(state.fixedBytes, out, { transformTolerance: 0.01 });
    const failed = verify.rows.filter((r) => !r.ok);
    progress(
      null,
      78,
      verify.pass
        ? `属性校验 ${verify.rows.length} 项全部通过（变换位移 ${verify.info.maxTransformDisplacement.toExponential(1)} 单位）`
        : `属性校验失败：${failed.map((f) => f.label).join('、')}`
    );

    let geo = null;
    if (verify.pass) {
      progress('几何保真检查…', 86);
      const io = await getIO();
      geo = await compareGeometry(io, state.fixedBytes, out, 400);
      progress(null, 90, `几何（世界坐标）：抽样 ${geo.sampledPrims} 图元，包围盒最大偏移 ${geo.maxBoxShift.toExponential(2)} 单位，整体尺度差 ${geo.sizeDiffPercent.toFixed(4)}%`);
    }

    const processed = { bytes: out, params, verify, geo, encMs };
    state.processed = processed;
    state.inputCompressed = true; // 输出已是 meshopt，别再压一次
    // 记到模型上：换到别的模型再切回来，压缩结果与按钮状态还在
    target.processed = processed;
    target.inputCompressed = true;

    // 用压缩版重新渲染（顺便验证它真的能被 three 解开）。
    // 传 modelId = 原地替换这一个模型，其它已叠加的模型不受影响。
    progress('用压缩结果重建场景…', 94);
    await renderBytes(out, target.name.replace(/\.(glb|gltf)$/i, ''), {
      modelId: target.id,
      name: target.name,
      size: target.size,
      rawBytes: target.rawBytes,
      info: target.info,
      inputCompressed: true,
      processed,
    });
    activateModel(target.id);   // 树 / 顶栏 / 列表 / HUD 全部按新几何刷新

    $('chipSize').textContent = `${mb(target.rawBytes.length)} → ${mb(out.length)}`;
    const c = $('chipDraco');
    c.textContent = '已压缩 meshopt';
    c.className = 'chip accent';

    const totalMs = performance.now() - t0;
    progress(null, 100, `总耗时 ${(totalMs / 1000).toFixed(1)} s${heapMB() ? ` · 堆 ${heapMB().toFixed(0)} MB` : ''}`);
    progressDone(1600);
    const srcLen = target.rawBytes?.length || out.length;
    const ratio = (1 - out.length / srcLen) * 100;
    const pctText = (ratio >= 0 ? '−' : '+') + Math.abs(ratio).toFixed(1) + '%';
    toast(`压缩完成：${mb(srcLen)} → ${mb(out.length)}（${pctText}）`, 'ok');
  } catch (err) {
    console.error(err);
    progressDone(0);
    toast('处理失败：' + (err?.message || err), 'err');
  } finally {
    state.busy = false;
    updateProcessButton();
  }
};

// ---------- 下载 ----------
$('btnDownload').onclick = () => {
  const m = activeModel();
  if (!m) return toast('先在模型列表里选一个模型 —— 下载是对单份文件做的', 'err');
  const bytes = m.processed?.bytes || m.currentBytes;
  if (!bytes) return;
  const base = m.name.replace(/\.(glb|gltf)$/i, '');
  const suffix = m.processed ? '_opt' : '_fixed';
  download(bytes, `${base}${suffix}.glb`);
  toast(`已下载 ${base}${suffix}.glb（${mb(bytes.length)}）`, 'ok');
};

// ---------- 搜索 ----------
let searchTimer = 0;
$('treeSearch').oninput = (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value;
  searchTimer = setTimeout(() => {
    if (!q.trim()) {
      if (state.treeScope) {
        updateTreeCount(tree.setModel(state.treeScope.root, state.treeScope.recs));
      }
      return;
    }
    const hits = tree.search(q);
    if (hits) {
      const el = $('treeCount');
      el.textContent = num(hits.length);
      el.title = `${num(hits.length)} 个匹配`;
    }
  }, 180);
};

// ---------- 快捷键 ----------
window.addEventListener('keydown', (e) => {
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

  if (e.key === 'Escape') {
    // 聚焦状态下 Esc 先回初始视角（再按一次才清选中），符合"退出放大"的直觉
    if (viewer.canRestore) { if (backToStart()) toast('已回到初始视角'); }
    else clearSelection();
  }
  if (!state.loadedOnce) return;
  if (e.key === '1') togglePanel('left');
  if (e.key === '2') togglePanel('right');
  if (e.key === 'f' || e.key === 'F') viewer.fit();
});

// 便于自动化测试/排查：控制台里可以直接拿到核心对象
window.__bim = {
  viewer, state, layout, tree,
  // 多模型：测试与排查用
  models: () => state.models,
  get selection() { return selectedRecs; },
  activateModel,
  removeModelById,
  toggleModelVisible,
  /** 加载入口：默认 replace（与拖拽一致）；addModelFiles 走叠加（与「添加模型」按钮一致） */
  loadFile,
  addModelFiles: (files) => addFiles([...files]),
};
