import { verifyDashboardToken } from "../src/dashboard/auth.ts";
import { loadDashboard } from "../src/dashboard/data.ts";
import { renderDashboard, renderDenied } from "../src/dashboard/render.ts";

const headers = {
  "Content-Type": "text/html; charset=utf-8",
  // Особисті дані: не кешувати й не індексувати.
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex",
  "Referrer-Policy": "no-referrer",
};

export async function GET(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get("t");
  if (!verifyDashboardToken(token, Date.now())) {
    return new Response(renderDenied(), { status: 403, headers });
  }
  try {
    return new Response(renderDashboard(await loadDashboard()), { headers });
  } catch (e) {
    console.error(e);
    const message = (e as Error).message.replace(/[<>&]/g, "");
    return new Response(`<!DOCTYPE html><meta charset="utf-8"><p>Не вдалося завантажити дані: ${message}. Онови сторінку за хвилину.</p>`, {
      status: 502,
      headers,
    });
  }
}
