import { useMemo } from "react";
import type { Span, Trace } from "@agentarena/schema";
import {
  formatBytes,
  formatClock,
  formatCost,
  formatDuration,
  formatOffset,
  formatTokens,
  formatValue,
  KIND_COLOR,
  KIND_LABEL,
  spanDuration,
} from "../lib/format.js";
import { selectSpan, useViewerSelector } from "../lib/index.js";

/**
 * Detail panel for the selected span: metadata, usage, and the full content
 * blocks (text, thinking, tool calls, results). This is where you answer "what
 * did the agent actually see and say".
 */
export function DetailPanel({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const span = useMemo(
    () => trace.spans.find((s) => s.id === selectedId) ?? null,
    [trace.spans, selectedId],
  );

  if (!span) {
    return (
      <div className="empty">
        <div className="empty-mark">—</div>
        <div className="empty-title">No span selected</div>
        <div className="empty-hint">Pick a node in the graph, a row in the timeline, or an entry in the tree.</div>
      </div>
    );
  }

  const duration = spanDuration(span);
  const children = trace.spans.filter((s) => s.parentId === span.id);
  const parent = span.parentId ? trace.spans.find((s) => s.id === span.parentId) : null;

  return (
    <aside className="detail">
      <header className="detail-head">
        <div className="detail-title-row">
          <span
            className="detail-kind"
            style={{ color: KIND_COLOR[span.kind] }}
          >
            {KIND_LABEL[span.kind]}
          </span>
          <span className="detail-name" title={span.name}>
            {span.name}
          </span>
          <button className="detail-close" onClick={() => selectSpan(null)} title="Close panel">
            X
          </button>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <StatusBadge span={span} />
          {span.status === "error" ? <span className="badge err">error</span> : null}
          {span.tags?.map((tag) => (
            <span key={tag} className="badge">
              {tag}
            </span>
          ))}
        </div>
      </header>

      <div className="detail-body">
        <section>
          <div className="kv-grid">
            <div className="kv-key">duration</div>
            <div className="kv-val">{formatDuration(duration)}</div>

            <div className="kv-key">start</div>
            <div className="kv-val">
              {formatClock(span.start)}{" "}
              <span style={{ color: "var(--ink-faint)" }}>
                ({formatOffset(span.start, trace.startedAt)})
              </span>
            </div>

            {span.end !== null ? (
              <>
                <div className="kv-key">end</div>
                <div className="kv-val">
                  {formatClock(span.end)}{" "}
                  <span style={{ color: "var(--ink-faint)" }}>
                    ({formatOffset(span.end, trace.startedAt)})
                  </span>
                </div>
              </>
            ) : null}

            {span.model ? (
              <>
                <div className="kv-key">model</div>
                <div className="kv-val mono">{span.model}</div>
              </>
            ) : null}

            {span.provider ? (
              <>
                <div className="kv-key">provider</div>
                <div className="kv-val mono">{span.provider}</div>
              </>
            ) : null}

            {parent ? (
              <>
                <div className="kv-key">parent</div>
                <div className="kv-val">
                  <button
                    className="mono"
                    style={{ color: "var(--accent)", padding: 0 }}
                    onClick={() => selectSpan(parent.id)}
                  >
                    {KIND_LABEL[parent.kind]} · {parent.name}
                  </button>
                </div>
              </>
            ) : null}

            {children.length > 0 ? (
              <>
                <div className="kv-key">children</div>
                <div className="kv-val">{children.length}</div>
              </>
            ) : null}

            <div className="kv-key">span id</div>
            <div className="kv-val mono" style={{ color: "var(--ink-faint)" }}>
              {span.id}
            </div>
          </div>
        </section>

        {span.usage ? (
          <section>
            <div className="detail-section-title">
              <span className="detail-section-index">01</span> Usage
            </div>
            <div className="kv-grid">
              <div className="kv-key">input</div>
              <div className="kv-val">{formatTokens(span.usage.input)}</div>
              <div className="kv-key">output</div>
              <div className="kv-val">{formatTokens(span.usage.output)}</div>
              {span.usage.cacheRead ? (
                <>
                  <div className="kv-key">cache read</div>
                  <div className="kv-val">{formatTokens(span.usage.cacheRead)}</div>
                </>
              ) : null}
              {span.usage.reasoning ? (
                <>
                  <div className="kv-key">reasoning</div>
                  <div className="kv-val">{formatTokens(span.usage.reasoning)}</div>
                </>
              ) : null}
              <div className="kv-key">total</div>
              <div className="kv-val">{formatTokens(span.usage.totalTokens)}</div>
              <div className="kv-key">cost</div>
              <div className="kv-val">{formatCost(span.usage.cost)}</div>
            </div>
          </section>
        ) : null}

        {span.errorMessage ? (
          <section>
            <div className="detail-section-title">
              <span className="detail-section-index">02</span> Error
            </div>
            <div className="block">
              <pre className="block-body" style={{ color: "var(--kind-error)" }}>
                {span.errorMessage}
              </pre>
            </div>
          </section>
        ) : null}

        {span.content && span.content.length > 0 ? (
          <section>
            <div className="detail-section-title">
              <span className="detail-section-index">03</span> Content
            </div>
            {span.content.map((block, index) => (
              <ContentBlock key={index} block={block} />
            ))}
          </section>
        ) : null}

        {span.attributes && Object.keys(span.attributes).length > 0 ? (
          <section>
            <div className="detail-section-title">
              <span className="detail-section-index">04</span> Attributes
            </div>
            <div className="kv-grid">
              {Object.entries(span.attributes).map(([key, value]) => (
                <AttributeRow key={key} name={key} value={value} />
              ))}
            </div>
          </section>
        ) : null}

        {children.length > 0 ? (
          <section>
            <div className="detail-section-title">
              <span className="detail-section-index">05</span> Children ({children.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              {children.map((child) => (
                <button
                  key={child.id}
                  className="list-item child-chip"
                  onClick={() => selectSpan(child.id)}
                >
                  <span style={{ display: "flex", gap: 6, alignItems: "center", minWidth: 0 }}>
                    <span
                      style={{
                        color: KIND_COLOR[child.kind],
                        fontFamily: "var(--mono)",
                        fontSize: 9.5,
                        textTransform: "uppercase",
                        flexShrink: 0,
                      }}
                    >
                      {KIND_LABEL[child.kind]}
                    </span>
                    <span
                      style={{
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        fontSize: 11.5,
                      }}
                    >
                      {child.name}
                    </span>
                    <span className="tree-meta" style={{ marginLeft: "auto" }}>
                      {formatDuration(spanDuration(child))}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </aside>
  );
}

function StatusBadge({ span }: { span: Span }) {
  if (span.end === null) return <span className="badge run">running</span>;
  if (span.status === "error") return <span className="badge err">failed</span>;
  if (span.status === "cancelled") return <span className="badge warn">cancelled</span>;
  return <span className="badge ok">ok</span>;
}

function ContentBlock({ block }: { block: NonNullable<Span["content"]>[number] }) {
  switch (block.type) {
    case "text":
      return (
        <div className="block">
          <div className="block-head">text</div>
          <pre className="block-body">{block.text}</pre>
        </div>
      );
    case "thinking":
      return (
        <div className="block">
          <div className="block-head">thinking</div>
          <pre className="block-body thinking">{block.text}</pre>
        </div>
      );
    case "toolCall":
      return (
        <div className="block">
          <div className="block-head">
            tool call
            <span className="badge" style={{ marginLeft: "auto" }}>
              {block.name}
            </span>
          </div>
          <pre className="block-body">{formatValue(block.arguments)}</pre>
        </div>
      );
    case "toolResult":
      return (
        <div className="block">
          <div className="block-head">
            tool result
            <span className="badge" style={{ marginLeft: "auto" }}>
              {block.toolName}
            </span>
            {block.isError ? <span className="badge err">error</span> : null}
          </div>
          <pre className="block-body">{block.text}</pre>
        </div>
      );
    case "image":
      return (
        <div className="block">
          <div className="block-head">
            image
            <span className="badge" style={{ marginLeft: "auto" }}>
              {block.mimeType}
            </span>
          </div>
          <div className="block-body">
            {formatBytes(block.byteLength)} {block.byteLength === undefined ? "" : "·"} not inlined in this build
          </div>
        </div>
      );
    case "json":
      return (
        <div className="block">
          <div className="block-head">json</div>
          <pre className="block-body">{formatValue(block.value)}</pre>
        </div>
      );
    default:
      return null;
  }
}

function AttributeRow({ name, value }: { name: string; value: unknown }) {
  const isLong = typeof value === "object" && value !== null;
  return (
    <>
      <div className="kv-key">{name}</div>
      <div className="kv-val">
        {isLong ? (
          <pre
            className="mono error-block"
            style={{
              margin: 0,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 200,
              overflowY: "auto",
              padding: "6px 8px",
              fontSize: 11,
            }}
          >
            {formatValue(value)}
          </pre>
        ) : (
          <span className="mono" style={{ fontSize: 11 }}>
            {formatValue(value)}
          </span>
        )}
      </div>
    </>
  );
}
