# Lumyx Obfuscator — Luau ChaCha20-AEAD Bytecode Virtualizer & Loadstring

Virtualizador de bytecode customizado para **Luau / Roblox / Lua 5.1–5.4 / LuaJIT**, focado em **execução instantânea**, **tamanho leve** e **proteção criptográfica autenticada contra dump e adulteração**.

## Arquitetura de Segurança (Zero `loadstring` / Zero `debug`)

1. **Compilador AST Luau -> Bytecode de Registradores Validado (`parser.ts` + `compiler.ts`)**
   - Compila o código-fonte Luau diretamente para instruções de uma máquina virtual de registradores própria (`maxRegs` exato por protótipo, registradores `_r` separados de metadados de frame `_fr = {t, v, n}`, células de upvalues mutáveis e protótipos aninhados).
   - **Zero `loadstring` / Zero `load`:** O código-fonte original nunca existe dentro do script gerado.
2. **Criptografia Autenticada ChaCha20-256 + Encrypt-then-MAC 128-bit (`crypto.ts`)**
   - Fluxo de bytecode selado com **ChaCha20 de 20 rodadas (RFC 8439, chave de 256 bits + nonce de 96 bits)** e autenticado antes da decriptação por **MAC de 128 bits** em tempo constante.
   - **Derivação de Chave por Esponja ChaCha (Sem constantes literais de chave):** Opera com divisão não-linear em duas partes Base85 embaralhadas ou no modo **Chave Externa (`executionKey` PBKDF de 64 rodadas)** com **zero material de chave embutido no script**.
3. **Verificador Estrutural de Bytecode em Load-Time + Despacho O(1) (`vm-emitter.ts`)**
   - Valida cabeçalho mágico, tamanho exato do stream (sem bytes excedentes), limites de registradores `1..maxRegs`, índices de constantes `1..numConsts`, alvos de salto `1..numInstrs`, upvalues e subprotótipos antes de executar qualquer instrução.
   - Tabela de despacho O(1) `_H[_op]` com remoção de opcodes mortos e **zero variáveis ou parâmetros locais não utilizados**.
4. **Compatibilidade Multi-Versão Lua 5.1–5.4 / LuaJIT / Luau**
   - Zero dependência da biblioteca `debug`, resolução prioritária de `table.unpack` com fallback seguro para `unpack`, e suporte nativo a `bit32` com fallback automático por LUT 16×16.

## Desenvolvimento Local

```bash
npm install
npm test
npm run dev
```
