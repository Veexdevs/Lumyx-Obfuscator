import { NextRequest, NextResponse } from "next/server";
import { LumyxOptions, obfuscateLuau } from "@/lib/lumyx";
import { createRawScript } from "@/lib/storage";
import { buildRawUrls, getPublicOrigin } from "@/lib/url-helper";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const code = typeof body?.code === "string" ? body.code : "";

    if (!code.trim()) {
      return NextResponse.json(
        { error: "Forneça um código Luau válido para obfuscar." },
        { status: 400 }
      );
    }

    if (code.length > 600_000) {
      return NextResponse.json(
        { error: "O script excede o limite máximo de 600 KB." },
        { status: 413 }
      );
    }

    const options: LumyxOptions = body?.options ?? {};
    const result = obfuscateLuau(code, options);

    let rawInfo = null;
    if (body?.publishRaw) {
      const rawOpts = body?.rawOptions ?? {};
      const scriptKey =
        typeof rawOpts.scriptKey === "string" ? rawOpts.scriptKey.trim() : "";
      const created = await createRawScript({
        slug: typeof rawOpts.slug === "string" ? rawOpts.slug : undefined,
        title:
          typeof rawOpts.title === "string"
            ? rawOpts.title
            : options.fileName || "script.lua",
        obfuscatedCode: result.code,
        preset: result.preset,
        patternStyle: "vm-chacha20",
        executorOnly: Boolean(rawOpts.executorOnly),
        scriptKey,
        expiresIn: rawOpts.expiresIn,
        originalSize: result.metrics.originalBytes,
      });

      const origin = getPublicOrigin(req);
      const urls = buildRawUrls(
        origin,
        created.slug,
        scriptKey,
        options.executionKey
      );
      rawInfo = {
        ...created,
        ...urls,
      };
    }

    return NextResponse.json({
      code: result.code,
      preset: result.preset,
      hasExecutionKey: result.hasExecutionKey,
      metrics: result.metrics,
      raw: rawInfo,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Falha interna ao obfuscar o script.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
