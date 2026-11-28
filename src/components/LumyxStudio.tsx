"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Link2,
  Shield,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { LumyxMetrics, obfuscateLuau } from "@/lib/lumyx";

type TabId = "obfuscate" | "loadstring";
type SecurityMode = "light" | "balanced" | "max";

interface SavedRawItem {
  slug: string;
  title: string;
  rawUrl: string;
  loadstring: string;
  executorOnly: boolean;
  hasKey: boolean;
  manageToken: string;
  obfuscatedSize: number;
  expiresAt: string | null;
  createdAt: string;
}

const STORAGE_KEY = "lumyx_raw_links_v3";

const DEFAULT_SCRIPT = `print("Lumyx VM ChaCha20-AEAD executando instantâneo!")`;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(2)} KB`;
}

export default function LumyxStudio() {
  const [activeTab, setActiveTab] = useState<TabId>("obfuscate");

  // Obfuscator state
  const [inputCode, setInputCode] = useState<string>(DEFAULT_SCRIPT);
  const [fileName, setFileName] = useState<string>("script.lua");
  const [mode, setMode] = useState<SecurityMode>("max");
  const [antiHook, setAntiHook] = useState<boolean>(true);
  const [antiTamper, setAntiTamper] = useState<boolean>(true);
  const [encryptStrings, setEncryptStrings] = useState<boolean>(true);
  const [executionKey, setExecutionKey] = useState<string>("");

  const [outputCode, setOutputCode] = useState<string>("");
  const [metrics, setMetrics] = useState<LumyxMetrics | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Loadstring state
  const [rawInputCode, setRawInputCode] = useState<string>("");
  const [obfuscateBeforeRaw, setObfuscateBeforeRaw] = useState<boolean>(true);
  const [customSlug, setCustomSlug] = useState<string>("");
  const [expiresIn, setExpiresIn] = useState<"never" | "24h" | "7d" | "30d">("never");
  const [scriptKey, setScriptKey] = useState<string>("");
  const [executorOnly, setExecutorOnly] = useState<boolean>(true);
  const [isPublishing, setIsPublishing] = useState<boolean>(false);
  const [latestRaw, setLatestRaw] = useState<SavedRawItem | null>(null);
  const [savedLinks, setSavedLinks] = useState<SavedRawItem[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Initial load: obfuscate default sample + load saved links from localStorage
  useEffect(() => {
    try {
      const res = obfuscateLuau(DEFAULT_SCRIPT, {
        preset: "max",
        antiHook: true,
        antiTamper: true,
        encryptStrings: true,
      });
      setOutputCode(res.code);
      setMetrics(res.metrics);
    } catch {
      // ignore initial
    }

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setSavedLinks(parsed);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const persistLinks = (items: SavedRawItem[]) => {
    setSavedLinks(items);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {
      // ignore quota errors
    }
  };

  const copyText = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleObfuscateOnly = () => {
    setErrorMsg(null);
    if (!inputCode.trim()) {
      setErrorMsg("Cole um código Luau antes de obfuscar.");
      return;
    }

    try {
      const res = obfuscateLuau(inputCode, {
        preset: mode,
        fileName,
        antiHook,
        antiTamper,
        encryptStrings,
        executionKey: executionKey.trim() || undefined,
      });
      setOutputCode(res.code);
      setMetrics(res.metrics);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erro ao compilar o script Luau."
      );
    }
  };

  const handleObfuscateAndGenerateRaw = async () => {
    setErrorMsg(null);
    if (!inputCode.trim()) {
      setErrorMsg("Cole um código Luau antes de gerar o Loadstring.");
      return;
    }

    setIsPublishing(true);
    try {
      const res = await fetch("/api/obfuscate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: inputCode,
          publishRaw: true,
          options: {
            preset: mode,
            fileName,
            antiHook,
            antiTamper,
            encryptStrings,
            executionKey: executionKey.trim() || undefined,
          },
          rawOptions: {
            title: fileName,
            slug: customSlug.trim() || undefined,
            expiresIn,
            scriptKey: scriptKey.trim() || undefined,
            executorOnly,
          },
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Falha ao hospedar Loadstring Raw.");
      }

      setOutputCode(data.code);
      setMetrics(data.metrics);

      if (data.raw) {
        const item: SavedRawItem = {
          slug: data.raw.slug,
          title: data.raw.title || fileName,
          rawUrl: data.raw.rawUrl,
          loadstring: data.raw.loadstring,
          executorOnly: data.raw.executorOnly,
          hasKey: data.raw.hasKey,
          manageToken: data.raw.manageToken,
          obfuscatedSize: data.raw.obfuscatedSize,
          expiresAt: data.raw.expiresAt,
          createdAt: data.raw.createdAt,
        };
        setLatestRaw(item);
        const updated = [
          item,
          ...savedLinks.filter((x) => x.slug !== item.slug),
        ];
        persistLinks(updated);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erro ao gerar Loadstring."
      );
    } finally {
      setIsPublishing(false);
    }
  };

  const handlePublishFromLoadstringTab = async () => {
    setErrorMsg(null);
    const sourceToUse = rawInputCode.trim() || outputCode.trim() || inputCode.trim();
    if (!sourceToUse) {
      setErrorMsg("Cole um script Luau ou obfusque um código primeiro.");
      return;
    }

    setIsPublishing(true);
    try {
      let res: Response;
      if (obfuscateBeforeRaw && rawInputCode.trim()) {
        res = await fetch("/api/obfuscate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: sourceToUse,
            publishRaw: true,
            options: {
              preset: mode,
              fileName,
              antiHook,
              antiTamper,
              encryptStrings,
              executionKey: executionKey.trim() || undefined,
            },
            rawOptions: {
              title: fileName,
              slug: customSlug.trim() || undefined,
              expiresIn,
              scriptKey: scriptKey.trim() || undefined,
              executorOnly,
            },
          }),
        });
      } else {
        let finalCode = sourceToUse;
        if (obfuscateBeforeRaw && !rawInputCode.trim() && !outputCode.trim()) {
          finalCode = obfuscateLuau(sourceToUse, {
            preset: mode,
            antiHook,
            antiTamper,
            encryptStrings,
            executionKey: executionKey.trim() || undefined,
          }).code;
        }
        res = await fetch("/api/raw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            obfuscatedCode: finalCode,
            title: fileName,
            slug: customSlug.trim() || undefined,
            expiresIn,
            scriptKey: scriptKey.trim() || undefined,
            executionKey: executionKey.trim() || undefined,
            executorOnly,
            preset: mode,
            patternStyle: "vm-chacha20",
          }),
        });
      }

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Falha ao criar link Raw.");
      }

      const rawObj = data.raw ?? data;
      if (data.code) {
        setOutputCode(data.code);
        setMetrics(data.metrics);
      }

      const item: SavedRawItem = {
        slug: rawObj.slug,
        title: rawObj.title || fileName,
        rawUrl: rawObj.rawUrl,
        loadstring: rawObj.loadstring,
        executorOnly: rawObj.executorOnly,
        hasKey: rawObj.hasKey,
        manageToken: rawObj.manageToken,
        obfuscatedSize: rawObj.obfuscatedSize,
        expiresAt: rawObj.expiresAt,
        createdAt: rawObj.createdAt,
      };
      setLatestRaw(item);
      setCustomSlug("");
      const updated = [item, ...savedLinks.filter((x) => x.slug !== item.slug)];
      persistLinks(updated);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erro ao criar Loadstring Raw."
      );
    } finally {
      setIsPublishing(false);
    }
  };

  const handleDeleteRaw = async (item: SavedRawItem) => {
    try {
      await fetch(`/api/raw/${encodeURIComponent(item.slug)}`, {
        method: "DELETE",
        headers: {
          "x-manage-token": item.manageToken,
        },
      });
    } catch {
      // remove locally regardless
    }
    const nextList = savedLinks.filter((x) => x.slug !== item.slug);
    persistLinks(nextList);
    if (latestRaw?.slug === item.slug) {
      setLatestRaw(null);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setInputCode(reader.result);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const handleDownloadOutput = () => {
    if (!outputCode) return;
    const base = fileName.replace(/\.(lua|luau|txt)$/i, "") || "script";
    const blob = new Blob([outputCode], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${base}_obf.lua`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen flex flex-col">
      {/* Minimal Header with ONLY 2 Tabs: Obfuscação & Loadstring */}
      <header className="border-b border-zinc-800/80 bg-[#0c0d14]">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-md bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Shield className="w-4 h-4" />
            </div>
            <span className="font-semibold tracking-tight text-sm text-zinc-100">
              Lumyx VM
            </span>
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">
              ChaCha20-Poly1305
            </span>
          </div>

          <nav className="flex items-center gap-1 bg-zinc-900 p-1 rounded-lg border border-zinc-800">
            <button
              type="button"
              onClick={() => {
                setErrorMsg(null);
                setActiveTab("obfuscate");
              }}
              className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition ${
                activeTab === "obfuscate"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Obfuscação
            </button>
            <button
              type="button"
              onClick={() => {
                setErrorMsg(null);
                setActiveTab("loadstring");
              }}
              className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition flex items-center gap-1.5 ${
                activeTab === "loadstring"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Loadstring
              {savedLinks.length > 0 && (
                <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-mono">
                  {savedLinks.length}
                </span>
              )}
            </button>
          </nav>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6 space-y-4">
        {errorMsg && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300">
            {errorMsg}
          </div>
        )}

        {activeTab === "obfuscate" ? (
          <>
            {/* Compact Security Toolbar */}
            <div className="rounded-lg border border-zinc-800 bg-[#0d0f17] p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-zinc-400 mr-1">Proteção:</span>
                  {(
                    [
                      { id: "light", label: "Leve" },
                      { id: "balanced", label: "Padrão" },
                      { id: "max", label: "Máximo (Anti-Dump)" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setMode(item.id)}
                      className={`px-2.5 py-1 rounded text-xs font-medium border transition ${
                        mode === item.id
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                          : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-300">
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={encryptStrings}
                      onChange={(e) => setEncryptStrings(e.target.checked)}
                      className="accent-emerald-500 rounded"
                    />
                    Criptografar Constantes
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={antiHook}
                      onChange={(e) => setAntiHook(e.target.checked)}
                      className="accent-emerald-500 rounded"
                    />
                    Auto-Teste Integridade
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={antiTamper}
                      onChange={(e) => setAntiTamper(e.target.checked)}
                      className="accent-emerald-500 rounded"
                    />
                    Poly1305 AEAD (RFC 8439)
                  </label>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-800/70">
                <KeyRound className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                <span className="text-[11px] text-zinc-400">
                  Chave externa PBKDF2-HMAC-SHA256 (opcional — 0 material de chave embutido):
                </span>
                <input
                  type="text"
                  value={executionKey}
                  onChange={(e) => setExecutionKey(e.target.value)}
                  placeholder="Deixe vazio para execução direta, ou defina uma senha PBKDF2-SHA256..."
                  className="flex-1 min-w-[220px] px-2.5 py-1 rounded border border-zinc-800 bg-[#090a0f] text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-700"
                />
              </div>
            </div>

            {/* Side-by-Side Editors */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Input Panel */}
              <div className="rounded-lg border border-zinc-800 bg-[#0d0f17] flex flex-col overflow-hidden">
                <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between gap-2 bg-zinc-900/40">
                  <div className="flex items-center gap-2 text-xs text-zinc-300 font-medium">
                    <span>Código Luau</span>
                    <span className="text-zinc-500 font-mono">
                      ({formatBytes(new TextEncoder().encode(inputCode).length)})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".lua,.luau,.txt"
                      onChange={handleFileUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] flex items-center gap-1 transition"
                    >
                      <Upload className="w-3 h-3" />
                      Arquivo
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setInputCode("");
                        setOutputCode("");
                        setMetrics(null);
                      }}
                      className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-400 text-[11px] transition"
                    >
                      Limpar
                    </button>
                  </div>
                </div>
                <textarea
                  value={inputCode}
                  onChange={(e) => setInputCode(e.target.value)}
                  spellCheck={false}
                  placeholder="-- Cole seu script Luau aqui..."
                  className="w-full h-80 p-3 bg-transparent font-mono text-xs leading-relaxed text-zinc-200 placeholder:text-zinc-600 focus:outline-none resize-none"
                />
              </div>

              {/* Output Panel */}
              <div className="rounded-lg border border-zinc-800 bg-[#0d0f17] flex flex-col overflow-hidden">
                <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between gap-2 bg-zinc-900/40">
                  <div className="flex items-center gap-2 text-xs text-zinc-300 font-medium">
                    <span>Saída Virtualizada (Sem loadstring)</span>
                    {metrics && (
                      <span className="text-emerald-400 font-mono">
                        ({formatBytes(metrics.obfuscatedBytes)} · {metrics.elapsedMs}ms)
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!outputCode}
                      onClick={() => copyText(outputCode, "out")}
                      className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[11px] flex items-center gap-1 transition"
                    >
                      {copiedId === "out" ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-400" />
                          Copiado
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          Copiar
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!outputCode}
                      onClick={handleDownloadOutput}
                      className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[11px] flex items-center gap-1 transition"
                    >
                      <Download className="w-3 h-3" />
                      .lua
                    </button>
                  </div>
                </div>
                <textarea
                  value={outputCode}
                  readOnly
                  spellCheck={false}
                  placeholder="-- O bytecode virtualizado aparecerá aqui..."
                  className="w-full h-80 p-3 bg-transparent font-mono text-xs leading-relaxed text-emerald-300/90 placeholder:text-zinc-600 focus:outline-none resize-none break-all"
                />
              </div>
            </div>

            {/* Action Buttons + Compact Stats */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleObfuscateOnly}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 transition"
                >
                  <Zap className="w-3.5 h-3.5" />
                  Obfuscar Script
                </button>
                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={handleObfuscateAndGenerateRaw}
                  className="px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 font-medium text-xs flex items-center gap-1.5 transition disabled:opacity-50"
                >
                  <Link2 className="w-3.5 h-3.5 text-emerald-400" />
                  {isPublishing ? "Gerando Loadstring..." : "Obfuscar + Gerar Loadstring"}
                </button>
              </div>

              {metrics && (
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-zinc-400">
                  <span>Bytecode: {formatBytes(metrics.bytecodeBytes)}</span>
                  <span>·</span>
                  <span>Instruções VM: {metrics.instructionsCount}</span>
                  <span>·</span>
                  <span>Opcodes: {metrics.opcodesCount}</span>
                  <span>·</span>
                  <span className="text-emerald-400">ChaCha20-256 + MAC-128</span>
                </div>
              )}
            </div>

            {/* Instant Loadstring Box if generated */}
            {latestRaw && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="text-[11px] text-emerald-300 font-medium">
                    Loadstring Raw pronto para executar:
                  </div>
                  <code className="block text-xs font-mono text-zinc-100 truncate">
                    {latestRaw.loadstring}
                  </code>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => copyText(latestRaw.loadstring, "latest-ls")}
                    className="px-3 py-1.5 rounded bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 transition"
                  >
                    {copiedId === "latest-ls" ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        Copiado
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        Copiar Loadstring
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          /* TAB 2: LOADSTRING */
          <div className="space-y-5">
            <div className="rounded-lg border border-zinc-800 bg-[#0d0f17] p-4 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-zinc-100">
                  Gerar Loadstring Raw
                </h2>
                <label className="flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={obfuscateBeforeRaw}
                    onChange={(e) => setObfuscateBeforeRaw(e.target.checked)}
                    className="accent-emerald-500 rounded"
                  />
                  Obfuscar automaticamente na VM antes de hospedar
                </label>
              </div>

              <textarea
                value={rawInputCode}
                onChange={(e) => setRawInputCode(e.target.value)}
                spellCheck={false}
                placeholder={
                  outputCode
                    ? "-- Opcional: cole um script aqui, ou deixe vazio para usar o código atual da aba Obfuscação..."
                    : "-- Cole seu script Luau aqui para gerar o Loadstring..."
                }
                className="w-full h-40 p-3 rounded-md border border-zinc-800 bg-[#090a0f] font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-700 resize-none"
              />

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    Slug personalizado (opcional)
                  </label>
                  <input
                    type="text"
                    value={customSlug}
                    onChange={(e) => setCustomSlug(e.target.value)}
                    placeholder="ex: meu-script"
                    className="w-full px-2.5 py-1.5 rounded border border-zinc-800 bg-[#090a0f] text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-700"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    Expiração
                  </label>
                  <select
                    value={expiresIn}
                    onChange={(e) =>
                      setExpiresIn(
                        e.target.value as "never" | "24h" | "7d" | "30d"
                      )
                    }
                    className="w-full px-2.5 py-1.5 rounded border border-zinc-800 bg-[#090a0f] text-xs text-zinc-200 focus:outline-none focus:border-zinc-700"
                  >
                    <option value="never">Permanente</option>
                    <option value="24h">24 Horas</option>
                    <option value="7d">7 Dias</option>
                    <option value="30d">30 Dias</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    Key de acesso na URL (opcional)
                  </label>
                  <input
                    type="text"
                    value={scriptKey}
                    onChange={(e) => setScriptKey(e.target.value)}
                    placeholder="ex: senha123"
                    className="w-full px-2.5 py-1.5 rounded border border-zinc-800 bg-[#090a0f] text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-700"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={executorOnly}
                    onChange={(e) => setExecutorOnly(e.target.checked)}
                    className="accent-emerald-500 rounded"
                  />
                  Bloquear visualização em navegador (permitir apenas Executor Roblox)
                </label>

                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={handlePublishFromLoadstringTab}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 transition"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  {isPublishing ? "Hospedando..." : "Gerar Loadstring"}
                </button>
              </div>

              {latestRaw && (
                <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <code className="text-xs font-mono text-emerald-200 break-all">
                    {latestRaw.loadstring}
                  </code>
                  <button
                    type="button"
                    onClick={() => copyText(latestRaw.loadstring, "tab-ls")}
                    className="px-3 py-1.5 rounded bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 shrink-0 transition"
                  >
                    {copiedId === "tab-ls" ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        Copiado
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        Copiar
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Saved Raw Links */}
            <div className="rounded-lg border border-zinc-800 bg-[#0d0f17] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-zinc-800 flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">
                  Links Loadstring Gerados ({savedLinks.length})
                </span>
              </div>

              {savedLinks.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-500">
                  Nenhum Loadstring gerado ainda.
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/80">
                  {savedLinks.map((item) => (
                    <div
                      key={item.slug}
                      className="p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-mono font-semibold text-zinc-100">
                            /raw/{item.slug}
                          </span>
                          <span className="text-zinc-500 font-mono">
                            ({formatBytes(item.obfuscatedSize)})
                          </span>
                          {item.executorOnly && (
                            <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-emerald-400 text-[10px]">
                              Só Executor
                            </span>
                          )}
                        </div>
                        <code className="block text-[11px] font-mono text-zinc-400 truncate">
                          {item.loadstring}
                        </code>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            copyText(item.loadstring, `ls-${item.slug}`)
                          }
                          className="px-2.5 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs flex items-center gap-1 transition"
                        >
                          {copiedId === `ls-${item.slug}` ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                              Copiado
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              Loadstring
                            </>
                          )}
                        </button>
                        <a
                          href={item.rawUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="px-2.5 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs flex items-center gap-1 transition"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          Raw
                        </a>
                        <button
                          type="button"
                          onClick={() => handleDeleteRaw(item)}
                          className="p-1.5 rounded bg-zinc-800 hover:bg-red-500/20 text-zinc-400 hover:text-red-400 transition"
                          title="Excluir link"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
