import { describe, expect, it } from "vitest";
import { LuaFactory } from "wasmoon";
import { bpeCompress, bpeDecompress, obfuscateLuau } from "../index";

async function runInWasmoon(code: string, args: unknown[] = []): Promise<unknown> {
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  try {
    const fn = await lua.doString(
      `return function(...) local chunk, err = load(${JSON.stringify(code)}); if not chunk then error(err) end; return chunk(...) end`
    );
    return await fn(...args);
  } finally {
    lua.global.close();
  }
}

async function loadRealLuau() {
  try {
    const modPath = "/tmp/luau-runner/node_modules/@luau-rs/luau/dist/direct-api.js";
    const luau = await import(/* @vite-ignore */ modPath);
    return luau;
  } catch {
    return null;
  }
}

describe("Lumyx Luau Obfuscator Engine", () => {
  it("losslessly compresses and decompresses UTF-8 and binary buffers via BPE", () => {
    const sample =
      'local Players = game:GetService("Players"); for i = 1, 10 do print("Lumyx", i) end; '.repeat(
        8
      );
    const raw = new TextEncoder().encode(sample);
    const compressed = bpeCompress(raw, true);
    expect(compressed.packed.length).toBeLessThan(raw.length);
    expect(compressed.rulesCount).toBeGreaterThan(0);

    const restored = bpeDecompress(compressed.packed);
    expect(new TextDecoder().decode(restored)).toBe(sample);
  });

  it("produces signature /\\/\\/\\ RLL weaves with zero plaintext leakage and executes in Lua 5.4", async () => {
    const script = `
      -- Secret hub logic
      local secretWebhook = "https://example.com/webhook -- not a comment!"
      local base = 100
      local function compute(a, b)
        local base = base + a -- outer 'base' referenced on RHS!
        return base * b, secretWebhook
      end
      local n, url = compute(25, 4)
      return n .. "|" .. url
    `;

    const obf = obfuscateLuau(script, {
      preset: "lumyx-quantum",
      patternStyle: "slash-wave",
      identifierStyle: "zigzag",
      seed: 12345,
    });

    // Visual signature checks
    expect(obf.code).toContain("/\\/\\/");
    expect(obf.code).not.toContain("secretWebhook");
    expect(obf.code).not.toContain("https://example.com");
    expect(obf.code).not.toContain("not a comment");

    // Inspect the main [=[ ... ]=] chamber to ensure pure '/' and '\' lines with RLL <= 2
    const match = obf.code.match(/\[=\[\n([\s\S]*?)\n\]=\]/);
    expect(match).not.toBeNull();
    const wovenBody = match![1].replace(/\s+/g, "");
    expect(/^[\/\\]+$/.test(wovenBody)).toBe(true);
    expect(wovenBody.includes("///")).toBe(false);
    expect(wovenBody.includes("\\\\\\")).toBe(false);

    const out = await runInWasmoon(obf.code);
    expect(out).toBe("500|https://example.com/webhook -- not a comment!");
  });

  it("supports all presets (quantum, swift, phantom), pattern styles, and identifier styles", async () => {
    const script = `
      local tbl = {
        Title = "Lumyx Hub",
        Multiplier = 3,
        Callback = function(self, x)
          local a, b = 10, 20
          a, b = b, a
          return (a + x) * self.Multiplier .. ":" .. self.Title
        end
      }
      function tbl:Run(v)
        return self:Callback(v)
      end
      local counter = 0
      repeat
        local step = 2
        counter = counter + step
      until counter >= 6
      return tbl:Run(counter)
    `;

    const combos = [
      { preset: "lumyx-quantum", patternStyle: "slash-wave", identifierStyle: "zigzag" },
      { preset: "lumyx-swift", patternStyle: "slash-pulse", identifierStyle: "barcode" },
      { preset: "lumyx-phantom", patternStyle: "chevron-prism", identifierStyle: "binary" },
      { preset: "lumyx-phantom", patternStyle: "slash-wave", identifierStyle: "zigzag" },
    ] as const;

    for (const cfg of combos) {
      const obf = obfuscateLuau(script, { ...cfg, seed: 777 });
      const res = await runInWasmoon(obf.code);
      expect(res).toBe("78:Lumyx Hub");
    }
  });

  it("forwards varargs (...) and preserves UTF-8, escapes, and parenthesis-free string calls", async () => {
    const script = `
      local a, b = ...
      local function greet(s)
        return "[" .. s .. "]"
      end
      local msg = greet "Olá São Paulo 🚀"
      return msg .. ":" .. tostring(a + b)
    `;

    const obf = obfuscateLuau(script, { preset: "lumyx-quantum", seed: 99 });
    const res = await runInWasmoon(obf.code, [19, 23]);
    expect(res).toBe("[Olá São Paulo 🚀]:42");
  });

  it("executes full modern Roblox Luau syntax and defeats loadstring hooks in Official Luau VM", async () => {
    const luauMod = await loadRealLuau();
    if (!luauMod) return;

    const luauScript = `
      export type PlayerConfig = {
        WalkSpeed: number,
        Mode: "Legit" | "Rage",
      }

      local cfg: PlayerConfig = {
        WalkSpeed = 16,
        Mode = "Legit",
      }

      local total: number = 0
      for i = 1, 8 do
        if i == 3 then
          continue
        end
        total += i
      end

      local label = if cfg.Mode == "Legit" then "SAFE" else "FAST"
      label ..= "_" .. tostring(total + cfg.WalkSpeed)
      return label
    `;

    const obf = obfuscateLuau(luauScript, {
      preset: "lumyx-quantum",
      patternStyle: "slash-wave",
      antiHook: true,
      antiTamper: true,
      seed: 2026,
    });

    // 1. Legitimate execution in real Roblox Luau VM
    const vm1 = await luauMod.Lua.create();
    vm1.globals.set(
      "loadstring",
      vm1.createFunction((src: string) => vm1.load(src))
    );
    // Warmup WASM JIT before timing steady-state Luau execution
    vm1.execute(obf.code);
    const t0 = performance.now();
    const res1 = vm1.execute(obf.code);
    const execMs = performance.now() - t0;
    expect(res1[0]).toBe("SAFE_49"); // sum(1..8) - 3 + 16 = 36 - 3 + 16 = 49
    expect(execMs).toBeLessThan(25);

    // 2. Anti-Hook verification: attacker replaces loadstring with a Lua dumper function
    const vmHooked = await luauMod.Lua.create();
    let dumpedCode: string | null = null;
    vmHooked.globals.set(
      "__real_loadstring",
      vmHooked.createFunction((src: string) => vmHooked.load(src))
    );
    vmHooked.globals.set(
      "__capture",
      vmHooked.createFunction((src: string) => {
        dumpedCode = src;
      })
    );
    vmHooked.execute(`
      loadstring = function(s)
        __capture(s)
        return __real_loadstring(s)
      end
    `);

    const hookedRes = vmHooked.execute(obf.code);
    expect(dumpedCode).toBeNull(); // Never even reached loadstring because key schedule + MAC rejected hook!
    expect(hookedRes.length).toBe(0);

    // 3. Anti-Tamper verification: modifying 1 char in signature tag silently aborts
    const tampered = obf.code.replace("LUMYX::V2::", "HACKD::V2::");
    const tamperedRes = vm1.execute(tampered);
    expect(tamperedRes.length).toBe(0);
  });
});
