import { prisma } from "./db";

export interface GraphNode {
  id: string;
  title: string;
  tags: string[];
  flavor: "NOTEBOOK" | "DISTILLED";
  size: number;
  /** Similarity-derived cluster id (label propagation). Stable per build.
   *  Drives the nebula halo + per-island label on the client. */
  community: number;
}

export interface GraphLink {
  source: string;
  target: string;
  weight: number;
  kind: "semantic" | "explicit";
}

const TAG_WEIGHT = 0.3;
const SEM_WEIGHT = 0.7;
/** Tags present in more than this fraction of entries are excluded from
 *  Jaccard similarity. Stops "we're all Clerkr / all Next.js" from creating
 *  spurious edges between unrelated entries that happen to share a global
 *  tag. Self-tunes as the wiki grows: a once-rare tag can become "common"
 *  and drop out of the similarity calculation automatically. */
const COMMON_TAG_THRESHOLD = 0.5;

/** Keep at most this many strongest neighbours per node. An edge survives if
 *  it is in EITHER endpoint's top-K ("mutual-ish" kNN). This is what turns the
 *  dense similarity matrix into a readable graph: instead of every Clerkr /
 *  Next.js note linking to every other one (one central hairball), each note
 *  keeps only its few strongest affinities, so genuine communities pull apart
 *  under the force layout. */
const TOP_K = 3;

/** Floor for an edge to be a top-K candidate at all. Below this the affinity
 *  is noise — we'd rather a node be sparsely connected (or briefly isolated)
 *  than tethered by a 0.2 cosine it shares with half the wiki. */
const CANDIDATE_FLOOR = 0.3;

/**
 * Compute graph nodes + edges. For < ~1k entries this is fine to do on
 * the fly: the heavy lift (pairwise similarity) happens in Postgres via a
 * single self-join; sparsification + community detection are linear-ish JS
 * passes over the result.
 */
export async function buildGraph(): Promise<{
  nodes: GraphNode[];
  links: GraphLink[];
}> {
  const entries = await prisma.$queryRawUnsafe<
    {
      id: string;
      title: string;
      tags: string[];
      flavor: "NOTEBOOK" | "DISTILLED";
    }[]
  >(`SELECT id, title, tags, flavor FROM "Entry"`);

  // Pairwise affinities: tag Jaccard + cosine similarity, restricted to the
  // upper triangle (a.id < b.id) so we never emit duplicates.
  // `common_tags` filters out tags present in > COMMON_TAG_THRESHOLD of
  // entries — those are background, not signal. `filtered.tags` is each
  // entry's tag list minus the common ones, used for Jaccard.
  const pairs = await prisma.$queryRawUnsafe<
    {
      a: string;
      b: string;
      tag_score: number;
      sem_score: number;
    }[]
  >(
    `
    WITH total AS (SELECT COUNT(*)::float AS n FROM "Entry"),
    common_tags AS (
      SELECT t AS tag
      FROM (SELECT unnest(tags) AS t FROM "Entry") tt
      GROUP BY t
      HAVING COUNT(*)::float / (SELECT n FROM total) > $1
    ),
    filtered AS (
      SELECT
        e.id,
        e.embedding,
        ARRAY(
          SELECT t FROM unnest(e.tags) t
          WHERE t NOT IN (SELECT tag FROM common_tags)
        ) AS tags
      FROM "Entry" e
    )
    SELECT
      a.id AS a,
      b.id AS b,
      CASE
        WHEN cardinality(a.tags) + cardinality(b.tags) = 0 THEN 0
        ELSE cardinality(ARRAY(SELECT unnest(a.tags) INTERSECT SELECT unnest(b.tags)))::float
           / NULLIF(cardinality(ARRAY(SELECT unnest(a.tags) UNION SELECT unnest(b.tags)))::float, 0)
      END AS tag_score,
      CASE
        WHEN a.embedding IS NULL OR b.embedding IS NULL THEN 0
        ELSE 1 - (a.embedding <=> b.embedding)
      END AS sem_score
    FROM filtered a
    JOIN filtered b ON a.id < b.id
  `,
    COMMON_TAG_THRESHOLD
  );

  const explicit = await prisma.link.findMany({
    select: { fromId: true, toId: true },
  });

  const undirectedKey = (x: string, y: string) =>
    x < y ? `${x}|${y}` : `${y}|${x}`;
  const explicitKeys = new Set(
    explicit.map((l) => undirectedKey(l.fromId, l.toId))
  );

  // --- 1. Weighted adjacency over candidate edges ----------------------------
  // Candidates = explicit links (always) + similarity pairs above the floor.
  type Cand = { other: string; weight: number; explicit: boolean };
  const adj = new Map<string, Cand[]>();
  for (const e of entries) adj.set(e.id, []);
  const push = (a: string, b: string, weight: number, explicit: boolean) => {
    adj.get(a)?.push({ other: b, weight, explicit });
    adj.get(b)?.push({ other: a, weight, explicit });
  };

  for (const p of pairs) {
    const key = `${p.a}|${p.b}`; // pairs already come a<b
    if (explicitKeys.has(key)) {
      push(p.a, p.b, 1, true);
      continue;
    }
    const weight = Math.max(
      0,
      TAG_WEIGHT * p.tag_score + SEM_WEIGHT * p.sem_score
    );
    if (weight >= CANDIDATE_FLOOR) push(p.a, p.b, weight, false);
  }
  // Explicit links whose pair never showed up in `pairs` (shouldn't happen —
  // the self-join is exhaustive — but be safe).
  for (const l of explicit) {
    const present = adj
      .get(l.fromId)
      ?.some((c) => c.other === l.toId && c.explicit);
    if (!present) push(l.fromId, l.toId, 1, true);
  }

  // --- 2. Sparsify: keep each node's top-K strongest neighbours --------------
  // An edge survives if it is in either endpoint's top-K, or it's explicit.
  const kept = new Map<string, { weight: number; explicit: boolean }>();
  for (const [id, cands] of adj) {
    cands.sort((x, y) => y.weight - x.weight);
    const topK = cands.slice(0, TOP_K);
    for (const c of cands) {
      if (!c.explicit && !topK.includes(c)) continue;
      const key = undirectedKey(id, c.other);
      const prev = kept.get(key);
      if (!prev || c.weight > prev.weight) {
        kept.set(key, { weight: c.weight, explicit: c.explicit });
      }
    }
  }

  const links: GraphLink[] = [];
  const degree = new Map<string, number>();
  const bump = (id: string) => degree.set(id, (degree.get(id) ?? 0) + 1);
  // Sparsified adjacency for community detection.
  const keptAdj = new Map<string, { other: string; weight: number }[]>();
  for (const e of entries) keptAdj.set(e.id, []);
  for (const [key, { weight, explicit }] of kept) {
    const [a, b] = key.split("|");
    links.push({
      source: a,
      target: b,
      weight,
      kind: explicit ? "explicit" : "semantic",
    });
    bump(a);
    bump(b);
    keptAdj.get(a)?.push({ other: b, weight });
    keptAdj.get(b)?.push({ other: a, weight });
  }

  // --- 3. Community detection: weighted async label propagation --------------
  // Each node starts in its own community, then repeatedly adopts the
  // weighted-most-common label among its neighbours. Deterministic: nodes are
  // visited in DB order and ties break on the smaller community id, so the
  // same wiki always yields the same islands.
  const order = entries.map((e) => e.id);
  const label = new Map<string, string>(order.map((id) => [id, id]));
  for (let iter = 0; iter < 30; iter++) {
    let changed = false;
    for (const id of order) {
      const neighbours = keptAdj.get(id);
      if (!neighbours || neighbours.length === 0) continue;
      const tally = new Map<string, number>();
      for (const { other, weight } of neighbours) {
        const l = label.get(other)!;
        tally.set(l, (tally.get(l) ?? 0) + weight);
      }
      let best = label.get(id)!;
      let bestScore = -Infinity;
      for (const [l, score] of tally) {
        if (score > bestScore || (score === bestScore && l < best)) {
          best = l;
          bestScore = score;
        }
      }
      if (best !== label.get(id)) {
        label.set(id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Compact raw labels → 0..C-1 in order of first appearance (stable small ids).
  const communityId = new Map<string, number>();
  let nextId = 0;
  const communityOf = new Map<string, number>();
  for (const id of order) {
    const raw = label.get(id)!;
    if (!communityId.has(raw)) communityId.set(raw, nextId++);
    communityOf.set(id, communityId.get(raw)!);
  }

  const nodes: GraphNode[] = entries.map((e) => ({
    id: e.id,
    title: e.title,
    tags: e.tags,
    flavor: e.flavor,
    size: 1 + (degree.get(e.id) ?? 0),
    community: communityOf.get(e.id) ?? 0,
  }));

  return { nodes, links };
}
