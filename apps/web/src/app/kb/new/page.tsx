import { hasPermission } from "@helpharbor/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { AppHeader } from "@/components/app-header";
import { KbEditor } from "@/components/kb-editor";
import { requireSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "New article" };

export default async function NewArticlePage() {
  const session = await requireSession("/kb/new");
  const role = session.activeTenant?.role;
  const allowed = role !== undefined && hasPermission(role, "kb:draft");
  return (
    <div className="console">
      <AppHeader session={session} currentPath="/kb" />
      <main id="main" className="page">
        <p className="small">
          <Link href="/kb">← Knowledge base</Link>
        </p>
        <h1>New article</h1>
        {allowed ? (
          <KbEditor article={null} csrfToken={session.csrfToken} />
        ) : (
          <p className="empty">Only leads and admins write knowledge-base articles.</p>
        )}
      </main>
    </div>
  );
}
