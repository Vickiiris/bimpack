/**
 * bim-batch.js —— 把成千上万个独立 Mesh 收敛成「按材质分组的 BatchedMesh」
 *
 * 效果：12209 个 draw call → 按材质分组数（本例 29 个），
 *      同时保留「逐构件」能力：视锥剔除、隐藏、拾取、聚焦。
 *
 * 与 Node 版 viewer 的差异：额外记录了「构件世界包围盒」与「Object3D → 实例」映射，
 * 让层级树点选后能直接高亮 + 相机飞过去。
 *
 * 三个必须遵守的 BatchedMesh 硬约束（否则直接抛错）：
 *   1. 同一 batch 内所有几何的「属性集合」必须完全一致 → 按材质需要保留 uv / uv1 / color，
 *      缺的统一补齐（早期版本只留 position/normal，带顶点色或贴图的构件会显示成纯灰）
 *   2. 同一 batch 内所有几何要么全有 index 要么全没有 → 缺的自动补满索引
 *   3. itemSize / normalized 必须一致 → 统一转 Float32
 * 易踩的坑：maxIndexCount 默认是 maxVertexCount*2，
 *   但本例最大一组是 1.81M 顶点 / 5.79M 索引（3.2 倍），不显式传会抛
 *   "Reserved space request exceeds the maximum buffer size."
 */
import * as THREE from 'three';

const IDENTITY = new THREE.Matrix4();
const HILIGHT = new THREE.Color(0xff8a3d);
const WHITE = new THREE.Color(0xffffff);

/** 材质上用到的贴图槽（有任意一个就需要 UV） */
const MAP_SLOTS = [
  'map', 'normalMap', 'bumpMap', 'displacementMap', 'roughnessMap', 'metalnessMap',
  'aoMap', 'lightMap', 'emissiveMap', 'alphaMap', 'specularMap', 'envMap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap',
  'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap',
  'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

/**
 * 这份材质需要哪些顶点属性。
 * BatchedMesh 要求同批属性集合完全一致，所以只能按材质定：同批共用一份材质，
 * 需要什么就留什么，缺的补默认值。多留的只是显存，少留会直接显示错色/错贴图。
 */
function extraAttrsFor(material) {
  const out = [];
  const maps = MAP_SLOTS.map((k) => material[k]).filter(Boolean);
  if (maps.length) out.push('uv');
  // three 的 texture.channel：1 → uv1（glTF 的 TEXCOORD_1）
  if (maps.some((t) => (t.channel ?? 0) === 1)) out.push('uv1');
  if (material.vertexColors) out.push('color');
  return out;
}

/** 烘进世界变换后，镜像（负缩放）会把三角形绕序反过来 → 背面剔除后整块消失/发暗。
 *  只翻绕序、不动法线：applyMatrix4 用的是逆转置矩阵，镜像件的法线方向本来就是对的，
 *  再取反会把光照打反（看着像整块被压暗）。 */
function flipWinding(geo) {
  const idx = geo.index;
  if (idx) {
    const a = idx.array;
    for (let i = 0; i < a.length; i += 3) {
      const t = a[i];
      a[i] = a[i + 2];
      a[i + 2] = t;
    }
    idx.needsUpdate = true;
  } else {
    // 非索引几何：按顶点顺序反序
    for (const name of Object.keys(geo.attributes)) {
      const attr = geo.attributes[name];
      const size = attr.itemSize;
      const src = attr.array;
      const dst = src.slice();
      const n = attr.count;
      for (let i = 0; i < n; i++) {
        const j = n - 1 - i;
        for (let k = 0; k < size; k++) dst[i * size + k] = src[j * size + k];
      }
      attr.array.set(dst);
      attr.needsUpdate = true;
    }
  }
}

/**
 * GLTFLoader 会给「图元里没有 material 索引」的网格造一个默认材质：
 * 白、metalness = 1、roughness = 1、没有名字。
 * 金属度 1 在没有环境贴图时几乎不出漫反射 —— 渲出来就是纯黑，
 * 表现就是"部分材质（墙、型钢）变成黑的"，而 3ds Max 里这类构件是灰白素模。
 * 这里统一换成一个灰白、非金属的默认材质，并给它名字以便属性面板能读出来。
 */
const FALLBACK = { name: '默认材质', color: 0xd5dae0, metalness: 0, roughness: 0.7 };

/**
 * 环境贴图强度按金属度分配。
 *
 * 场景里放了一张 IBL 环境贴图（见 scene.js）——它是**金属材质唯一的颜色来源**，
 * 但对电介质（混凝土、涂料、玻璃）来说，环境贴图只会额外加一层漫反射，
 * 强度拉满会把灰墙洗成白墙（实测 0.55 的灰会跑到 0.82 的观感）。
 * 所以只给真正需要环境反射的材质：金属（metalness²，半金属也照顾到）和透射玻璃；
 * 混凝土 / 涂料 / 石膏这类电介质直接给 0 —— 它们的外观与加 IBL 之前完全一致，
 * 不会被环境光"洗白"。
 */
function tuneEnvMap(m, envMap) {
  if (!m || !(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) return;
  if (!envMap || m.envMap) return;   // 模型自带的 envMap 不动
  const metal = Number.isFinite(m.metalness) ? THREE.MathUtils.clamp(m.metalness, 0, 1) : 0;
  const glass = Number(m.transmission) > 0;
  if (!glass && metal < 0.05) return;   // 电介质：不挂环境贴图，外观与以前一致
  m.envMap = envMap;
  m.envMapIntensity = glass ? 0.6 : 0.6 * metal * metal;
  m.needsUpdate = true;
}

function collect(scene, envMap) {
  const groups = new Map(); // material.uuid → { material, items: [] }
  const geoUse = new Map(); // geometry.uuid → 引用次数
  /** 实例化网格（EXT_mesh_gpu_instancing → THREE.InstancedMesh，如绿化树）：
   *  它们自带 instanceMatrix，不能按普通 Mesh 把世界矩阵烘进顶点再塞进 BatchedMesh，
   *  否则会丢掉 788 个实例、只剩一份几何。单独收集，批处理结束后原样挂进场景。 */
  const instanced = [];
  let skipped = 0;
  let fallbackMat = null;

  /** 把 GLTFLoader 的默认材质（无名字 + metalness/roughness 全 1）换成素模材质 */
  function normalizeDefault(mesh) {
    const m = mesh.material;
    if (!m || m.name) return m;
    if (!(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) return m;
    if (Math.abs(m.metalness - 1) > 1e-6 || Math.abs(m.roughness - 1) > 1e-6) return m;

    if (!fallbackMat) {
      fallbackMat = m.clone();
      fallbackMat.name = FALLBACK.name;
      fallbackMat.color = new THREE.Color(FALLBACK.color);
      fallbackMat.metalness = FALLBACK.metalness;
      fallbackMat.roughness = FALLBACK.roughness;
      fallbackMat.needsUpdate = true;
    }
    mesh.material = fallbackMat;   // 全部无材质件共用一份 → 只多一个批次
    return fallbackMat;
  }

  scene.traverse((o) => {
    // 实例化网格：不进 BatchedMesh，单独收起来（原样渲染，保留全部实例）
    if (o.isInstancedMesh) {
      const g = o.geometry;
      if (o.count > 0 && g && g.attributes.position && o.material && !Array.isArray(o.material)) {
        instanced.push(o);
      } else {
        skipped++;
      }
      return;
    }
    if (!o.isMesh || o.isSkinnedMesh) return;
    const g = o.geometry;
    if (!g || !g.attributes.position) return;
    if (!o.material) { skipped++; return; }
    if (Array.isArray(o.material)) { skipped++; return; }
    normalizeDefault(o);
    if (o.material.transparent && o.material.opacity === 0) { skipped++; return; }

    let rec = groups.get(o.material.uuid);
    if (!rec) {
      tuneEnvMap(o.material, envMap);
      rec = { material: o.material, items: [] };
      groups.set(o.material.uuid, rec);
    }
    rec.items.push(o);
    geoUse.set(g.uuid, (geoUse.get(g.uuid) || 0) + 1);
  });

  return { groups, geoUse, skipped, instanced };
}

/**
 * 把任意顶点属性压成「Float32 / 非交错 / 已反归一化」。
 *
 * 为什么必须做：meshopt / Draco 的量化会把 POSITION 存成 Int16 normalized 且交错存放
 * （byteStride = 3*2 + padding）。此时：
 *   - `attr.array` 是整段交错缓冲，直接 slice 当单属性用 → count 错乱、取值错位
 *   - normalized 属性的原始值是整数，直接用会让 BatchedMesh 预分配爆掉
 * 这两条都会让 BatchedMesh 预分配爆掉（Reserved space request exceeds...）。
 *
 * **反归一化只做一次**：`getComponent()` 从 three r152 起自带 `denormalize()`
 * （Uint8 的 255 直接给 1.0）。早先这里又在外面除了一次分母，等于把 normalized
 * 属性压缩了两次：白色顶点色 1.0 → 1/255 ≈ 0.004，乘到底色上整模型发黑；
 * 量化坐标（Int16）会被再除以 32767，模型直接塌成一个点。改这里务必只取 getComponent。
 */
function flattenAttribute(geo, name) {
  const a = geo.attributes[name];
  if (!a) return;

  const interleaved = !!a.isInterleavedBufferAttribute;
  const needsConv = interleaved || a.normalized || !(a.array instanceof Float32Array);
  if (!needsConv) return;

  const n = a.count;
  const size = a.itemSize;
  const out = new Float32Array(n * size);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < size; k++) {
      // getComponent 已按 normalized 反归一化，不能再除分母（会变成双重压缩）
      out[i * size + k] = a.getComponent(i, k);
    }
  }
  geo.setAttribute(name, new THREE.BufferAttribute(out, size, false));
}

/** 规整几何到 BatchedMesh 能接受的统一形态，并把世界变换烘进顶点 */
function normalizeGeometry(src, matrixWorld, cloneIt, keepVertexAttrs) {
  const geo = cloneIt ? src.clone() : src;

  for (const name of Object.keys(geo.attributes)) {
    if (!keepVertexAttrs.includes(name)) geo.deleteAttribute(name);
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();

  // BatchedMesh 要求同批属性集合完全一致，缺的补空
  const vertCount = geo.attributes.position.count;
  for (const name of keepVertexAttrs) {
    if (geo.attributes[name]) continue;
    if (name === 'uv' || name === 'uv1' || name === 'uv2' || name === 'uv3') {
      geo.setAttribute(name, new THREE.BufferAttribute(new Float32Array(vertCount * 2), 2));
    } else if (name === 'color') {
      // 缺顶点色的补白，材质里 vertexColors=true 时乘上去不会变黑
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertCount * 3).fill(1), 3));
    }
  }

  // 统一成 Float32、非交错、已反归一化（量化压缩过的文件必须走这一步）
  for (const name of Object.keys(geo.attributes)) flattenAttribute(geo, name);

  if (!geo.index) {
    const n = geo.attributes.position.count;
    const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  if (geo.index.array.constructor !== Uint32Array) {
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(geo.index.array), 1));
  }

  // 世界变换烘进顶点（等价于实例矩阵设为单位阵）。镜像（负缩放）会把绕序反掉，
  // 不处理的话这些构件会被背面剔除、看起来"少了/发黑"。
  const mirrored = matrixWorld.determinant() < 0;
  geo.applyMatrix4(matrixWorld);
  if (mirrored) flipWinding(geo);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * @param {THREE.Object3D} scene  GLTFLoader 出来的 gltf.scene
 * @param {object} opts
 * @param {(p:{done:number,total:number,phase:string})=>void} opts.onProgress
 * @param {string[]} opts.keepAttrs  额外保留的顶点属性
 * @param {number} opts.chunk        每处理多少几何让出一次主线程
 * @param {(o:THREE.Object3D)=>string|undefined} opts.nameOf  取 GLB 里的原始节点名
 *        （GLTFLoader 会按 PropertyBinding 规则把名字里的空格/括号改写成下划线，
 *         这里用 parser.associations 找回原文，层级树上看到的就和 3ds Max 一致）
 */
export async function batchGLTFScene(scene, opts = {}) {
  const { onProgress = () => {}, keepAttrs = [], chunk = 250, nameOf = null, envMap = null } = opts;
  const baseAttrs = ['position', 'normal', ...keepAttrs];

  scene.updateMatrixWorld(true);
  const tStart = performance.now();
  const { groups, geoUse, skipped, instanced } = collect(scene, envMap);

  const total = [...groups.values()].reduce((a, g) => a + g.items.length, 0);
  onProgress({ done: 0, total, phase: 'collect' });

  const group = new THREE.Group();
  group.name = 'BatchedBIM';
  const batches = [];
  const trash = [];
  /** Object3D → 该对象对应的实例记录（树点选用） */
  const objectToRecs = new Map();
  /** 世界包围盒：顺手累出来，比事后 setFromObject 去猜 BatchedMesh 的盒可靠 */
  const modelBox = new THREE.Box3();
  let done = 0;

  for (const { material, items } of groups.values()) {
    // 同一批共用一份材质：它要什么顶点属性就留什么（uv / uv1 / color）
    const keepVertexAttrs = [...new Set([...baseAttrs, ...extraAttrsFor(material)])];

    let maxV = 0;
    let maxI = 0;
    for (const m of items) {
      maxV += m.geometry.attributes.position.count;
      maxI += m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count;
    }

    const batch = new THREE.BatchedMesh(items.length, maxV, maxI, material);
    batch.name = 'batch:' + (material.name || material.uuid.slice(0, 6));
    batch.perObjectFrustumCulled = true;
    batch.sortObjects = true;
    batch.userData.byInstance = new Map();

    let localIndex = 0;
    for (const mesh of items) {
      const src = mesh.geometry;
      const shared = (geoUse.get(src.uuid) || 1) > 1;
      const geo = normalizeGeometry(src, mesh.matrixWorld, shared, keepVertexAttrs);
      const box = geo.boundingBox ? geo.boundingBox.clone() : null;
      if (box) modelBox.union(box);
      if (shared) trash.push(geo);

      const geometryId = batch.addGeometry(geo);
      const instanceId = batch.addInstance(geometryId);
      batch.setMatrixAt(instanceId, IDENTITY);

      const rec = {
        batch,
        geometryId,
        instanceId,
        localIndex,
        object: mesh,
        name: nameOf?.(mesh) || mesh.name || mesh.parent?.name || '(未命名)',
        box,
        props: (mesh.userData && Object.keys(mesh.userData).length)
          ? mesh.userData
          : (mesh.parent?.userData || {}),
        highlighted: false,
        visible: true,
      };
      batch.userData.byInstance.set(instanceId, rec);

      const list = objectToRecs.get(mesh);
      if (list) list.push(rec);
      else objectToRecs.set(mesh, [rec]);

      localIndex++;

      if (++done % chunk === 0) {
        onProgress({ done, total, phase: 'batch' });
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    batch.computeBoundingSphere();
    batch.computeBoundingBox();
    group.add(batch);
    batches.push({ batch, count: items.length, material });
  }

  for (const g of trash) g.dispose();

  // 实例化网格（绿化树等）：不并进 BatchedMesh，但必须进渲染场景。
  // 做法是新建一个共享 geometry / instanceMatrix / material 的 InstancedMesh 挂到
  // group 下（零额外显存），并把世界矩阵直接写进 matrix —— 这样既不破坏
  // gltf.scene 的原始层级（层级树仍能看到这些节点），又保留了全部实例与 draw call。
  const instancedRendered = [];
  const instancedGeos = new Set();
  for (const inst of instanced) {
    const geo = inst.geometry;
    instancedGeos.add(geo.uuid);
    if (inst.boundingBox === null) inst.computeBoundingBox();
    if (inst.boundingBox) modelBox.union(inst.boundingBox.clone().applyMatrix4(inst.matrixWorld));

    const rendered = new THREE.InstancedMesh(geo, inst.material, inst.instanceMatrix.count);
    rendered.name = inst.name || 'InstancedMesh';
    rendered.count = inst.count;
    rendered.instanceMatrix = inst.instanceMatrix;       // 共享缓冲，不复制
    if (inst.instanceColor) rendered.instanceColor = inst.instanceColor;
    rendered.matrixAutoUpdate = false;
    rendered.matrix.copy(inst.matrixWorld);
    rendered.matrixWorldNeedsUpdate = true;
    rendered.computeBoundingBox();
    rendered.computeBoundingSphere();
    group.add(rendered);
    instancedRendered.push(rendered);

    // 每个实例一条构件记录：3D 点选（hit.instanceId）、高亮（InstancedMesh.setColorAt）、
    // 层级树定位（object 仍指向 GLTFLoader 的原始 InstancedMesh 节点）都要用
    if (geo.boundingBox === null) geo.computeBoundingBox();
    const baseName = nameOf?.(inst) || inst.name || '实例化网格';
    const props = (inst.userData && Object.keys(inst.userData).length)
      ? inst.userData
      : (inst.parent?.userData || {});
    const m4 = new THREE.Matrix4();
    const box = new THREE.Box3();
    const instRecs = [];
    for (let i = 0; i < rendered.count; i++) {
      rendered.getMatrixAt(i, m4);
      m4.premultiply(inst.matrixWorld);          // 组是单位变换，实例世界矩阵 = 节点世界矩阵 × 实例矩阵
      if (geo.boundingBox) box.copy(geo.boundingBox).applyMatrix4(m4);
      instRecs.push({
        batch: rendered,
        geometryId: 0,
        instanceId: i,
        localIndex: i,
        instanced: true,
        object: inst,
        name: rendered.count > 1 ? `${baseName} #${i + 1}` : baseName,
        box: geo.boundingBox ? box.clone() : null,
        props,
        highlighted: false,
        visible: true,
      });
    }
    rendered.userData.instRecs = instRecs;
    objectToRecs.set(inst, instRecs);
  }

  // 原始几何已拷进 BatchedMesh 的大缓冲，GPU 侧可以释放；Object3D 保留给层级树用。
  // 实例化网格的几何还被上面的 rendered 引用着，不能释放。
  scene.traverse((o) => {
    if (o.isMesh && !instancedGeos.has(o.geometry?.uuid)) o.geometry.dispose();
  });

  const ms = performance.now() - tStart;
  onProgress({ done: total, total, phase: 'done' });

  return {
    group,
    batches,
    objectToRecs,
    /** 挂进 group 的实例化网格（与 batches 一起负责显存释放） */
    instanced: instancedRendered,
    box: modelBox,
    stats: {
      drawCalls: batches.length + instancedRendered.length,
      meshes: total,
      instanced: instancedRendered.length,
      instances: instancedRendered.reduce((a, m) => a + m.count, 0),
      skipped,
      vertexCount: batches.reduce((a, b) => a + b.batch.geometry.attributes.position.count, 0),
      buildMs: Math.round(ms),
    },
    /**
     * 命中信息分两种：
     *   - BatchedMesh：hit.batchId（= 批次内实例号）
     *   - InstancedMesh（绿化树等）：hit.instanceId（= 该组第几棵树）
     */
    pick(raycaster) {
      const hits = raycaster.intersectObject(group, true);
      for (const hit of hits) {
        if (hit.batchId !== undefined) {
          const rec = hit.object.userData.byInstance.get(hit.batchId);
          if (rec) return { ...hit, rec };
        } else if (hit.object.isInstancedMesh && hit.instanceId !== undefined) {
          const rec = hit.object.userData.instRecs?.[hit.instanceId];
          if (rec) return { ...hit, rec };
        }
      }
      return null;
    },
  };
}

export function setHighlight(rec, on) {
  if (!rec) return;
  rec.highlighted = on;
  if (rec.instanced) {
    // InstancedMesh：setColorAt 首次调用会创建 instanceColor（未设置的实例默认白色），
    // 材质要重新编译才会乘上实例色（USE_INSTANCING_COLOR）
    const mesh = rec.batch;
    const first = !mesh.instanceColor;
    mesh.setColorAt(rec.instanceId, on ? HILIGHT : WHITE);
    if (first && mesh.material) mesh.material.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    return;
  }
  // three r170 的 BatchedMesh 把实例色存在私有 _colorsTexture 里，setColorAt 内部
  // 已经做了 needsUpdate，不要再去碰 instanceColor（那个属性不存在，会抛异常）
  rec.batch.setColorAt(rec.instanceId, on ? HILIGHT : WHITE);
}

export function setVisible(rec, visible) {
  if (rec.instanced) {
    // InstancedMesh 没有 setVisibleAt：隐藏时把该实例矩阵缩成 0，恢复时写回原矩阵
    const mesh = rec.batch;
    const m = new THREE.Matrix4();
    mesh.getMatrixAt(rec.instanceId, m);
    if (!visible) {
      if (!rec._visMatrix) rec._visMatrix = m.clone();
      m.scale(new THREE.Vector3(0, 0, 0));
    } else if (rec._visMatrix) {
      m.copy(rec._visMatrix);
      rec._visMatrix = null;
    } else {
      return;
    }
    mesh.setMatrixAt(rec.instanceId, m);
    mesh.instanceMatrix.needsUpdate = true;
    rec.visible = visible;
    return;
  }
  rec.batch.setVisibleAt(rec.instanceId, visible);
}

/** 把一组记录的世界包围盒并起来（树上点 Group 时用） */
export function unionBox(recs) {
  const box = new THREE.Box3();
  for (const r of recs) if (r.box) box.union(r.box);
  return box;
}
