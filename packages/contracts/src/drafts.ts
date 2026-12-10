import { z } from "zod";
import { ObjectIdSchema } from "./common";
import { AiProviderNameSchema } from "./triage";

/**
 * Cited reply drafts. Published knowledge-base versions are cut into chunks;
 * a draft is written only from the chunks retrieval found for a ticket, and
 * every claim must cite one of them by marker (`[1]`, `[2]`, …). Markers that
 * point at no supplied chunk make the whole draft invalid; sentences without a
 * marker are flagged for the agent. When retrieval finds nothing relevant, no
 * draft is written ("no knowledge-base coverage").
 */

/** Longest chunk text; a section longer than this is split at paragraphs, then sentences. */
export const KB_CHUNK_MAX_CHARS = 1_200;

export interface KbChunk {
  /** Position in the article, from 0. */
  index: number;
  /** Nearest heading above the text, or the article title before the first heading. */
  heading: string;
  text: string;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

function splitLong(paragraph: string, max: number): string[] {
  if (paragraph.length <= max) return [paragraph];
  const parts: string[] = [];
  let current = "";
  for (const sentence of paragraph.split(/(?<=[.!?])\s+/u)) {
    if (current && current.length + 1 + sentence.length > max) {
      parts.push(current);
      current = "";
    }
    if (sentence.length > max) {
      for (let at = 0; at < sentence.length; at += max) parts.push(sentence.slice(at, at + max));
      continue;
    }
    current = current ? `${current} ${sentence}` : sentence;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Cuts an article version into chunks: one run of paragraphs per heading
 * section, packed up to `maxChars`. Headings inside fenced code are text.
 * Deterministic, so re-chunking the same version gives the same chunks.
 */
export function chunkKbArticle(title: string, bodyMarkdown: string, maxChars = KB_CHUNK_MAX_CHARS): KbChunk[] {
  const sections: { heading: string; lines: string[] }[] = [{ heading: title.trim(), lines: [] }];
  let inFence = false;
  for (const line of bodyMarkdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : HEADING.exec(line);
    if (heading) sections.push({ heading: heading[2]!.trim(), lines: [] });
    else sections.at(-1)!.lines.push(line);
  }

  const chunks: KbChunk[] = [];
  for (const section of sections) {
    const paragraphs = section.lines
      .join("\n")
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .flatMap((p) => splitLong(p, maxChars));
    let current = "";
    const flush = () => {
      if (current) chunks.push({ index: chunks.length, heading: section.heading, text: current });
      current = "";
    };
    for (const paragraph of paragraphs) {
      if (current && current.length + 2 + paragraph.length > maxChars) flush();
      current = current ? `${current}\n\n${paragraph}` : paragraph;
    }
    flush();
  }
  return chunks;
}

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could do does for from had has have hello hi how i if in into is it its " +
    "me my no not of on or our please so than thank thanks that the their them then there these they this to us " +
    "also any best dear get got hey just know like need regard team ticket want " +
    "was we were what when where which who why will with would you your " +
    "al como con de del el en es la las lo los me mi para pero por que se su sus un una y yo hola gracias"
  ).split(" "),
);

/**
 * Words a text is searched by: lower-cased, accents folded, stop words and
 * one-letter tokens dropped, a plural `s` trimmed. Used for both chunks and
 * queries so they match the same way.
 */
export function searchTerms(text: string): string[] {
  const folded = text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  const words = folded.match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms: string[] = [];
  for (const word of words) {
    const term = word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
    if (term.length < 2 || STOPWORDS.has(word) || STOPWORDS.has(term)) continue;
    terms.push(term);
  }
  return terms;
}

export const DRAFT_PROMPT_VERSION = "draft.v1";
export const DRAFT_BODY_MAX = 4_000;
/** Most chunks a draft is written from. */
export const DRAFT_SOURCES_MAX = 5;
export const DRAFT_QUESTION_MAX = 300;
export const REPLY_DRAFT_LABEL = "AI draft – review before sending";

/** What the model must answer: the reply with `[n]` markers, and the questions the sources don't answer. */
export const DraftModelOutputSchema = z.strictObject({
  body: z.string().trim().min(1).max(DRAFT_BODY_MAX),
  unsupportedQuestions: z.array(z.string().trim().min(1).max(DRAFT_QUESTION_MAX)).max(5),
});
export type DraftModelOutput = z.infer<typeof DraftModelOutputSchema>;

const MARKER = /\[(\d{1,3})\]/g;

export interface DraftCitationCheck {
  /** Valid markers used, ascending. */
  markers: number[];
  /** Markers that point at no supplied source. */
  forged: number[];
  /** Statements of four or more words without a marker; questions to the customer are exempt. */
  uncitedSentences: string[];
}

/**
 * Checks a draft's markers against the `sourceCount` chunks it was given.
 * A marker belongs to the sentence it ends (`… 30 days [1].` or `… days. [1]`).
 */
export function checkDraftCitations(body: string, sourceCount: number): DraftCitationCheck {
  const used = new Set<number>();
  const forged = new Set<number>();
  for (const match of body.matchAll(MARKER)) {
    const n = Number(match[1]);
    if (n >= 1 && n <= sourceCount) used.add(n);
    else forged.add(n);
  }
  const uncitedSentences: string[] = [];
  for (const sentence of body.split(/(?<=[.!?])\s+(?!\[\d)|\n+/u)) {
    const trimmed = sentence.trim();
    if (!trimmed || /\[\d{1,3}\]/.test(trimmed) || /\?["')\s]*$/.test(trimmed)) continue;
    if ((trimmed.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 4) uncitedSentences.push(trimmed);
  }
  return {
    markers: [...used].sort((a, b) => a - b),
    forged: [...forged].sort((a, b) => a - b),
    uncitedSentences,
  };
}

export type ParsedDraftOutput =
  | ({ ok: true } & DraftModelOutput & DraftCitationCheck)
  | { ok: false; code: "invalid_output" | "invalid_citation"; forged?: number[] };

/** Validates model output: shape first, then every marker must name a supplied source and at least one must be used. */
export function parseDraftOutput(raw: unknown, sourceCount: number): ParsedDraftOutput {
  const parsed = DraftModelOutputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "invalid_output" };
  const check = checkDraftCitations(parsed.data.body, sourceCount);
  if (check.forged.length > 0) return { ok: false, code: "invalid_citation", forged: check.forged };
  if (check.markers.length === 0) return { ok: false, code: "invalid_citation", forged: [] };
  return { ok: true, ...parsed.data, ...check };
}

export const REPLY_DRAFT_STATUSES = ["ready", "no_coverage", "failed"] as const;
export const ReplyDraftStatusSchema = z.enum(REPLY_DRAFT_STATUSES);
export type ReplyDraftStatus = z.infer<typeof ReplyDraftStatusSchema>;

export const DRAFT_FAILURE_CODES = ["model_unavailable", "timeout", "invalid_output", "invalid_citation", "ai_disabled"] as const;
export const DraftFailureCodeSchema = z.enum(DRAFT_FAILURE_CODES);
export type DraftFailureCode = z.infer<typeof DraftFailureCodeSchema>;

export const KB_RETRIEVAL_MODES = ["local", "atlas"] as const;

export const DraftCitationSchema = z.object({
  marker: z.number().int().min(1).max(DRAFT_SOURCES_MAX),
  articleId: ObjectIdSchema,
  /** The published version the chunk came from; later versions don't change the citation. */
  articleVersion: z.number().int().positive(),
  chunkId: ObjectIdSchema,
  heading: z.string(),
  /** The chunk text as the model saw it. */
  excerpt: z.string(),
});
export type DraftCitation = z.infer<typeof DraftCitationSchema>;

/** A stored draft. It never changes the ticket: the agent inserts it into the composer, edits and sends. */
export const ReplyDraftSchema = z.object({
  id: ObjectIdSchema,
  ticketId: ObjectIdSchema,
  ticketVersion: z.number().int().positive(),
  status: ReplyDraftStatusSchema,
  label: z.literal(REPLY_DRAFT_LABEL),
  /** With `[n]` markers; null unless `ready`. */
  body: z.string().nullable(),
  /** One per marker used, in marker order. */
  citations: z.array(DraftCitationSchema),
  uncitedSentences: z.array(z.string()),
  unsupportedQuestions: z.array(z.string()),
  failureCode: DraftFailureCodeSchema.nullable(),
  retrieval: z.object({
    mode: z.enum(KB_RETRIEVAL_MODES),
    /** Embedding model the query used; null when only text search ran. */
    embeddingModel: z.string().nullable(),
    /** Chunks handed to the model (0 with `no_coverage`). */
    sources: z.number().int().min(0).max(DRAFT_SOURCES_MAX),
  }),
  model: z
    .object({
      provider: AiProviderNameSchema,
      modelId: z.string(),
      promptVersion: z.string(),
      inputTokens: z.number().int().min(0).nullable(),
      outputTokens: z.number().int().min(0).nullable(),
      latencyMs: z.number().int().min(0),
    })
    .nullable(),
  createdAt: z.iso.datetime(),
});
export type ReplyDraft = z.infer<typeof ReplyDraftSchema>;

/** Response of `GET /api/v1/tickets/{id}/ai/drafts`, newest first (at most 10). */
export const ReplyDraftListResponseSchema = z.object({ drafts: z.array(ReplyDraftSchema) });
export type ReplyDraftListResponse = z.infer<typeof ReplyDraftListResponseSchema>;
