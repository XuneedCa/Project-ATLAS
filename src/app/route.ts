import { readFile } from "fs/promises";
import path from "path";

export const dynamic = "force-dynamic";

/**
 * Serves the existing Neo-Swiss single-file UI (index.html) at `/`
 * so both Next.js full-stack mode and standalone file:// preview share one source of truth.
 */
export async function GET() {
  const htmlPath = path.join(process.cwd(), "index.html");
  const html = await readFile(htmlPath, "utf8");
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
