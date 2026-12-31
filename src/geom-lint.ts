/**
 * 几何布局 lint：移植自 drawio 官方 skill 的 validate.py（warning 级检查）。
 * 在不启动 drawio 的情况下确定性地抓住视觉自检慢且不可靠的问题：
 * 同父叶子顶点重叠、非正尺寸、菱形分支不足、带航点的边穿过无关顶点、边与边交叉。
 *
 * 关键设计（与 validate.py 一致，避免误报）：
 * - 只对带显式 <Array as="points"> 航点的边做连线几何检查 —— 自动布线的
 *   路径由 drawio 渲染时计算、不存于 XML，猜路径必然误报；
 * - 坐标沿父容器链累加成绝对坐标（航点存在边的父坐标系里，泳道内边要加泳道原点）；
 * - 端点尊重 exitX/exitY/entryX/entryY，缺省取顶点中心；
 * - segments_cross 只报"真交叉"：共线重叠与共享端点不算，公共节点的边不算；
 * - 容器（泳道/组）合法包裹子元素，重叠与穿框只针对叶子顶点。
 */

export interface LintFinding {
	/** 稳定诊断码（W-OVERLAP / W-SIZE / W-DECISION-EXIT / W-EDGE-THROUGH-VERTEX / W-EDGE-CROSS） */
	code: string;
	/** 人读消息（英文，直接回传给模型修复） */
	message: string;
	/** 修复提示 */
	fix: string;
}

/** 归一后的 cell（mxCell 或 UserObject/object 包装折叠加宽后的等价物） */
interface Cell {
	id: string;
	parent: string | null;
	vertex: boolean;
	edge: boolean;
	source: string | null;
	target: string | null;
	style: string;
	geo: Element | null;
}

/** 解析第一页 mxGraphModel 的全部 cell；解析失败返回空数组 */
function collectCells(xml: string): { cells: Cell[]; byId: Map<string, Cell> } {
	const cells: Cell[] = [];
	const byId = new Map<string, Cell>();
	const doc = new DOMParser().parseFromString(xml, 'text/xml');
	if (doc.querySelector('parsererror')) return { cells, byId };
	const model = doc.querySelector('mxfile mxGraphModel') || doc.querySelector('mxGraphModel');
	const root = model?.querySelector('root');
	if (!root) return { cells, byId };
	const wrap = (el: Element, idOverride?: string): Cell => {
		const geo = Array.from(el.children).find(c => c.tagName === 'mxGeometry') || null;
		return {
			id: idOverride ?? el.getAttribute('id') ?? '',
			parent: el.getAttribute('parent'),
			vertex: el.getAttribute('vertex') === '1',
			edge: el.getAttribute('edge') === '1',
			source: el.getAttribute('source'),
			target: el.getAttribute('target'),
			style: el.getAttribute('style') ?? '',
			geo,
		};
	};
	for (const child of Array.from(root.children)) {
		if (child.tagName === 'mxCell') {
			const c = wrap(child);
			if (!c.id) continue;
			cells.push(c);
		}
		// UserObject/object 包装：id 在包装上，几何/样式在内层 mxCell —— 折叠成一个 cell
		else if (child.tagName === 'UserObject' || child.tagName === 'object') {
			const inner = Array.from(child.children).find(c => c.tagName === 'mxCell');
			const wid = child.getAttribute('id');
			if (!inner || !wid) continue;
			const c = wrap(inner, wid);
			cells.push(c);
		}
	}
	for (const c of cells) byId.set(c.id, c);
	return { cells, byId };
}

/** cell 几何 (x,y,w,h)；x/y 缺省 0（表格行等容器管理的子元素合法省略），w/h 需为数值 */
function rect(cell: Cell): [number, number, number, number] | null {
	const g = cell.geo;
	if (!g) return null;
	const x = parseFloat(g.getAttribute('x') ?? '0');
	const y = parseFloat(g.getAttribute('y') ?? '0');
	const w = parseFloat(g.getAttribute('width') ?? '');
	const h = parseFloat(g.getAttribute('height') ?? '');
	if (isNaN(w) || isNaN(h) || isNaN(x) || isNaN(y)) return null;
	return [x, y, w, h];
}

/** 边标签 / 相对定位子元素：合法无 w/h，不当普通顶点检查 */
function isEdgeLabel(cell: Cell): boolean {
	if (cell.style.includes('edgeLabel')) return true;
	return cell.geo?.getAttribute('relative') === '1';
}

/** 菱形判断顶点（流程图 decision） */
function isDecision(cell: Cell): boolean {
	return cell.style.startsWith('rhombus') || cell.style.includes('shape=rhombus');
}

function overlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
	return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

/** 样式串中 key= 的数值（exitX 等）；无或非法返回 null */
function styleNum(style: string, key: string): number | null {
	for (const part of style.split(';')) {
		if (part.startsWith(key + '=')) {
			const v = parseFloat(part.slice(key.length + 1));
			return isNaN(v) ? null : v;
		}
	}
	return null;
}

/** cell 的父坐标系 → 绝对页面坐标的 (dx,dy)：沿父链累加"顶点父"的 x/y（容器子元素坐标相对容器原点） */
function origin(cell: Cell, byId: Map<string, Cell>): [number, number] {
	let dx = 0, dy = 0;
	let pid = cell.parent;
	const seen = new Set<string>();
	while (pid && byId.has(pid) && !seen.has(pid)) {
		seen.add(pid);
		const p = byId.get(pid)!;
		if (p.vertex) {
			const pr = rect(p);
			if (pr) { dx += pr[0]; dy += pr[1]; }
		}
		pid = p.parent;
	}
	return [dx, dy];
}

/** 顶点的绝对 (x,y,w,h)：自身几何 + 父容器偏移 */
function absRect(cell: Cell, byId: Map<string, Cell>): [number, number, number, number] | null {
	const r = rect(cell);
	if (!r) return null;
	const [dx, dy] = origin(cell, byId);
	return [r[0] + dx, r[1] + dy, r[2], r[3]];
}

/** 边与 source/target 顶点的交点（绝对坐标）：尊重 exit/entry 固定点，缺省中心；顶点未解析返回 null */
function endpoint(edge: Cell, end: 'source' | 'target', byId: Map<string, Cell>): [number, number] | null {
	const vid = end === 'source' ? edge.source : edge.target;
	if (!vid || !byId.has(vid)) return null;
	const box = absRect(byId.get(vid)!, byId);
	if (!box) return null;
	const [x, y, w, h] = box;
	const fx = styleNum(edge.style, end === 'source' ? 'exitX' : 'entryX');
	const fy = styleNum(edge.style, end === 'source' ? 'exitY' : 'entryY');
	return [x + (fx ?? 0.5) * w, y + (fy ?? 0.5) * h];
}

/** 边的显式航点（边父坐标系内的原始值） */
function edgeWaypoints(edge: Cell): Array<[number, number]> {
	const arr = edge.geo ? Array.from(edge.geo.children).find(c => c.tagName === 'Array') : null;
	if (!arr) return [];
	const pts: Array<[number, number]> = [];
	for (const pt of Array.from(arr.children)) {
		if (pt.tagName !== 'mxPoint') continue;
		const x = parseFloat(pt.getAttribute('x') ?? '');
		const y = parseFloat(pt.getAttribute('y') ?? '');
		if (!isNaN(x) && !isNaN(y)) pts.push([x, y]);
	}
	return pts;
}

/** 带航点边的绝对折线；无航点（自动布线，路径不可知）或端点不可解析返回 null */
function edgeRoute(edge: Cell, byId: Map<string, Cell>): Array<[number, number]> | null {
	const waypoints = edgeWaypoints(edge);
	if (!waypoints.length) return null;
	const s = endpoint(edge, 'source', byId);
	const t = endpoint(edge, 'target', byId);
	if (!s || !t) return null;
	const [dx, dy] = origin(edge, byId);
	return [s, ...waypoints.map(([x, y]) => [x + dx, y + dy] as [number, number]), t];
}

function orient(a: [number, number], b: [number, number], c: [number, number]): number {
	const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
	return Math.abs(v) < 1e-9 ? 0 : v > 0 ? 1 : -1;
}

/** 真交叉（内部相交）：共线重叠与共享端点不算，公共节点汇聚的边不算 */
function segmentsCross(p1: [number, number], p2: [number, number], p3: [number, number], p4: [number, number]): boolean {
	const o1 = orient(p1, p2, p3), o2 = orient(p1, p2, p4);
	const o3 = orient(p3, p4, p1), o4 = orient(p3, p4, p2);
	return o1 !== o2 && o3 !== o4 && o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0;
}

function pointInRect(p: [number, number], box: [number, number, number, number], eps = 1e-6): boolean {
	const [x, y, w, h] = box;
	return x + eps < p[0] && p[0] < x + w - eps && y + eps < p[1] && p[1] < y + h - eps;
}

/** 折线进入矩形内部或穿过其边框 */
function routeHitsRect(points: Array<[number, number]>, box: [number, number, number, number]): boolean {
	const [x, y, w, h] = box;
	const corners: Array<[number, number]> = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
	const borders = corners.map((c, i) => [c, corners[(i + 1) % 4]] as [[number, number], [number, number]]);
	for (let i = 0; i + 1 < points.length; i++) {
		const a = points[i], b = points[i + 1];
		if (pointInRect(a, box) || pointInRect(b, box)) return true;
		for (const [c, d] of borders) {
			if (segmentsCross(a, b, c, d)) return true;
		}
	}
	return false;
}

function routesCross(pa: Array<[number, number]>, pb: Array<[number, number]>): boolean {
	for (let i = 0; i + 1 < pa.length; i++) {
		for (let j = 0; j + 1 < pb.length; j++) {
			if (segmentsCross(pa[i], pa[i + 1], pb[j], pb[j + 1])) return true;
		}
	}
	return false;
}

/**
 * 对 mxfile/mxGraphModel XML 做 warning 级几何检查（error 级已由 extractAndFixXml 覆盖）。
 * 解析失败返回空数组（不阻塞生成流程）。
 */
export function lintDiagramXml(xml: string): LintFinding[] {
	const warns: LintFinding[] = [];
	const { cells, byId } = collectCells(xml);
	if (!cells.length) return warns;

	// 有子元素的 cell id 集合：重叠/穿框只查叶子
	const parents = new Set<string>();
	for (const c of cells) if (c.parent) parents.add(c.parent);

	// 尺寸 / 位置
	for (const c of cells) {
		if (!c.vertex || isEdgeLabel(c)) continue;
		const r = rect(c);
		if (!r) continue;
		const [x, y, w, h] = r;
		if (w <= 0 || h <= 0) {
			warns.push({
				code: 'W-SIZE',
				message: `vertex '${c.id}' has non-positive size ${w}x${h}`,
				fix: 'set width/height to positive values',
			});
		}
	}

	// 同父叶子顶点重叠（容器合法包裹子元素，只比同父叶子；父内相对坐标可直接比较）
	const boxes: Array<[string, string | null, [number, number, number, number]]> = [];
	for (const c of cells) {
		if (!c.vertex || isEdgeLabel(c) || parents.has(c.id)) continue;
		const r = rect(c);
		if (r) boxes.push([c.id, c.parent, r]);
	}
	for (let i = 0; i < boxes.length; i++) {
		for (let j = i + 1; j < boxes.length; j++) {
			const [ia, pa, ra] = boxes[i];
			const [ib, pb, rb] = boxes[j];
			if (pa === pb && overlap(ra, rb)) {
				warns.push({
					code: 'W-OVERLAP',
					message: `vertices '${ia}' and '${ib}' overlap`,
					fix: 'move the siblings apart or nest one inside the other',
				});
			}
		}
	}

	// 菱形分支完整性：少于 2 个不同出口 = 死分支（输出边须 source+target 齐备）
	const outEdges = new Map<string, Set<string>>();
	for (const c of cells) {
		if (c.edge && c.source && c.target) {
			if (!outEdges.has(c.source)) outEdges.set(c.source, new Set());
			outEdges.get(c.source)!.add(c.target);
		}
	}
	for (const c of cells) {
		if (c.vertex && isDecision(c)) {
			const n = outEdges.get(c.id)?.size ?? 0;
			if (n < 2) {
				warns.push({
					code: 'W-DECISION-EXIT',
					message: `decision '${c.id}' has only ${n} distinct exit(s)`,
					fix: 'a decision needs one outgoing edge per outcome - add the missing branch edge(s)',
				});
			}
		}
	}

	// 连线几何：仅带显式航点的边
	const routed: Array<{ id: string; pts: Array<[number, number]>; ends: Set<string | null> }> = [];
	for (const c of cells) {
		if (!c.edge) continue;
		const pts = edgeRoute(c, byId);
		if (pts) routed.push({ id: c.id, pts, ends: new Set([c.source, c.target]) });
	}
	if (routed.length) {
		const leaves: Array<[string, [number, number, number, number]]> = [];
		for (const c of cells) {
			if (!c.vertex || isEdgeLabel(c) || parents.has(c.id)) continue;
			const box = absRect(c, byId);
			if (box) leaves.push([c.id, box]);
		}
		// 边穿过无关叶子顶点（容器包裹子元素属合法穿越，只查叶子）
		for (const { id, pts, ends } of routed) {
			for (const [vid, box] of leaves) {
				if (vid !== id && !ends.has(vid) && routeHitsRect(pts, box)) {
					warns.push({
						code: 'W-EDGE-THROUGH-VERTEX',
						message: `edge '${id}' routes through vertex '${vid}'`,
						fix: 'move the vertex or adjust the waypoints so the route goes around it',
					});
				}
			}
		}
		// 边与边交叉（两条边路径都已知才可比）
		for (let i = 0; i < routed.length; i++) {
			for (let j = i + 1; j < routed.length; j++) {
				if (routesCross(routed[i].pts, routed[j].pts)) {
					warns.push({
						code: 'W-EDGE-CROSS',
						message: `edges '${routed[i].id}' and '${routed[j].id}' cross each other`,
						fix: 'add waypoints to one edge or reroute it so the paths do not cross',
					});
				}
			}
		}
	}
	return warns;
}
