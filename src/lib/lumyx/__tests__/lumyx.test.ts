import { describe, expect, it } from "vitest";
import { LuaFactory } from "wasmoon";
import { obfuscateLuau } from "../index";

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
    return await import(/* @vite-ignore */ modPath);
  } catch {
    return null;
  }
}

describe("Lumyx v3.0 Custom Bytecode Virtualizer", () => {
  it("keeps print() ultra-lightweight (<4KB), single-line, and free of loadstring/plaintext", async () => {
    const src = `print("Olá Mundo Lumyx!")`;
    const obf = obfuscateLuau(src, { preset: "balanced", seed: 101 });

    // Compact size: ~3.5KB instead of a 15KB+ wall of characters
    expect(obf.metrics.obfuscatedBytes).toBeLessThan(4200);
    expect(obf.code.split("\n").length).toBe(1);

    // Zero loadstring/load calls and zero plaintext leakage
    expect(obf.code).not.toContain("loadstring");
    expect(/\bload\s*\(/.test(obf.code)).toBe(false);
    expect(obf.code).not.toContain("Olá Mundo");
    expect(obf.code).not.toContain("print");

    const luauMod = await loadRealLuau();
    expect(luauMod).not.toBeNull();

    const vm = await luauMod!.Lua.create();
    // Explicitly verify neither loadstring nor load exists in the VM!
    expect(vm.execute("return loadstring == nil and load == nil")[0]).toBe(true);

    const printed: string[] = [];
    vm.globals.set(
      "print",
      vm.createFunction((...a: unknown[]) => printed.push(a.join(" ")))
    );

    // Warmup & time execution
    vm.execute(obf.code);
    const t0 = performance.now();
    vm.execute(obf.code);
    const elapsed = performance.now() - t0;

    expect(printed).toEqual(["Olá Mundo Lumyx!", "Olá Mundo Lumyx!"]);
    expect(elapsed).toBeLessThan(15);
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

      -- Recursive local function
      local function fib(n)
        if n <= 1 then return n end
        return fib(n - 1) + fib(n - 2)
      end

      -- Per-iteration upvalue capture in numeric for loop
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
    const outLua54 = await runInWasmoon(obf.code);
    expect(outLua54).toBe("16|31|31|13|10|40");

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe("16|31|31|13|10|40");
  });

  it("handles multi-returns, varargs, method calls, floats, repeat-until scoping, and coroutines", async () => {
    const script = `
      local function multi()
        return "A", "B", "C"
      end

      -- Parentheses truncate multi-return to 1 value
      local onlyOne, secondNil = (multi())
      local x, y, z = multi()
      local tbl = { "start", multi() }

      local obj = {
        base = 2.5,
        calls = 0,
      }
      function obj:calc(a, b, c)
        self.calls = self.calls + 1
        return self.base * a .. ":" .. b .. ":" .. c
      end

      local function getObj()
        obj.calls = obj.calls + 10
        return obj
      end

      -- Method call + open multi-return args; getObj() must evaluate ONCE!
      local mRes = getObj():calc(5, multi())

      -- Repeat-until accessing local declared inside repeat body
      local n = 0
      repeat
        local step = 2
        n = n + step
        local stopNow = (n >= 6)
      until stopNow

      -- Coroutine yield/resume inside virtualized closure (mirrors Roblox task.wait)
      local co = coroutine.create(function(initVal)
        local resumed = coroutine.yield(initVal + 1)
        return resumed * 3
      end)
      local _, y1 = coroutine.resume(co, 9)
      local _, y2 = coroutine.resume(co, 7)

      -- Vararg forwarding
      local function sumVarargs(...)
        local nArgs = select("#", ...)
        local arr = { ... }
        return nArgs .. "/" .. tostring(arr[1]) .. "/" .. tostring(arr[3])
      end

      return table.concat({
        tostring(onlyOne),
        tostring(secondNil),
        x .. y .. z,
        table.concat(tbl, ","),
        mRes,
        tostring(obj.calls),
        tostring(n),
        tostring(y1),
        tostring(y2),
        sumVarargs("k1", nil, "k3"),
      }, "|")
    `;

    const obf = obfuscateLuau(script, { preset: "balanced", seed: 303 });
    const expected = "A|nil|ABC|start,A,B,C|12.5:A:B|11|6|10|21|3/k1/k3";

    expect(await runInWasmoon(obf.code)).toBe(expected);

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe(expected);
  });

  it("compiles full modern Luau syntax: types, +=, //=, ..=, continue, if-expr, backticks, generalized for", async () => {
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
        speed = 0b1010_0000, -- 160
        mode = "Legit",
        extra = true,
      }

      local acc = 0
      local items = { 10, 20, 30, 40 }
      -- Generalized Luau table iteration without pairs/ipairs!
      for idx, val in items do
        if idx == 2 then
          continue
        end
        acc += val
      end

      -- Contextual 'continue' used as a normal local variable!
      local continue = 7
      acc += continue
      acc //= 3 -- (10 + 30 + 40 + 7) // 3 = 87 // 3 = 29

      local tag = \`[{cfg.name :: string}]={clampVal(acc, 50)}_{cfg.speed}\`
      tag ..= "!"
      return tag
    `;

    const obf = obfuscateLuau(luauScript, { preset: "max", seed: 404 });

    const luauMod = await loadRealLuau();
    const vm = await luauMod!.Lua.create();
    expect(vm.execute(obf.code)[0]).toBe("[LumyxV3]=29_160!");
  });

  it("defeats loadstring dumpers, table.concat/string.char hooks, beautifiers, and tampering", async () => {
    const secretScript = `
      local apiUrl = "https://api.example.com/v3/private-key-99481"
      local token = "SUPER_SECRET_TOKEN_XYZ"
      return apiUrl .. "#" .. token
    `;

    const obf = obfuscateLuau(secretScript, {
      preset: "max",
      antiHook: true,
      antiTamper: true,
      seed: 505,
    });

    const luauMod = await loadRealLuau();

    // 1. Normal execution in Luau succeeds & table.concat spy captures NOTHING
    const vmClean = await luauMod!.Lua.create();
    const concatCaptures: string[] = [];
    vmClean.globals.set(
      "__spyConcat",
      vmClean.createFunction((s: string) => concatCaptures.push(s))
    );
    vmClean.execute(`
      local realConcat = table.concat
      table.concat = function(t, sep, i, j)
        local r = realConcat(t, sep, i, j)
        __spyConcat(r)
        return r
      end
    `);
    const cleanOut = vmClean.execute(obf.code);
    expect(cleanOut[0]).toBe(
      "https://api.example.com/v3/private-key-99481#SUPER_SECRET_TOKEN_XYZ"
    );
    expect(concatCaptures.length).toBe(0);

    // 2. Hooking string.char with a Lua spy function poisons decryption BEFORE any string is decoded!
    const vmHooked = await luauMod!.Lua.create();
    const charCaptures: string[] = [];
    vmHooked.globals.set(
      "__spyChar",
      vmHooked.createFunction((s: string) => charCaptures.push(s))
    );
    vmHooked.execute(`
      local realChar = string.char
      string.char = function(...)
        local s = realChar(...)
        __spyChar(s)
        return s
      end
    `);
    const hookedOut = vmHooked.execute(obf.code);
    expect(hookedOut.length).toBe(0);
    expect(charCaptures.length).toBe(0); // MAC rejected stream before K() ever ran!

    // 3. Anti-Beautifier: splitting the single-line VM onto multiple lines shifts debug.info(1,"l") and poisons key!
    const beautified = obf.code.replace(/;/g, ";\n");
    const vmBeautified = await luauMod!.Lua.create();
    const beautifiedOut = vmBeautified.execute(beautified);
    expect(beautifiedOut.length).toBe(0);

    // 4. Anti-Tamper: modifying 1 character of the signature tag silently aborts
    const tampered = obf.code.replace("LMX3::", "HACK::");
    const tamperedOut = vmClean.execute(tampered);
    expect(tamperedOut.length).toBe(0);
  });
});
