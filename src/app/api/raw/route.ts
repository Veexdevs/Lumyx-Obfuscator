import { NextRequest, NextResponse } from "next/server";
import { createRawScript } from "@/lib/storage";
import { buildRawUrls, getPublicOrigin } from "@/lib/url-helper";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const obfuscatedCode =
      typeof body?.obfuscatedCode === "string" ? body.obfuscatedCode : "";

    if (!obfuscatedCode.trim()) {
      return NextResponse.json(
        { error: "Nenhum código obfuscado fornecido para gerar o link Raw." },
        { status: 400 }
      );
    }

    if (obfuscatedCode.length > 2_000_000) {
      return NextResponse.json(
        { error: "O payload obfuscado excede o limite de 2 MB." },
        { status: 413 }
      );
    }

    const scriptKey =
      typeof body?.scriptKey === "string" ? body.scriptKey.trim() : "";
    const executionKey =
      typeof body?.executionKey === "string" ? body.executionKey.trim() : "";

    const created = await createRawScript({
      slug: typeof body?.slug === "string" ? body.slug : undefined,
      title: typeof body?.title === "string" ? body.title : "script.lua",
      obfuscatedCode,
      preset: typeof body?.preset === "string" ? body.preset : "max",
      patternStyle:
        typeof body?.patternStyle === "string"
          ? body.patternStyle
          : "vm-chacha20",
      executorOnly: Boolean(body?.executorOnly),
      scriptKey,
      expiresIn: body?.expiresIn,
      originalSize:
        typeof body?.originalSize === "number" ? body.originalSize : 0,
    });

    const origin = getPublicOrigin(req);
    const urls = buildRawUrls(origin, created.slug, scriptKey, executionKey);

    return NextResponse.json({
      ...created,
      ...urls,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Erro ao gerar link Raw.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
