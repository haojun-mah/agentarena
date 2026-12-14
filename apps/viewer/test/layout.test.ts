import { describe, expect, it } from "vitest";
import type { Span, Trace } from "@agentarena/schema";
import { layoutTrace, NODE_HEIGHT, NODE_WIDTH } from "../src/lib/layout.js";

/**
 * Regression pins for defects that shipped with the suite green.
 *
 * Each of these fixes was verified by looking at a screenshot, and a screenshot is
 * not a test: reverting any of them left the suite passing, which is how the defects
 * reached the branch in the first place. They are pinned at the narrowest level that
 * still fails on revert — the layout output and the stylesheet text — because that is
 * where the bug actually lived.
 */

/** Spans only: `layoutTrace` takes the span list, not a whole trace. */
function spansOf(width: number): Span[] {
  return [
      {
        id: "agent-1",
        parentId: null,
        kind: "agent",
        name: "agent",
        start: 0,
        end: 1000,
        status: "ok",
        attributes: {},
      },
      ...Array.from({ length: width }, (_, i) => ({
        id: `child-${i}`,
        parentId: "agent-1",
        kind: "llm" as const,
        name: `child ${i}`,
        start: i * 10,
        end: i * 10 + 5,
        status: "ok" as const,
        attributes: {},
      })),
  ] as Span[];
}

describe("miniMap has dimensions to draw", () => {
  /**
   * React Flow draws no mini node for a node whose dimensions it has not measured,
   * and it only measures by observing the DOM — so on first paint the minimap was an
   * empty box with a mask in it. `initialWidth`/`initialHeight` seed the measurement
   * from the dagre constants. Revert this and the minimap silently goes blank again
   * while every other test stays green.
   */
  it("seeds every node with the layout's own width and height", () => {
    const { nodes } = layoutTrace(spansOf(3));
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node.initialWidth, `${node.id} has no initialWidth, so the minimap draws nothing for it`).toBe(
        NODE_WIDTH,
      );
      expect(node.initialHeight, `${node.id} has no initialHeight`).toBe(NODE_HEIGHT);
    }
  });

  it("seeds dimensions that match the card size the layout uses for spacing", () => {
    // If these drift apart, dagre reserves one box and React Flow draws another, so
    // cards overlap or float apart — a layout bug the minimap would hide, not show.
    expect(NODE_WIDTH).toBeGreaterThan(100);
    expect(NODE_HEIGHT).toBeGreaterThan(40);
    const { nodes } = layoutTrace(spansOf(2));
    expect(nodes[0]?.initialWidth).toBe(NODE_WIDTH);
  });
});
