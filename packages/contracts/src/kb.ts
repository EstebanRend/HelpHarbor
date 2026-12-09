import { z } from "zod";
import { ObjectIdSchema } from "./common";

/**
 * Knowledge-base articles. Every article is a series of numbered versions:
 *
 *   draft ──submit──▶ in_review ──publish──▶ published ──(newer one published)──▶ superseded
 *     ▲                   │
 *     └──────return───────┘
 *
 * Only the newest version can change. Editing an article whose newest version
 * is published starts a new draft version; the published one stays readable
 * (and is the only one agents and, later, the AI can see) until the new one is
 * published. A version is never edited after it was submitted.
 */
export const KB_VERSION_STATUSES = ["draft", "in_review", "published", "superseded"] as const;
export const KbVersionStatusSchema = z.enum(KB_VERSION_STATUSES);
export type KbVersionStatus = z.infer<typeof KbVersionStatusSchema>;

export const KB_TITLE_MAX = 160;
export const KB_BODY_MAX = 20_000;
export const KB_REVIEW_NOTE_MAX = 1_000;

/** Body of `POST /api/v1/kb/articles` and `PUT /api/v1/kb/articles/{id}/draft` (with `If-Match`). */
export const KbArticleInputSchema = z.strictObject({
  title: z
    .string()
    .transform((title) => title.replace(/\s+/gu, " ").trim())
    .pipe(z.string().min(1, "give the article a title").max(KB_TITLE_MAX)),
  bodyMarkdown: z
    .string()
    .max(KB_BODY_MAX)
    .transform((body) => body.replace(/\r\n?/g, "\n").trim())
    .pipe(z.string().min(1, "write the article text")),
});
export type KbArticleInput = z.infer<typeof KbArticleInputSchema>;
export type KbArticleInputDraft = z.input<typeof KbArticleInputSchema>;

/** Body of `POST /api/v1/kb/articles/{id}/return`: why the reviewer sent it back. */
export const KbReturnInputSchema = z.strictObject({
  note: z
    .string()
    .transform((note) => note.trim())
    .pipe(z.string().min(1, "say what needs to change").max(KB_REVIEW_NOTE_MAX)),
});
export type KbReturnInput = z.infer<typeof KbReturnInputSchema>;

const PersonSchema = z.object({ id: ObjectIdSchema, name: z.string() }).nullable();

export const KbArticleVersionSchema = z.object({
  number: z.number().int().positive(),
  status: KbVersionStatusSchema,
  title: z.string().min(1),
  bodyMarkdown: z.string().min(1),
  createdBy: PersonSchema,
  createdAt: z.iso.datetime(),
  /** Last person who changed the text; they may not publish this version themselves. */
  editedBy: PersonSchema,
  editedAt: z.iso.datetime(),
  submittedAt: z.iso.datetime().nullable(),
  /** Set when a reviewer returned the version to draft. */
  reviewNote: z.string().nullable(),
  reviewedBy: PersonSchema,
  publishedAt: z.iso.datetime().nullable(),
});
export type KbArticleVersion = z.infer<typeof KbArticleVersionSchema>;

/** A version without its text, for the history list. */
export const KbVersionSummarySchema = KbArticleVersionSchema.omit({ bodyMarkdown: true });
export type KbVersionSummary = z.infer<typeof KbVersionSummarySchema>;

export const KbArticleSummarySchema = z.object({
  id: ObjectIdSchema,
  /** Title of the newest version (for editors) or of the published one (for agents). */
  title: z.string().min(1),
  latestVersion: z.number().int().positive(),
  latestStatus: KbVersionStatusSchema,
  publishedVersion: z.number().int().positive().nullable(),
  /** Concurrency token: the article's `ETag` is `"<id>.<version>"`. */
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});
export type KbArticleSummary = z.infer<typeof KbArticleSummarySchema>;

/**
 * Response of `GET /api/v1/kb/articles/{id}`. Editors (`kb:draft`) get the
 * newest version and the published one; everyone else gets the published one
 * only (`latest` is null) and a 404 for articles never published.
 */
export const KbArticleDetailSchema = KbArticleSummarySchema.extend({
  latest: KbArticleVersionSchema.nullable(),
  published: KbArticleVersionSchema.nullable(),
  /** What the signed-in person may do next with the newest version. */
  allowedActions: z.array(z.enum(["edit", "submit", "return", "publish"])),
});
export type KbArticleDetail = z.infer<typeof KbArticleDetailSchema>;
export type KbAction = KbArticleDetail["allowedActions"][number];

export const KbArticleListQuerySchema = z.strictObject({
  status: KbVersionStatusSchema.exclude(["superseded"]).optional(),
  q: z.string().trim().max(100).optional(),
});
export type KbArticleListQuery = z.infer<typeof KbArticleListQuerySchema>;

/** Response of `GET /api/v1/kb/articles`, newest change first (at most 200). */
export const KbArticleListResponseSchema = z.object({
  articles: z.array(KbArticleSummarySchema),
  truncated: z.boolean(),
});
export type KbArticleListResponse = z.infer<typeof KbArticleListResponseSchema>;

/** Response of `GET /api/v1/kb/articles/{id}/versions`, newest first. */
export const KbVersionListResponseSchema = z.object({ versions: z.array(KbVersionSummarySchema) });
export type KbVersionListResponse = z.infer<typeof KbVersionListResponseSchema>;

export type KbProblem = "article_in_review" | "not_in_review" | "not_a_draft" | "reviewer_is_author";

/**
 * Which workflow actions the newest version allows for a person, given
 * whether they may draft (`kb:draft`) and publish (`kb:publish`). The API
 * enforces the same rules; the console only uses this to show buttons.
 */
export function kbAllowedActions(
  latest: { status: KbVersionStatus; editedById: string | null },
  person: { id: string; canDraft: boolean; canPublish: boolean },
): KbAction[] {
  const actions: KbAction[] = [];
  if (person.canDraft && latest.status !== "in_review") actions.push("edit");
  if (person.canDraft && latest.status === "draft") actions.push("submit");
  if (person.canPublish && latest.status === "in_review") {
    actions.push("return");
    if (latest.editedById !== person.id) actions.push("publish");
  }
  return actions;
}
