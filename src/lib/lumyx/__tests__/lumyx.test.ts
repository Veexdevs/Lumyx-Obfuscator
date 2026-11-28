import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { LuaFactory } from "wasmoon";
import {
  LUMYX_AEAD_AAD,
  chacha20BlockWords,
  chacha20Poly1305Seal,
  compileLuauToBytecode,
  obfuscateLuau,
  parseLuau,
  pbkdf2HmacSha256,
  poly1305Mac,
} from "../index";
import type { CompiledProto } from "../compiler";
import type { Expr, LValue, Stmt } from "../parser";
import { SeededRng } from "../prng";
import { emitPolymorphicVm } from "../vm-emitter";

const sharedLuaFactory = new LuaFactory();

async function runInWasmoon(
  code: string,
  args: unknown[] = [],
  envSetupLua = ""
): Promise<unknown> {
  const lua = await sharedLuaFactory.createEngine();
  try {
    if (envSetupLua) {
      await lua.doString(envSetupLua);
    }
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
    const modPath =
      "/tmp/luau-runner/node_modules/@luau-rs/luau/dist/direct-api.js";
    return await import(/* @vite-ignore */ modPath);
  } catch {
    return null;
  }
}

/**
 * Lexical-scope static analyzer over `parseLuau` AST to detect ANY unused local
 * variable or unused formal parameter (excluding intentional `_` throwaways).
 */
function findUnusedLocals(luaSource: string): string[] {
  const stmts = parseLuau(luaSource);
  type Binding = { name: string; reads: number };
  const allBindings: Binding[] = [];
  const scopeStack: Map<string, Binding>[] = [];

  const pushScope = () => scopeStack.push(new Map());
  const popScope = () => scopeStack.pop();

  const declare = (name: string) => {
    const b: Binding = { name, reads: 0 };
    allBindings.push(b);
    scopeStack[scopeStack.length - 1].set(name, b);
  };

  const markRead = (name: string) => {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      const hit = scopeStack[i].get(name);
      if (hit) {
        hit.reads++;
        return;
      }
    }
  };

  const visitExpr = (e: Expr) => {
    switch (e.kind) {
      case "nil":
      case "bool":
      case "number":
      case "string":
      case "vararg":
        return;
      case "var":
        markRead(e.name);
        return;
      case "paren":
      case "unop":
        visitExpr(e.kind === "paren" ? e.expr : e.arg);
        return;
      case "binop":
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case "member":
        visitExpr(e.object);
        return;
      case "index":
        visitExpr(e.object);
        visitExpr(e.index);
        return;
      case "call":
        visitExpr(e.callee);
        e.args.forEach(visitExpr);
        return;
      case "method_call":
        visitExpr(e.object);
        e.args.forEach(visitExpr);
        return;
      case "table":
        for (const f of e.fields) {
          if (f.kind === "general") visitExpr(f.key);
          visitExpr(f.value);
        }
        return;
      case "func":
        pushScope();
        for (const p of e.params) declare(p);
        visitBlock(e.body);
        popScope();
        return;
      case "if_expr":
        for (const br of e.branches) {
          visitExpr(br.cond);
          visitExpr(br.value);
        }
        visitExpr(e.elseValue);
        return;
      case "interp":
        e.exprs.forEach(visitExpr);
        return;
    }
  };

  const visitLValue = (lv: LValue, isCompound: boolean) => {
    if (lv.kind === "var") {
      if (isCompound) markRead(lv.name);
    } else if (lv.kind === "member") {
      visitExpr(lv.object);
    } else {
      visitExpr(lv.object);
      visitExpr(lv.index);
    }
  };

  const visitBlock = (body: Stmt[]) => {
    pushScope();
    for (const s of body) {
      switch (s.kind) {
        case "local":
          s.values.forEach(visitExpr);
          s.names.forEach(declare);
          break;
        case "local_func":
          declare(s.name);
          pushScope();
          s.params.forEach(declare);
          visitBlock(s.body);
          popScope();
          break;
        case "assign":
          s.values.forEach(visitExpr);
          s.targets.forEach((t) => visitLValue(t, false));
          break;
        case "compound":
          visitExpr(s.value);
          visitLValue(s.target, true);
          break;
        case "expr_stmt":
          visitExpr(s.expr);
          break;
        case "do":
          visitBlock(s.body);
          break;
        case "while":
          visitExpr(s.cond);
          visitBlock(s.body);
          break;
        case "repeat":
          pushScope();
          for (const rs of s.body) visitBlock([rs]);
          visitExpr(s.cond);
          popScope();
          break;
        case "if":
          for (const br of s.branches) {
            visitExpr(br.cond);
            visitBlock(br.body);
          }
          if (s.elseBody) visitBlock(s.elseBody);
          break;
        case "for_num":
          visitExpr(s.init);
          visitExpr(s.limit);
          if (s.step) visitExpr(s.step);
          pushScope();
          declare(s.varName);
          visitBlock(s.body);
          popScope();
          break;
        case "for_in":
          s.iterators.forEach(visitExpr);
          pushScope();
          s.names.forEach(declare);
          visitBlock(s.body);
          popScope();
          break;
        case "return":
          s.values.forEach(visitExpr);
          break;
        case "break":
        case "continue":
          break;
      }
    }
    popScope();
  };

  visitBlock(stmts);
  return allBindings
    .filter((b) => b.name !== "_" && b.reads === 0)
    .map((b) => b.name);
}

describe("Lumyx RFC 8439 ChaCha20-Poly1305 AEAD & Complete 45-Opcode Validated VM", () => {
  it("keeps print() compact, single-line, instantaneous, with all 45 opcodes and zero loadstring/plaintext", async () => {
    const src = `print("Olá Mundo Lumyx!")`;
    const obf = obfuscateLuau(src, { preset: "balanced", seed: 101 });

    // Complete 45-opcode ISA + RFC 8439 ChaCha20-Poly1305 + 22-rule verifier in ~15.5KB single-line
    expect(obf.metrics.opcodesCount).toBe(45);
    expect(obf.metrics.obfuscatedBytes).toBeLessThan(16500);
    expect(obf.code.split("\n").length).toBe(1);

    // Zero loadstring/load calls, zero `debug` dependency, zero `_M` collision, zero plaintext leakage
    expect(obf.code).not.toContain("loadstring");
    expect(/\bload\s*\(/.test(obf.code)).toBe(false);
    expect(obf.code).not.toContain("debug");
    expect(obf.code).not.toContain("_M");
    expect(obf.code).not.toContain("Olá Mundo");
    expect(obf.code).not.toContain("print");

    const luauMod = await loadRealLuau();
    expect(luauMod).not.toBeNull();

    const vm = await luauMod!.Lua.create();
    expect(vm.execute("return loadstring == nil and load == nil")[0]).toBe(true);

    const printed: string[] = [];
    vm.globals.set(
      "print",
      vm.createFunction((...a: unknown[]) => printed.push(a.join(" ")))
    );

    vm.execute(obf.code);
    const t0 = performance.now();
    vm.execute(obf.code);
    const elapsed = performance.now() - t0;

    expect(printed).toEqual(["Olá Mundo Lumyx!", "Olá Mundo Lumyx!"]);
    expect(elapsed).toBeLessThan(20);
  });

  it("Audit 1.1, 2.2 & 2.3: emits ZERO unused locals/parameters and integrates all 45 opcodes + _pr[1..7] prototypes", () => {
    const samples: Array<{ code: string; execKey?: string }> = [
      { code: `return true` },
      { code: `print("Olá Lumyx")` },
      {
        code: `
          local x = 10
          local function f(a, b)
            x += a
            return x + b
          end
          return f(3, 4)
        `,
      },
      {
        code: `print("PBKDF2-HMAC-SHA256 + ChaCha20-Poly1305")`,
        execKey: "MasterKey#2026",
      },
    ];

    for (const sample of samples) {
      const obf = obfuscateLuau(sample.code, {
        preset: "max",
        executionKey: sample.execKey,
        seed: 777,
      });
      expect(obf.metrics.opcodesCount).toBe(45);
      // Every `_pr[1..7]` field (including `_pr[6]` nested prototypes and `_pr[5]` upvals) is wired and read!
      expect(obf.code).toContain("_pr[1],_pr[2],_pr[3],_pr[4],_pr[6],_pr[7]");
      expect(obf.code).toContain("_cp[5]");
      expect(findUnusedLocals(obf.code)).toEqual([]);
    }
  });

  it("Audit 1.2 & 4: matches official IETF RFC 8439 ChaCha20-Poly1305 & RFC 8018 PBKDF2-HMAC-SHA256 OpenSSL byte-for-byte", async () => {
    // 1. Official RFC 8439 §2.3.2 ChaCha20 Block Vector
    const keyWords = new Uint32Array([
      0x03020100, 0x07060504, 0x0b0a0908, 0x0f0e0d0c,
      0x13121110, 0x17161514, 0x1b1a1918, 0x1f1e1d1c,
    ]);
    const nonceWords = new Uint32Array([0x09000000, 0x4a000000, 0x00000000]);
    const block = chacha20BlockWords(keyWords, 1, nonceWords);
    expect(block[0]).toBe(0xe4e7f110);
    expect(block[1]).toBe(0x15593bd1);
    expect(block[12]).toBe(0xd19c12b5);
    expect(block[13]).toBe(0xb94e16de);
    expect(block[14]).toBe(0xe883d0cb);
    expect(block[15]).toBe(0x4e3c50a2);

    // 2. Official RFC 8439 §2.5.2 Poly1305 Test Vector
    const rfcOtk = Buffer.from(
      "85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b",
      "hex"
    );
    const rfcMsg = Buffer.from("Cryptographic Forum Research Group", "utf8");
    expect(Buffer.from(poly1305Mac(rfcOtk, rfcMsg)).toString("hex")).toBe(
      "a8061dc1305136c6c22b8baf0c0127a9"
    );

    // 3. Official RFC 8439 §2.8.2 AEAD_CHACHA20_POLY1305 Test Vector
    const rfcKey = Buffer.from(
      "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f",
      "hex"
    );
    const rfcNonce = Buffer.from("070000004041424344454647", "hex");
    const rfcAad = Buffer.from("50515253c0c1c2c3c4c5c6c7", "hex");
    const rfcPlain = Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
      "utf8"
    );
    const rfcSealed = chacha20Poly1305Seal(rfcKey, rfcNonce, rfcPlain, rfcAad);
    expect(Buffer.from(rfcSealed.tag16).toString("hex")).toBe(
      "1ae10b594f09e26a7e902ecbd0600691"
    );

    // 4. Direct Interoperability with Node.js OpenSSL `chacha20-poly1305` & `pbkdf2Sync`
    for (const len of [0, 1, 15, 16, 17, 63, 64, 65, 511]) {
      const k = crypto.randomBytes(32);
      const n = crypto.randomBytes(12);
      const pt = crypto.randomBytes(len);
      const sealed = chacha20Poly1305Seal(k, n, pt, LUMYX_AEAD_AAD);
      const dec = crypto.createDecipheriv("chacha20-poly1305", k, n, {
        authTagLength: 16,
      });
      dec.setAAD(LUMYX_AEAD_AAD, { plaintextLength: len });
      dec.setAuthTag(sealed.tag16);
      const out = Buffer.concat([dec.update(sealed.ciphertext), dec.final()]);
      expect(out.equals(pt)).toBe(true);
    }

    const pw = Buffer.from("AuditStandardizedKDF#2026", "utf8");
    const salt = crypto.randomBytes(16);
    expect(
      Buffer.from(pbkdf2HmacSha256(pw, salt, 1000)).equals(
        crypto.pbkdf2Sync(pw, salt, 1000, 32, "sha256")
      )
    ).toBe(true);

    // 5. Poly1305 Tamper Rejection + External PBKDF2 `executionKey` Mode in Luau & Lua 5.4
    const obf = obfuscateLuau(
      `return "AEAD_VERIFIED:" .. tostring(1337 * 3)`,
      { preset: "max", antiTamper: true, seed: 505 }
    );
    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe("AEAD_VERIFIED:4011");

    const callMarker = obf.code.lastIndexOf('end)("');
    const firstQuote = callMarker + 4;
    const secondQuote = obf.code.indexOf('"', firstQuote + 2);
    const payloadStr = obf.code.slice(firstQuote + 2, secondQuote);
    const alphaQuote1 = obf.code.indexOf('"', secondQuote + 1);
    const alphaQuote2 = obf.code.indexOf('"', alphaQuote1 + 1);
    const alphabet = obf.code.slice(alphaQuote1 + 1, alphaQuote2);
    const origChar = payloadStr[12];
    const replacementChar =
      alphabet[(alphabet.indexOf(origChar) + 1) % alphabet.length];
    const tamperedCode =
      obf.code.slice(0, firstQuote + 2) +
      payloadStr.slice(0, 12) +
      replacementChar +
      payloadStr.slice(13) +
      obf.code.slice(secondQuote);

    expect(vm.execute(tamperedCode).length).toBe(0);
    expect(await runInWasmoon(tamperedCode)).toBeNull();

    const keyedObf = obfuscateLuau(`return "PBKDF2_OK:" .. tostring(6 * 7)`, {
      preset: "max",
      executionKey: "S3cr3t#PBKDF2!2026",
      seed: 808,
    });
    expect(await runInWasmoon(keyedObf.code)).toBeNull();
    expect(await runInWasmoon(keyedObf.code, ["wrong"])).toBeNull();
    expect(await runInWasmoon(keyedObf.code, ["S3cr3t#PBKDF2!2026"])).toBe(
      "PBKDF2_OK:42"
    );

    const vmKeyed = await luauMod!.Lua.create();
    vmKeyed.globals.set("LUMYX_KEY", "S3cr3t#PBKDF2!2026");
    expect(vmKeyed.execute(keyedObf.code)[0]).toBe("PBKDF2_OK:42");
  });

  it("Audit 1.3: proves portability across official Luau, Roblox locked getfenv/_G={} proxy, strict _G metatable, and Lua 5.1/5.4", async () => {
    const script = `
      local function combine(tag, a, b, ...)
        return tag .. "=" .. tostring(a + b) .. ":" .. tostring(select("#", ...)) .. ":" .. tostring(GAME_ID)
      end
      return combine("PORTABLE", 19, 23, "x", nil, "z")
    `;
    const obf = obfuscateLuau(script, { preset: "max", seed: 313 });
    const expected = "PORTABLE=42:3:998877";

    // 1. Official Luau VM (`@luau-rs/luau`) simulating Roblox environment:
    //    `_G` is an empty isolated table `{}` while globals live behind `getfenv()`'s `__index` metatable!
    const luauMod = await loadRealLuau();
    const vmRoblox = await luauMod!.Lua.create();
    vmRoblox.execute(`
      local realEnv = getfenv(0)
      realEnv.GAME_ID = 998877
      debug = nil
      local robloxSandboxEnv = setmetatable({ _G = {} }, { __index = realEnv })
      setfenv(0, robloxSandboxEnv)
    `);
    expect(vmRoblox.execute("return _G.GAME_ID == nil and GAME_ID == 998877")[0]).toBe(true);
    expect(vmRoblox.execute(obf.code)[0]).toBe(expected);

    // 2. Strict `_G` metatable that throws on ANY undeclared global access (`_ENV`, `getfenv`, `unpack`, `bit32`)
    const outStrictLua54 = await runInWasmoon(
      obf.code,
      [],
      `
        GAME_ID = 998877
        debug = nil
        unpack = nil
        bit32 = nil
        setmetatable(_G, {
          __index = function(_, k)
            error("STRICT_GLOBAL_VIOLATION:" .. tostring(k))
          end
        })
      `
    );
    expect(outStrictLua54).toBe(expected);

    // 3. Lua 5.1 / LuaJIT style (`table.unpack = nil`, global `unpack` present)
    const outLua51 = await runInWasmoon(
      obf.code,
      [],
      `GAME_ID = 998877; debug = nil; _G.unpack = table.unpack; table.unpack = nil`
    );
    expect(outLua51).toBe(expected);
  });

  it("Audit 3: load-time verifier rejects invalid registers, bad constant types, broken loop pairs, vararg mismatch, and deep proto recursion", async () => {
    const emitCustom = (rootProto: CompiledProto, seed = 909) =>
      emitPolymorphicVm({
        rootProto,
        usedOps: new Set(["RETURN"]),
        mode: "max",
        encryptStrings: true,
        antiHook: true,
        antiTamper: true,
        polymorphicDecoys: true,
        rng: new SeededRng(seed),
      }).code;

    // 1. Out-of-bounds register index (`a > maxRegs`)
    const badReg = compileLuauToBytecode(`local a = 42; return a`);
    badReg.rootProto.instructions[0] = {
      ...badReg.rootProto.instructions[0],
      a: badReg.rootProto.maxRegs + 5,
    };
    await expect(runInWasmoon(emitCustom(badReg.rootProto, 1))).rejects.toThrow(
      /bytecode verification failed/
    );

    // 2. Non-zero unused C operand (`LOADBOOL` with `c = 7`)
    const badUnusedOp = compileLuauToBytecode(`return true`);
    badUnusedOp.rootProto.instructions[0] = {
      ...badUnusedOp.rootProto.instructions[0],
      c: 7,
    };
    await expect(
      runInWasmoon(emitCustom(badUnusedOp.rootProto, 2))
    ).rejects.toThrow(/bytecode verification failed/);

    // 3. Constant-type mismatch (`GETENV` referencing a numeric constant instead of a string constant!)
    const badConstType = compileLuauToBytecode(`local x = 123; return print`);
    const numConstIdx =
      badConstType.rootProto.constants.findIndex((c) => c.kind === "number") + 1;
    const getenvIdx = badConstType.rootProto.instructions.findIndex(
      (i) => i.op === "GETENV"
    );
    expect(numConstIdx).toBeGreaterThan(0);
    expect(getenvIdx).toBeGreaterThanOrEqual(0);
    badConstType.rootProto.instructions[getenvIdx] = {
      ...badConstType.rootProto.instructions[getenvIdx],
      b: numConstIdx,
    };
    await expect(
      runInWasmoon(emitCustom(badConstType.rootProto, 3))
    ).rejects.toThrow(/bytecode verification failed/);

    // 4. Broken cross-instruction `FORPREP` <-> `FORLOOP` pairing
    const badForPair = compileLuauToBytecode(
      `local s = 0; for i = 1, 3 do s = s + i end; return s`
    );
    const forPrepIdx = badForPair.rootProto.instructions.findIndex(
      (i) => i.op === "FORPREP"
    );
    expect(forPrepIdx).toBeGreaterThanOrEqual(0);
    badForPair.rootProto.instructions[forPrepIdx] = {
      ...badForPair.rootProto.instructions[forPrepIdx],
      b: badForPair.rootProto.instructions.length, // Points past `RETURN` instead of right after `FORLOOP`!
    };
    await expect(
      runInWasmoon(emitCustom(badForPair.rootProto, 4))
    ).rejects.toThrow(/bytecode verification failed/);

    // 5. `VARARG` instruction inside a non-vararg child function (`isVararg == false`)
    const badVararg = compileLuauToBytecode(
      `local function f(a) return a end; return f(1)`
    );
    badVararg.rootProto.protos[0].instructions.unshift({
      op: "VARARG",
      a: 1,
      b: 1,
      c: 0,
    });
    await expect(
      runInWasmoon(emitCustom(badVararg.rootProto, 5))
    ).rejects.toThrow(/bytecode verification failed/);

    // 6. Excessive nested prototype recursion depth (`> 64`)
    let deepProto: CompiledProto = compileLuauToBytecode(`return 1`).rootProto;
    for (let d = 0; d < 66; d++) {
      deepProto = {
        numParams: 0,
        isVararg: false,
        maxRegs: 1,
        constants: [],
        instructions: [{ op: "RETURN", a: 0, b: 0, c: 0 }],
        upvals: [],
        protos: [deepProto],
      };
    }
    await expect(runInWasmoon(emitCustom(deepProto, 6))).rejects.toThrow(
      /LX:dep/
    );
  });

  it("Battery A (Functions, Nested Closures, Upvalues & Local Scoping in Luau + Lua 5.4)", async () => {
    const script = `
      -- Uninitialized locals MUST start as nil (Audit 2.1 explicit register init)
      local u1, u2, u3
      local initCheck = tostring(u1) .. "/" .. tostring(u2) .. "/" .. tostring(u3)

      -- 4-level nested closures sharing and mutating upvalues across scopes
      local rootAcc = 100
      local function level1(a)
        local l1 = a * 2
        return function(b)
          local l2 = b + 1
          return function(c)
            return function(d)
              rootAcc = rootAcc + l1 + l2 + c + d
              l1 = l1 + 1
              return rootAcc
            end
          end
        end
      end

      local fn4 = level1(3)(4)(5)
      local c1 = fn4(6) -- 100 + 6 + 5 + 5 + 6 = 122 (l1 becomes 7)
      local c2 = fn4(1) -- 122 + 7 + 5 + 5 + 1 = 140 (l1 becomes 8)

      -- Mutual recursion via local functions + lexical shadowing
      local isEven, isOdd
      function isEven(n)
        if n == 0 then return true end
        return isOdd(n - 1)
      end
      function isOdd(n)
        if n == 0 then return false end
        return isEven(n - 1)
      end

      local shadow = "outer"
      local innerVal
      do
        local shadow = "inner"
        innerVal = shadow
      end

      return table.concat({
        initCheck,
        tostring(c1),
        tostring(c2),
        tostring(rootAcc),
        tostring(isEven(10)),
        tostring(isOdd(9)),
        tostring(isOdd(8)),
        shadow .. ":" .. innerVal,
      }, "|")
    `;

    const obf = obfuscateLuau(script, { preset: "max", seed: 1001 });
    const expected = "nil/nil/nil|122|140|140|true|true|false|outer:inner";

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe(expected);
    expect(await runInWasmoon(obf.code)).toBe(expected);
  });

  it("Battery B (Loops: numeric +/- step, break, continue, per-iter closures, generic iterators, repeat-until, while)", async () => {
    const script = `
      -- 1. Numeric for with positive & negative step + per-iteration closure capture
      local closures = {}
      for i = 1, 5, 2 do
        closures[#closures + 1] = function() return i end
      end
      local down = {}
      for j = 4, 1, -1 do
        if j == 2 then
          continue
        end
        down[#down + 1] = tostring(j)
      end

      -- 2. Custom stateful iterator in generic for
      local function rangeIter(limit)
        local cur = 0
        return function()
          cur = cur + 1
          if cur <= limit then
            return cur, cur * cur
          end
        end
      end
      local sqSum = 0
      for idx, sq in rangeIter(4) do
        sqSum = sqSum + idx + sq -- (1+1) + (2+4) + (3+9) + (4+16) = 40
      end

      -- 3. While + break + repeat-until scoping
      local w = 1
      while true do
        w = w * 2
        if w >= 32 then break end
      end

      local r = 0
      repeat
        local delta = 3
        r = r + delta
        local finished = (r >= 9)
      until finished

      return table.concat({
        tostring(closures[1]()) .. "," .. tostring(closures[2]()) .. "," .. tostring(closures[3]()),
        table.concat(down, ","),
        tostring(sqSum),
        tostring(w),
        tostring(r),
      }, "|")
    `;

    const obf = obfuscateLuau(script, { preset: "max", seed: 1002 });
    const expected = "1,3,5|4,3,1|40|32|9";

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe(expected);
    expect(await runInWasmoon(obf.code)).toBe(expected);
  });

  it("Battery C (Tables, OOP Methods, Metatables, Varargs 0/1/N + nil holes, Multiple Returns & Modern Luau Syntax)", async () => {
    const luauScript = `
      export type Vec = { x: number, y: number }

      local VecMt = {}
      VecMt.__index = VecMt
      function VecMt.new(x: number, y: number): Vec
        return setmetatable({ x = x, y = y }, VecMt) :: any
      end
      function VecMt:add(dx: number, dy: number)
        self.x += dx
        self.y += dy
        return self.x, self.y
      end

      local function varPack(tag: string, ...)
        local cnt = select("#", ...)
        local t = { ... }
        local first = (...)
        return \`{tag}:{cnt}:{tostring(first)}:{tostring(t[2])}:{tostring(t[4])}\`
      end

      local function tailForward(...)
        return ...
      end

      local v = VecMt.new(10, 20)
      -- Trailing multi-return inside table constructor + computed key
      local dynKey = "sum"
      local bag = {
        [dynKey] = 300,
        label = "ok",
        99,
        tailForward(v:add(5, 7)),
      }

      -- Generalized Luau iteration + compound //= and if-expression
      local total = 0
      for _, num in { 10, 20, 35 } do
        total += if num > 15 then num else 0
      end
      total //= 5 -- (20 + 35) // 5 = 11

      -- Coroutine yield/resume across VM frames
      local co = coroutine.create(function(a, b)
        local k = coroutine.yield(a + b)
        return k * 4, k + 1
      end)
      local _, cy1 = coroutine.resume(co, 8, 9)
      local _, cy2, cy3 = coroutine.resume(co, 6)

      return table.concat({
        \`{bag[1]},{bag[2]},{bag[3]},{bag.sum},{bag.label}\`,
        varPack("V0"),
        varPack("V1", "only"),
        varPack("VN", "a", nil, "c", "d"),
        \`{total}:{cy1}:{cy2}:{cy3}\`,
      }, "|")
    `;

    const obf = obfuscateLuau(luauScript, { preset: "max", seed: 1003 });
    const expected =
      "99,15,27,300,ok|V0:0:nil:nil:nil|V1:1:only:nil:nil|VN:4:a:nil:d|11:17:24:7";

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe(expected);
  });
});
