# Lumyx Obfuscator v2.0 (`/\/\/\`)

**Lumyx** é um obfuscador **Luau / Roblox** de alta performance projetado para gerar código **forte, leve, rápido de executar** e com assinatura estética rítmica **`/\/\/\`** (Run-Length Limited RLL-2, sem repetições triplas `///` ou `\\\`), acompanhado de um sistema integrado de **Loadstring Raw** pronto para `loadstring(game:HttpGet(...))()`.

## Principais Recursos

- **Estética `/\/\/\` RLL-2 + Homóglifos ZigZag (`vVvVwVv`)**: Sequências quase idênticas tanto no fluxo cifrado quanto nos identificadores da VM.
- **7 Camadas de Proteção Leve e Rápida**:
  1. **Lexer Completo Luau**: Suporte nativo a sintaxe moderna Luau (`+=`, `..=`, `continue`, `if..then..else` inline, interpolação `` `...` `` e anotações de tipos `export type`, `: number`) sem corromper strings ou comentários.
  2. **Renomeação Escopada de Variáveis**: Preserva sombreamento de variáveis locais, `self` implícito em métodos `:method()`, varargs `...` e múltiplos retornos `return`.
  3. **Cofre Polimórfico de Strings Memoizado**: Strings descriptografadas sob demanda (`O(1)` em cache para loops/RenderStepped) com mascaramento afim de índices.
  4. **Ocultação de Globais (`_ENV` / `getgenv` Proxy)**: Remove referências explícitas como `game`, `workspace`, `Players` e chaves de tabelas `{ Key = ... }`.
  5. **Compressão Lossless BPE (`O(M)` em passagem única)**: Reduz o payload interno em 35%–55% com descompressão linear instantânea em Luau.
  6. **Cifra de Fluxo Xorshift32-Weyl-CBC + MAC 16-bit**: Realimentação de texto cifrado com verificação de integridade antes da execução.
  7. **Anti-Tamper & Anti-Hook `[C]` Acoplados à Chave**: Qualquer adulteração na assinatura ou hook em `loadstring` altera o key-schedule da VM e aborta silenciosamente sem expor o código.
- **Gerador Integrado de Loadstring Raw (`/raw/:slug`)**:
  - Gera instantaneamente `loadstring(game:HttpGet("https://.../raw/<slug>"))()`.
  - Suporte opcional a **Executor Shield** (bloqueia visualização direta no navegador, liberando apenas `game:HttpGet`), **Key na URL (`?key=...`)**, **Slug customizado** e **Contador de execuções**.

## Desenvolvimento Local

```bash
npm install
npm run dev
```

Para rodar a suíte de testes automatizados (incluindo execução real em VM Lua/Luau):

```bash
npm test
```
