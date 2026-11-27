"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Flame,
  KeyRound,
  Layers,
  Link2,
  Lock,
  RefreshCw,
  Shield,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import {
  LumyxIdentifierStyle,
  LumyxMetrics,
  LumyxPatternStyle,
  LumyxPreset,
  obfuscateLuau,
} from "@/lib/lumyx";

interface HostedRawEntry {
  slug: string;
  title: string;
  rawUrl: string;
  loadstring: string;
  safeLoadstring: string;
  manageToken: string;
  executorOnly: boolean;
  hasKey: boolean;
  createdAt: string;
  expiresAt: string | null;
  obfuscatedSize: number;
  views?: number;
}

const SAMPLE_SCRIPTS: Record<string, { label: string; fileName: string; code: string }> = {
  hub: {
    label: "Roblox Hub",
    fileName: "lumyx_hub.lua",
    code: `-- Lumyx Demo Hub (Roblox Luau)
local Players = game:GetService("Players")
local TweenService = game:GetService("TweenService")
local LocalPlayer = Players.LocalPlayer

local Config = {
    HubName = "Lumyx Quantum Hub",
    Version = "2.0.0",
    DefaultSpeed = 32,
    JumpPower = 75,
}

local function applyBoost(character, mult: number)
    local humanoid = character and character:FindFirstChildOfClass("Humanoid")
    if not humanoid then
        return false
    end
    humanoid.WalkSpeed = Config.DefaultSpeed * mult
    humanoid.JumpPower = Config.JumpPower
    return true
end

if LocalPlayer and LocalPlayer.Character then
    applyBoost(LocalPlayer.Character, 1.25)
end

print("[LUMYX]", Config.HubName, "carregado com sucesso! v" .. Config.Version)`,
  },
  keysystem: {
    label: "Key System",
    fileName: "key_loader.lua",
    code: `-- Sistema de Verificacao Protegido pelo Lumyx
local HttpService = game:GetService("HttpService")

local ValidHashes = {
    ["LMX-VIP-2026"] = true,
    ["VEEXDEVS-PRO"] = true,
}

local function verifyKey(inputKey: string): (boolean, string)
    local cleaned = string.upper(string.gsub(inputKey or "", "%s+", ""))
    if ValidHashes[cleaned] then
        return true, "Acesso VIP liberado!"
    end
    return false, "Key invalida. Adquira no Discord oficial."
end

local ok, msg = verifyKey(...)
print("[KeySystem]", ok, msg)
return ok, msg`,
  },
  luau_modern: {
    label: "Luau Moderno",
    fileName: "combat_module.luau",
    code: `export type WeaponStats = {
    Damage: number,
    FireRate: number,
    Mode: "Auto" | "Burst",
}

local Module = {}
Module.__index = Module

function Module.new(damage: number, mode: "Auto" | "Burst")
    local self = setmetatable({}, Module)
    self.Damage = damage
    self.Mode = mode
    self.Combo = 0
    return self
end

function Module:ComputeBurst(shots: number): number
    local total = 0
    for i = 1, shots do
        if i == 4 and self.Mode == "Burst" then
            continue
        end
        self.Combo += 1
        total += self.Damage + (if self.Combo > 2 then 15 else 5)
    end
    return total
end

local gun = Module.new(40, "Burst")
print("Burst Total:", gun:ComputeBurst(5))
return Module`,
  },
};

const STORAGE_KEY_HISTORY = "lumyx_hosted_raw_v2";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function LumyxStudio() {
  const [activeTab, setActiveTab] = useState<"studio" | "raw-vault" | "api-docs">("studio");

  // Input & Output state
  const [sourceCode, setSourceCode] = useState<string>(SAMPLE_SCRIPTS.hub.code);
  const [fileName, setFileName] = useState<string>("lumyx_hub.lua");
  const [obfuscatedCode, setObfuscatedCode] = useState<string>("");
  const [metrics, setMetrics] = useState<LumyxMetrics | null>(null);

  // Obfuscator settings
  const [preset, setPreset] = useState<LumyxPreset>("lumyx-quantum");
  const [patternStyle, setPatternStyle] = useState<LumyxPatternStyle>("slash-wave");
  const [identifierStyle, setIdentifierStyle] = useState<LumyxIdentifierStyle>("zigzag");
  const [encryptStrings, setEncryptStrings] = useState<boolean>(true);
  const [hideGlobals, setHideGlobals] = useState<boolean>(true);
  const [renameVariables, setRenameVariables] = useState<boolean>(true);
  const [compressPayload, setCompressPayload] = useState<boolean>(true);
  const [antiTamper, setAntiTamper] = useState<boolean>(true);
  const [antiHook, setAntiHook] = useState<boolean>(true);
  const [opaquePredicates, setOpaquePredicates] = useState<boolean>(true);
  const [watermark, setWatermark] = useState<string>(
    "LUMYX OBFUSCATOR v2.0 | /\\/\\/\\ QUANTUM WEAVE VM"
  );

  // Raw Loadstring Hosting settings
  const [customSlug, setCustomSlug] = useState<string>("");
  const [executorOnly, setExecutorOnly] = useState<boolean>(false);
  const [scriptKey, setScriptKey] = useState<string>("");
  const [expiresIn, setExpiresIn] = useState<"never" | "24h" | "7d" | "30d">("never");

  // Latest generated Raw result + saved history
  const [latestRaw, setLatestRaw] = useState<HostedRawEntry | null>(null);
  const [rawHistory, setRawHistory] = useState<HostedRawEntry[]>([]);

  // UI feedback states
  const [isWorking, setIsWorking] = useState<boolean>(false);
  const [isPublishingRaw, setIsPublishingRaw] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [originUrl, setOriginUrl] = useState<string>("https://lumyx-obfuscator.vercel.app");

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Load saved raw links & generate initial preview obfuscation on mount
  useEffect(() => {
    if (typeof window !== "undefined") {
      setOriginUrl(window.location.origin);
      try {
        const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
        if (raw) {
          const parsed = JSON.parse(raw) as HostedRawEntry[];
          if (Array.isArray(parsed)) setRawHistory(parsed);
        }
      } catch {
        // ignore storage errors
      }
    }

    // Instant client-side initial preview so user sees the /\/\/\ look right away!
    try {
      const initial = obfuscateLuau(SAMPLE_SCRIPTS.hub.code, {
        preset: "lumyx-quantum",
        patternStyle: "slash-wave",
        identifierStyle: "zigzag",
      });
      setObfuscatedCode(initial.code);
      setMetrics(initial.metrics);
    } catch {
      // ignore
    }
  }, []);

  function saveHistory(next: HostedRawEntry[]) {
    setRawHistory(next);
    try {
      localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(next.slice(0, 50)));
    } catch {
      // ignore
    }
  }

  async function copyText(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 2000);
    } catch {
      // fallback
    }
  }

  function handlePresetSelect(nextPreset: LumyxPreset) {
    setPreset(nextPreset);
    if (nextPreset === "lumyx-swift") {
      setPatternStyle("slash-pulse");
      setHideGlobals(false);
      setAntiHook(false);
      setOpaquePredicates(false);
    } else if (nextPreset === "lumyx-quantum") {
      setPatternStyle("slash-wave");
      setHideGlobals(true);
      setAntiHook(true);
      setOpaquePredicates(true);
    } else if (nextPreset === "lumyx-phantom") {
      setPatternStyle("slash-wave");
      setHideGlobals(true);
      setAntiHook(true);
      setOpaquePredicates(true);
    }
  }

  function handleObfuscateLocal(): string | null {
    setErrorMsg(null);
    if (!sourceCode.trim()) {
      setErrorMsg("Cole ou envie um script Luau antes de obfuscar.");
      return null;
    }

    setIsWorking(true);
    try {
      const result = obfuscateLuau(sourceCode, {
        preset,
        patternStyle,
        identifierStyle,
        fileName,
        watermark,
        encryptStrings,
        hideGlobals,
        renameVariables,
        compressPayload,
        antiTamper,
        antiHook,
        opaquePredicates,
      });
      setObfuscatedCode(result.code);
      setMetrics(result.metrics);
      return result.code;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erro ao obfuscar o código Luau."
      );
      return null;
    } finally {
      setIsWorking(false);
    }
  }

  async function handleObfuscateAndGenerateRaw() {
    setErrorMsg(null);
    if (!sourceCode.trim()) {
      setErrorMsg("Cole ou envie um script Luau antes de gerar o Loadstring Raw.");
      return;
    }

    setIsPublishingRaw(true);
    try {
      // Obfuscate locally first for instant UI update, then publish via /api/raw
      const freshCode = handleObfuscateLocal();
      if (!freshCode) return;

      const res = await fetch("/api/raw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: customSlug.trim() || undefined,
          title: fileName || "script.lua",
          obfuscatedCode: freshCode,
          preset,
          patternStyle,
          executorOnly,
          scriptKey: scriptKey.trim() || undefined,
          expiresIn,
          originalSize: new TextEncoder().encode(sourceCode).length,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Falha ao hospedar o Loadstring Raw.");
      }

      const entry: HostedRawEntry = {
        slug: data.slug,
        title: data.title,
        rawUrl: data.rawUrl,
        loadstring: data.loadstring,
        safeLoadstring: data.safeLoadstring,
        manageToken: data.manageToken,
        executorOnly: data.executorOnly,
        hasKey: data.hasKey,
        createdAt: data.createdAt,
        expiresAt: data.expiresAt,
        obfuscatedSize: data.obfuscatedSize,
        views: 0,
      };

      setLatestRaw(entry);
      setCustomSlug("");
      saveHistory([entry, ...rawHistory.filter((x) => x.slug !== entry.slug)]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Falha ao publicar Loadstring Raw."
      );
    } finally {
      setIsPublishingRaw(false);
    }
  }

  async function handlePublishExistingObfuscated() {
    if (!obfuscatedCode.trim()) {
      await handleObfuscateAndGenerateRaw();
      return;
    }

    setErrorMsg(null);
    setIsPublishingRaw(true);
    try {
      const res = await fetch("/api/raw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: customSlug.trim() || undefined,
          title: fileName || "script.lua",
          obfuscatedCode,
          preset,
          patternStyle,
          executorOnly,
          scriptKey: scriptKey.trim() || undefined,
          expiresIn,
          originalSize: new TextEncoder().encode(sourceCode).length,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Falha ao hospedar o Loadstring Raw.");
      }

      const entry: HostedRawEntry = {
        slug: data.slug,
        title: data.title,
        rawUrl: data.rawUrl,
        loadstring: data.loadstring,
        safeLoadstring: data.safeLoadstring,
        manageToken: data.manageToken,
        executorOnly: data.executorOnly,
        hasKey: data.hasKey,
        createdAt: data.createdAt,
        expiresAt: data.expiresAt,
        obfuscatedSize: data.obfuscatedSize,
        views: 0,
      };

      setLatestRaw(entry);
      setCustomSlug("");
      saveHistory([entry, ...rawHistory.filter((x) => x.slug !== entry.slug)]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erro ao publicar código atual no Raw."
      );
    } finally {
      setIsPublishingRaw(false);
    }
  }

  async function refreshRawViews(slug: string) {
    try {
      const res = await fetch(`/api/raw/${encodeURIComponent(slug)}?meta=1`);
      if (!res.ok) return;
      const meta = await res.json();
      const updated = rawHistory.map((item) =>
        item.slug === slug ? { ...item, views: Number(meta.views) || 0 } : item
      );
      saveHistory(updated);
      if (latestRaw?.slug === slug) {
        setLatestRaw({ ...latestRaw, views: Number(meta.views) || 0 });
      }
    } catch {
      // ignore
    }
  }

  async function deleteRawItem(item: HostedRawEntry) {
    try {
      const res = await fetch(`/api/raw/${encodeURIComponent(item.slug)}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${item.manageToken}`,
        },
      });
      if (res.ok || res.status === 404) {
        const filtered = rawHistory.filter((x) => x.slug !== item.slug);
        saveHistory(filtered);
        if (latestRaw?.slug === item.slug) {
          setLatestRaw(null);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err?.error || "Não foi possível excluir o link Raw.");
      }
    } catch {
      setErrorMsg("Erro de conexão ao remover link Raw.");
    }
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setSourceCode(reader.result);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  function handleDownloadObfuscated() {
    if (!obfuscatedCode) return;
    const cleanBase = fileName.replace(/\.(lua|luau|txt)$/i, "") || "script";
    const outName = `Lumyx_${cleanBase}.lua`;
    const blob = new Blob([obfuscatedCode], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = outName;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Top Header */}
      <header className="sticky top-0 z-40 backdrop-blur-xl bg-[#05060b]/85 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-violet-600 via-purple-600 to-cyan-500 p-[1px] shadow-lg shadow-violet-600/25">
              <div className="w-full h-full rounded-[11px] bg-[#070912] flex items-center justify-center font-mono text-xs font-black tracking-tighter text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-cyan-300">
                /\/\
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-extrabold tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-white via-violet-200 to-cyan-300">
                  LUMYX
                </span>
                <span className="text-[10px] font-mono uppercase tracking-widest px-2 py-0.5 rounded-full bg-violet-500/15 text-violet-300 border border-violet-500/30">
                  v2.0 Quantum VM
                </span>
              </div>
              <p className="text-[11px] text-slate-400 hidden sm:block">
                Obfuscador Luau Forte, Leve &amp; Gerador de Loadstring Raw · Veexdevs
              </p>
            </div>
          </div>

          {/* Navigation Tabs */}
          <nav className="flex items-center gap-1 bg-[#0b0e17] p-1 rounded-xl border border-slate-800/90">
            <button
              onClick={() => setActiveTab("studio")}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === "studio"
                  ? "bg-gradient-to-r from-violet-600 to-cyan-600 text-white shadow-md shadow-violet-600/25"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Obfuscador</span>
            </button>
            <button
              onClick={() => setActiveTab("raw-vault")}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === "raw-vault"
                  ? "bg-gradient-to-r from-violet-600 to-cyan-600 text-white shadow-md shadow-violet-600/25"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>Links Raw</span>
              {rawHistory.length > 0 && (
                <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-white/15 text-[10px]">
                  {rawHistory.length}
                </span>
              )}
            </button>
            <button
              onClick={() => setActiveTab("api-docs")}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === "api-docs"
                  ? "bg-gradient-to-r from-violet-600 to-cyan-600 text-white shadow-md shadow-violet-600/25"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>API</span>
            </button>
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
        {activeTab === "studio" && (
          <div className="space-y-6">
            {/* Hero Banner */}
            <div className="relative overflow-hidden rounded-2xl border border-slate-800/90 bg-gradient-to-br from-[#0b0f1d] via-[#090c16] to-[#0b1322] p-5 sm:p-6 shadow-2xl">
              <div className="absolute -right-8 -top-8 font-mono text-[11px] leading-4 text-violet-400/10 select-none pointer-events-none whitespace-pre">
                {`/\\/\\/\\//\\/\\/\\\\//\\/\\/\\//\\/\\\\//\\/\\/\\\n\\/\\//\\/\\/\\//\\/\\\\//\\/\\/\\\\//\\/\\/\\//\\\n/\\/\\\\//\\/\\/\\//\\/\\\\//\\/\\/\\\\//\\/\\/\\/`}
              </div>
              <div className="relative flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div>
                  <div className="inline-flex items-center gap-2 text-xs font-mono text-cyan-400 mb-1.5">
                    <Shield className="w-3.5 h-3.5" />
                    <span>/\/\/\ RLL-2 QUANTUM WEAVE · BPE LOSSLESS · EXECUÇÃO ULTRA-RÁPIDA</span>
                  </div>
                  <h1 className="text-xl sm:text-2xl font-extrabold text-white tracking-tight">
                    Proteja seus scripts Luau com assinatura visual{" "}
                    <span className="font-mono text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-cyan-400">
                      /\/\/\
                    </span>{" "}
                    e Loadstring Raw instantâneo
                  </h1>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={handleObfuscateLocal}
                    disabled={isWorking || isPublishingRaw}
                    className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-700/90 border border-slate-700 text-slate-100 text-xs sm:text-sm font-semibold transition-all disabled:opacity-50"
                  >
                    <Cpu className="w-4 h-4 text-cyan-400" />
                    <span>{isWorking ? "Obfuscando..." : "Apenas Obfuscar"}</span>
                  </button>

                  <button
                    onClick={handleObfuscateAndGenerateRaw}
                    disabled={isWorking || isPublishingRaw}
                    className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-violet-600 via-purple-600 to-cyan-600 hover:from-violet-500 hover:to-cyan-500 text-white text-xs sm:text-sm font-bold shadow-lg shadow-violet-600/30 transition-all disabled:opacity-50"
                  >
                    <Zap className="w-4 h-4" />
                    <span>
                      {isPublishingRaw
                        ? "Gerando Loadstring Raw..."
                        : "Obfuscar + Gerar Loadstring Raw"}
                    </span>
                  </button>
                </div>
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-xl border border-red-500/40 bg-red-950/40 px-4 py-3 text-sm text-red-200 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <ShieldAlert className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
                <button
                  onClick={() => setErrorMsg(null)}
                  className="text-xs text-red-300 hover:text-white"
                >
                  Fechar
                </button>
              </div>
            )}

            {/* Instant Generated Loadstring Banner (shown whenever a Raw link is created!) */}
            {latestRaw && (
              <div className="rounded-2xl border border-emerald-500/35 bg-gradient-to-r from-emerald-950/35 via-[#0b1220] to-cyan-950/30 p-5 shadow-xl space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
                    <h2 className="text-sm font-bold text-emerald-300 uppercase tracking-wider">
                      Loadstring Raw Gerado &amp; Pronto para Execução!
                    </h2>
                    {latestRaw.executorOnly && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-500/40 text-violet-300 font-semibold">
                        Executor Shield Ativo
                      </span>
                    )}
                    {latestRaw.hasKey && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 font-semibold">
                        Protegido por Key
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <a
                      href={latestRaw.rawUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs text-cyan-300 hover:text-cyan-200 bg-cyan-500/10 border border-cyan-500/30 px-3 py-1.5 rounded-lg transition"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Abrir URL Raw</span>
                    </a>
                  </div>
                </div>

                {/* Primary Roblox Loadstring Box */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
                  <div className="lg:col-span-9 bg-[#05070d] border border-slate-800 rounded-xl px-4 py-3 font-mono text-xs sm:text-sm text-emerald-200 overflow-x-auto whitespace-nowrap">
                    {latestRaw.loadstring}
                  </div>
                  <div className="lg:col-span-3 flex gap-2">
                    <button
                      onClick={() => copyText("latest-ls", latestRaw.loadstring)}
                      className="flex-1 flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow-lg shadow-emerald-600/20"
                    >
                      {copiedId === "latest-ls" ? (
                        <>
                          <Check className="w-4 h-4" />
                          <span>Copiado!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4" />
                          <span>Copiar Loadstring</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 pt-1">
                  <span>
                    URL Raw Direta:{" "}
                    <code className="text-slate-300 font-mono">{latestRaw.rawUrl}</code>
                  </span>
                  <button
                    onClick={() => copyText("latest-safe", latestRaw.safeLoadstring)}
                    className="text-cyan-400 hover:text-cyan-300 font-medium inline-flex items-center gap-1"
                  >
                    {copiedId === "latest-safe" ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Modo pcall copiado!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copiar versão com pcall(...)</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Protection Presets + Pattern Selector Bar */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Presets */}
              <div className="lg:col-span-7 rounded-2xl border border-slate-800/90 bg-[#0b0e17]/90 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-violet-400" />
                    Nível de Arquitetura Lumyx VM
                  </span>
                  <span className="text-[11px] font-mono text-slate-500">
                    100% Compatível Luau / Roblox
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <button
                    onClick={() => handlePresetSelect("lumyx-quantum")}
                    className={`text-left p-3 rounded-xl border transition-all ${
                      preset === "lumyx-quantum"
                        ? "border-violet-500 bg-violet-500/10 shadow-md shadow-violet-500/10"
                        : "border-slate-800 bg-[#070911] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-bold text-white">Quantum /\/\/\</span>
                      <Flame className="w-3.5 h-3.5 text-violet-400" />
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug">
                      Forte, leve e lindo. VM 6 estados + BPE + Anti-Hook + RLL-2 puro.
                    </p>
                  </button>

                  <button
                    onClick={() => handlePresetSelect("lumyx-swift")}
                    className={`text-left p-3 rounded-xl border transition-all ${
                      preset === "lumyx-swift"
                        ? "border-cyan-500 bg-cyan-500/10 shadow-md shadow-cyan-500/10"
                        : "border-slate-800 bg-[#070911] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-bold text-white">Swift Ultra-Leve</span>
                      <Zap className="w-3.5 h-3.5 text-cyan-400" />
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug">
                      Tamanho mínimo (2.5x menor) e execução &lt;0.3ms para scripts grandes.
                    </p>
                  </button>

                  <button
                    onClick={() => handlePresetSelect("lumyx-phantom")}
                    className={`text-left p-3 rounded-xl border transition-all ${
                      preset === "lumyx-phantom"
                        ? "border-fuchsia-500 bg-fuchsia-500/10 shadow-md shadow-fuchsia-500/10"
                        : "border-slate-800 bg-[#070911] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-bold text-white">Phantom Dual-VM</span>
                      <Lock className="w-3.5 h-3.5 text-fuchsia-400" />
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug">
                      Dupla VM polimórfica aninhada + câmaras decoy contra reverse.
                    </p>
                  </button>
                </div>
              </div>

              {/* Aesthetic Pattern & Homoglyph Style */}
              <div className="lg:col-span-5 rounded-2xl border border-slate-800/90 bg-[#0b0e17]/90 p-4 space-y-3">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                  <Code2 className="w-3.5 h-3.5 text-cyan-400" />
                  Estética das Sequências Obfuscadas
                </span>

                <div className="grid grid-cols-3 gap-2">
                  <button
                    onClick={() => setPatternStyle("slash-wave")}
                    className={`p-2.5 rounded-xl border text-center transition ${
                      patternStyle === "slash-wave"
                        ? "border-violet-500 bg-violet-500/15 text-white"
                        : "border-slate-800 bg-[#070911] text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <div className="font-mono text-xs font-bold text-violet-300">/\/\/\</div>
                    <div className="text-[10px] mt-0.5">Slash Wave</div>
                  </button>

                  <button
                    onClick={() => setPatternStyle("slash-pulse")}
                    className={`p-2.5 rounded-xl border text-center transition ${
                      patternStyle === "slash-pulse"
                        ? "border-cyan-500 bg-cyan-500/15 text-white"
                        : "border-slate-800 bg-[#070911] text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <div className="font-mono text-xs font-bold text-cyan-300">/\|!/\</div>
                    <div className="text-[10px] mt-0.5">Blade Leve</div>
                  </button>

                  <button
                    onClick={() => setPatternStyle("chevron-prism")}
                    className={`p-2.5 rounded-xl border text-center transition ${
                      patternStyle === "chevron-prism"
                        ? "border-fuchsia-500 bg-fuchsia-500/15 text-white"
                        : "border-slate-800 bg-[#070911] text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <div className="font-mono text-xs font-bold text-fuchsia-300">/\&#60;&#62;\/</div>
                    <div className="text-[10px] mt-0.5">Chevron</div>
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-[11px] text-slate-400">Variáveis quase iguais:</span>
                  <div className="flex gap-1.5">
                    {(
                      [
                        { id: "zigzag", label: "vVvVwV" },
                        { id: "barcode", label: "_lIl1lI" },
                        { id: "binary", label: "_O0O0Q" },
                      ] as const
                    ).map((st) => (
                      <button
                        key={st.id}
                        onClick={() => setIdentifierStyle(st.id)}
                        className={`px-2.5 py-1 rounded-lg font-mono text-[11px] border transition ${
                          identifierStyle === st.id
                            ? "border-violet-500/70 bg-violet-500/20 text-violet-200"
                            : "border-slate-800 bg-[#070911] text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Dual Editor Workspace: Left Input Luau | Right Output /\/\/\ */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Input Editor Card */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/95 flex flex-col overflow-hidden shadow-xl">
                <div className="px-4 py-3 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 bg-[#080b13]">
                  <div className="flex items-center gap-2">
                    <FileCode2 className="w-4 h-4 text-violet-400" />
                    <input
                      type="text"
                      value={fileName}
                      onChange={(e) => setFileName(e.target.value)}
                      className="bg-transparent text-xs font-mono font-semibold text-slate-200 focus:outline-none border-b border-transparent focus:border-violet-500 px-1 py-0.5 w-36"
                      aria-label="Nome do arquivo"
                    />
                    <span className="text-[11px] font-mono text-slate-500">
                      ({formatBytes(new TextEncoder().encode(sourceCode).length)})
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {Object.entries(SAMPLE_SCRIPTS).map(([key, tpl]) => (
                      <button
                        key={key}
                        onClick={() => {
                          setSourceCode(tpl.code);
                          setFileName(tpl.fileName);
                        }}
                        className="px-2 py-1 rounded-md text-[11px] bg-slate-800/70 hover:bg-slate-700/80 text-slate-300 transition"
                      >
                        {tpl.label}
                      </button>
                    ))}

                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".lua,.luau,.txt"
                      onChange={handleFileUpload}
                      className="hidden"
                    />
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] bg-violet-600/20 hover:bg-violet-600/30 border border-violet-500/30 text-violet-300 font-medium transition"
                    >
                      <Upload className="w-3 h-3" />
                      <span>Arquivo</span>
                    </button>
                  </div>
                </div>

                <textarea
                  value={sourceCode}
                  onChange={(e) => setSourceCode(e.target.value)}
                  spellCheck={false}
                  placeholder="-- Cole seu script Luau / Roblox aqui..."
                  className="w-full h-[380px] p-4 bg-[#05070d] font-mono text-xs sm:text-[13px] leading-relaxed text-slate-200 placeholder-slate-600 resize-none focus:outline-none"
                />
              </div>

              {/* Obfuscated Output Card */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/95 flex flex-col overflow-hidden shadow-xl">
                <div className="px-4 py-3 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 bg-[#080b13]">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-cyan-400" />
                    <span className="text-xs font-bold text-slate-200">
                      Saída Lumyx Obfuscada
                    </span>
                    {metrics && (
                      <span className="text-[11px] font-mono text-cyan-400">
                        ({formatBytes(metrics.obfuscatedBytes)} · {metrics.elapsedMs}ms)
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => copyText("obf-out", obfuscatedCode)}
                      disabled={!obfuscatedCode}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium transition disabled:opacity-40"
                    >
                      {copiedId === "obf-out" ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-400" />
                          <span className="text-emerald-300">Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Copiar</span>
                        </>
                      )}
                    </button>

                    <button
                      onClick={handleDownloadObfuscated}
                      disabled={!obfuscatedCode}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/30 text-cyan-300 font-medium transition disabled:opacity-40"
                    >
                      <Download className="w-3 h-3" />
                      <span>Baixar .lua</span>
                    </button>
                  </div>
                </div>

                <textarea
                  value={obfuscatedCode}
                  readOnly
                  spellCheck={false}
                  placeholder="-- O código obfuscado /\/\/\ aparecerá aqui..."
                  className="w-full h-[380px] p-4 bg-[#05070d] font-mono text-[12px] leading-relaxed text-cyan-200/90 placeholder-slate-600 resize-none focus:outline-none"
                />
              </div>
            </div>

            {/* Metrics Bar */}
            {metrics && (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Tempo de Build
                  </div>
                  <div className="text-sm font-mono font-bold text-emerald-400 mt-0.5">
                    {metrics.elapsedMs} ms
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Compressão BPE
                  </div>
                  <div className="text-sm font-mono font-bold text-cyan-400 mt-0.5">
                    -{metrics.compressionSavedPct}% ({metrics.bpeRulesCount} regras)
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Strings no Cofre
                  </div>
                  <div className="text-sm font-mono font-bold text-violet-300 mt-0.5">
                    {metrics.encryptedStringsCount} protegidas
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Globais Ocultos
                  </div>
                  <div className="text-sm font-mono font-bold text-fuchsia-300 mt-0.5">
                    {metrics.hiddenGlobalsCount} proxies
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Locais Renomeados
                  </div>
                  <div className="text-sm font-mono font-bold text-slate-200 mt-0.5">
                    {metrics.renamedLocalsCount} homóglifos
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800/80 bg-[#0b0e17]/80 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Estados da VM
                  </div>
                  <div className="text-sm font-mono font-bold text-amber-300 mt-0.5">
                    {metrics.vmStatesCount} polimórficos
                  </div>
                </div>
              </div>
            )}

            {/* Bottom Settings Grid: Left Advanced Security | Right Raw Loadstring Configuration */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Advanced VM Security Toggles */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/90 p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Shield className="w-4 h-4 text-violet-400" />
                  <h3 className="text-sm font-bold text-white">
                    Camadas Avançadas de Segurança Luau
                  </h3>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {[
                    {
                      label: "Cofre Polimórfico de Strings",
                      checked: encryptStrings,
                      set: setEncryptStrings,
                    },
                    {
                      label: "Ocultar Globais (game, Players)",
                      checked: hideGlobals,
                      set: setHideGlobals,
                    },
                    {
                      label: "Renomear Locais (vVvVwVv)",
                      checked: renameVariables,
                      set: setRenameVariables,
                    },
                    {
                      label: "Compressão Lossless BPE",
                      checked: compressPayload,
                      set: setCompressPayload,
                    },
                    {
                      label: "Anti-Tamper Key-Binding",
                      checked: antiTamper,
                      set: setAntiTamper,
                    },
                    {
                      label: "Anti-Hook [C] (loadstring)",
                      checked: antiHook,
                      set: setAntiHook,
                    },
                    {
                      label: "Predicados Opacos & Decoys",
                      checked: opaquePredicates,
                      set: setOpaquePredicates,
                    },
                  ].map((opt) => (
                    <label
                      key={opt.label}
                      className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-[#070911] border border-slate-800/90 cursor-pointer hover:border-slate-700 transition"
                    >
                      <span className="text-slate-300">{opt.label}</span>
                      <input
                        type="checkbox"
                        checked={opt.checked}
                        onChange={(e) => opt.set(e.target.checked)}
                        className="w-4 h-4 accent-violet-500 rounded cursor-pointer"
                      />
                    </label>
                  ))}
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">
                    Watermark / Assinatura no Topo do Arquivo
                  </label>
                  <input
                    type="text"
                    value={watermark}
                    onChange={(e) => setWatermark(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-[#070911] border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-violet-500"
                  />
                </div>
              </div>

              {/* Raw Loadstring Generator Options */}
              <div className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/90 p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Link2 className="w-4 h-4 text-cyan-400" />
                    <h3 className="text-sm font-bold text-white">
                      Configurar Hospedagem Loadstring Raw
                    </h3>
                  </div>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/25">
                    game:HttpGet Pronto
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Slug Personalizado (opcional)
                    </label>
                    <input
                      type="text"
                      value={customSlug}
                      onChange={(e) => setCustomSlug(e.target.value)}
                      placeholder="ex: lumyx-aim-v2"
                      className="w-full px-3 py-2 rounded-xl bg-[#070911] border border-slate-800 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Expiração do Link Raw
                    </label>
                    <select
                      value={expiresIn}
                      onChange={(e) =>
                        setExpiresIn(e.target.value as "never" | "24h" | "7d" | "30d")
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#070911] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
                    >
                      <option value="never">Permanente (Sem expiração)</option>
                      <option value="24h">24 Horas</option>
                      <option value="7d">7 Dias</option>
                      <option value="30d">30 Dias</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1 flex items-center gap-1">
                      <KeyRound className="w-3 h-3 text-amber-400" />
                      Key de Acesso na URL (opcional)
                    </label>
                    <input
                      type="text"
                      value={scriptKey}
                      onChange={(e) => setScriptKey(e.target.value)}
                      placeholder="Deixe vazio para público"
                      className="w-full px-3 py-2 rounded-xl bg-[#070911] border border-slate-800 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <label className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#070911] border border-slate-800 cursor-pointer hover:border-slate-700 transition">
                    <div>
                      <div className="text-xs font-semibold text-slate-200">
                        Executor Shield
                      </div>
                      <div className="text-[10px] text-slate-500">
                        Oculta código no navegador
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={executorOnly}
                      onChange={(e) => setExecutorOnly(e.target.checked)}
                      className="w-4 h-4 accent-cyan-500 rounded cursor-pointer"
                    />
                  </label>
                </div>

                <button
                  onClick={handlePublishExistingObfuscated}
                  disabled={isPublishingRaw}
                  className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-cyan-200 text-xs font-bold transition disabled:opacity-50"
                >
                  <Link2 className="w-4 h-4" />
                  <span>
                    {isPublishingRaw
                      ? "Hospedando Raw..."
                      : "Hospedar Código Obfuscado Atual & Gerar Loadstring"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: MY HOSTED RAW LOADSTRINGS */}
        {activeTab === "raw-vault" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-white">
                  Meus Links Loadstring Raw
                </h2>
                <p className="text-xs text-slate-400">
                  Gerencie os scripts obfuscados hospedados na nuvem prontos para{" "}
                  <code className="font-mono text-cyan-300">
                    loadstring(game:HttpGet(...))()
                  </code>
                </p>
              </div>
              <button
                onClick={() => setActiveTab("studio")}
                className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold transition"
              >
                + Novo Loadstring Raw
              </button>
            </div>

            {rawHistory.length === 0 ? (
              <div className="rounded-2xl border border-slate-800/80 bg-[#0b0e17]/90 p-12 text-center space-y-3">
                <Link2 className="w-10 h-10 text-slate-600 mx-auto" />
                <h3 className="text-base font-bold text-slate-300">
                  Nenhum Loadstring Raw criado ainda
                </h3>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  No aba Obfuscador, clique em{" "}
                  <strong className="text-slate-300">
                    &ldquo;Obfuscar + Gerar Loadstring Raw&rdquo;
                  </strong>{" "}
                  para gerar um link Raw instantâneo já com seu código protegido pelo Lumyx.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {rawHistory.map((item) => (
                  <div
                    key={item.slug}
                    className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/95 p-4 sm:p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span className="px-2.5 py-1 rounded-lg bg-violet-500/15 border border-violet-500/30 font-mono text-xs font-bold text-violet-300">
                          /raw/{item.slug}
                        </span>
                        <span className="text-sm font-bold text-white">
                          {item.title}
                        </span>
                        <span className="text-xs text-slate-500 font-mono">
                          ({formatBytes(item.obfuscatedSize)})
                        </span>
                        {item.executorOnly && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                            Executor Shield
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => refreshRawViews(item.slug)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-xs text-slate-300 transition"
                          title="Atualizar contador de execuções"
                        >
                          <Eye className="w-3.5 h-3.5 text-cyan-400" />
                          <span>{item.views ?? 0} execuções</span>
                          <RefreshCw className="w-3 h-3 ml-0.5 opacity-70" />
                        </button>

                        <a
                          href={item.rawUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-xs text-cyan-300 transition"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Raw</span>
                        </a>

                        <button
                          onClick={() => deleteRawItem(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-950/50 hover:bg-red-900/60 border border-red-500/30 text-xs text-red-300 transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Excluir</span>
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row gap-2">
                      <div className="flex-1 bg-[#05070d] border border-slate-800 rounded-xl px-3.5 py-2.5 font-mono text-xs text-emerald-300 overflow-x-auto whitespace-nowrap">
                        {item.loadstring}
                      </div>
                      <button
                        onClick={() => copyText(`hist-${item.slug}`, item.loadstring)}
                        className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shrink-0 transition"
                      >
                        {copiedId === `hist-${item.slug}` ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Copiado!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copiar Loadstring</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: REST API & DISCORD BOT INTEGRATION */}
        {activeTab === "api-docs" && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-slate-800/90 bg-[#0b0e17]/95 p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Terminal className="w-5 h-5 text-violet-400" />
                <h2 className="text-lg font-bold text-white">
                  API REST Lumyx — Obfuscação + Loadstring Raw Automático
                </h2>
              </div>
              <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
                Integre o Lumyx diretamente no seu Bot do Discord, painel de vendas ou
                pipeline CI/CD. Uma única chamada HTTP obfusca o script Luau com o padrão{" "}
                <code className="text-violet-300 font-mono">/\/\/\</code> e já retorna o{" "}
                <code className="text-emerald-300 font-mono">
                  loadstring(game:HttpGet(...))()
                </code>{" "}
                pronto!
              </p>

              <div className="space-y-2">
                <div className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Endpoint POST /api/obfuscate
                </div>
                <pre className="bg-[#05070d] border border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-200 overflow-x-auto leading-relaxed">
{`curl -X POST "${originUrl}/api/obfuscate" \\
  -H "Content-Type: application/json" \\
  -d '{
    "code": "print(\\"Protected by Lumyx!\\")",
    "publishRaw": true,
    "options": {
      "preset": "lumyx-quantum",
      "patternStyle": "slash-wave",
      "identifierStyle": "zigzag"
    },
    "rawOptions": {
      "title": "meu_hub.lua",
      "executorOnly": false
    }
  }'`}
                </pre>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Resposta JSON
                </div>
                <pre className="bg-[#05070d] border border-slate-800 rounded-xl p-4 font-mono text-xs text-cyan-200 overflow-x-auto leading-relaxed">
{`{
  "code": "--// LUMYX OBFUSCATOR v2.0 ... [=[\\n/\\\\/\\\\/\\\\...\\n]=] ...",
  "preset": "lumyx-quantum",
  "metrics": {
    "originalBytes": 30,
    "obfuscatedBytes": 4210,
    "compressionSavedPct": 41,
    "elapsedMs": 3.8
  },
  "raw": {
    "slug": "xK9mP2qL",
    "rawUrl": "${originUrl}/raw/xK9mP2qL",
    "loadstring": "loadstring(game:HttpGet(\\"${originUrl}/raw/xK9mP2qL\\"))()",
    "manageToken": "..."
  }
}`}
                </pre>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-800/70 py-5 px-4 text-center text-xs text-slate-500">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>
            <strong className="text-slate-300">Lumyx Obfuscator v2.0</strong> · Desenvolvido para alta performance em Luau
          </span>
          <span className="font-mono text-[11px] text-violet-400/70">
            /\/\/\//\/\/\/\\//\/\/\ · Quantum Weave VM
          </span>
        </div>
      </footer>
    </div>
  );
}
