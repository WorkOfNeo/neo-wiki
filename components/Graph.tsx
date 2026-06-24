"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { forceCollide } from "d3-force-3d";
import { primaryColor } from "@/lib/tag-colors";
import { HoverCard } from "./HoverCard";

export interface GraphNodeView {
  id: string;
  title: string;
  tags: string[];
  flavor: "NOTEBOOK" | "DISTILLED";
  size: number;
  community: number;
  preview?: string;
  // injected by the force simulation at runtime
  x?: number;
  y?: number;
}

interface GraphLinkView {
  source: string | { id: string };
  target: string | { id: string };
  weight: number;
  kind: "semantic" | "explicit";
}

interface GraphData {
  nodes: GraphNodeView[];
  links: GraphLinkView[];
}

function endpointId(end: string | { id: string }): string {
  return typeof end === "string" ? end : end.id;
}

/** True when both endpoints sit in the same community. Endpoints are plain ids
 *  before the sim resolves them and node objects after — only the resolved
 *  form carries `.community`, so unresolved links read as cross-community
 *  (faint) until the first tick, which is fine. */
function sameCommunity(l: GraphLinkView): boolean {
  const s = l.source;
  const t = l.target;
  if (typeof s !== "object" || typeof t !== "object") return false;
  const sc = (s as { community?: number }).community;
  const tc = (t as { community?: number }).community;
  return sc !== undefined && sc === tc;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Distinct, well-spaced hue per community (golden-angle walk). The nebula
 *  halos use this; node dots keep their namespace colors. So each island reads
 *  as its own soft color wash, while the stars inside stay meaningful. */
const communityHue = (id: number) => (id * 137.508) % 360;

/** Radius of a rendered node, matching nodeCanvasObject. */
const nodeRadius = (size: number) => 3 + Math.sqrt(size) * 1.5;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Spread community anchors across a disc using a sunflower / phyllotaxis
 * pattern (golden-angle walk, radius ∝ √i). This fills the canvas evenly —
 * islands near the center and around the rim — rather than a single ring with
 * a hole in the middle. Returns sim-space coordinates centered on origin.
 */
function communityAnchors(communities: number[], step: number) {
  const anchors = new Map<number, { x: number; y: number }>();
  communities.forEach((c, i) => {
    const r = step * Math.sqrt(i);
    anchors.set(c, { x: r * Math.cos(i * GOLDEN_ANGLE), y: r * Math.sin(i * GOLDEN_ANGLE) });
  });
  return anchors;
}

/**
 * Custom d3 force: pull every node toward its community's anchor point. This
 * is what separates the one central blob into distinct islands. Membership is
 * similarity-derived (label propagation, server side); only the *placement* of
 * each island is arranged here so the map stays legible.
 */
function forceAnchor(
  strength: number,
  anchors: Map<number, { x: number; y: number }>
) {
  let nodes: (GraphNodeView & { x: number; y: number; vx: number; vy: number })[] =
    [];
  function force(alpha: number) {
    const k = strength * alpha;
    for (const n of nodes) {
      const a = anchors.get(n.community);
      if (!a) continue;
      n.vx += (a.x - n.x) * k;
      n.vy += (a.y - n.y) * k;
    }
  }
  force.initialize = (n: typeof nodes) => {
    nodes = n;
  };
  return force;
}

export function Graph({ selectedTags }: { selectedTags: string[] }) {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement>(null);
  // react-force-graph imperative handle (zoomToFit, d3Force, …).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fgRef = useRef<any>(null);
  const [data, setData] = useState<GraphData | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hoverNode, setHoverNode] = useState<GraphNodeView | null>(null);
  const [pointer, setPointer] = useState({ x: 0, y: 0 });
  // Loaded client-side only; rendering <FG> directly (vs next/dynamic) keeps
  // the ref forwarding intact so we can drive the simulation.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [FG, setFG] = useState<any>(null);
  // tracks the current node-set so we only re-seed positions when it changes
  // (a filter), not on every resize.
  const seedSigRef = useRef("");
  // gate so we frame each (re)layout exactly once, when it settles.
  const fittedRef = useRef(false);

  useEffect(() => {
    // react-force-graph-2d touches `window` on import — load it client-side.
    import("react-force-graph-2d").then((m) => setFG(() => m.default));
  }, []);

  useEffect(() => {
    fetch("/api/graph")
      .then((r) => r.json())
      .then((d: GraphData) => setData(d));
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;
    const el = containerRef.current;
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Filter by selected tags (entry must contain ALL selected tags).
  const filtered = useMemo<GraphData | null>(() => {
    if (!data) return null;
    if (selectedTags.length === 0) return data;
    const visible = new Set(
      data.nodes
        .filter((n) => selectedTags.every((t) => n.tags.includes(t)))
        .map((n) => n.id)
    );
    return {
      nodes: data.nodes.filter((n) => visible.has(n.id)),
      links: data.links.filter(
        (l) =>
          visible.has(endpointId(l.source)) &&
          visible.has(endpointId(l.target))
      ),
    };
  }, [data, selectedTags]);

  // Per-community label = its most *distinctive* tag (concentrated here vs.
  // globally) + its halo hue. Singletons get no label.
  const communityMeta = useMemo(() => {
    const meta = new Map<number, { tag: string; hue: number }>();
    if (!filtered) return meta;
    const globalTagCount = new Map<string, number>();
    for (const n of filtered.nodes)
      for (const t of n.tags)
        globalTagCount.set(t, (globalTagCount.get(t) ?? 0) + 1);

    const byComm = new Map<number, GraphNodeView[]>();
    for (const n of filtered.nodes) {
      const arr = byComm.get(n.community) ?? [];
      arr.push(n);
      byComm.set(n.community, arr);
    }
    for (const [c, members] of byComm) {
      if (members.length < 4) continue; // skip tiny islands to cut label clutter
      const local = new Map<string, number>();
      for (const n of members)
        for (const t of n.tags) local.set(t, (local.get(t) ?? 0) + 1);
      let bestTag = "";
      let bestScore = -1;
      for (const [tag, lc] of local) {
        const gc = globalTagCount.get(tag) ?? 1;
        // distinctiveness, with a sqrt(lc) nudge so a tag shared by the whole
        // island beats a one-off that happens to be globally unique.
        const score = (lc / gc) * Math.sqrt(lc);
        if (score > bestScore) {
          bestScore = score;
          bestTag = tag;
        }
      }
      if (bestTag) meta.set(c, { tag: bestTag, hue: communityHue(c) });
    }
    return meta;
  }, [filtered]);

  // Tune the simulation once the graph is mounted / data changes. We mutate
  // the existing charge/link/center forces and add collide + cluster.
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !filtered || size.w === 0) return;

    // Anchor each community on the phyllotaxis disc. Spacing scales with the
    // biggest island so dense clusters don't overlap their neighbours.
    const present = Array.from(
      new Set(filtered.nodes.map((n) => n.community))
    ).sort((a, b) => a - b);
    const counts = new Map<number, number>();
    for (const n of filtered.nodes)
      counts.set(n.community, (counts.get(n.community) ?? 0) + 1);
    const maxIsland = Math.max(1, ...counts.values());
    const step = Math.max(130, 38 * Math.sqrt(maxIsland));
    const anchors = communityAnchors(present, step);
    const spread = Math.max(22, nodeRadius(maxIsland) * 2.4);

    // Seed node positions at their island anchors (only when the node-set
    // changes — i.e. a filter — not on resize). Starting in roughly the final
    // shape makes the settle fast and the framing deterministic; without it
    // nodes crawl out from the origin and the layout looks half-formed.
    const sig = selectedTags.join("|") + "#" + filtered.nodes.length;
    if (seedSigRef.current !== sig) {
      seedSigRef.current = sig;
      filtered.nodes.forEach((n, i) => {
        const node = n as GraphNodeView & {
          x?: number;
          y?: number;
          vx?: number;
          vy?: number;
          fx?: number | null;
          fy?: number | null;
        };
        if (node.fx != null || node.fy != null) return; // keep pinned nodes
        const a = anchors.get(node.community);
        if (!a) return;
        const ang = i * GOLDEN_ANGLE;
        const rad = spread * Math.sqrt((i % 8) / 8);
        node.x = a.x + Math.cos(ang) * rad;
        node.y = a.y + Math.sin(ang) * rad;
        node.vx = 0;
        node.vy = 0;
      });
    }

    const charge = fg.d3Force("charge");
    // capped range: nodes repel within an island but not across the whole
    // canvas, so anchors — not mutual repulsion — set the island spacing.
    charge?.strength(-70);
    if (charge?.distanceMax) charge.distanceMax(step * 0.6);

    const link = fg.d3Force("link");
    // strong affinities sit close, weak ones drift out. Kept gentle so the
    // anchors win — a few cross-island links can't drag islands together.
    link?.distance((l: GraphLinkView) => 20 + 64 * (1 - clamp01(l.weight)));
    link?.strength(0.18);

    const center = fg.d3Force("center");
    if (center?.strength) center.strength(0); // anchors define position now

    // force-graph runs its simulation in 2D and initializes any force we add
    // with that dimensionality, so collide resolves to 2D automatically.
    fg.d3Force(
      "collide",
      forceCollide()
        .radius((n: GraphNodeView) => nodeRadius(n.size) + 4)
        .strength(0.85)
    );
    // holds each island together at its anchor against charge repulsion
    fg.d3Force("cluster", forceAnchor(0.32, anchors));

    fittedRef.current = false; // re-frame once this (re)layout settles
    fg.d3ReheatSimulation();
  }, [filtered, size.w, selectedTags]);

  const loading = !filtered || !FG;

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full"
      onMouseMove={(e) => setPointer({ x: e.clientX, y: e.clientY })}
    >
      {FG && filtered && size.w > 0 && (
        <FG
          ref={fgRef}
          graphData={filtered}
          width={size.w}
          height={size.h}
          backgroundColor="#fafaf9"
          nodeRelSize={5}
          nodeLabel={() => ""}
          linkColor={(l: GraphLinkView) =>
            sameCommunity(l)
              ? "rgba(120,116,108,0.32)"
              : "rgba(120,116,108,0.05)"
          }
          linkWidth={(l: GraphLinkView) =>
            sameCommunity(l) ? 0.5 + clamp01(l.weight) * 1.7 : 0.4
          }
          d3AlphaDecay={0.02}
          d3VelocityDecay={0.5}
          cooldownTime={6000}
          // Frame the constellation once the layout settles — once per layout
          // (gated) so it doesn't yank the view after a node drag. Seeding keeps
          // the settled extent stable, so the fit is consistent across loads.
          onEngineStop={() => {
            if (fittedRef.current) return;
            fittedRef.current = true;
            fgRef.current?.zoomToFit(600, 70);
          }}
          onNodeHover={(n: GraphNodeView | null) => setHoverNode(n ?? null)}
          onNodeClick={(node: GraphNodeView) =>
            router.push(`/entry/${node.id}`)
          }
          // Nebula halos — drawn behind everything, one soft radial wash per
          // community, colored by the island's hue.
          onRenderFramePre={(ctx: CanvasRenderingContext2D) => {
            if (!filtered) return;
            const byComm = new Map<number, GraphNodeView[]>();
            for (const n of filtered.nodes) {
              const arr = byComm.get(n.community) ?? [];
              arr.push(n);
              byComm.set(n.community, arr);
            }
            for (const [c, members] of byComm) {
              if (members.length < 2) continue;
              const pts = members.filter(
                (n) => Number.isFinite(n.x) && Number.isFinite(n.y)
              );
              if (pts.length < 2) continue;
              let cx = 0;
              let cy = 0;
              for (const n of pts) {
                cx += n.x as number;
                cy += n.y as number;
              }
              cx /= pts.length;
              cy /= pts.length;
              let radius = 0;
              for (const n of pts) {
                const d = Math.hypot((n.x as number) - cx, (n.y as number) - cy);
                radius = Math.max(radius, d + nodeRadius(n.size));
              }
              radius = Math.max(radius + 26, 44);
              const hue = communityHue(c);
              const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
              g.addColorStop(0, `hsla(${hue}, 72%, 64%, 0.34)`);
              g.addColorStop(0.6, `hsla(${hue}, 72%, 64%, 0.15)`);
              g.addColorStop(1, `hsla(${hue}, 72%, 64%, 0)`);
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.arc(cx, cy, radius, 0, 2 * Math.PI);
              ctx.fill();
            }
          }}
          // Island labels — drawn on top, above each cluster.
          onRenderFramePost={(
            ctx: CanvasRenderingContext2D,
            globalScale: number
          ) => {
            if (!filtered || communityMeta.size === 0) return;
            const byComm = new Map<number, GraphNodeView[]>();
            for (const n of filtered.nodes) {
              const arr = byComm.get(n.community) ?? [];
              arr.push(n);
              byComm.set(n.community, arr);
            }
            for (const [c, meta] of communityMeta) {
              const members = (byComm.get(c) ?? []).filter(
                (n) => Number.isFinite(n.x) && Number.isFinite(n.y)
              );
              if (members.length < 2) continue;
              let cx = 0;
              let minY = Infinity;
              let topR = 0;
              for (const n of members) {
                cx += n.x as number;
                if ((n.y as number) < minY) {
                  minY = n.y as number;
                  topR = nodeRadius(n.size);
                }
              }
              cx /= members.length;
              const fontSize = Math.max(11, 13 / globalScale);
              ctx.font = `600 ${fontSize}px ui-sans-serif, system-ui, sans-serif`;
              const padX = 6 / globalScale;
              const padY = 3 / globalScale;
              const w = ctx.measureText(meta.tag).width + padX * 2;
              const h = fontSize + padY * 2;
              const cy = minY - topR - h / 2 - 8 / globalScale;
              const radius = h / 2;
              ctx.fillStyle = "rgba(255,255,255,0.9)";
              ctx.strokeStyle = `hsla(${meta.hue}, 52%, 52%, 0.55)`;
              ctx.lineWidth = 1 / globalScale;
              ctx.beginPath();
              ctx.moveTo(cx - w / 2 + radius, cy - h / 2);
              ctx.lineTo(cx + w / 2 - radius, cy - h / 2);
              ctx.arc(cx + w / 2 - radius, cy, radius, -Math.PI / 2, Math.PI / 2);
              ctx.lineTo(cx - w / 2 + radius, cy + h / 2);
              ctx.arc(cx - w / 2 + radius, cy, radius, Math.PI / 2, -Math.PI / 2);
              ctx.closePath();
              ctx.fill();
              ctx.stroke();
              ctx.fillStyle = `hsl(${meta.hue}, 45%, 34%)`;
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillText(meta.tag, cx, cy);
            }
          }}
          nodeCanvasObject={(
            rawNode: GraphNodeView & { x: number; y: number },
            ctx: CanvasRenderingContext2D,
            globalScale: number
          ) => {
            const node = rawNode;
            const r = nodeRadius(node.size);
            const color = primaryColor(node.tags);
            // soft star-glow
            ctx.save();
            ctx.shadowColor = color;
            ctx.shadowBlur = 7;
            ctx.beginPath();
            ctx.arc(node.x, node.y, r, 0, 2 * Math.PI);
            ctx.fillStyle = color;
            ctx.fill();
            ctx.restore();
            if (node.flavor === "DISTILLED") {
              ctx.lineWidth = 1.5 / globalScale;
              ctx.strokeStyle = "#1f1f1f";
              ctx.stroke();
            }
            if (globalScale > 1.6) {
              ctx.font = `${11 / globalScale}px ui-sans-serif, system-ui, sans-serif`;
              ctx.fillStyle = "#1f1f1f";
              ctx.textAlign = "center";
              ctx.textBaseline = "top";
              ctx.fillText(node.title, node.x, node.y + r + 2 / globalScale);
            }
          }}
          nodePointerAreaPaint={(
            rawNode: GraphNodeView & { x: number; y: number },
            color: string,
            ctx: CanvasRenderingContext2D
          ) => {
            const r = nodeRadius(rawNode.size);
            ctx.beginPath();
            ctx.arc(rawNode.x, rawNode.y, r + 4, 0, 2 * Math.PI);
            ctx.fillStyle = color;
            ctx.fill();
          }}
          onBackgroundClick={() => setHoverNode(null)}
          onNodeDragEnd={(
            n: GraphNodeView & { x: number; y: number; fx: number; fy: number }
          ) => {
            // Pin nodes where you drop them so layout stays stable.
            n.fx = n.x;
            n.fy = n.y;
          }}
        />
      )}
      {loading && (
        <div className="flex items-center justify-center h-full text-sm text-[var(--muted)]">
          Loading constellation…
        </div>
      )}
      {filtered && filtered.nodes.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-[var(--muted)] pointer-events-none">
          No entries match the selected tags.
        </div>
      )}
      {hoverNode && <HoverCard node={hoverNode} x={pointer.x} y={pointer.y} />}
    </div>
  );
}
