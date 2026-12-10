import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import {
  hasPermission,
  kbAllowedActions,
  type KbArticleDetail,
  type KbArticleInput,
  type KbArticleListQuery,
  type KbArticleListResponse,
  type KbArticleSummary,
  type KbArticleVersion,
  type KbProblem,
  type KbVersionListResponse,
  type KbVersionSummary,
} from "@helpharbor/contracts";
import { type ClientSession, type Db, type Filter, MongoClient, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { MONGO_CLIENT, MONGO_DB } from "../database/database.module";
import { Collections, type KbArticleDoc, type KbArticleVersionDoc, type KbChunkDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { TenancyRepository } from "../tenants/tenancy.repository";
import { replaceArticleChunks } from "./kb-chunks";

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
} as const;

const LIST_LIMIT = 200;

const PROBLEM_MESSAGES: Record<KbProblem, string> = {
  article_in_review: "This version is waiting for review; a reviewer must return it before it can change",
  not_in_review: "Only a version submitted for review can be published or returned",
  not_a_draft: "Only a draft can be submitted for review",
  reviewer_is_author: "Someone other than the last editor must review and publish this version",
};

function problem(code: KbProblem): ApiError {
  return new ApiError(HttpStatus.CONFLICT, code, PROBLEM_MESSAGES[code]);
}

export function kbArticleEtag(article: Pick<KbArticleDoc, "_id" | "version">): string {
  return `"${article._id.toHexString()}.${article.version}"`;
}

/** Thrown inside a transaction when `If-Match` named an older article version. */
class StaleArticle extends Error {}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Names = ReadonlyMap<string, string>;

function person(id: ObjectId | null, names: Names): { id: string; name: string } | null {
  if (!id) return null;
  const hex = id.toHexString();
  return { id: hex, name: names.get(hex) ?? "Former member" };
}

function toVersionSummary(doc: KbArticleVersionDoc, names: Names): KbVersionSummary {
  return {
    number: doc.number,
    status: doc.status,
    title: doc.title,
    createdBy: person(doc.createdBy, names),
    createdAt: doc.createdAt.toISOString(),
    editedBy: person(doc.editedBy, names),
    editedAt: doc.editedAt.toISOString(),
    submittedAt: doc.submittedAt?.toISOString() ?? null,
    reviewNote: doc.reviewNote,
    reviewedBy: person(doc.reviewedBy, names),
    publishedAt: doc.publishedAt?.toISOString() ?? null,
  };
}

function toVersion(doc: KbArticleVersionDoc, names: Names): KbArticleVersion {
  return { ...toVersionSummary(doc, names), bodyMarkdown: doc.bodyMarkdown };
}

/** Outcome of a write: `changed` is false when the request matched what was already stored. */
export interface KbWriteResult {
  article: KbArticleDetail;
  etag: string;
  changed: boolean;
}

/**
 * Knowledge-base articles with numbered versions and a review step.
 * Editors (`kb:draft`) write drafts and submit them; reviewers (`kb:publish`)
 * return or publish them, but never a version they edited last. Everyone else
 * sees published versions only. Head and version documents change together in
 * one transaction, guarded by the article's `If-Match` version.
 */
@Injectable()
export class KbService {
  private readonly articles: TenantScopedCollection<KbArticleDoc>;
  private readonly versions: TenantScopedCollection<KbArticleVersionDoc>;
  private readonly chunks: TenantScopedCollection<KbChunkDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    @Inject(MONGO_CLIENT) private readonly client: MongoClient,
    private readonly tenancy: TenancyRepository,
  ) {
    this.articles = new TenantScopedCollection(db.collection<KbArticleDoc>(Collections.kbArticles));
    this.versions = new TenantScopedCollection(db.collection<KbArticleVersionDoc>(Collections.kbArticleVersions));
    this.chunks = new TenantScopedCollection(db.collection<KbChunkDoc>(Collections.kbChunks));
  }

  async list(auth: TenantAuthContext, query: KbArticleListQuery): Promise<KbArticleListResponse> {
    const tenantId = auth.tenant.id;
    const editor = hasPermission(auth.tenant.role, "kb:draft");
    const filter: Filter<KbArticleDoc> = { tenantId };
    if (editor) {
      if (query.status) filter.latestStatus = query.status;
      if (query.q) filter.title = { $regex: escapeRegex(query.q), $options: "i" };
    } else {
      if (query.status && query.status !== "published") return { articles: [], truncated: false };
      filter.publishedVersion = { $ne: null };
      if (query.q) filter.publishedTitle = { $regex: escapeRegex(query.q), $options: "i" };
    }
    const docs = await this.articles.find(filter, { sort: { updatedAt: -1, _id: -1 }, limit: LIST_LIMIT + 1 }).toArray();
    return {
      articles: docs.slice(0, LIST_LIMIT).map((doc) => this.toSummary(doc, editor)),
      truncated: docs.length > LIST_LIMIT,
    };
  }

  async detail(auth: TenantAuthContext, id: ObjectId): Promise<{ article: KbArticleDetail; etag: string }> {
    const head = await this.head(auth, id);
    return { article: await this.present(auth, head), etag: kbArticleEtag(head) };
  }

  async history(auth: TenantAuthContext, id: ObjectId): Promise<KbVersionListResponse> {
    const tenantId = auth.tenant.id;
    await this.head(auth, id);
    const docs = await this.versions.find({ tenantId, articleId: id }, { sort: { number: -1 } }).toArray();
    const names = await this.namesOf(docs);
    return { versions: docs.map((doc) => toVersionSummary(doc, names)) };
  }

  async version(auth: TenantAuthContext, id: ObjectId, number: number): Promise<KbArticleVersion> {
    const doc = await this.versions.findOne({ tenantId: auth.tenant.id, articleId: id, number });
    if (!doc) throw ApiError.notFound("Article version");
    return toVersion(doc, await this.namesOf([doc]));
  }

  async create(auth: TenantAuthContext, input: KbArticleInput, now = new Date()): Promise<KbWriteResult> {
    const tenantId = auth.tenant.id;
    const head: KbArticleDoc = {
      _id: new ObjectId(),
      tenantId,
      title: input.title,
      latestVersion: 1,
      latestStatus: "draft",
      publishedVersion: null,
      publishedTitle: null,
      version: 1,
      createdBy: auth.user._id,
      createdAt: now,
      updatedAt: now,
    };
    const first = this.newVersion(head, 1, input, auth.user._id, now);
    await this.inTransaction(async (session) => {
      await this.articles.insertOne(head, { session });
      await this.versions.insertOne(first, { session });
    });
    return this.result(auth, head, true);
  }

  /**
   * Saves the editor's text. A draft changes in place; a published article
   * gets a new draft version. Text identical to what is stored writes nothing.
   */
  async saveDraft(
    auth: TenantAuthContext,
    id: ObjectId,
    expectedVersion: number,
    input: KbArticleInput,
    now = new Date(),
  ): Promise<KbWriteResult> {
    return this.command(auth, id, expectedVersion, async (head, latest, session) => {
      if (latest.status === "in_review") throw problem("article_in_review");
      if (latest.title === input.title && latest.bodyMarkdown === input.bodyMarkdown) return null;
      if (latest.status === "draft") {
        await this.versions.updateOne(
          { tenantId: head.tenantId, _id: latest._id, status: "draft" },
          { $set: { title: input.title, bodyMarkdown: input.bodyMarkdown, editedBy: auth.user._id, editedAt: now } },
          { session },
        );
        return { title: input.title };
      }
      const number = head.latestVersion + 1;
      await this.versions.insertOne(this.newVersion(head, number, input, auth.user._id, now), { session });
      return { title: input.title, latestVersion: number, latestStatus: "draft" };
    }, now);
  }

  async submit(auth: TenantAuthContext, id: ObjectId, expectedVersion: number, now = new Date()): Promise<KbWriteResult> {
    return this.command(auth, id, expectedVersion, async (head, latest, session) => {
      if (latest.status !== "draft") throw problem("not_a_draft");
      await this.versions.updateOne(
        { tenantId: head.tenantId, _id: latest._id, status: "draft" },
        { $set: { status: "in_review", submittedAt: now } },
        { session },
      );
      return { latestStatus: "in_review" };
    }, now);
  }

  /** Sends a submitted version back to draft with the reviewer's note. */
  async returnToDraft(
    auth: TenantAuthContext,
    id: ObjectId,
    expectedVersion: number,
    note: string,
    now = new Date(),
  ): Promise<KbWriteResult> {
    return this.command(auth, id, expectedVersion, async (head, latest, session) => {
      if (latest.status !== "in_review") throw problem("not_in_review");
      await this.versions.updateOne(
        { tenantId: head.tenantId, _id: latest._id, status: "in_review" },
        { $set: { status: "draft", submittedAt: null, reviewNote: note, reviewedBy: auth.user._id } },
        { session },
      );
      return { latestStatus: "draft" };
    }, now);
  }

  /**
   * Publishes the submitted version; the previously published one becomes
   * `superseded`. The article's retrieval chunks are replaced with the new
   * version's in the same transaction (embeddings follow after the commit).
   */
  async publish(auth: TenantAuthContext, id: ObjectId, expectedVersion: number, now = new Date()): Promise<KbWriteResult> {
    return this.command(auth, id, expectedVersion, async (head, latest, session) => {
      if (latest.status !== "in_review") throw problem("not_in_review");
      if (latest.editedBy?.equals(auth.user._id)) throw problem("reviewer_is_author");
      if (head.publishedVersion !== null) {
        await this.versions.updateOne(
          { tenantId: head.tenantId, articleId: head._id, number: head.publishedVersion, status: "published" },
          { $set: { status: "superseded" } },
          { session },
        );
      }
      await this.versions.updateOne(
        { tenantId: head.tenantId, _id: latest._id, status: "in_review" },
        { $set: { status: "published", publishedAt: now, reviewedBy: auth.user._id, reviewNote: null } },
        { session },
      );
      await replaceArticleChunks(this.chunks, latest, session, now);
      return { latestStatus: "published", publishedVersion: latest.number, publishedTitle: latest.title };
    }, now);
  }

  /**
   * Runs one workflow step in a transaction: checks `If-Match`, hands the head
   * and newest version to `step`, then applies the head changes it returns
   * (null = nothing to do) and bumps the article version.
   */
  private async command(
    auth: TenantAuthContext,
    id: ObjectId,
    expectedVersion: number,
    step: (
      head: KbArticleDoc,
      latest: KbArticleVersionDoc,
      session: ClientSession,
    ) => Promise<Partial<Pick<KbArticleDoc, "title" | "latestVersion" | "latestStatus" | "publishedVersion" | "publishedTitle">> | null>,
    now: Date,
  ): Promise<KbWriteResult> {
    const tenantId = auth.tenant.id;
    try {
      const outcome = await this.inTransaction(async (session) => {
        const head = await this.articles.findOne({ tenantId, _id: id }, { session });
        if (!head) throw ApiError.notFound("Article");
        if (head.version !== expectedVersion) throw new StaleArticle();
        const latest = await this.versions.findOne({ tenantId, articleId: id, number: head.latestVersion }, { session });
        if (!latest) throw new Error(`article ${id.toHexString()} has no version ${head.latestVersion}`);
        const changes = await step(head, latest, session);
        if (changes === null) return { head, changed: false };
        const updated = await this.articles.findOneAndUpdate(
          { tenantId, _id: id, version: expectedVersion },
          { $set: { ...changes, updatedAt: now }, $inc: { version: 1 } },
          { session, returnDocument: "after" },
        );
        if (!updated) throw new StaleArticle();
        return { head: updated, changed: true };
      });
      return this.result(auth, outcome.head, outcome.changed);
    } catch (error) {
      if (!(error instanceof StaleArticle)) throw error;
      const current = await this.head(auth, id);
      throw new ApiError(
        HttpStatus.CONFLICT,
        "version_conflict",
        "Someone changed this article since you opened it; review the latest version and try again",
        undefined,
        { latest: await this.present(auth, current) },
      );
    }
  }

  private async inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      let result: T | undefined;
      await session.withTransaction(async () => {
        result = await work(session);
      }, TRANSACTION_OPTIONS);
      return result as T;
    } finally {
      await session.endSession();
    }
  }

  private newVersion(head: KbArticleDoc, number: number, input: KbArticleInput, userId: ObjectId, now: Date): KbArticleVersionDoc {
    return {
      _id: new ObjectId(),
      tenantId: head.tenantId,
      articleId: head._id,
      number,
      status: "draft",
      title: input.title,
      bodyMarkdown: input.bodyMarkdown,
      createdBy: userId,
      createdAt: now,
      editedBy: userId,
      editedAt: now,
      submittedAt: null,
      reviewNote: null,
      reviewedBy: null,
      publishedAt: null,
    };
  }

  /** The head as the signed-in person may see it: 404 for unpublished articles unless they edit the KB. */
  private async head(auth: TenantAuthContext, id: ObjectId): Promise<KbArticleDoc> {
    const head = await this.articles.findOne({ tenantId: auth.tenant.id, _id: id });
    if (!head) throw ApiError.notFound("Article");
    if (head.publishedVersion === null && !hasPermission(auth.tenant.role, "kb:draft")) throw ApiError.notFound("Article");
    return head;
  }

  private async result(auth: TenantAuthContext, head: KbArticleDoc, changed: boolean): Promise<KbWriteResult> {
    return { article: await this.present(auth, head), etag: kbArticleEtag(head), changed };
  }

  private toSummary(doc: KbArticleDoc, editor: boolean): KbArticleSummary {
    const base = { id: doc._id.toHexString(), version: doc.version, updatedAt: doc.updatedAt.toISOString() };
    if (editor || doc.publishedVersion === null) {
      return { ...base, title: doc.title, latestVersion: doc.latestVersion, latestStatus: doc.latestStatus, publishedVersion: doc.publishedVersion };
    }
    // Readers never learn about drafts: the published version is the newest they know of.
    return {
      ...base,
      title: doc.publishedTitle ?? doc.title,
      latestVersion: doc.publishedVersion,
      latestStatus: "published",
      publishedVersion: doc.publishedVersion,
    };
  }

  private async present(auth: TenantAuthContext, head: KbArticleDoc): Promise<KbArticleDetail> {
    const tenantId = auth.tenant.id;
    const role = auth.tenant.role;
    const editor = hasPermission(role, "kb:draft");
    const numbers = [...new Set([editor ? head.latestVersion : null, head.publishedVersion].filter((n): n is number => n !== null))];
    const docs = await this.versions.find({ tenantId, articleId: head._id, number: { $in: numbers } }).toArray();
    const names = await this.namesOf(docs);
    const byNumber = new Map(docs.map((doc) => [doc.number, doc]));
    const latest = editor ? byNumber.get(head.latestVersion) ?? null : null;
    const published = head.publishedVersion === null ? null : byNumber.get(head.publishedVersion) ?? null;
    return {
      ...this.toSummary(head, editor),
      latest: latest ? toVersion(latest, names) : null,
      published: published ? toVersion(published, names) : null,
      allowedActions: latest
        ? kbAllowedActions(
            { status: latest.status, editedById: latest.editedBy?.toHexString() ?? null },
            { id: auth.user._id.toHexString(), canDraft: editor, canPublish: hasPermission(role, "kb:publish") },
          )
        : [],
    };
  }

  private async namesOf(docs: readonly KbArticleVersionDoc[]): Promise<Names> {
    const ids = new Map<string, ObjectId>();
    for (const doc of docs) {
      for (const id of [doc.createdBy, doc.editedBy, doc.reviewedBy]) if (id) ids.set(id.toHexString(), id);
    }
    return ids.size === 0 ? new Map() : this.tenancy.displayNames([...ids.values()]);
  }
}
