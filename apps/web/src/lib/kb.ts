import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  KbArticleDetailSchema,
  KbArticleListResponseSchema,
  KbArticleVersionSchema,
  KbVersionListResponseSchema,
  type KbArticleDetail,
  type KbArticleInputDraft,
  type KbArticleListResponse,
  type KbArticleVersion,
  type KbVersionListResponse,
  type KbVersionStatus,
} from "@helpharbor/contracts";
import type { ApiGet, ApiRead } from "./ticket-api";

export const KB_STATUS_LABELS: Readonly<Record<KbVersionStatus, string>> = {
  draft: "Draft",
  in_review: "In review",
  published: "Published",
  superseded: "Superseded",
};

/** Filters on the article list, read from the URL. Unknown values are dropped. */
export interface KbListState {
  status: "draft" | "in_review" | "published" | null;
  q: string;
}

export function readKbListState(params: Readonly<Record<string, string | string[] | undefined>>): KbListState {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const status = first(params.status);
  const q = (first(params.q) ?? "").trim().slice(0, 100);
  return { status: status === "draft" || status === "in_review" || status === "published" ? status : null, q };
}

export function kbListQuery(state: KbListState): string {
  const query = new URLSearchParams();
  if (state.status) query.set("status", state.status);
  if (state.q) query.set("q", state.q);
  const text = query.toString();
  return text ? `?${text}` : "";
}

/** `?version=` on the article page: a positive version number, else null. */
export function readVersionParam(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : null;
}

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function read<T>(get: ApiGet, path: string, schema: Parser<T>): Promise<ApiRead<T>> {
  let response: Response;
  try {
    response = await get(path);
  } catch {
    return { state: "error", reason: "The API is unreachable." };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  if (response.status === 404) return { state: "not_found" };
  if (!response.ok) return { state: "error", reason: `The API answered HTTP ${response.status}.` };
  const parsed = schema.safeParse(await response.json().catch(() => null));
  return parsed.success ? { state: "ok", data: parsed.data } : { state: "error", reason: "The API returned an unexpected payload." };
}

export function loadArticles(get: ApiGet, state: KbListState): Promise<ApiRead<KbArticleListResponse>> {
  return read(get, `/api/v1/kb/articles${kbListQuery(state)}`, KbArticleListResponseSchema);
}

export function loadArticle(get: ApiGet, id: string): Promise<ApiRead<KbArticleDetail>> {
  return read(get, `/api/v1/kb/articles/${encodeURIComponent(id)}`, KbArticleDetailSchema);
}

export function loadVersions(get: ApiGet, id: string): Promise<ApiRead<KbVersionListResponse>> {
  return read(get, `/api/v1/kb/articles/${encodeURIComponent(id)}/versions`, KbVersionListResponseSchema);
}

export function loadVersion(get: ApiGet, id: string, number: number): Promise<ApiRead<KbArticleVersion>> {
  return read(get, `/api/v1/kb/articles/${encodeURIComponent(id)}/versions/${number}`, KbArticleVersionSchema);
}

/** Outcome of an article command sent from the browser. */
export type KbCommandResult =
  | { state: "ok"; article: KbArticleDetail }
  /** Someone changed the article first; `latest` is what the API has now. */
  | { state: "conflict"; latest: KbArticleDetail | null }
  | { state: "unauthenticated" }
  | { state: "failed"; status: number; code: string; message: string | null };

export type KbCommand =
  | { action: "create"; input: KbArticleInputDraft }
  | { action: "save"; input: KbArticleInputDraft }
  | { action: "submit" }
  | { action: "publish" }
  | { action: "return"; note: string };

export function articleEtag(article: Pick<KbArticleDetail, "id" | "version">): string {
  return `"${article.id}.${article.version}"`;
}

/** Sends one workflow step; every step but `create` carries the article's `If-Match`. */
export async function sendKbCommand(
  article: Pick<KbArticleDetail, "id" | "version"> | null,
  command: KbCommand,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<KbCommandResult> {
  const base = "/api/v1/kb/articles";
  const target =
    command.action === "create"
      ? { method: "POST", path: base, body: command.input }
      : command.action === "save"
        ? { method: "PUT", path: `${base}/${encodeURIComponent(article!.id)}/draft`, body: command.input }
        : command.action === "return"
          ? { method: "POST", path: `${base}/${encodeURIComponent(article!.id)}/return`, body: { note: command.note } }
          : { method: "POST", path: `${base}/${encodeURIComponent(article!.id)}/${command.action}`, body: undefined };

  let response: Response;
  try {
    response = await fetchImpl(target.path, {
      method: target.method,
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        [CSRF_HEADER_NAME]: csrfToken,
        ...(target.body === undefined ? {} : { "content-type": "application/json" }),
        ...(article && command.action !== "create" ? { "if-match": articleEtag(article) } : {}),
      },
      ...(target.body === undefined ? {} : { body: JSON.stringify(target.body) }),
    });
  } catch {
    return { state: "failed", status: 0, code: "network_error", message: null };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = KbArticleDetailSchema.safeParse(json);
    return parsed.success
      ? { state: "ok", article: parsed.data }
      : { state: "failed", status: response.status, code: "unexpected_payload", message: null };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  const error = ErrorEnvelopeSchema.safeParse(json).data?.error;
  if (error?.code === "version_conflict") {
    const latest = KbArticleDetailSchema.safeParse((json as { latest?: unknown } | null)?.latest);
    return { state: "conflict", latest: latest.success ? latest.data : null };
  }
  const details = error?.details?.map((d) => d.message).join("; ");
  return {
    state: "failed",
    status: response.status,
    code: error?.code ?? "request_failed",
    message: error ? (details ? `${error.message}: ${details}` : error.message) : null,
  };
}
