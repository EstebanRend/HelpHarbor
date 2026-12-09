import { hasPermission, type KbArticleVersion } from "@helpharbor/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppHeader } from "@/components/app-header";
import { KbEditor } from "@/components/kb-editor";
import { MarkdownView } from "@/components/markdown-view";
import { KB_STATUS_LABELS, loadArticle, loadVersion, loadVersions, readVersionParam } from "@/lib/kb";
import { loginUrl } from "@/lib/return-to";
import { apiGet, requireSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Article" };

const when = (iso: string | null) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "—");

function VersionView({ version, caption }: { version: KbArticleVersion; caption: ReactNode }) {
  return (
    <article aria-labelledby={`v${version.number}-title`}>
      <p className="muted small">{caption}</p>
      <h2 id={`v${version.number}-title`}>{version.title}</h2>
      <MarkdownView source={version.bodyMarkdown} headingOffset={2} />
    </article>
  );
}

export default async function ArticlePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const path = `/kb/${id}`;
  const session = await requireSession(path);
  const role = session.activeTenant?.role;
  const editor = role !== undefined && hasPermission(role, "kb:draft");
  const shown = editor ? readVersionParam((await searchParams).version) : null;

  const [article, versions, old] = await Promise.all([
    loadArticle(apiGet, id),
    editor ? loadVersions(apiGet, id) : Promise.resolve(null),
    shown ? loadVersion(apiGet, id, shown) : Promise.resolve(null),
  ]);
  if (article.state === "unauthenticated") redirect(loginUrl(path, true));
  if (article.state === "not_found") notFound();

  let content: ReactNode;
  if (article.state !== "ok") {
    content = (
      <p className="form-error" role="alert">
        {article.state === "error" ? article.reason : "The article could not be loaded."}
      </p>
    );
  } else if (!editor) {
    const published = article.data.published;
    content = published ? (
      <VersionView version={published} caption={`Version ${published.number}, published ${when(published.publishedAt)}`} />
    ) : (
      <p className="empty">This article is not published.</p>
    );
  } else {
    const history = versions?.state === "ok" ? versions.data.versions : [];
    content = (
      <div className="kb-layout">
        <div>
          {shown && old?.state === "ok" ? (
            <section className="pane" aria-label={`Version ${shown}`}>
              <VersionView
                version={old.data}
                caption={
                  <>
                    Reading version {shown} ({KB_STATUS_LABELS[old.data.status]}).{" "}
                    <Link href={path}>Back to the editor</Link>
                  </>
                }
              />
            </section>
          ) : (
            <>
              {shown ? <p className="form-error">Version {shown} does not exist.</p> : null}
              <KbEditor article={article.data} csrfToken={session.csrfToken} />
            </>
          )}
        </div>
        <aside className="kb-history" aria-labelledby="history-heading">
          <h2 id="history-heading">Version history</h2>
          {versions?.state === "ok" ? (
            <ol>
              {history.map((v) => (
                <li key={v.number} aria-current={v.number === shown ? "true" : undefined}>
                  <Link href={`${path}?version=${v.number}`}>Version {v.number}</Link>{" "}
                  <span className={`kb-status kb-status--${v.status}`}>{KB_STATUS_LABELS[v.status]}</span>
                  <div className="muted small">
                    Edited by {v.editedBy?.name ?? "—"}, {when(v.editedAt)}
                    {v.publishedAt ? (
                      <>
                        <br />
                        Published {when(v.publishedAt)} by {v.reviewedBy?.name ?? "—"}
                      </>
                    ) : null}
                    {v.reviewNote ? (
                      <>
                        <br />
                        Returned: {v.reviewNote}
                      </>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">History unavailable.</p>
          )}
        </aside>
      </div>
    );
  }

  const title = article.state === "ok" ? article.data.title : "Article";
  return (
    <div className="console">
      <AppHeader session={session} currentPath="/kb" />
      <main id="main" className="page">
        <p className="small">
          <Link href="/kb">← Knowledge base</Link>
        </p>
        <h1>{title}</h1>
        {content}
      </main>
    </div>
  );
}
