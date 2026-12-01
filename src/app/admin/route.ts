import { readFile } from "fs/promises";
import path from "path";

export const dynamic = "force-dynamic";

/**
 * Serves the standalone Neo-Swiss Admin Console (admin.html) at `/admin`,
 * keeping student-facing `/` completely free of admin UI.
 */
export async function GET() {
  const htmlPath = path.join(process.cwd(), "admin.html");
  const html = await readFile(htmlPath, "utf8");
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
