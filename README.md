# Lumyx Obfuscator v3.0 — Luau Bytecode Virtualizer & Loadstring

Virtualizador de bytecode customizado para **Luau / Roblox**, focado em **execução instantânea**, **tamanho leve** e **proteção real contra dump e deobfuscação**.

## Arquitetura de Segurança (Sem `loadstring` no código obfuscado)

1. **Compilador AST Luau -> Bytecode Customizado (`parser.ts` + `compiler.ts`)**
   - Compila o código-fonte Luau diretamente para instruções de uma máquina virtual de registradores própria (`Proto`, registradores `1`-based, células de upvalues mutáveis e protótipos aninhados).
   - **Zero `loadstring` / Zero `load`:** O código-fonte original nunca existe dentro do script gerado — interceptar `loadstring` ou `luau_load` em executores não captura o código original.
2. **ISA Polimórfica por Build + Dead-Opcode Stripping (`vm-emitter.ts`)**
   - A cada compilação, os códigos de operação são embaralhados aleatoriamente, a ordem dos operandos `[op, A, B, C]` é permutada no fluxo binário e **apenas os opcodes usados pelo script** são emitidos na VM (um `print("Olá")` gera ~3.3 KB em linha única em vez de dezenas de kilobytes).
3. **Constantes Efêmeras + Anti-Constant-Dumper**
   - Strings nunca ficam salvas em texto puro nem usam `table.concat` (imune a spys de `table.concat` e varreduras `getgc(true)` no modo `Máximo`).
4. **Anti-Hook `[C]` + Anti-Tamper MAC + Anti-Beautifier**
   - Verifica integridade nativa `[C]` de `string.byte`, `string.char` e `pcall`.
   - Vincula o delta de linha (`debug.info(1, "l")`) e a assinatura `LMX3::` diretamente à chave Xorshift32-Weyl-CBC + MAC de 16 bits: formatar/quebrar linhas ou alterar 1 caractere invalida silenciosamente toda a chave do bytecode.

## Desenvolvimento Local

```bash
npm install
npm test
npm run dev
```
