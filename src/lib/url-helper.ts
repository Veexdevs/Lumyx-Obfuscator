import { NextRequest } from "next/server";

export function getPublicOrigin(req: NextRequest): string {
  const envUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, "");
  }

  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.headers.get("host")?.trim() || "localhost:3000";
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto =
    forwardedProto || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");

  return `${proto}://${host}`;
}

export function buildRawUrls(origin: string, slug: string, scriptKey?: string) {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const query = scriptKey?.trim() ? `?key=${encodeURIComponent(scriptKey.trim())}` : "";
  const rawUrl = `${cleanOrigin}/raw/${encodeURIComponent(slug)}${query}`;
  const loadstring = `loadstring(game:HttpGet("${rawUrl}"))()`;
  const safeLoadstring = `pcall(function() loadstring(game:HttpGet("${rawUrl}", true))() end)`;
  return { rawUrl, loadstring, safeLoadstring };
}
