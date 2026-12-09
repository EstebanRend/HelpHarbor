// Liveness probe for the container host. Answers without calling the API, so a
// web instance is not restarted because the API happens to be down.
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok", service: "helpharbor-web" }, { headers: { "cache-control": "no-store" } });
}
