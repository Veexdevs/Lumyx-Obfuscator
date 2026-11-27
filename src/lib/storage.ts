import crypto from "crypto";
import fs from "fs";
import path from "path";

export interface StoredRawScript {
  id: string;
  slug: string;
  title: string;
  obfuscated_code: string;
  preset: string;
  pattern_style: string;
  executor_only: boolean;
  script_key_hash: string | null;
  manage_token_hash: string;
  original_size: number;
  obfuscated_size: number;
  views: number;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateRawScriptInput {
  slug?: string;
  title?: string;
  obfuscatedCode: string;
  preset?: string;
  patternStyle?: string;
  executorOnly?: boolean;
  scriptKey?: string;
  expiresIn?: "never" | "24h" | "7d" | "30d";
  originalSize?: number;
}

export interface CreatedRawScriptOutput {
  slug: string;
  title: string;
  executorOnly: boolean;
  hasKey: boolean;
  manageToken: string;
  expiresAt: string | null;
  createdAt: string;
  obfuscatedSize: number;
}

const SLUG_CHARS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateShortSlug(len = 8): string {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += SLUG_CHARS[bytes[i] % SLUG_CHARS.length];
  }
  return out;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function computeExpiresAt(expiresIn?: string): string | null {
  if (!expiresIn || expiresIn === "never") return null;
  const now = Date.now();
  if (expiresIn === "24h") return new Date(now + 24 * 3600 * 1000).toISOString();
  if (expiresIn === "7d") return new Date(now + 7 * 24 * 3600 * 1000).toISOString();
  if (expiresIn === "30d") return new Date(now + 30 * 24 * 3600 * 1000).toISOString();
  return null;
}

// Local file fallback store for sandbox / offline dev environments
const LOCAL_STORE_PATH = path.join(process.cwd(), ".cache", "lumyx-raw-store.json");

function readLocalStore(): Record<string, StoredRawScript> {
  try {
    if (!fs.existsSync(LOCAL_STORE_PATH)) return {};
    const txt = fs.readFileSync(LOCAL_STORE_PATH, "utf8");
    return JSON.parse(txt) as Record<string, StoredRawScript>;
  } catch {
    return {};
  }
}

function writeLocalStore(data: Record<string, StoredRawScript>): void {
  try {
    const dir = path.dirname(LOCAL_STORE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LOCAL_STORE_PATH, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Ignore read-only filesystem errors on serverless when Supabase is active
  }
}

function getSupabaseConfig(): { url: string; serviceKey: string } | null {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return null;
  return { url: url.replace(/\/+$/, ""), serviceKey };
}

export async function createRawScript(
  input: CreateRawScriptInput
): Promise<CreatedRawScriptOutput> {
  let slug = input.slug?.trim() || generateShortSlug(8);
  if (!/^[a-zA-Z0-9_-]{3,48}$/.test(slug)) {
    throw new Error(
      "O identificador (slug) deve ter entre 3 e 48 caracteres (letras, números, - ou _)."
    );
  }

  const manageToken = crypto.randomBytes(18).toString("base64url");
  const manageTokenHash = sha256Hex(manageToken);
  const scriptKeyClean = input.scriptKey?.trim() || "";
  const scriptKeyHash = scriptKeyClean ? sha256Hex(scriptKeyClean) : null;
  const expiresAt = computeExpiresAt(input.expiresIn);
  const nowIso = new Date().toISOString();
  const obfuscatedSize = Buffer.byteLength(input.obfuscatedCode, "utf8");

  const rowPayload = {
    slug,
    title: (input.title?.trim() || "script.lua").slice(0, 120),
    obfuscated_code: input.obfuscatedCode,
    preset: input.preset || "lumyx-quantum",
    pattern_style: input.patternStyle || "slash-wave",
    executor_only: Boolean(input.executorOnly),
    script_key_hash: scriptKeyHash,
    manage_token_hash: manageTokenHash,
    original_size: input.originalSize ?? 0,
    obfuscated_size: obfuscatedSize,
    expires_at: expiresAt,
  };

  const supa = getSupabaseConfig();
  if (supa) {
    try {
      const res = await fetch(`${supa.url}/rest/v1/raw_scripts`, {
        method: "POST",
        headers: {
          apikey: supa.serviceKey,
          Authorization: `Bearer ${supa.serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(rowPayload),
        signal: AbortSignal.timeout(6000),
      });

      if (res.status === 409) {
        if (input.slug?.trim()) {
          throw new Error(`O slug "${slug}" já está em uso. Escolha outro nome.`);
        }
        // Retry once with a longer random slug
        slug = generateShortSlug(10);
        rowPayload.slug = slug;
        const retry = await fetch(`${supa.url}/rest/v1/raw_scripts`, {
          method: "POST",
          headers: {
            apikey: supa.serviceKey,
            Authorization: `Bearer ${supa.serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "return=representation",
          },
          body: JSON.stringify(rowPayload),
          signal: AbortSignal.timeout(6000),
        });
        if (!retry.ok) {
          const errText = await retry.text();
          throw new Error(`Erro ao salvar Raw no banco: ${errText}`);
        }
      } else if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Erro ao salvar Raw no banco: ${errText}`);
      }

      return {
        slug,
        title: rowPayload.title,
        executorOnly: rowPayload.executor_only,
        hasKey: Boolean(scriptKeyHash),
        manageToken,
        expiresAt,
        createdAt: nowIso,
        obfuscatedSize,
      };
    } catch (err) {
      if (err instanceof Error && err.message.includes("já está em uso")) {
        throw err;
      }
      // Fall through to local store if sandbox blocks external network
    }
  }

  const store = readLocalStore();
  if (store[slug]) {
    if (input.slug?.trim()) {
      throw new Error(`O slug "${slug}" já está em uso. Escolha outro nome.`);
    }
    slug = generateShortSlug(10);
    rowPayload.slug = slug;
  }

  store[slug] = {
    id: crypto.randomUUID(),
    ...rowPayload,
    views: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };
  writeLocalStore(store);

  return {
    slug,
    title: rowPayload.title,
    executorOnly: rowPayload.executor_only,
    hasKey: Boolean(scriptKeyHash),
    manageToken,
    expiresAt,
    createdAt: nowIso,
    obfuscatedSize,
  };
}

export async function getRawScriptBySlug(
  slug: string,
  incrementViews = false
): Promise<StoredRawScript | null> {
  const supa = getSupabaseConfig();
  if (supa) {
    try {
      const url = `${supa.url}/rest/v1/raw_scripts?slug=eq.${encodeURIComponent(slug)}&limit=1`;
      const res = await fetch(url, {
        headers: {
          apikey: supa.serviceKey,
          Authorization: `Bearer ${supa.serviceKey}`,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });

      if (res.ok) {
        const rows = (await res.json()) as StoredRawScript[];
        const item = rows[0] ?? null;
        if (!item) return null;

        if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) {
          return null;
        }

        if (incrementViews) {
          fetch(`${supa.url}/rest/v1/rpc/increment_raw_views`, {
            method: "POST",
            headers: {
              apikey: supa.serviceKey,
              Authorization: `Bearer ${supa.serviceKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ target_slug: slug }),
            signal: AbortSignal.timeout(4000),
          }).catch(() => {});
        }

        return item;
      }
    } catch {
      // Fall through to local store in offline dev sandbox
    }
  }

  const store = readLocalStore();
  const item = store[slug] ?? null;
  if (!item) return null;

  if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) {
    delete store[slug];
    writeLocalStore(store);
    return null;
  }

  if (incrementViews) {
    item.views = (item.views || 0) + 1;
    writeLocalStore(store);
  }

  return item;
}

export async function deleteRawScriptBySlug(
  slug: string,
  manageToken: string
): Promise<boolean> {
  const item = await getRawScriptBySlug(slug, false);
  if (!item) return false;

  const providedHash = sha256Hex(manageToken.trim());
  if (providedHash !== item.manage_token_hash) {
    throw new Error("Token de gerenciamento inválido.");
  }

  const supa = getSupabaseConfig();
  if (supa) {
    try {
      const res = await fetch(
        `${supa.url}/rest/v1/raw_scripts?slug=eq.${encodeURIComponent(slug)}`,
        {
          method: "DELETE",
          headers: {
            apikey: supa.serviceKey,
            Authorization: `Bearer ${supa.serviceKey}`,
          },
          signal: AbortSignal.timeout(6000),
        }
      );
      if (res.ok) return true;
    } catch {
      // Fall through to local store
    }
  }

  const store = readLocalStore();
  if (store[slug]) {
    delete store[slug];
    writeLocalStore(store);
    return true;
  }
  return false;
}
