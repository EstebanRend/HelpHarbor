import { ReportRangeQuerySchema, type ReportRangeQuery } from "@helpharbor/contracts";
import {
  exportFileName,
  isReportKind,
  kbGapsCsv,
  loadKbGaps,
  loadSlaReport,
  slaReportCsv,
  type ReportKind,
  type ReportRead,
} from "@/lib/reports";
import { apiGet } from "@/lib/server-session";

// CSV download of a report. The API decides who may read it (`reports:read`),
// so an agent gets the API's 403 here too; this route only formats the answer.
export const dynamic = "force-dynamic";

const PLAIN = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

function respond<T>(kind: ReportKind, range: ReportRangeQuery, result: ReportRead<T>, csv: (data: T) => string): Response {
  switch (result.state) {
    case "unauthenticated":
      return new Response("Sign in to export reports.\n", { status: 401, headers: PLAIN });
    case "forbidden":
      return new Response("Only leads and admins can export reports.\n", { status: 403, headers: PLAIN });
    case "error":
      return new Response(`${result.reason}\n`, { status: 502, headers: PLAIN });
    case "ok":
      return new Response(csv(result.data), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${exportFileName(kind, range)}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
  }
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind");
  const range = ReportRangeQuerySchema.safeParse({ from: params.get("from") ?? undefined, to: params.get("to") ?? undefined });
  if (!isReportKind(kind) || !range.success) return new Response("Unknown report or invalid period.\n", { status: 400, headers: PLAIN });
  return kind === "sla"
    ? respond(kind, range.data, await loadSlaReport(apiGet, range.data), slaReportCsv)
    : respond(kind, range.data, await loadKbGaps(apiGet, range.data), kbGapsCsv);
}
