import { hasPermission } from "@helpharbor/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AppHeader } from "@/components/app-header";
import { KB_STATUS_LABELS, loadArticles, readKbListState } from "@/lib/kb";
import { loginUrl } from "@/lib/return-to";
import { apiGet, requireSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Knowledge base" };

const PATH = "/kb";

export default async function KnowledgeBasePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireSession(PATH);
  const role = session.activeTenant?.role;
  const editor = role !== undefined && hasPermission(role, "kb:draft");
  const state = readKbListState(await searchParams);
  const result = await loadArticles(apiGet, state);
  if (result.state === "unauthenticated") redirect(loginUrl(PATH, true));

  return (
    <div className="console">
      <AppHeader session={session} currentPath={PATH} />
      <main id="main" className="page">
        <h1>Knowledge base</h1>
        <p className="muted">
          {editor
            ? "Drafts go to review before anyone outside the knowledge-base team sees them. Only published versions are used to answer customers."
            : "Published articles of this workspace."}
        </p>
        <form className="kb-toolbar" method="get" action={PATH} role="search">
          <label className="field">
            <span>Title contains</span>
            <input type="search" name="q" defaultValue={state.q} maxLength={100} />
          </label>
          {editor ? (
            <label className="field">
              <span>Status</span>
              <select name="status" defaultValue={state.status ?? ""}>
                <option value="">Any</option>
                <option value="draft">Draft</option>
                <option value="in_review">In review</option>
                <option value="published">Published</option>
              </select>
            </label>
          ) : null}
          <button type="submit" className="field">
            Filter
          </button>
          {editor ? (
            <Link className="button-link field" href="/kb/new">
              New article
            </Link>
          ) : null}
        </form>
        {result.state === "ok" ? (
          result.data.articles.length === 0 ? (
            <p className="empty">No articles match.</p>
          ) : (
            <div className="table-scroll">
              <table className="table">
                <caption>
                  {result.data.articles.length} article{result.data.articles.length === 1 ? "" : "s"}, last changed first
                  {result.data.truncated ? " (showing the first 200)" : ""}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Title</th>
                    <th scope="col">Status</th>
                    {editor ? <th scope="col">Published</th> : null}
                    <th scope="col">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {result.data.articles.map((article) => (
                    <tr key={article.id}>
                      <td>
                        <Link href={`/kb/${article.id}`}>{article.title}</Link>
                      </td>
                      <td>
                        <span className={`kb-status kb-status--${article.latestStatus}`}>
                          v{article.latestVersion} {KB_STATUS_LABELS[article.latestStatus]}
                        </span>
                      </td>
                      {editor ? <td>{article.publishedVersion ? `v${article.publishedVersion}` : "Not yet"}</td> : null}
                      <td>
                        <time dateTime={article.updatedAt}>{article.updatedAt.slice(0, 16).replace("T", " ")} UTC</time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <p className="form-error" role="alert">
            {result.state === "error" ? result.reason : "The articles could not be loaded."}
          </p>
        )}
      </main>
    </div>
  );
}
