# Lumyx Obfuscator — Luau ChaCha20-Poly1305 AEAD Bytecode Virtualizer & Loadstring

Virtualizador de bytecode customizado para **Luau / Roblox / Lua 5.1–5.4 / LuaJIT**, focado em **execução instantânea**, **portabilidade total** e **proteção criptográfica padronizada (IETF RFC 8439 + RFC 8018)**.

## Arquitetura Técnica (Zero `loadstring` / Zero `debug` / Zero Primitivas Customizadas)

1. **Compilador AST Luau -> Bytecode de Registradores Validado (`parser.ts` + `compiler.ts`)**
   - Compila o código-fonte Luau diretamente para o ISA completo de **45 instruções** da máquina virtual Lumyx (`maxRegs` exato por protótipo, inicialização explícita dos registradores `1..maxRegs`, metadados de frame `_fr = {t, v, n}`, células de upvalues mutáveis `_pr[5]` e árvore recursiva de subprotótipos `_pr[6]`).
   - **Zero `loadstring` / Zero `load`:** O código-fonte original nunca existe dentro do script gerado.
2. **Criptografia Autenticada Padronizada IETF RFC 8439 `AEAD_CHACHA20_POLY1305` (`crypto.ts`)**
   - Fluxo de bytecode criptografado com **ChaCha20 de 20 rodadas (chave de 256 bits, nonce de 96 bits, contador `1..N`)** e autenticado em tempo constante por **Poly1305 One-Time MAC (bloco `0`, aritmética exata `mod 2^130 - 5`)**, 100% interoperável bit a bit com OpenSSL (`chacha20-poly1305`).
   - **Derivação de Chave Padronizada:** No modo autônomo usa compartilhamento de segredo XOR 2-de-2 de 256 bits em Base85 embaralhado; no modo **Chave Externa (`executionKey`)** usa **PBKDF2-HMAC-SHA256 padrão (IETF RFC 8018 / RFC 2104 / FIPS 180-4)** com salt aleatório de 128 bits e **zero material de chave embutido no script**.
3. **Verificador Completo de Bytecode em Load-Time (`vm-emitter.ts`)**
   - Impõe limites estritos pré-alocação em `_nc`, `_ni`, `_nu`, `_ns`, comprimento de strings e profundidade máxima de recursão de protótipos (`<= 64`).
   - Valida **22 regras de integridade estrutural e semântica** antes da execução: tipos e faixas de todos os operandos (`A`, `B`, `C`), zeramento obrigatório de slots não usados, tipos de constantes (`string` obrigatória para `GETENV`/`SETENV`/`GETPROP`/`SETPROP`/`SELF`), compatibilidade `VARARG <-> isVararg`, pareamento cruzado `FORPREP <-> FORLOOP` e `TFORPREP <-> TFORLOOP`, e terminador de bloco.
4. **Portabilidade Luau / Roblox / Lua 5.1–5.4 / LuaJIT**
   - Resolução de ambiente protegida por `pcall(getfenv, 0)` compatível com ambientes sandboxed do Roblox (onde `_G` é uma tabela isolada `{}` e globais residem atrás do `__index` de `getfenv()`) e com metatables estritas em `_G`, sem acessos nus a `_ENV`, sem dependência de `debug`, e com suporte nativo a `bit32` + fallback puro determinístico.

## Desenvolvimento Local

```bash
npm install
npm test
npm run dev
```
