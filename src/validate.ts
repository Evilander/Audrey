import Database from './sqlite.js';
import type { EmbeddingProvider, EpisodeRow, LLMProvider, SemanticRow } from './types.js';
import { generateId } from './ulid.js';
import { requireAgent, safeJsonParse } from './utils.js';
import { buildContradictionDetectionPrompt } from './prompts.js';
import { isToolFailureRow } from './consolidate.js';

const REINFORCEMENT_THRESHOLD = 0.85;
const CONTRADICTION_THRESHOLD = 0.6;

interface SemanticWithSimilarity extends SemanticRow {
  similarity: number;
}

interface SourceRow {
  source: string;
}

interface AgentRow {
  agent: string;
}

interface ValidateResult {
  action: string;
  semanticId?: string;
  similarity?: number;
  contradictionId?: string;
  resolution?: string | null;
}

export async function validateMemory(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  episode: { id: string; content: string; source: string; agent?: string },
  options: {
    threshold?: number;
    contradictionThreshold?: number;
    llmProvider?: LLMProvider | null;
    embeddingVector?: number[];
    embeddingBuffer?: Buffer;
    requireStoredEpisode?: boolean;
  } = {},
): Promise<ValidateResult> {
  const {
    threshold = REINFORCEMENT_THRESHOLD,
    contradictionThreshold = CONTRADICTION_THRESHOLD,
    llmProvider,
    embeddingVector,
    embeddingBuffer,
  } = options;

  const episodeBuffer =
    embeddingBuffer ??
    embeddingProvider.vectorToBuffer(
      embeddingVector ?? (await embeddingProvider.embed(episode.content)),
    );

  const readEpisode = db.prepare(
    'SELECT agent, "private", superseded_by, source, tags FROM episodes WHERE id = ?',
  );
  const episodeRow = readEpisode.get(episode.id) as
    (AgentRow & Pick<EpisodeRow, 'private' | 'superseded_by' | 'source' | 'tags'>) | undefined;
  const episodeAgent = requireAgent(episode.agent ?? episodeRow?.agent, 'default');
  if (
    (options.requireStoredEpisode && !episodeRow) ||
    (episodeRow && (episodeRow.superseded_by || episodeRow.agent !== episodeAgent))
  ) {
    return { action: 'none' };
  }
  // Fail closed: an episode whose row cannot be read is treated as private,
  // so a missing/late row can never open the cloud contradiction path.
  const episodeIsPrivate = episodeRow ? episodeRow.private === 1 : true;
  // A live nearest vector is also the nearest live vector. Check its source
  // row instead of trusting vec.state, which can lag a state transition.
  let nearestSemantic = db
    .prepare(
      `SELECT s.*, (1.0 - v.distance) AS similarity
       FROM vec_semantics v JOIN semantics s ON s.id = v.id
       WHERE v.embedding MATCH ? AND k = 1 AND v.agent = ?
         AND s.agent = ? AND s.state IN ('active', 'context_dependent')`,
    )
    .get(episodeBuffer, episodeAgent, episodeAgent) as SemanticWithSimilarity | undefined;
  // An empty result may mean the nearest row was stale/retired. The ID filter
  // runs before k=1, so any number of closer retired rows cannot hide a live
  // candidate. There is one fallback query, never a scalar distance scan.
  if (!nearestSemantic)
    nearestSemantic = db
      .prepare(
        `
    SELECT s.*, (1.0 - v.distance) AS similarity
    FROM vec_semantics v
    JOIN semantics s ON s.id = v.id
    WHERE v.embedding MATCH ?
      AND k = 1
      AND v.agent = ?
      AND v.id IN (
        SELECT id FROM semantics
        WHERE agent = ? AND state IN ('active', 'context_dependent')
      )
  `,
      )
      .get(episodeBuffer, episodeAgent, episodeAgent) as SemanticWithSimilarity | undefined;

  let bestMatch: SemanticWithSimilarity | null = null;
  let bestSimilarity = 0;

  if (nearestSemantic) {
    bestMatch = nearestSemantic;
    bestSimilarity = nearestSemantic.similarity;
  }

  if (bestMatch && bestSimilarity >= threshold) {
    // Command output that repeats a stated fact is not evidence for it.
    if (!bestMatch.derived_from && episodeRow && isToolFailureRow(episodeRow)) {
      return { action: 'none' };
    }
    const matchId = bestMatch.id;
    const reinforce = db.transaction(() => {
      // Re-read evidence inside the transaction to avoid lost updates under concurrency.
      const current = db
        .prepare(
          "SELECT evidence_episode_ids FROM semantics WHERE id = ? AND agent = ? AND state IN ('active','context_dependent')",
        )
        .get(matchId, episodeAgent) as { evidence_episode_ids: string | null } | undefined;
      if (!current) return false;
      if (
        options.requireStoredEpisode &&
        !db
          .prepare('SELECT 1 FROM episodes WHERE id = ? AND agent = ? AND superseded_by IS NULL')
          .get(episode.id, episodeAgent)
      )
        return false;
      const existing = safeJsonParse<string[]>(current.evidence_episode_ids, []);
      const wasAdded = !existing.includes(episode.id);
      if (wasAdded) {
        existing.push(episode.id);
      }
      const diversity = computeSourceDiversity(db, existing, episode, episodeAgent);
      const now = new Date().toISOString();
      // supporting_count only increments when this is a new piece of evidence;
      // re-validating the same episode shouldn't keep inflating the count.
      // MAX taints the semantic once private evidence lands in it — same
      // invariant the v16 backfill and consolidation merges enforce.
      db.prepare(
        `
        UPDATE semantics SET
          supporting_count = supporting_count + ?,
          evidence_episode_ids = ?,
          evidence_count = ?,
          source_type_diversity = ?,
          last_reinforced_at = ?,
          "private" = MAX("private", ?)
        WHERE id = ?
      `,
      ).run(
        wasAdded ? 1 : 0,
        JSON.stringify(existing),
        existing.length,
        diversity,
        now,
        episodeIsPrivate ? 1 : 0,
        matchId,
      );
      return true;
    });
    if (!reinforce.immediate()) return { action: 'none' };

    return {
      action: 'reinforced',
      semanticId: matchId,
      similarity: bestSimilarity,
    };
  }

  // Private content must never be embedded into a prompt sent to a cloud
  // LLM — neither the episode being validated nor the matched semantic.
  // Reinforcement above stays available to private memories because it is
  // entirely local; only the contradiction check egresses content.
  if (
    bestMatch &&
    bestSimilarity >= contradictionThreshold &&
    llmProvider &&
    !episodeIsPrivate &&
    bestMatch.private !== 1
  ) {
    const messages = buildContradictionDetectionPrompt(episode.content, bestMatch.content);
    const raw = await llmProvider.json(messages);
    if (!raw || typeof raw !== 'object') {
      throw new Error('Contradiction LLM response must be a JSON object');
    }
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.contradicts !== 'boolean') {
      throw new Error('Contradiction LLM response missing boolean "contradicts" field');
    }
    const verdict: {
      contradicts: boolean;
      resolution?: string;
      conditions?: Record<string, string>;
      explanation?: string;
    } = {
      contradicts: candidate.contradicts,
      resolution: typeof candidate.resolution === 'string' ? candidate.resolution : undefined,
      conditions:
        candidate.conditions &&
        typeof candidate.conditions === 'object' &&
        !Array.isArray(candidate.conditions) &&
        Object.values(candidate.conditions).every(v => typeof v === 'string')
          ? (candidate.conditions as Record<string, string>)
          : undefined,
      explanation: typeof candidate.explanation === 'string' ? candidate.explanation : undefined,
    };

    if (verdict.contradicts) {
      const matchId = bestMatch.id;
      const resolution =
        verdict.resolution === 'context_dependent'
          ? {
              type: 'context_dependent',
              conditions: verdict.conditions,
              explanation: verdict.explanation,
            }
          : verdict.resolution
            ? { type: verdict.resolution, explanation: verdict.explanation }
            : null;

      const match = bestMatch;
      const recordContradiction = db.transaction(() => {
        // The LLM call released control. A purge or an earlier verdict must
        // not be undone by a stale background task.
        const live = db
          .prepare(
            `
          SELECT 1 FROM episodes e, semantics s
          WHERE e.id = ? AND e.agent = ? AND e.content = ?
            AND e.superseded_by IS NULL AND e."private" = 0
            AND s.id = ? AND s.agent = ? AND s.content = ?
            AND s.state = ? AND s.conditions IS ? AND s."private" = 0
        `,
          )
          .get(
            episode.id,
            episodeAgent,
            episode.content,
            match.id,
            episodeAgent,
            match.content,
            match.state,
            match.conditions,
          );
        if (!live) return;
        const id = createContradiction(db, matchId, 'semantic', episode.id, 'episodic', resolution);
        if (verdict.resolution === 'new_wins') {
          db.prepare("UPDATE semantics SET state = 'disputed' WHERE id = ?").run(matchId);
        } else if (verdict.resolution === 'context_dependent' && verdict.conditions) {
          db.prepare(
            "UPDATE semantics SET state = 'context_dependent', conditions = ? WHERE id = ?",
          ).run(JSON.stringify(verdict.conditions), matchId);
        }
        return id;
      });
      const contradictionId = recordContradiction.immediate();
      if (!contradictionId) return { action: 'none' };

      return {
        action: 'contradiction',
        contradictionId,
        semanticId: matchId,
        similarity: bestSimilarity,
        resolution: verdict.resolution || null,
      };
    }
  }

  return { action: 'none' };
}

function computeSourceDiversity(
  db: Database,
  evidenceIds: string[],
  currentEpisode: { source: string },
  agent: string,
): number {
  const sourceTypes = new Set<string>();
  sourceTypes.add(currentEpisode.source);

  if (evidenceIds.length > 0) {
    const placeholders = evidenceIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `
      SELECT DISTINCT source
      FROM episodes
      WHERE id IN (${placeholders})
        AND agent = ?
    `,
      )
      .all(...evidenceIds, agent) as SourceRow[];
    for (const row of rows) {
      sourceTypes.add(row.source);
    }
  }

  return sourceTypes.size;
}

export function createContradiction(
  db: Database,
  claimAId: string,
  claimAType: string,
  claimBId: string,
  claimBType: string,
  resolution: object | null,
): string {
  const id = generateId();
  const now = new Date().toISOString();

  const state = resolution ? 'resolved' : 'open';
  const resolvedAt = resolution ? now : null;
  const resolutionJson = resolution ? JSON.stringify(resolution) : null;

  db.prepare(
    `
    INSERT INTO contradictions (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type,
      state, resolution, resolved_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(id, claimAId, claimAType, claimBId, claimBType, state, resolutionJson, resolvedAt, now);

  return id;
}

export function reopenContradiction(
  db: Database,
  contradictionId: string,
  newEvidenceId: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE contradictions SET
      state = 'reopened',
      reopen_evidence_id = ?,
      reopened_at = ?
    WHERE id = ?
  `,
  ).run(newEvidenceId, now, contradictionId);
}
