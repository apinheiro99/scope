export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The release number of the running deploy (vAAAA.MM.NNNNNN); empty outside a tagged deploy.
export function GET() {
  return Response.json({ release: process.env.SCOPE_VERSION || "" });
}
