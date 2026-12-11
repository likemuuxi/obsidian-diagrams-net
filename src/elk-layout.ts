/**
 * 手动自动布局：AI 按提示词网格公式自摆坐标直接上屏；
 * 用户不满意时点 AI 面板头部「自动布局」按钮，本模块用内嵌 elkjs（Eclipse Layout
 * Kernel，draw.io 桌面版同款）对全图重算坐标与正交连线。
 * elkjs 的 worker 以同线程 fake worker 方式运行（无真 Web Worker，不受 CSP 限制）。
 */
import ELKConstructor from 'elkjs/lib/elk-api';
// @ts-ignore - elkjs 未提供 min 版 worker 的类型声明；运行时导出同线程 fake worker
import ElkWorkerModule from 'elkjs/lib/elk-worker.min.js';

/** 顶点尺寸兜底值（模型漏写几何时） */
const FALLBACK_SIZE = { width: 120, height: 60 };

/** 参与布局的规模上限：超出直接跳过（layered 对超大图耗时非线性，且同线程会卡 UI） */
const MAX_VERTICES = 150;
const MAX_EDGES = 400;

/** ELK 实例懒加载单例 */
let elkInstance: any = null;
function getElk(): any {
	if (!elkInstance) {
		const FakeWorker = (ElkWorkerModule as any)?.Worker ?? ElkWorkerModule;
		// 关键：layoutOptions 放在图 root 上不会传播给带 children 的容器（容器内会退回
		// 默认 RIGHT 方向 + 20 间距），必须经构造器 defaultLayoutOptions 注入才对所有层级生效
		elkInstance = new ELKConstructor({
			workerFactory: () => new FakeWorker(),
			defaultLayoutOptions: {
				'elk.algorithm': 'layered',
				'elk.direction': 'DOWN',
				'elk.spacing.nodeNode': '60',
				'elk.layered.spacing.nodeNodeBetweenLayers': '90',
				// 有环图（如「否」回环边）断环时按模型书写顺序判定回边，而不是贪心计数：
				// 否则可能反转主链正向边，导致整条流程斜着铺开、层序错乱
				'elk.layered.cycleBreaking.strategy': 'MODEL_ORDER',
				'elk.layered.feedbackEdges': 'true', // 回环边绕行侧面，避免与主流程对穿
			'elk.padding': '[30,30,30,30]',
			},
		});
	}
	return elkInstance;
}

interface VertexInfo {
	cell: Element;
	parentId: string;
	width: number;
	height: number;
	childVertexIds: string[];
}

/** 对整图跑 ELK 层叠布局（自上而下）；返回布局后的 XML，任何失败返回 null（调用方沿用原 XML） */
export async function layoutDiagramXml(xml: string): Promise<string | null> {
	try {
		const doc = new DOMParser().parseFromString(xml, 'text/xml');
		if (doc.querySelector('parsererror')) return null;
		const rootEl = doc.querySelector('mxfile mxGraphModel root') || doc.querySelector('mxGraphModel root');
		if (!rootEl) return null;

		// ---- 收集顶点与边 ----
		const vertices = new Map<string, VertexInfo>();
		const edgeCells = new Map<string, Element>();
		const edgeList: Array<{ cell: Element; id: string; source: string; target: string }> = [];
		for (const cell of Array.from(rootEl.querySelectorAll('mxCell'))) {
			const id = cell.getAttribute('id');
			if (!id || id === '0' || id === '1') continue;
			if (cell.getAttribute('edge') === '1') {
				const source = cell.getAttribute('source') || '';
				const target = cell.getAttribute('target') || '';
				// 悬空/自环边交给 drawio 自行渲染，不参与布局
				if (id && source && target && source !== target) {
					edgeCells.set(id, cell);
					edgeList.push({ cell, id, source, target });
				}
				continue;
			}
			const geo = cell.querySelector('mxGeometry');
			const width = Number(geo?.getAttribute('width')) || FALLBACK_SIZE.width;
			const height = Number(geo?.getAttribute('height')) || FALLBACK_SIZE.height;
			vertices.set(id, { cell, parentId: cell.getAttribute('parent') || '1', width, height, childVertexIds: [] });
		}
		if (vertices.size === 0 || vertices.size > MAX_VERTICES || edgeList.length > MAX_EDGES) return null;

		// parent 链登记：parent 是另一顶点 → 归入其子列表；否则（"1" 等）视为顶层
		for (const v of vertices.values()) {
			if (vertices.has(v.parentId)) vertices.get(v.parentId)!.childVertexIds.push(v.cell.getAttribute('id')!);
		}

		// ---- 顶点祖先链（终点统一为 '1'），供边找最近公共容器 ----
		const ancestorChain = (id: string): string[] => {
			// seen 防坏 parent 环（A→B→A）；到 '1' 即停，避免无限循环
			const chain: string[] = [];
			const seen = new Set<string>();
			let cur = id;
			while (!seen.has(cur)) {
				seen.add(cur);
				chain.push(cur);
				if (cur === '1') break;
				const v = vertices.get(cur);
				cur = v && vertices.has(v.parentId) ? v.parentId : '1';
			}
			return chain;
		};
		const lowestCommonContainer = (a: string, b: string): string => {
			const aSet = new Set(ancestorChain(a));
			for (const id of ancestorChain(b)) if (aSet.has(id)) return id;
			return '1';
		};

		// ---- 构建 ELK JSON ----
		const containersById = new Map<string, any>();
		const buildNode = (id: string): any => {
			const v = vertices.get(id)!;
			const node: any = { id, width: v.width, height: v.height, children: [] };
			if (v.childVertexIds.length > 0) {
				// 容器：尺寸交给 ELK 按内容包络计算；泳道预留标题条边距
				delete node.width;
				delete node.height;
				const style = v.cell.getAttribute('style') || '';
				const startSize = Number((style.match(/startSize[=:"]([\d.]+)/) || [])[1]) || 0;
				const isSwimlane = /(^|;)swimlane/.test(style);
				const titleLane = isSwimlane ? (startSize || 30) + 20 : 20;
				const sideLane = 20;
				const horizontalLane = /horizontal[=:]0/.test(style); // 标题条在左侧
				node.layoutOptions = {
					'elk.padding': JSON.stringify(horizontalLane ? [sideLane, titleLane, sideLane, sideLane] : [titleLane, sideLane, sideLane, sideLane]),
				};
				for (const childId of v.childVertexIds) node.children.push(buildNode(childId));
			}
			containersById.set(id, node);
			return node;
		};
		// 图 root 不设 layoutOptions：算法/方向/间距已由构造器 defaultLayoutOptions 全局注入
		const graph: any = {
			id: 'ELK_ROOT',
			children: [],
			edges: [],
		};
		containersById.set('1', graph);
		for (const v of vertices.values()) {
			if (!vertices.has(v.parentId)) graph.children.push(buildNode(v.cell.getAttribute('id')!));
		}
		for (const e of edgeList) {
			const container = containersById.get(lowestCommonContainer(e.source, e.target));
			if (!container) continue;
			if (!container.edges) container.edges = [];
			// 加前缀避免与顶点 id 撞名
			container.edges.push({ id: `edge:${e.id}`, sources: [e.source], targets: [e.target] });
		}

		// ---- 布局并回写 ----
		const result = await getElk().layout(graph);
		writeBackNodes(result, vertices);
		writeBackEdges(result, edgeCells, doc);
		return new XMLSerializer().serializeToString(doc);
	}
	catch (err) {
		console.warn('[diagrams-net] ELK auto-layout skipped:', err);
		return null;
	}
}

/** 递归回写节点坐标：ELK child.x/y 相对其 ELK 父节点，恰好等于 drawio 子 cell 相对其 mxCell parent */
function writeBackNodes(node: any, vertices: Map<string, VertexInfo>): void {
	for (const child of node.children || []) {
		const cell: Element | undefined = child.id ? vertices.get(child.id)?.cell : undefined;
		if (cell) {
			const geo = ensureVertexGeometry(cell);
			geo.setAttribute('x', String(Math.round(child.x || 0)));
			geo.setAttribute('y', String(Math.round(child.y || 0)));
			if (child.width) geo.setAttribute('width', String(Math.round(child.width)));
			if (child.height) geo.setAttribute('height', String(Math.round(child.height)));
		}
		writeBackNodes(child, vertices);
	}
}

/** 递归回写边：parent 挂到两端点的最近公共容器，剥掉模型写的锚点，waypoints 换成 ELK 的折点 */
function writeBackEdges(node: any, edgeCells: Map<string, Element>, doc: Document): void {
	for (const e of node.edges || []) {
		const key: string = e.id || '';
		const cell = edgeCells.get(key.startsWith('edge:') ? key.slice(5) : key);
		if (!cell) continue;
		// ELK layered 会静默跳过两端点不在同一容器子树内的边（sections 为空）：
		// 这类边保留模型原样（含原有 parent/geometry），交给 drawio 自动路由
		if (!e.sections || e.sections.length === 0) continue;
		// sections 坐标相对本容器；容器 id 即 drawio 语义下边的合法 parent
		cell.setAttribute('parent', node.id === 'ELK_ROOT' ? '1' : String(node.id));
		stripEdgeAnchors(cell);
		const geo = cell.querySelector('mxGeometry');
		if (geo) geo.remove();
		const newGeo = doc.createElement('mxGeometry');
		newGeo.setAttribute('relative', '1');
		newGeo.setAttribute('as', 'geometry');
		const bends = e.sections?.[0]?.bendPoints;
		if (Array.isArray(bends) && bends.length > 0) {
			const arr = doc.createElement('Array');
			arr.setAttribute('as', 'points');
			for (const p of bends) {
				const pt = doc.createElement('mxPoint');
				pt.setAttribute('x', String(Math.round(p.x)));
				pt.setAttribute('y', String(Math.round(p.y)));
				arr.appendChild(pt);
			}
			newGeo.appendChild(arr);
		}
		cell.appendChild(newGeo);
	}
	for (const child of node.children || []) writeBackEdges(child, edgeCells, doc);
}

/** 顶点缺少 mxGeometry 时补建（as="geometry"） */
function ensureVertexGeometry(cell: Element): Element {
	let geo = cell.querySelector('mxGeometry');
	if (!geo || geo.getAttribute('as') !== 'geometry') {
		geo?.remove();
		geo = cell.ownerDocument.createElement('mxGeometry');
		geo.setAttribute('as', 'geometry');
		cell.appendChild(geo);
	}
	return geo;
}

/** 剥掉边 style 里的 exitX/exitY/entryX/entryY：ELK 已定好端点，锚点只会把线拽歪 */
function stripEdgeAnchors(cell: Element): void {
	const style = cell.getAttribute('style');
	if (!style) return;
	const cleaned = style.replace(/;?\s*(exitX|exitY|entryX|entryY)=[^;]*/g, '').replace(/^[;\s]+|[;\s]+$/g, '');
	if (cleaned) cell.setAttribute('style', cleaned);
	else cell.removeAttribute('style');
}
