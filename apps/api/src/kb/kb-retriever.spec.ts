import { searchTerms } from "@helpharbor/contracts";
import { type Db, type Document, ObjectId } from "mongodb";
import { AiProviderError } from "../ai/ai-provider";
import type { AppConfig } from "../config/env";
import type { KbChunkDoc } from "../database/documents";
import { type EmbeddingProvider, MockEmbeddingProvider } from "./embeddings";
import { atlasTextPipeline, atlasVectorPipeline, KbRetriever } from "./kb-retriever";

/**
 * Retrieval isolation with a fake database that returns whatever it is told,
 * as a misconfigured search index or a buggy query would: the retriever itself
 * must still drop other workspaces' chunks and anything not published, and
 * never compare vectors of another embedding model.
 */

const ACME = new ObjectId();
const GLOBEX = new ObjectId();
const mock = new MockEmbeddingProvider();

async function chunk(tenantId: ObjectId, text: string, extra: Partial<KbChunkDoc> = {}): Promise<KbChunkDoc> {
  const [embedding] = await mock.embed([`Webhooks\nWebhooks\n${text}`]);
  return {
    _id: new ObjectId(),
    tenantId,
    articleId: new ObjectId(),
    articleVersion: 1,
    status: "published",
    index: 0,
    title: "Webhooks",
    heading: "Webhooks",
    text,
    terms: searchTerms(`Webhooks Webhooks ${text}`),
    textHash: "x",
    embeddingModel: mock.modelId,
    embedding: embedding!,
    embeddedAt: new Date(0),
    createdAt: new Date(0),
    ...extra,
  };
}

class FakeDb {
  readonly finds: Document[] = [];
  readonly pipelines: Document[][] = [];
  found: KbChunkDoc[] = [];
  aggregated: Document[][] = [];

  asDb(): Db {
    const collection = {
      collectionName: "kb_chunks",
      find: (filter: Document) => {
        this.finds.push(filter);
        return { toArray: async () => this.found };
      },
      aggregate: (pipeline: Document[]) => {
        this.pipelines.push(pipeline);
        const docs = this.aggregated.shift() ?? [];
        return { toArray: async () => docs };
      },
    };
    return { collection: () => collection } as unknown as Db;
  }
}

const config = (mode: "local" | "atlas") => ({ KB_RETRIEVAL: mode, AI_TIMEOUT_MS: 1_000 }) as AppConfig;
const QUESTION = "How do we rotate the webhook secret?";

describe("KbRetriever isolation", () => {
  it("drops other workspaces' and unpublished chunks even when the query returns them (local)", async () => {
    const fake = new FakeDb();
    const own = await chunk(ACME, "Rotate the webhook secret under Integrations.");
    fake.found = [
      await chunk(GLOBEX, "Rotate the webhook secret from Settings > Webhooks > Rotate secret."),
      { ...(await chunk(ACME, "Rotate the webhook secret, draft text.")), status: "draft" as "published" },
      own,
    ];
    const result = await new KbRetriever(fake.asDb(), config("local"), mock).search(ACME, QUESTION);
    expect(fake.finds).toEqual([{ tenantId: ACME, status: "published" }]);
    expect(result.hits.map((h) => h.chunk._id)).toEqual([own._id]);
  });

  it("drops foreign and unpublished chunks a search index returns, and filters both pipelines (atlas)", async () => {
    const fake = new FakeDb();
    const own = await chunk(ACME, "Rotate the webhook secret under Integrations.");
    const foreign = await chunk(GLOBEX, "Rotate the webhook secret from Settings.");
    const stale = { ...(await chunk(ACME, "Rotate the webhook secret, old text.")), status: "superseded" as "published" };
    fake.aggregated = [
      [foreign, stale, own],
      [{ ...foreign, _vectorScore: 0.99 }, { ...own, _vectorScore: 0.9 }],
    ];
    const result = await new KbRetriever(fake.asDb(), config("atlas"), mock).search(ACME, QUESTION);
    expect(result.mode).toBe("atlas");
    expect(result.hits.map((h) => h.chunk._id)).toEqual([own._id]);

    const [text, vector] = fake.pipelines;
    expect(text![0]!.$search.compound.filter).toEqual([
      { equals: { path: "tenantId", value: ACME } },
      { equals: { path: "status", value: "published" } },
    ]);
    expect(vector![0]!.$vectorSearch.filter).toEqual({ tenantId: ACME, status: "published", embeddingModel: mock.modelId });
  });

  it("never compares vectors of another embedding model", async () => {
    const fake = new FakeDb();
    // Same words in no chunk, but a vector built to look identical to the query's.
    const [queryVector] = await mock.embed([QUESTION]);
    fake.found = [await chunk(ACME, "Unrelated text about invoices.", { embeddingModel: "other-embed@256", embedding: queryVector! })];
    const result = await new KbRetriever(fake.asDb(), config("local"), mock).search(ACME, QUESTION);
    expect(result.hits).toEqual([]);

    fake.found = [await chunk(ACME, "Unrelated text about invoices.", { embedding: queryVector! })];
    const sameModel = await new KbRetriever(fake.asDb(), config("local"), mock).search(ACME, QUESTION);
    expect(sameModel.hits).toHaveLength(1);
    expect(sameModel.hits[0]!.similarity).toBeCloseTo(1);
  });

  it("falls back to text ranking when the query can't be embedded", async () => {
    const fake = new FakeDb();
    const down: EmbeddingProvider = {
      modelId: mock.modelId,
      embed: () => Promise.reject(new AiProviderError("model_unavailable", "HTTP 503", 4)),
    };
    const own = await chunk(ACME, "Rotate the webhook secret under Integrations.");
    fake.found = [own, await chunk(ACME, "Invoices are under Billing.")];
    const result = await new KbRetriever(fake.asDb(), config("local"), down).search(ACME, QUESTION);
    expect(result.embeddingModel).toBeNull();
    expect(result.hits.map((h) => [h.chunk._id, h.similarity])).toEqual([[own._id, null]]);
  });

  it("does not query at all for a question without search terms", async () => {
    const fake = new FakeDb();
    const result = await new KbRetriever(fake.asDb(), config("local"), mock).search(ACME, "Hi! Thanks, can you?");
    expect(result).toMatchObject({ queryTerms: [], hits: [] });
    expect(fake.finds).toEqual([]);
  });

  it("builds pipelines that only ever look at one workspace's published chunks", () => {
    expect(JSON.stringify(atlasTextPipeline(ACME, "x", 5))).toContain(ACME.toHexString());
    expect(atlasVectorPipeline(ACME, "m", [1], 5)[0]).toMatchObject({ $vectorSearch: { filter: { tenantId: ACME, status: "published", embeddingModel: "m" } } });
  });
});
