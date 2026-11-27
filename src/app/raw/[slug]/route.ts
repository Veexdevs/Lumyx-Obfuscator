import { NextRequest, NextResponse } from "next/server";
import {
  deleteRawScriptBySlug,
  getRawScriptBySlug,
  sha256Hex,
} from "@/lib/storage";
import { buildRawUrls, getPublicOrigin } from "@/lib/url-helper";

function isBrowserDocumentRequest(req: NextRequest): boolean {
  const secDest = req.headers.get("sec-fetch-dest")?.toLowerCase() || "";
  const accept = req.headers.get("accept")?.toLowerCase() || "";
  const ua = req.headers.get("user-agent")?.toLowerCase() || "";

  // Roblox & Executor clients send "Roblox/...", "Synapse", or generic non-HTML Accept headers
  if (
    ua.includes("roblox") ||
    ua.includes("synapse") ||
    ua.includes("krnl") ||
    ua.includes("fluxus") ||
    ua.includes("solara") ||
    ua.includes("wave") ||
    ua.includes("delta") ||
    ua.includes("codex") ||
    ua.includes("arceus") ||
    ua.includes("curl") ||
    ua.includes("wget")
  ) {
    return false;
  }

  if (secDest === "document") return true;
  if (accept.includes("text/html")) return true;
  return false;
}

function renderExecutorShieldHtml(params: {
  title: string;
  slug: string;
  loadstring: string;
  views: number;
}): string {
  const safeTitle = params.title
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const safeLoadstring = params.loadstring
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Lumyx Raw Shield — ${safeTitle}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#05060b;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:24px;background-image:radial-gradient(circle at 50% 0%,rgba(139,92,246,0.18),transparent 55%)}
    .card{max-width:620px;width:100%;background:#0b0e17;border:1px solid #1e263d;border-radius:20px;padding:32px;box-shadow:0 24px 80px rgba(0,0,0,0.65)}
    .badge{display:inline-flex;align-items:center;gap:8px;font-size:12px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#a78bfa;background:rgba(139,92,246,0.12);border:1px solid rgba(139,92,246,0.3);padding:6px 12px;border-radius:999px;margin-bottom:18px}
    h1{font-size:24px;font-weight:800;margin-bottom:8px}
    p{color:#94a3b8;font-size:14px;line-height:1.6;margin-bottom:20px}
    .slash{font-family:monospace;color:#38bdf8;opacity:0.45;font-size:12px;letter-spacing:1px;overflow:hidden;white-space:nowrap;margin-bottom:20px;user-select:none}
    .codebox{background:#05060b;border:1px solid #1e293b;border-radius:12px;padding:14px 16px;font-family:ui-monospace,Consolas,monospace;font-size:13px;color:#e2e8f0;word-break:break-all;margin-bottom:16px}
    button{width:100%;padding:12px 18px;border-radius:12px;border:none;background:linear-gradient(135deg,#8b5cf6,#06b6d4);color:#fff;font-weight:700;font-size:14px;cursor:pointer;transition:opacity .15s}
    button:hover{opacity:.92}
    .meta{margin-top:16px;display:flex;justify-content:space-between;font-size:12px;color:#64748b}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">LUMYX EXECUTOR SHIELD ATIVO</div>
    <h1>Acesso Direto pelo Navegador Bloqueado</h1>
    <p>Este script (<strong>${safeTitle}</strong>) está protegido pelo <strong>Lumyx Raw Shield</strong>. O código-fonte obfuscado é entregue exclusivamente para executores Luau / Roblox via <code>game:HttpGet</code>.</p>
    <div class="slash">/\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\//\\/\\/\\</div>
    <div class="codebox" id="ls">${safeLoadstring}</div>
    <button onclick="navigator.clipboard.writeText(document.getElementById('ls').textContent);this.textContent='Loadstring Copiada!'">Copiar Loadstring Luau</button>
    <div class="meta">
      <span>ID: ${params.slug}</span>
      <span>Execuções: ${params.views}</span>
    </div>
  </div>
</body>
</html>`;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const url = new URL(req.url);

  if (url.searchParams.get("meta") === "1") {
    const metaItem = await getRawScriptBySlug(slug, false);
    if (!metaItem) {
      return NextResponse.json(
        { error: "Script Raw não encontrado ou expirado." },
        { status: 404 }
      );
    }
    return NextResponse.json({
      slug: metaItem.slug,
      title: metaItem.title,
      preset: metaItem.preset,
      patternStyle: metaItem.pattern_style,
      executorOnly: metaItem.executor_only,
      hasKey: Boolean(metaItem.script_key_hash),
      views: metaItem.views,
      obfuscatedSize: metaItem.obfuscated_size,
      createdAt: metaItem.created_at,
      expiresAt: metaItem.expires_at,
    });
  }

  const item = await getRawScriptBySlug(slug, false);
  if (!item) {
    return new NextResponse(
      '--// LUMYX RAW: Script nao encontrado ou expirado //--\nwarn("[LUMYX] Script Raw inexistente ou expirado.")\n',
      {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  }

  // Optional Executor-Only Browser Shield
  if (item.executor_only && isBrowserDocumentRequest(req)) {
    const origin = getPublicOrigin(req);
    const { loadstring } = buildRawUrls(
      origin,
      item.slug,
      item.script_key_hash ? "SUA_KEY" : undefined
    );
    return new NextResponse(
      renderExecutorShieldHtml({
        title: item.title,
        slug: item.slug,
        loadstring,
        views: Number(item.views) || 0,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  // Optional Key Verification (?key=...)
  if (item.script_key_hash) {
    const providedKey =
      url.searchParams.get("key")?.trim() ||
      req.headers.get("x-lumyx-key")?.trim() ||
      "";
    if (!providedKey || sha256Hex(providedKey) !== item.script_key_hash) {
      return new NextResponse(
        '--// LUMYX RAW ACCESS DENIED //--\nwarn("[LUMYX] Chave de acesso invalida ou ausente para este Loadstring.")\n',
        {
          status: 403,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        }
      );
    }
  }

  // Increment execution counter asynchronously / atomically
  await getRawScriptBySlug(slug, true);

  return new NextResponse(item.obfuscated_code, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Access-Control-Allow-Origin": "*",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const authHeader = req.headers.get("authorization") || "";
    let token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!token) {
      const body = await req.json().catch(() => ({}));
      token = typeof body?.manageToken === "string" ? body.manageToken : "";
    }

    if (!token) {
      return NextResponse.json(
        { error: "Token de gerenciamento obrigatório." },
        { status: 401 }
      );
    }

    const deleted = await deleteRawScriptBySlug(slug, token);
    if (!deleted) {
      return NextResponse.json(
        { error: "Script Raw não encontrado." },
        { status: 404 }
      );
    }

    return NextResponse.json({ deleted: true, slug });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Erro ao remover script Raw.";
    return NextResponse.json({ error: message }, { status: 403 });
  }
}
