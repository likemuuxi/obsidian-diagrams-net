/**
 * diagrams.net 嵌入编辑器（原生 DOM 实现）
 * - Based on: https://github.com/jgraph/drawio-integration
 * - https://desk.draw.io/support/solutions/articles/16000042544
 * - 通过 postMessage 与 embed.diagrams.net 的 iframe 通信
 */

import { t } from './lang/helpers';

const FRAME_ID = 'drawIoDiagramFrame';

// 默认嵌入地址（可在设置中替换为自托管 / 离线部署）
const DEFAULT_EMBED_URL = 'https://embed.diagrams.net/';

// 空白图占位数据（首次新建时加载给编辑器）
// 必须是明文 XML：drawio 的 load 会把非 '<' 开头的字符串当压缩负载用 pako 解压，
// 压缩串一旦损坏就会弹 "invalid distance too far back"。明文 mxfile 不走解压路径。
const BLANK_DIAGRAM =
	'<mxfile><diagram name="Page-1" id="blank-page"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

export interface DiagramsEditorCallbacks {
	/** 导出 svg 完成（用户保存） */
	onSave: (msg: any) => void;
	/** 编辑器退出（不保存 / 点击关闭） */
	onExit: () => void;
	/** 读取已有图表数据（返回 xml 字符串，新建时返回空即可） */
	getData: () => string;
	/** 图表 XML 变化（autosave 上报），用于 AI 修改时获取当前状态 */
	onXmlUpdate?: (xml: string) => void;
}

export class DiagramsEditor {
	private container: HTMLElement;
	private ui: string;
	private embedUrl: string;
	private targetOrigin: string;
	private callbacks: DiagramsEditorCallbacks;
	private frame: HTMLIFrameElement | null = null;
	private messageHandler: ((evt: MessageEvent) => void) | null = null;

	constructor(container: HTMLElement, ui: string, embedUrl: string, callbacks: DiagramsEditorCallbacks) {
		this.container = container;
		this.ui = ui;
		this.callbacks = callbacks;

		// 解析嵌入地址；无效时回退默认地址。targetOrigin 收紧到具体源，避免消息广播到任意页面
		let parsed: URL;
		try {
			parsed = new URL(embedUrl);
		}
		catch {
			parsed = new URL(DEFAULT_EMBED_URL);
		}
		if (!/^https?:$/.test(parsed.protocol)) {
			parsed = new URL(DEFAULT_EMBED_URL);
		}
		this.embedUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/`;
		this.targetOrigin = parsed.origin;
	}

	start() {
		if (!this.messageHandler) {
			this.messageHandler = this.handleMessageEvent.bind(this);
			window.addEventListener('message', this.messageHandler);
		}

		const url = `${this.embedUrl}?embed=1&proto=json&spin=1${this.ui}&libraries=1`;

		const frame = document.createElement('iframe');
		frame.id = FRAME_ID;
		frame.title = FRAME_ID;
		frame.src = url;
		frame.style.cssText =
			'width:100%;height:100%;left:0;top:0;border:none;z-index:10;background-color:white;';
		this.frame = frame;
		this.container.appendChild(frame);
	}

	stop() {
		if (this.messageHandler) {
			window.removeEventListener('message', this.messageHandler);
			this.messageHandler = null;
		}
		if (this.frame) {
			this.frame.remove();
			this.frame = null;
		}
	}

	/** 把新 XML 推送到编辑器实时刷新画布（AI 生成/修改后调用） */
	reloadXml(xml: string) {
		this.postMessage({
			action: 'load',
			noSaveBtn: 1,
			autosave: 1,
			saveAndExit: '1',
			modified: 'unsavedChanges',
			xml,
		});
	}

	/**
	 * 把完整文档 XML 差异合并进当前画布（drawio 的 merge 动作：
	 * 与当前文档做 cell 级 diff 后只应用差异，不整图刷新）。
	 * 注意 xml 必须是完整文档——当前画布有而传入文档没有的 cell 会被删除。
	 */
	mergeXml(xml: string) {
		this.postMessage({ action: 'merge', xml });
	}

	private handleMessageEvent(evt: MessageEvent) {
		if (
			this.frame !== null &&
			evt.source === this.frame.contentWindow &&
			typeof evt.data === 'string' &&
			evt.data.length > 0
		) {
			try {
				const msg = JSON.parse(evt.data);
				if (msg != null) {
					this.handleMessage(msg);
				}
			}
			catch (e) {
				console.error(e);
			}
		}
	}

	private handleMessage(msg: any) {
		if (msg.event === 'init') {
			// autosave 打开：用户手动编辑时通过 autosave 事件同步最新 XML，
			// AI 修改才有准确的"当前状态"作为输入
			this.postMessage({
				action: 'load',
				noSaveBtn: 1,
				autosave: 1,
				saveAndExit: '1',
				modified: 'unsavedChanges',
				xml: this.callbacks.getData() || BLANK_DIAGRAM,
				title: t('UNTITLED'),
			});
		}
		else if (msg.event === 'autosave') {
			// 跟踪画布最新 XML
			if (msg.xml) {
				this.callbacks.onXmlUpdate?.(msg.xml);
			}
		}
		else if (msg.event === 'save') {
			// 只导出 svg（png 导出从未被使用，白白增加保存耗时）
			this.postMessage({
				action: 'export',
				format: 'svg',
				embedImages: true,
				exit: msg.exit,
			});
		}
		else if (msg.event === 'export' && msg.format === 'svg') {
			this.callbacks.onSave(msg);
		}
		if (msg.event === 'exit') {
			this.callbacks.onExit();
		}
	}

	private postMessage(msg: any) {
		this.frame?.contentWindow?.postMessage(JSON.stringify(msg), this.targetOrigin);
	}
}
