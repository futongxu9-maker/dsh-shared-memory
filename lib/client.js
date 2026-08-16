/**
 * Browser half of the persistent memory GUI: a sidebar-foot "记忆" button plus
 * an overlay panel to view and edit the shared cross-conversation memory.
 *
 * Talks to the host through GET/POST /api/shared-memory (registered by
 * plugins/shared-memory.mjs), so it survives page reloads, new conversations,
 * and server restarts. Loaded by the web app through the dsh.client protocol.
 *
 * Three tabs: 笔记（MEMORY.md）、画像（USER.md）、主题库（topics/<name>.md）.
 */
window.__ModuleLoader__.load({
	id: "dsh-shared-memory",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		let react = require("react");
		let createElement = react.createElement;

		const API = "/api/shared-memory";

		// ---- shared open state (module-level, survives component remounts) ----
		let open = false;
		const listeners = new Set();
		function setOpen(next) {
			if (open === next) return;
			open = next;
			for (const fn of [...listeners]) fn();
		}
		function useOpen() {
			const [value, setValue] = react.useState(open);
			react.useEffect(() => {
				const update = () => setValue(open);
				listeners.add(update);
				return () => listeners.delete(update);
			}, []);
			return value;
		}

		// ---- data helpers ----
		function parseEntries(content) {
			return String(content || "").split(/\n\s*§\s*\n/).map((s) => s.trim()).filter((s) => s.length > 0);
		}
		function serializeEntries(entries) {
			return entries.length > 0 ? entries.join("\n§\n") + "\n" : "";
		}
		function countChars(entries) {
			return entries.length > 0 ? entries.join("\n§\n").length + 1 : 0;
		}
		function apiGet() {
			return fetch(API, { method: "GET" }).then((r) => r.json());
		}
		function apiWrite(target, content) {
			return fetch(API, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ target, content }),
			}).then((r) => r.json());
		}

		// ---- icon ----
		function MemoryIcon() {
			return createElement("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				createElement("rect", { x: 4, y: 3, width: 16, height: 18, rx: 2 }),
				createElement("path", { d: "M9 8h6" }),
				createElement("path", { d: "M9 12h6" }),
				createElement("path", { d: "M9 16h3" }),
			);
		}

		function MemoryTrigger(props) {
			const wide = props.wide;
			const isOpen = useOpen();
			return createElement("button", {
				className: "dsh-memory-trigger",
				"aria-label": "共享记忆",
				title: "共享记忆",
				onClick: () => setOpen(!isOpen),
			},
				createElement(MemoryIcon, null),
				wide ? createElement("span", { className: "dsh-memory-trigger-label" }, "记忆") : null,
			);
		}

		function MemoryPanel() {
			const isOpen = useOpen();
			const [data, setData] = react.useState(null);
			const [rev, setRev] = react.useState(0);
			const [loading, setLoading] = react.useState(false);
			const [error, setError] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			const [tab, setTab] = react.useState("memory");
			const [topicName, setTopicName] = react.useState("");
			const [draft, setDraft] = react.useState("");
			const [editing, setEditing] = react.useState(null);
			const [editText, setEditText] = react.useState("");
			const [confirmDel, setConfirmDel] = react.useState(null);

			react.useEffect(() => {
				if (!isOpen) return;
				let cancelled = false;
				setLoading(true);
				setError(null);
				apiGet().then((res) => {
					if (cancelled) return;
					if (res && res.error) { setError(res.error); setData(null); }
					else {
						setData(res);
						// Keep the selected topic valid after reload.
						if (res.topics && res.topics.length > 0) {
							setTopicName((prev) => {
								if (prev && res.topics.some((t) => t.name === prev)) return prev;
								return res.topics[0].name;
							});
						} else {
							setTopicName("");
						}
					}
					setLoading(false);
				}).catch((err) => {
					if (cancelled) return;
					setError(String(err));
					setLoading(false);
				});
				return () => { cancelled = true; };
			}, [isOpen, rev]);

			if (!isOpen) return null;

			const isTopic = tab === "topic";
			const target = isTopic ? "topic:" + topicName : tab;
			const storeData = tab === "memory" ? (data ? data.memory : null)
				: tab === "user" ? (data ? data.user : null)
				: (data && data.topics ? data.topics.find((t) => t.name === topicName) || null : null);
			const entries = storeData ? parseEntries(storeData.content) : [];
			const usage = storeData ? countChars(entries) : 0;
			const limit = isTopic ? (data ? data.topicLimit : 0) : (storeData ? storeData.limit : 0);

			const reload = () => { setNotice(null); setError(null); setRev((r) => r + 1); };

			const write = (tgt, nextEntries) => {
				return apiWrite(tgt, serializeEntries(nextEntries)).then((res) => {
					if (!res || res.ok === false) throw new Error((res && res.error) || "memory write failed");
					setNotice("已保存");
					setRev((r) => r + 1);
				}).catch((err) => {
					setError(err instanceof Error ? err.message : String(err));
				});
			};

			const doAdd = () => {
				const text = draft.trim();
				if (text.length === 0) return;
				if (countChars([...entries, text]) > limit) {
					setError("超出 " + limit + " 字符上限，先合并或删除旧条目");
					return;
				}
				write(target, [...entries, text]).then(() => setDraft(""));
			};
			const doDelete = (index) => write(target, entries.filter((_, i) => i !== index));
			const doEdit = (index) => {
				const next = entries.slice();
				next[index] = editText.trim();
				if (next[index].length === 0) return;
				write(target, next).then(() => { setEditing(null); setEditText(""); });
			};
			const switchTab = (next) => { setTab(next); setEditing(null); setConfirmDel(null); setDraft(""); };

			const rows = entries.map((entry, index) => {
				const isEditing = editing !== null && editing.index === index;
				const isConfirming = confirmDel !== null && confirmDel.index === index;
				const actions = isEditing
					? createElement("div", { className: "dsh-memory-row-actions" },
						createElement("button", { className: "dsh-memory-btn dsh-memory-btn-primary", onClick: () => doEdit(index) }, "保存"),
						createElement("button", { className: "dsh-memory-btn", onClick: () => { setEditing(null); setEditText(""); setConfirmDel(null); } }, "取消"),
					)
					: createElement("div", { className: "dsh-memory-row-actions" },
						createElement("button", { className: "dsh-memory-btn dsh-memory-btn-icon", title: "编辑", "aria-label": "编辑", onClick: () => { setEditing({ index }); setEditText(entry); setConfirmDel(null); } }, "✎"),
						isConfirming
							? createElement("button", { className: "dsh-memory-btn dsh-memory-btn-danger", onClick: () => { doDelete(index); setConfirmDel(null); } }, "确认？")
							: createElement("button", { className: "dsh-memory-btn dsh-memory-btn-icon dsh-memory-btn-danger", title: "删除", "aria-label": "删除", onClick: () => setConfirmDel({ index }) }, "✕"),
					);
				return createElement("div", { key: index, className: "dsh-memory-row" },
					isEditing
						? createElement("textarea", { className: "dsh-memory-edit", rows: 3, value: editText, onChange: (e) => setEditText(e.target.value) })
						: createElement("div", { className: "dsh-memory-row-text" }, entry),
					actions,
				);
			});

			const topicPicker = isTopic ? createElement("div", { className: "dsh-memory-topicbar" },
				(data && data.topics && data.topics.length > 0)
					? data.topics.map((t) => createElement("button", {
						key: t.name,
						className: "dsh-memory-topicchip" + (t.name === topicName ? " dsh-memory-topicchip-active" : ""),
						onClick: () => { setTopicName(t.name); setEditing(null); setConfirmDel(null); },
						title: t.summary,
					}, t.name))
					: createElement("span", { className: "dsh-memory-status" }, "（暂无主题文件，可在对话中用 memory 工具 target=\'topic:<名>\' 创建）"),
			) : null;

			return createElement("div", { className: "dsh-memory-overlay", onClick: () => setOpen(false) },
				createElement("div", { className: "dsh-memory-modal", onClick: (e) => e.stopPropagation() },
					createElement("div", { className: "dsh-memory-head" },
						createElement("div", { className: "dsh-memory-title" }, "共享记忆"),
						createElement("div", { className: "dsh-memory-head-right" },
							createElement("button", { className: "dsh-memory-btn", onClick: reload }, "刷新"),
							createElement("button", { className: "dsh-memory-btn dsh-memory-btn-icon", "aria-label": "关闭", title: "关闭", onClick: () => setOpen(false) }, "✕"),
						),
					),
					createElement("div", { className: "dsh-memory-tabs" },
						createElement("button", { className: tab === "memory" ? "dsh-memory-tab dsh-memory-tab-active" : "dsh-memory-tab", onClick: () => switchTab("memory") }, "笔记（MEMORY.md）"),
						createElement("button", { className: tab === "user" ? "dsh-memory-tab dsh-memory-tab-active" : "dsh-memory-tab", onClick: () => switchTab("user") }, "画像（USER.md）"),
						createElement("button", { className: isTopic ? "dsh-memory-tab dsh-memory-tab-active" : "dsh-memory-tab", onClick: () => switchTab("topic") }, "主题库"),
					),
					topicPicker,
					createElement("div", { className: "dsh-memory-body" },
						loading ? createElement("div", { className: "dsh-memory-status" }, "读取中…")
						: error ? createElement("div", { className: "dsh-memory-status dsh-memory-error" }, String(error))
						: notice ? createElement("div", { className: "dsh-memory-status dsh-memory-notice" }, String(notice))
						: storeData ? createElement("div", { className: "dsh-memory-list" },
							createElement("div", { className: "dsh-memory-usage" }, entries.length + " 条 · " + usage + "/" + limit + " 字符 · " + (isTopic ? "topics/" + topicName + ".md" : data.dir)),
							rows.length > 0 ? rows : createElement("div", { className: "dsh-memory-empty" }, "（暂无条目）"),
						)
						: (isTopic ? createElement("div", { className: "dsh-memory-empty" }, "（选择左侧主题文件查看内容）") : null),
					),
					createElement("div", { className: "dsh-memory-foot" },
						createElement("textarea", {
							className: "dsh-memory-add",
							placeholder: "添加新条目…（建议带 [发现]/[决策]/[偏好]/[纠正] 前缀）",
							value: draft,
							onChange: (e) => setDraft(e.target.value),
							rows: 2,
						}),
						createElement("button", { className: "dsh-memory-btn dsh-memory-btn-primary", onClick: doAdd, disabled: draft.trim().length === 0 }, "添加"),
					),
				),
			);
		}

		const CSS = `
.dsh-memory-trigger { display:inline-flex; align-items:center; gap:6px; height:30px; padding:0 10px; border-radius:8px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary, #555); font:inherit; font-size:13px; cursor:pointer; }
.dsh-memory-trigger:hover { background:var(--dsw-alias-bg-layer-1, #f2f2f2); color:var(--dsw-alias-label-primary, #1a1a1a); }
.dsh-memory-overlay { position:fixed; inset:0; z-index:1000; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.35); pointer-events:auto; }
.dsh-memory-modal { display:flex; flex-direction:column; width:min(760px, calc(100vw - 48px)); max-height:min(680px, calc(100vh - 96px)); background:var(--dsw-alias-bg-overlay, #fff); color:var(--dsw-alias-label-primary, #1a1a1a); border:1px solid var(--dsw-alias-border-l2, #d9d9d9); border-radius:12px; box-shadow:0 12px 40px rgba(0,0,0,.25); overflow:hidden; }
.dsh-memory-head { display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-bottom:1px solid var(--dsw-alias-border-l1, #ececec); }
.dsh-memory-title { font-size:15px; font-weight:600; }
.dsh-memory-head-right { display:flex; gap:6px; align-items:center; }
.dsh-memory-tabs { display:flex; gap:4px; padding:10px 16px 0; border-bottom:1px solid var(--dsw-alias-border-l1, #ececec); }
.dsh-memory-tab { padding:6px 12px; border:1px solid transparent; border-radius:8px 8px 0 0; background:transparent; color:var(--dsw-alias-label-secondary, #555); font:inherit; font-size:13px; cursor:pointer; }
.dsh-memory-tab-active { color:var(--dsw-alias-label-primary, #1a1a1a); border-color:var(--dsw-alias-border-l1, #ececec); border-bottom-color:transparent; font-weight:600; }
.dsh-memory-topicbar { display:flex; flex-wrap:wrap; gap:6px; padding:8px 16px; border-bottom:1px solid var(--dsw-alias-border-l1, #ececec); align-items:center; }
.dsh-memory-topicchip { padding:3px 10px; border:1px solid var(--dsw-alias-border-l2, #d9d9d9); border-radius:999px; background:transparent; color:var(--dsw-alias-label-secondary, #555); font:inherit; font-size:12px; cursor:pointer; }
.dsh-memory-topicchip:hover { background:var(--dsw-alias-bg-layer-1, #f2f2f2); color:var(--dsw-alias-label-primary, #1a1a1a); }
.dsh-memory-topicchip-active { background:var(--dsw-alias-brand-primary, #2563eb); border-color:transparent; color:#fff; }
.dsh-memory-body { flex:1; overflow:auto; padding:12px 16px; }
.dsh-memory-list { display:flex; flex-direction:column; gap:8px; }
.dsh-memory-usage { font-size:12px; color:var(--dsw-alias-label-secondary, #555); margin-bottom:8px; word-break:break-all; }
.dsh-memory-row { display:flex; gap:8px; align-items:flex-start; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1, #ececec); border-radius:8px; background:var(--dsw-alias-bg-layer-1, #fafafa); }
.dsh-memory-row-text { flex:1; font-size:13px; line-height:1.5; white-space:pre-wrap; word-break:break-word; }
.dsh-memory-row-actions { display:flex; gap:4px; flex-shrink:0; }
.dsh-memory-btn { padding:4px 10px; border:1px solid var(--dsw-alias-border-l2, #d9d9d9); border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary, #555); font:inherit; font-size:12px; cursor:pointer; }
.dsh-memory-btn:hover { color:var(--dsw-alias-label-primary, #1a1a1a); background:var(--dsw-alias-bg-layer-2, #f0f0f0); }
.dsh-memory-btn-primary { background:var(--dsw-alias-brand-primary, #2563eb); border-color:transparent; color:#fff; }
.dsh-memory-btn-primary:hover { color:#fff; opacity:.9; }
.dsh-memory-btn-primary:disabled { opacity:.5; cursor:default; }
.dsh-memory-btn-danger:hover { color:var(--dsw-alias-state-error-primary, #dc2626); border-color:var(--dsw-alias-state-error-primary, #dc2626); background:transparent; }
.dsh-memory-btn-icon { padding:4px 6px; }
.dsh-memory-edit, .dsh-memory-add { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--dsw-alias-border-l2, #d9d9d9); border-radius:6px; background:var(--dsw-alias-bg-base, #fff); color:var(--dsw-alias-label-primary, #1a1a1a); font:inherit; font-size:13px; resize:vertical; }
.dsh-memory-foot { display:flex; gap:8px; align-items:flex-end; padding:12px 16px; border-top:1px solid var(--dsw-alias-border-l1, #ececec); }
.dsh-memory-add { flex:1; }
.dsh-memory-status { padding:8px 0; font-size:13px; color:var(--dsw-alias-label-secondary, #555); }
.dsh-memory-error { color:var(--dsw-alias-state-error-primary, #dc2626); }
.dsh-memory-notice { color:var(--dsw-alias-state-success-primary, #16a34a); }
.dsh-memory-empty { padding:16px 0; font-size:13px; color:var(--dsw-alias-label-secondary, #555); }
`;

		function apply(ctx) {
			const slots = ctx.get("slots");
			if (slots === undefined) return;
			const head = document.head || document.documentElement;
			let styleEl = document.getElementById("dsh-memory-ui-style");
			if (styleEl === null) {
				styleEl = document.createElement("style");
				styleEl.id = "dsh-memory-ui-style";
				styleEl.textContent = CSS;
				head.appendChild(styleEl);
			}
			slots.inject("sidebar.footer.action", () => slots.register(
				{ name: "sidebar.footer.action", id: "shared-memory", order: 10, label: "记忆" },
				(props) => createElement(MemoryTrigger, { wide: props.wide }),
			));
			slots.inject("shell.overlay", () => slots.register(
				{ name: "shell.overlay", id: "shared-memory", order: 0 },
				() => createElement(MemoryPanel, null),
			));
		}

		exports.apply = apply;
		exports.name = "memory-ui";
		return module.exports;
	}
});
