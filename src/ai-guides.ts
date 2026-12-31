/**
 * 分类型布局配方 + 官方图标库注入（取自 drawio 官方 skill 的 diagram-types 参考）。
 * 按用户 prompt 关键词识别图表类型，把该类型专用的样式串与布局规则
 * 追加进系统提示词，避免模型用"通用流程图配方"硬画 ER/时序/泳道等异构图。
 * 图标库数据见 ai-shape-data.ts（Apache-2.0，来源与许可约束见该文件头）。
 */

import { SHAPE_GROUPS, ShapeEntry } from './ai-shape-data';

/** 识别出的图表类型；具体类型优先于泛化类型 */
type DiagramKind =
	| 'erd' | 'sequence' | 'class' | 'bpmn' | 'swimlane'
	| 'architecture' | 'mindmap' | 'flowchart';

/** 关键词表：中文原样子串匹配；纯 ASCII 词按词边界匹配（避免 lan 命中 swimlane 之类的误伤） */
const KIND_KEYWORDS: Array<[DiagramKind, string[]]> = [
	['bpmn', ['bpmn', '网关', '事件流']],
	['erd', ['erd', 'e-r图', 'er图', '实体关系', '数据库设计', '数据库结构', '数据库模型', '表结构', '数据模型', 'entity relationship', 'entity-relationship', 'database schema', 'database diagram', 'db schema']],
	['sequence', ['sequence diagram', '时序图', '顺序图', '交互图', 'lifeline', '消息序列']],
	['class', ['class diagram', 'uml', '类图', '继承关系', '接口图', 'class', 'inheritance', 'polymorphism']],
	['swimlane', ['swimlane', 'swim lane', 'swimming lane', '泳道', '泳池', 'cross-functional', '跨职能']],
	['architecture', ['architecture', '架构图', '架构', '系统设计', '微服务', '分层', 'deployment diagram', '部署图', 'topology']],
	['mindmap', ['mindmap', 'mind map', '思维导图', '脑图', '概念图']],
	['flowchart', ['flowchart', 'flow chart', 'workflow', '流程图', '业务流程', '过程流', 'algorithm', '流程']],
];

/** prompt 归一：小写 + 折叠空白（中英文混排的子串/词边界匹配都用它） */
const normalize = (s: string) => s.toLowerCase().replace(/[\s\-_/]+/g, ' ');

/** 单关键词命中测试：ASCII 词归一后走 \b 边界，含非 ASCII 的走子串 */
function keywordHits(norm: string, word: string): boolean {
	if (/^[\x21-\x7e]+$/.test(word)) {
		const w = word.toLowerCase().replace(/[\s\-_/]+/g, ' ');
		return new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(norm);
	}
	return norm.includes(word.toLowerCase());
}

/** 每次最多注入的类型配方数（多了提示词膨胀，且类型间规则可能互相打架） */
const MAX_GUIDES = 2;

/** 按 prompt 识别图表类型 */
export function detectDiagramKinds(prompt: string): DiagramKind[] {
	const norm = normalize(prompt);
	const kinds: DiagramKind[] = [];
	for (const [kind, words] of KIND_KEYWORDS) {
		if (words.some(w => keywordHits(norm, w))) {
			if (!kinds.includes(kind)) kinds.push(kind);
		}
	}
	// ER/时序/类图等强结构类型命中时，不再叠加泛化的流程图配色配方
	if (kinds.some(k => k === 'erd' || k === 'sequence' || k === 'class' || k === 'bpmn')) {
		return kinds.filter(k => k !== 'flowchart').slice(0, MAX_GUIDES);
	}
	return kinds.slice(0, MAX_GUIDES);
}

/** 各类型专用配方（英文，与系统提示词其余部分一致；样式串逐字可用） */
const KIND_GUIDES: Record<DiagramKind, string[]> = {
	erd: [
		'ER diagram (entity-relationship) recipes:',
		'- Table: style "shape=table;startSize=30;container=1;collapsible=1;childLayout=tableLayout;fixedRows=1;rowLines=0;fontStyle=1;strokeColor=#6c8ebf;fillColor=#dae8fc;" width 180-260. Title goes on the table cell; rows are CHILD cells (parent=table id).',
		'- Column row: style "shape=tableRow;horizontal=0;startSize=0;swimlaneHead=0;swimlaneBody=0;fillColor=none;collapsible=0;dropTarget=0;points=[[0,0.5],[1,0.5]];portConstraint=eastwest;fontSize=12;" width = table width, height 30, x=0; rows stack automatically via childLayout=tableLayout. Primary key row: append fontStyle=1.',
		'- Connect FK to PK at the ROW level (source/target = row cell ids, not table ids): style "edgeStyle=entityRelationEdgeStyle;startArrow=ERone;endArrow=ERmany;dashed=1;html=1;" (use ERmandOne for mandatory, ERzeroToOne / ERzeroToMany as fits; arrow at END points to the "many" side).',
		'- Leave >=300px horizontal space between tables - entityRelationEdgeStyle needs long horizontal runs.',
	],
	sequence: [
		'Sequence diagram recipes (left-to-right):',
		'- Lifeline: style "shape=umlLifeline;perimeter=lifelinePerimeter;whiteSpace=wrap;html=1;container=1;collapsible=0;recursiveResize=0;outlineConnect=0;portConstraint=eastwest;fontSize=14;fontStyle=1;" width 120-160, height 600-800 (the dashed tail drops from the head box). All lifelines share the same y (e.g. 80) and sit 200-240 apart on x.',
		'- Actor: style "shape=umlActor;verticalLabelPosition=bottom;labelBackgroundColor=#ffffff;verticalAlign=top;html=1;outlineConnect=0;" 40x80, placed left of the first lifeline.',
		'- Sync message: edge style "html=1;verticalAlign=bottom;endArrow=block;labelBackgroundColor=#ffffff;" source/target = lifeline ids, parent="1". Messages stack downward: y advances 40-50 per message (edge geometry y relative to source lifeline). value = message name.',
		'- Return message: "html=1;verticalAlign=bottom;endArrow=open;dashed=1;endSize=8;strokeColor=#999999;labelBackgroundColor=#ffffff;".',
		'- Self-call: source = target = same lifeline with <mxGeometry relative="1"><Array as="points"><mxPoint x="40" y="20"/></Array></mxGeometry> (relative offsets bend the edge out and back).',
		'- Optional activation bars: thin rects (width 10) centered on the lifeline x, parent = the lifeline, style "fillColor=#dae8fc;strokeColor=#6c8ebf;".',
	],
	class: [
		'UML class diagram recipes:',
		'- Class box: style "swimlane;fontStyle=1;align=center;startSize=26;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" width 200-280. Class name on the box; members are CHILD rows (parent=class id).',
		'- Member row: style "line;strokeWidth=1;fillColor=none;align=left;verticalAlign=middle;spacingTop=-1;spacingLeft=3;spacingRight=10;rotatable=0;labelPosition=left;points=[];portConstraint=eastwest;html=1;" width = class width, height 24, x=0, y stacks below startSize. value = "name: type" for attributes, "name(params): type" for methods.',
		'- Separator between attribute and method sections: same row style with value="" (a horizontal divider).',
		'- Inheritance: edge "edgeStyle=orthogonalEdgeStyle;endArrow=block;endFill=0;html=1;" child -> parent (hollow triangle at the parent). Implementation (interface): same + dashed=1. Composition: "endArrow=diamondThin;endFill=1;html=1;". Aggregation: "endArrow=diamondThin;endFill=0;html=1;".',
		'- Stack class boxes >=250px apart vertically; connect at the box border with exitX/exitY/entryX/entryY pinned (e.g. exitX=0.5,exitY=0 for a subclass below its parent).',
	],
	bpmn: [
		'BPMN recipes:',
		'- Task: style "shape=mxgraph.bpmn.task2;rectStyle=rounded;size=10;container=1;expand=0;collapsible=0;html=1;whiteSpace=wrap;taskMarker=none;" 120x80. taskMarker variants: user, service, script, manual, businessRule, abstract (for loop / multi-instance markers add them as separate child cells).',
		'- Gateway (exclusive): "shape=mxgraph.bpmn.gateway2;perimeter=rhombusPerimeter;outline=none;symbol=none;html=1;" 50x50, label below via verticalLabelPosition=bottom. Parallel: symbol=parallel; Inclusive: symbol=inclusive; Event-based: symbol=eventBased.',
		'- Start event: "shape=mxgraph.bpmn.event;perimeter=ellipsePerimeter;outline=standard;symbol=none;html=1;" 40x40. End event: outline=end (filled). Error: symbol=error.',
		'- Sequence flow: plain edge "edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=block;endSize=8;labelBackgroundColor=#ffffff;". Default flow label added as edge value.',
		'- Lanes as swimlane containers (see swimlane recipe) with tasks as children.',
	],
	swimlane: [
		'Swimlane recipes:',
		'- Pool: style "swimlane;html=1;childLayout=stackLayout;horizontal=1;startSize=30;horizontalStack=0;resizeParent=1;resizeParentMax=0;collapsible=0;fillColor=none;rounded=0;" - lanes stack VERTICALLY inside (horizontalStack=0).',
		'- Lane: style "swimlane;html=1;startSize=30;horizontal=0;collapsible=0;fillColor=none;" parent=pool id, x=0, y stacked (lane height 320-400), width = pool width. Lane label sits in the left title column (startSize=30).',
		'- Process nodes inside lanes: parent = LANE id, coordinates RELATIVE to the lane; keep x >= 60 (clear of the title column) and advance >=160 per step; flow runs left -> right.',
		'- Cross-lane edges keep parent="1" (the innermost container holding both endpoints is the pool - use the pool id).',
	],
	architecture: [
		'Architecture diagram recipes:',
		'- Layer bands top -> bottom: each layer style "swimlane;startSize=30;html=1;fillColor=none;rounded=0;strokeColor=#6c8ebf;" full diagram width, height 120-160; components sit side by side inside with 40px gaps (parent=layer id, x relative).',
		'- With 4+ layers prefer LEFT -> RIGHT column bands instead of horizontal stripes.',
		'- Databases: "shape=cylinder3;boundedShape=1;backgroundOutline=1;size=15;fillColor=#ffe6cc;strokeColor=#d79b00;html=1;whiteSpace=wrap;". Queues/brokers/caches: "rounded=1;fillColor=#fff2cc;strokeColor=#d6b656;html=1;whiteSpace=wrap;".',
		'- External systems / third parties: "rounded=1;dashed=1;fillColor=#f5f5f5;strokeColor=#666666;html=1;whiteSpace=wrap;".',
		'- Group services of the same tier into one container box; label the tier (Client / Gateway / Services / Data).',
	],
	mindmap: [
		'Mind map recipes:',
		'- Root centered (e.g. 600,400); first-level topics 200-260 above/below on both LEFT and RIGHT sides, 120 apart on y.',
		'- Edges: "edgeStyle=none;curved=1;html=1;endArrow=none;strokeWidth=2;" with exit/entry pinned at the side centers (right branch: exitX=1,exitY=0.5 -> entryX=0,entryY=0.5; left branch mirrors it).',
		'- Sub-topics chain outward in the SAME direction as their branch: 140-160 apart on x, 80 apart on y. Node: "rounded=1;arcSize=50;html=1;whiteSpace=wrap;fillColor=#dae8fc;strokeColor=#6c8ebf;" sized to the label.',
	],
	flowchart: [
		'Flowchart polish (on top of the grid recipe above):',
		'- Start/End: "ellipse;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;" 120x50. Process: "rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;".',
		'- Decision: "rhombus;whiteSpace=wrap;html=1;fillColor=#fff2cc;strokeColor=#d6b656;" 140x80 (decision labels: one short word per outgoing edge).',
		'- Input/Output: "shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;fixedSize=1;fillColor=#ffe6cc;strokeColor=#d79b00;".',
		'- When both decision branches exit DOWNWARD, pin exits at exitX=0.25,exitY=0.75 and exitX=0.75,exitY=0.75 to keep them visually distinct. Prefer endArrow=block;endSize=8 for readable arrowheads.',
	],
};

/** 图标库触发的关键词（组名 → 关键词）；命中后注入该组样式串 */
const SHAPE_TRIGGERS: Array<[string, string[]]> = [
	['aws', ['aws', 'amazon web services', '亚马逊云', '亚马逊云服务']],
	['azure', ['azure', 'microsoft azure', '微软云']],
	['gcp', ['gcp', 'google cloud', '谷歌云']],
	['kubernetes', ['kubernetes', 'k8s', 'pod', '容器编排']],
	['network', ['network', '拓扑', '网络图', '网络架构', '局域网', 'router', '防火墙', '路由器', '交换机', 'lan', 'wan']],
	['cisco', ['cisco', '思科']],
	['bpmn', ['bpmn']],
	['archimate', ['archimate']],
];

/** 单组最多注入的图标条数（提示词体积控制） */
const MAX_SHAPES_PER_GROUP = 40;

/** 把 prompt 命中的图标组渲染成系统提示词段；无命中返回空串 */
export function buildShapeGuide(prompt: string): string {
	const norm = normalize(prompt);
	const sections: string[] = [];
	for (const [group, words] of SHAPE_TRIGGERS) {
		const entries = SHAPE_GROUPS[group];
		if (!entries || !words.some(w => keywordHits(norm, w))) continue;
		sections.push(renderShapeGroup(group, entries));
	}
	if (!sections.length) return '';
	return [
		'Official draw.io icon library - when the subject matches, use these styles VERBATIM (copy the style string exactly, set the listed width/height; the label renders below the icon; keep labels short):',
		...sections,
	].join('\n');
}

const GROUP_LABELS: Record<string, string> = {
	aws: 'AWS', azure: 'Azure', gcp: 'Google Cloud', kubernetes: 'Kubernetes',
	network: 'Network', cisco: 'Cisco', bpmn: 'BPMN', archimate: 'ArchiMate',
};

/** 一组图标 → "名称 w×h: style" 行列表 */
function renderShapeGroup(group: string, entries: ShapeEntry[]): string {
	const label = GROUP_LABELS[group] || group;
	const lines = entries.slice(0, MAX_SHAPES_PER_GROUP)
		.map(([title, style, w, h]) => `- ${label} "${title}" ${w}x${h}: ${style}`)
		.join('\n');
	return `${label} shapes:\n${lines}`;
}

/** 类型识别结果 → 系统提示词附加段；无命中返回空串 */
export function buildTypeGuide(prompt: string): string {
	const kinds = detectDiagramKinds(prompt);
	if (!kinds.length) return '';
	return ['Type-specific layout guide (overrides the generic grid recipe where they conflict):', ...kinds.flatMap(k => KIND_GUIDES[k])].join('\n');
}
