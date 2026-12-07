// dsh-subagent-rescue — 客户端半体：子代理会话里的模型选择器。
//
// 座位：`conversation.input.right`（`@deepseek-ai/dsh-client-ui-conversation` 的
// `contract/slots.d.ts`：kind=list / scope=session，渲染在 composer 工具行、正好紧挨主会话的
// model 座位）。**不能**抢占 `conversation.input.model`：那是 kind=single，抢了会顶掉主会话选择器。
//
// 读：`sessions.binding(sessionId).session.projections.faceOf('modelSelection')` → `{lastUsed, next}`
//     （与主会话选择器同源），目录走 `remote.session.modelCatalog()`。
// 写：POST `/dsh-subagent-rescue/model`，宿主只记录 `model/selection`，不激活、不发消息。
//
// 只在 origin=subagent 且 mode=continuable 的会话出现；其它会话返回 null。

window.__ModuleLoader__.load({
  id: "dsh-subagent-rescue",
  factory: (require) => {
    const { jsx, jsxs } = require("react/jsx-runtime");
    const React = require("react");
    const { createPortal } = require("react-dom");

    const SLOT = "conversation.input.right";
    const ROW_ID = "subagent-model";
    const NS = "subagent-rescue";
    const ENDPOINT = "/dsh-subagent-rescue/model";
    const STATUS_ENDPOINT = "/dsh-subagent-rescue/model/status";

    const zh = {
      title: "子代理模型",
      aria: "选择该子代理使用的模型",
      live: "下一步起生效",
      pending: "下次运行生效",
      effort: "推理等级",
      back: "返回模型列表",
      empty: "没有可用模型",
      loading: "读取模型列表…",
      loadError: "读取模型列表失败",
      error: "切换失败",
      current: "当前",
    };
    const en = {
      title: "Subagent model",
      aria: "Choose the model this subagent uses",
      live: "applies from the next step",
      pending: "applies on the next run",
      effort: "Effort",
      back: "Back to models",
      empty: "No models available",
      loading: "Loading models…",
      loadError: "Failed to load models",
      error: "Switch failed",
      current: "current",
    };

    const chipStyle = {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      height: "28px",
      maxWidth: "260px",
      padding: "0 6px 0 8px",
      borderRadius: "6px",
      border: "none",
      background: "transparent",
      color: "var(--dsw-alias-label-secondary, #b3b3b3)",
      fontSize: "13px",
      lineHeight: "20px",
      cursor: "pointer",
      minWidth: 0,
    };
    const labelStyle = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
    const tagStyle = { color: "var(--dsw-alias-label-caption, #8a8a8a)", flexShrink: 0 };
    const panelStyle = {
      position: "fixed",
      zIndex: 1100,
      minWidth: "260px",
      maxWidth: "420px",
      maxHeight: "340px",
      overflow: "auto",
      padding: "4px",
      borderRadius: "10px",
      border: "1px solid var(--dsw-alias-border-l1, #333)",
      background: "var(--dsw-alias-bg-module-platform, #1b1b1b)",
      boxShadow: "0 12px 32px rgba(0,0,0,.35)",
      color: "var(--dsw-alias-label-primary, #eee)",
      display: "flex",
      flexDirection: "column",
      gap: "2px",
    };
    const rowStyle = {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      width: "100%",
      minHeight: "32px",
      padding: "4px 8px",
      borderRadius: "7px",
      border: "none",
      background: "transparent",
      color: "inherit",
      fontSize: "13px",
      textAlign: "left",
      cursor: "pointer",
    };
    const metaStyle = { color: "var(--dsw-alias-label-caption, #8a8a8a)", fontSize: "12px" };
    const errorStyle = { padding: "6px 8px", fontSize: "12px", color: "var(--dsw-alias-state-error-primary, #e5484d)" };
    const headStyle = { padding: "4px 8px", fontSize: "12px", color: "var(--dsw-alias-label-caption, #8a8a8a)" };

    function routeLabel(selection) {
      if (!selection) return "";
      return selection.provider === undefined ? selection.model : `${selection.provider}/${selection.model}`;
    }

    /** 投影里的 `{lastUsed, next}`；取不到就 undefined。 */
    function selectionFace(ctx, sessionId) {
      try {
        const binding = ctx.sessions.binding(sessionId);
        return binding?.session?.projections?.faceOf("modelSelection");
      } catch {
        return undefined;
      }
    }

    function addressOf(ctx, sessionId) {
      try {
        return ctx.sessions.subagentAddress(sessionId);
      } catch {
        return undefined;
      }
    }

    async function call(path, init) {
      const res = await fetch(path, init);
      let data = {};
      try {
        data = await res.json();
      } catch {
        /* 保底空对象 */
      }
      if (!res.ok || !data || data.ok !== true) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return data;
    }

    /** 无钩子的外壳：只做「是不是可续存子代理」的判定，避免 hooks 条件调用。 */
    function ModelChip(props) {
      const address = addressOf(props.ctx, props.sessionId);
      if (!address || address.mode !== "continuable") return null;
      return jsx(ChipBody, props);
    }

    function ChipBody({ ctx, sessionId, t }) {
      const [open, setOpen] = React.useState(false);
      const [catalog, setCatalog] = React.useState(null);
      const [error, setError] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [pane, setPane] = React.useState("models");
      const [pendingModel, setPendingModel] = React.useState(null);
      const [applied, setApplied] = React.useState(null);
      const [live, setLive] = React.useState(null);
      const [anchor, setAnchor] = React.useState(null);
      const btnRef = React.useRef(null);
      const face = selectionFace(ctx, sessionId);
      const projected = face
        ? React.useSyncExternalStore((fn) => face.subscribe(fn), () => face.getSnapshot())
        : undefined;

      React.useEffect(() => {
        let alive = true;
        void (async () => {
          try {
            const data = await call(`${STATUS_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`);
            if (alive) setLive(data.live === true);
          } catch {
            /* 状态读不到不影响选择 */
          }
        })();
        return () => {
          alive = false;
        };
      }, [sessionId]);

      React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (btnRef.current && event.target instanceof Node && btnRef.current.contains(event.target)) return;
          const panel = document.getElementById(`${ROW_ID}-panel`);
          if (panel && event.target instanceof Node && panel.contains(event.target)) return;
          setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        return () => document.removeEventListener("mousedown", onDown);
      }, [open]);

      React.useEffect(() => {
        if (!open || catalog !== null) return undefined;
        let alive = true;
        void (async () => {
          try {
            const remote = ctx.remote?.session;
            if (!remote || typeof remote.modelCatalog !== "function") {
              throw new Error("remote.session.modelCatalog 不可用（客户端 inject 缺 remote.session？）");
            }
            const response = await remote.modelCatalog();
            if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
            if (alive) setCatalog(response.value?.groups ?? []);
          } catch (e) {
            if (alive) setError(`${t("loadError")}: ${e?.message ? String(e.message) : String(e)}`);
          }
        })();
        return () => {
          alive = false;
        };
      }, [open, catalog]);

      const current = applied ?? projected?.next ?? projected?.lastUsed ?? null;
      const currentName = (() => {
        if (!current) return "—";
        for (const group of catalog ?? []) {
          if (group.id !== current.provider) continue;
          const model = (group.models ?? []).find((m) => m.id === current.model);
          if (model) return model.name ?? model.id;
        }
        return current.model;
      })();

      const commit = (selection) => {
        setBusy(true);
        setError("");
        void (async () => {
          try {
            const data = await call(ENDPOINT, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ sessionId, ...selection }),
            });
            setApplied(data.selection ?? selection);
            setLive(data.applied === "live");
            setOpen(false);
            setPane("models");
            setPendingModel(null);
          } catch (e) {
            setError(`${t("error")}: ${e?.message ? String(e.message) : String(e)}`);
          } finally {
            setBusy(false);
          }
        })();
      };

      const models = [];
      for (const group of catalog ?? []) {
        for (const model of group.models ?? []) models.push({ group, model });
      }

      const toggle = () => {
        if (open) {
          setOpen(false);
          return;
        }
        const rect = btnRef.current?.getBoundingClientRect?.();
        if (rect) {
          setAnchor({
            right: Math.max(8, Math.round(window.innerWidth - rect.right)),
            bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 6)),
          });
        }
        setPane("models");
        setPendingModel(null);
        setError("");
        setOpen(true);
      };

      const trigger = jsxs("button", {
        ref: btnRef,
        type: "button",
        style: chipStyle,
        title: live === false ? `${routeLabel(current)} · ${t("pending")}` : `${routeLabel(current)} · ${t("live")}`,
        "aria-label": t("aria"),
        "aria-haspopup": "menu",
        "aria-expanded": open,
        onClick: toggle,
        children: [
          jsx("span", { style: labelStyle, children: currentName }),
          jsx("span", { style: tagStyle, children: live === false ? "⏳" : "▾" }),
        ],
      });

      if (!open) return trigger;

      const rows = [];
      if (error) rows.push(jsx("div", { style: errorStyle, children: error }, "error"));
      if (pane === "effort" && pendingModel) {
        rows.push(jsx("div", { style: headStyle, children: t("effort") }, "effort-head"));
        for (const level of pendingModel.model.reasoning?.efforts ?? []) {
          rows.push(jsx("button", {
            type: "button",
            role: "menuitemradio",
            style: rowStyle,
            disabled: busy,
            onClick: () => commit({
              provider: pendingModel.group.id,
              model: pendingModel.model.id,
              reasoningEffort: level.id,
            }),
            children: [
              jsx("span", { children: level.name ?? level.id }),
              current?.provider === pendingModel.group.id
                && current?.model === pendingModel.model.id
                && current?.reasoningEffort === level.id
                ? jsx("span", { style: metaStyle, children: "✓" })
                : null,
            ],
          }, level.id));
        }
        rows.push(jsx("button", {
          type: "button",
          style: { ...rowStyle, ...metaStyle },
          onClick: () => { setPane("models"); setPendingModel(null); },
          children: jsx("span", { children: t("back") }),
        }, "back"));
      } else {
        if (catalog === null) rows.push(jsx("div", { style: headStyle, children: t("loading") }, "loading"));
        if (catalog !== null && models.length === 0) rows.push(jsx("div", { style: headStyle, children: t("empty") }, "empty"));
        for (const entry of models) {
          const selected = current?.provider === entry.group.id && current?.model === entry.model.id;
          rows.push(jsx("button", {
            type: "button",
            role: "menuitemradio",
            "aria-checked": selected,
            style: rowStyle,
            disabled: busy,
            title: `${entry.group.id}/${entry.model.id}`,
            onClick: () => {
              const efforts = entry.model.reasoning?.efforts ?? [];
              if (efforts.length > 0) {
                setPendingModel(entry);
                setPane("effort");
                return;
              }
              commit({ provider: entry.group.id, model: entry.model.id });
            },
            children: [
              jsx("span", { style: labelStyle, children: entry.model.name ?? entry.model.id }),
              jsx("span", { style: metaStyle, children: selected ? `✓ ${t("current")}` : entry.group.name ?? entry.group.id }),
            ],
          }, `${entry.group.id}/${entry.model.id}`));
        }
      }

      const panel = jsx("div", {
        id: `${ROW_ID}-panel`,
        role: "menu",
        style: {
          ...panelStyle,
          right: `${anchor?.right ?? 12}px`,
          bottom: `${anchor?.bottom ?? 80}px`,
        },
        children: rows,
      });

      const portal = typeof document !== "undefined" ? createPortal(panel, document.body) : null;
      return jsxs(React.Fragment, { children: [trigger, portal] });
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "subagent-rescue: dictionaries");
      const t = ctx.locale.bind(NS);
      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        id: ROW_ID,
        order: 30,
        locale: NS,
        inject: (sessionId) => ({ ctx, sessionId, t }),
      }, ModelChip));
    }

    return { apply, inject: ["slots", "sessions", "remote", "remote.session", "locale"] };
  },
});
