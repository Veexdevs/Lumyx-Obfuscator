import { describe, expect, it } from "vitest";
import { LuaFactory } from "wasmoon";
import {
  chacha20BlockWords,
  compileLuauToBytecode,
  obfuscateLuau,
  parseLuau,
} from "../index";
import type { Expr, LValue, Stmt } from "../parser";
import { SeededRng } from "../prng";
import { emitPolymorphicVm } from "../vm-emitter";

async function runInWasmoon(
  code: string,
  args: unknown[] = [],
  envSetupLua = ""
): Promise<unknown> {
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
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
      // Pure assignment `x = 1` writes `x`; only reading `x` counts as usage!
      // Exception: `local f; function f() ... end` desugars to `f = function() ... end`
      // where `f` is subsequently called (`markRead("f")`).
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

describe("Lumyx Hardened ChaCha20-AEAD Bytecode Virtualizer", () => {
  it("keeps print() lightweight, single-line, fast, and 100% free of loadstring/plaintext", async () => {
    const src = `print("Olá Mundo Lumyx!")`;
    const obf = obfuscateLuau(src, { preset: "balanced", seed: 101 });

    // Compact single-line output (complete 20-round ChaCha20 + 128-bit MAC + Structural Verifier + VM in ~7KB, not a 30KB+ book)
    expect(obf.metrics.obfuscatedBytes).toBeLessThan(7600);
    expect(obf.code.split("\n").length).toBe(1);

    // Zero loadstring/load calls, zero `debug` calls, and zero plaintext leakage
    expect(obf.code).not.toContain("loadstring");
    expect(/\bload\s*\(/.test(obf.code)).toBe(false);
    expect(obf.code).not.toContain("debug");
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
    expect(elapsed).toBeLessThan(15);
  });

  it("Audit 1.1: emits ZERO unused local variables or unused parameters across all script shapes", () => {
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
        code: `
          local sum = 0
          for k, v in { 2, 4, 6 } do
            sum += k * v
          end
          local function packAll(...)
            return select("#", ...), ...
          end
          return tostring(sum), packAll(1, 2)
        `,
      },
      {
        code: `print("Protected with external key")`,
        execKey: "MasterKey#2026",
      },
    ];

    for (const sample of samples) {
      const obf = obfuscateLuau(sample.code, {
        preset: "max",
        executionKey: sample.execKey,
        seed: 777,
      });
      const unused = findUnusedLocals(obf.code);
      expect(unused).toEqual([]);
    }
  });

  it("Audit 1.2 & 2.3: separates register file from frame metadata and handles 0, 1, and N varargs + nil holes", async () => {
    const script = `
      local function multi3()
        return "X", "Y", "Z"
      end

      local function inspectVarargs(fixedA, ...)
        local count = select("#", ...)
        local packed = { ... }
        local firstOnly = (...)
        return table.concat({
          tostring(fixedA),
          tostring(count),
          tostring(firstOnly),
          tostring(packed[1]),
          tostring(packed[2]),
          tostring(packed[3]),
          tostring(packed[4]),
        }, ":")
      end

      local function passthrough(...)
        return ...
      end

      -- Nested multi-return + open table constructor + open call
      local tbl = { "head", passthrough(multi3()) }
      local r0 = inspectVarargs("zero")                        -- 0 varargs
      local r1 = inspectVarargs("one", 99)                     -- 1 vararg
      local rN = inspectVarargs("holes", "A", nil, "C", nil)   -- 4 varargs with nil holes!
      local a, b, c = passthrough()                            -- 0 returns from vararg

      return table.concat({
        table.concat(tbl, ","),
        r0,
        r1,
        rN,
        tostring(a) .. "/" .. tostring(b) .. "/" .. tostring(c),
      }, "|")
    `;

    const obf = obfuscateLuau(script, { preset: "max", seed: 2026 });
    const expected =
      "head,X,Y,Z|zero:0:nil:nil:nil:nil:nil|one:1:99:99:nil:nil:nil|holes:4:A:A:nil:C:nil|nil/nil/nil";

    expect(await runInWasmoon(obf.code)).toBe(expected);

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe(expected);
  });

  it("Audit 1.3 & 1.4: runs identically with debug=nil, unpack=nil, Lua 5.1 global unpack, and bit32=nil", async () => {
    const script = `
      local function calc(a, b, ...)
        local extra = select("#", ...)
        return (a * b + extra) .. ":" .. table.concat({ ... }, "-")
      end
      return calc(6, 7, "luau", "lua54", "luajit")
    `;
    const obf = obfuscateLuau(script, { preset: "max", seed: 313 });
    const expected = "45:luau-lua54-luajit";

    // 1. Restricted sandbox: debug = nil, global unpack = nil, bit32 = nil (Lua 5.4 pure LUT fallback)
    const outRestricted54 = await runInWasmoon(
      obf.code,
      [],
      `debug = nil; unpack = nil; bit32 = nil`
    );
    expect(outRestricted54).toBe(expected);

    // 2. Lua 5.1 / LuaJIT compatibility simulation: table.unpack = nil, global unpack provided, debug = nil
    const outLua51Style = await runInWasmoon(
      obf.code,
      [],
      `debug = nil; _G.unpack = table.unpack; table.unpack = nil`
    );
    expect(outLua51Style).toBe(expected);

    // 3. Official Luau with debug = nil
    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    vm.execute("debug = nil");
    expect(vm.execute(obf.code)[0]).toBe(expected);
  });

  it("executes closures, mutable upvalues across 3 levels, per-iteration loop captures, and recursion", async () => {
    const script = `
      local counter = 10
      local function makeAdder(delta)
        return function(mult)
          counter = counter + delta * mult
          return counter
        end
      end

      local add3 = makeAdder(3)
      local r1 = add3(2) -- 16
      local r2 = add3(5) -- 31

      local function fib(n)
        if n <= 1 then return n end
        return fib(n - 1) + fib(n - 2)
      end

      local getters = {}
      for i = 1, 4 do
        getters[i] = function() return i * 10 end
      end

      return table.concat({
        tostring(r1),
        tostring(r2),
        tostring(counter),
        tostring(fib(7)),
        tostring(getters[1]()),
        tostring(getters[4]()),
      }, "|")
    `;

    const obf = obfuscateLuau(script, { preset: "max", seed: 202 });
    expect(await runInWasmoon(obf.code)).toBe("16|31|31|13|10|40");

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe("16|31|31|13|10|40");
  });

  it("handles method calls, floats, repeat-until scoping, coroutines, and full modern Luau syntax", async () => {
    const luauScript = `
      export type HubConfig<T> = {
        read name: string,
        speed: number?,
        mode: "Legit" | "Rage",
        extra: T,
      }

      @native
      local function clampVal(v: number, hi: number): number
        return if v > hi then hi elseif v < 0 then 0 else v
      end

      local cfg: HubConfig<boolean> = {
        name = "LumyxV3",
        speed = 0b1010_0000,
        mode = "Legit",
        extra = true,
      }

      local obj = { base = 2.5, calls = 0 }
      function obj:scale(f: number): number
        self.calls += 1
        return self.base * f
      end

      local acc = 0
      local items = { 10, 20, 30, 40 }
      for idx, val in items do
        if idx == 2 then
          continue
        end
        acc += val
      end

      local continue = 7
      acc += continue
      acc //= 3 -- 29

      local n = 0
      repeat
        local step = 2
        n += step
        local stopNow = (n >= 6)
      until stopNow

      local co = coroutine.create(function(v)
        local r = coroutine.yield(v + 1)
        return r * 2
      end)
      local _, y1 = coroutine.resume(co, 4)
      local _, y2 = coroutine.resume(co, 9)

      local tag = \`[{cfg.name :: string}]={clampVal(acc, 50)}_{cfg.speed}_{obj:scale(4)}_{n}_{y1}_{y2}\`
      tag ..= "!"
      return tag
    `;

    const obf = obfuscateLuau(luauScript, { preset: "max", seed: 404 });
    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe("[LumyxV3]=29_160_10_6_5_18!");
  });

  it("Audit 2.2: load-time structural bytecode verifier rejects out-of-bounds registers and invalid jumps", async () => {
    // Compile a valid prototype, then corrupt an instruction's register index > maxRegs
    // BEFORE ChaCha20 sealing so the AEAD tag is 100% valid — testing the VM's structural verifier directly!
    const compiledBadReg = compileLuauToBytecode(`local a = 42; return a`);
    compiledBadReg.rootProto.instructions[0] = {
      ...compiledBadReg.rootProto.instructions[0],
      a: compiledBadReg.rootProto.maxRegs + 10, // Out-of-bounds register!
    };

    const emittedBadReg = emitPolymorphicVm({
      rootProto: compiledBadReg.rootProto,
      usedOps: compiledBadReg.usedOps,
      mode: "max",
      encryptStrings: true,
      antiHook: true,
      antiTamper: true,
      polymorphicDecoys: true,
      rng: new SeededRng(909),
    });

    await expect(runInWasmoon(emittedBadReg.code)).rejects.toThrow(
      /bytecode verification failed/
    );

    // Also corrupt a jump target beyond `instructions.length`
    const compiledBadJmp = compileLuauToBytecode(
      `local x = 1; if x == 1 then x = 2 end; return x`
    );
    const jmpIdx = compiledBadJmp.rootProto.instructions.findIndex(
      (ins) => ins.op === "JMPF" || ins.op === "JMP"
    );
    expect(jmpIdx).toBeGreaterThanOrEqual(0);
    compiledBadJmp.rootProto.instructions[jmpIdx] = {
      ...compiledBadJmp.rootProto.instructions[jmpIdx],
      b: 999, // Out-of-bounds jump target!
    };

    const emittedBadJmp = emitPolymorphicVm({
      rootProto: compiledBadJmp.rootProto,
      usedOps: compiledBadJmp.usedOps,
      mode: "max",
      encryptStrings: true,
      antiHook: true,
      antiTamper: true,
      polymorphicDecoys: true,
      rng: new SeededRng(910),
    });

    await expect(runInWasmoon(emittedBadJmp.code)).rejects.toThrow(
      /bytecode verification failed/
    );
  });

  it("Audit 3.1, 3.2 & 3.3: matches RFC 8439 ChaCha20 test vector, enforces 128-bit MAC, and supports zero-key executionKey mode", async () => {
    // 1. Official IETF RFC 8439 Section 2.3.2 Test Vector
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

    // 2. 128-bit Encrypt-then-MAC tamper rejection & table.concat spy protection
    const secretScript = `
      local url = "https://api.lumyx.internal/v3/vault-key-88412"
      local tok = "CHACHA20_AEAD_PROTECTED_SECRET"
      return url .. "#" .. tok
    `;
    const obf = obfuscateLuau(secretScript, {
      preset: "max",
      antiHook: true,
      antiTamper: true,
      seed: 505,
    });

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    const concatCaptures: string[] = [];
    vm.globals.set(
      "__spyConcat",
      vm.createFunction((s: string) => concatCaptures.push(s))
    );
    vm.execute(`
      local realConcat = table.concat
      table.concat = function(t, sep, i, j)
        local r = realConcat(t, sep, i, j)
        __spyConcat(r)
        return r
      end
    `);

    expect(vm.execute(obf.code)[0]).toBe(
      "https://api.lumyx.internal/v3/vault-key-88412#CHACHA20_AEAD_PROTECTED_SECRET"
    );
    expect(concatCaptures.length).toBe(0);

    // Flip 1 character inside the Base85 ChaCha20-AEAD payload argument at `end)("...")`
    const callMarker = obf.code.lastIndexOf('end)("');
    expect(callMarker).toBeGreaterThan(0);
    const firstQuote = callMarker + 4; // points to `("`
    const secondQuote = obf.code.indexOf('"', firstQuote + 2);
    const payloadStr = obf.code.slice(firstQuote + 2, secondQuote);
    expect(payloadStr.length).toBeGreaterThan(40);
    const alphaQuote1 = obf.code.indexOf('"', secondQuote + 1);
    const alphaQuote2 = obf.code.indexOf('"', alphaQuote1 + 1);
    const alphabet = obf.code.slice(alphaQuote1 + 1, alphaQuote2);
    expect(alphabet.length).toBe(85);
    const origChar = payloadStr[20];
    const replacementChar =
      alphabet[(alphabet.indexOf(origChar) + 1) % alphabet.length];
    const tamperedPayload =
      payloadStr.slice(0, 20) + replacementChar + payloadStr.slice(21);
    const tamperedCode =
      obf.code.slice(0, firstQuote + 2) +
      tamperedPayload +
      obf.code.slice(secondQuote);

    expect(vm.execute(tamperedCode).length).toBe(0);
    expect(await runInWasmoon(tamperedCode)).toBeNull();

    // 3. External Passphrase Mode (`executionKey`) — zero embedded key shares in script!
    const keyedObf = obfuscateLuau(`return "UNLOCKED:" .. tostring(7 * 6)`, {
      preset: "max",
      executionKey: "S3cr3t#Passphrase!2026",
      seed: 808,
    });
    expect(keyedObf.hasExecutionKey).toBe(true);
    expect(keyedObf.code).not.toContain("S3cr3t#Passphrase!2026");

    // Wrong or missing passphrase fails 128-bit MAC authentication before decryption
    expect(await runInWasmoon(keyedObf.code)).toBeNull();
    expect(await runInWasmoon(keyedObf.code, ["wrong-key"])).toBeNull();

    // Correct passphrase via vararg `chunk("...")` OR `_G.LUMYX_KEY` unlocks and executes!
    expect(
      await runInWasmoon(keyedObf.code, ["S3cr3t#Passphrase!2026"])
    ).toBe("UNLOCKED:42");
    expect(
      await runInWasmoon(
        keyedObf.code,
        [],
        `_G.LUMYX_KEY = "S3cr3t#Passphrase!2026"`
      )
    ).toBe("UNLOCKED:42");

    const vmKeyed = await luauMod!.Lua.create();
    vmKeyed.globals.set("LUMYX_KEY", "S3cr3t#Passphrase!2026");
    expect(vmKeyed.execute(keyedObf.code)[0]).toBe("UNLOCKED:42");
  });
});
