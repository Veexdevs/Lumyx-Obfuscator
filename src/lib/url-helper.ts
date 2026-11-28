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

function escapeLuaString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

export function buildRawUrls(
  origin: string,
  slug: string,
  scriptKey?: string,
  executionKey?: string
) {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const query = scriptKey?.trim() ? `?key=${encodeURIComponent(scriptKey.trim())}` : "";
  const rawUrl = `${cleanOrigin}/raw/${encodeURIComponent(slug)}${query}`;
  const cleanExecKey = executionKey?.trim();
  const invokeSuffix = cleanExecKey ? `("${escapeLuaString(cleanExecKey)}")` : "()";
  const loadstring = `loadstring(game:HttpGet("${rawUrl}"))${invokeSuffix}`;
  const safeLoadstring = `pcall(function() loadstring(game:HttpGet("${rawUrl}", true))${invokeSuffix} end)`;
  return { rawUrl, loadstring, safeLoadstring };
}
