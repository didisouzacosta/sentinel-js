# Guia de arquitetura e desenvolvimento do Sentinel JS

## Escopo e fontes de verdade

Sentinel JS (`@didisouzacosta/sentinel`) é um SDK JavaScript para servidor (Node, Deno e Cloudflare
Workers, com middleware para Hono). Ele envia erros ao Sentinel Lab sem depender de pacotes do Sentry.

As fontes deste checkout são, nesta ordem:

- AGENTS.md — regras de engenharia, coordenação e validação. As partes de Swift/SwiftUI não se
  aplicam a este projeto (ver "Exceções à base compartilhada").
- docs/plano-sdk-js.md — decisões (D1–D25), requisitos (R1–R13), critérios de aceite (AC1–AC7) e
  fases.
- PROJECT_BRIEF.md — produto, fluxos, estados e pendências.
- README.md — requisitos públicos e comandos.
- Código e configuração existentes — comportamento efetivamente conectado.

Não trate um tipo, string, pacote ou serviço sem callsite de produção como uma
feature disponível. Não faça migrações de nomes, pastas ou arquitetura sem
escopo explícito.

## Baseline efetiva

- Plataforma e versão mínima:
  - Node 22+ (`engines`; o Node 20 saiu de suporte em 30/04/2026, decisão do dono em 30/11/2026);
  - Deno 2+;
  - Cloudflare Workers com `compatibility_date` atual e sem `nodejs_compat`.
- Projeto: um pacote npm na raiz (`package.json`, ESM, `"private": true` até a fase 4).
- Entradas: `.` (`src/index.ts`, só tipos e identidade), `./node`, `./deno`, `./cloudflare`,
  `./hono`, `./browser`, `./astro` e `./react` (`src/runtime/`).
- Linguagem e versão:
  - TypeScript 7 (`tsc`), `strict`, `noUncheckedIndexedAccess` e `exactOptionalPropertyTypes`;
  - imports relativos com extensão `.ts` (`allowImportingTsExtensions`), que o build reescreve para
    `.js` (`rewriteRelativeImportExtensions`). Assim o mesmo código roda no Deno, no Vitest, no
    workerd e no `dist/` do npm.
- Dependências permitidas:
  - nenhuma de runtime (D11);
  - de desenvolvimento só Biome, TypeScript, Vitest, `@cloudflare/vitest-plugin`, `@types/node`,
    `@cloudflare/workers-types` (só tipos) e `hono` (só para testar o middleware de verdade). Os três
    últimos entraram nas fases 1 e 2, cobertos pela autorização do dono de 30/11/2026 para seguir o
    plano inteiro;
  - qualquer nova dependência precisa da aprovação do dono;
  - o Hono não é dependência nem peer dependency: o middleware usa um tipo estrutural
    (`HonoContextLike`) que todo `Context` do Hono 4 satisfaz (mudança em relação à D19, mais simples
    e com zero dependências mesmo para quem usa Hono).
- APIs: só APIs da web nas pastas comuns (`fetch`, `crypto.randomUUID`, `TextEncoder`,
  `AbortSignal.timeout`). O `tsconfig.json` cobre só `src/` (sem `src/runtime/node.ts`), com `lib`
  ES2023 + DOM e `types: []`, para que um `process` ou `Deno` fora de `src/runtime/` não compile.
  Os testes ficam no `tsconfig.node.json`: os tipos do Vitest trazem os do Node e tornariam
  `process` global em todo o projeto.
- Sintaxe só apagável (`erasableSyntaxOnly`): sem `enum`, `namespace` nem parameter properties.
  Assim o Node 22 roda o código-fonte direto (`--experimental-strip-types`) nos testes de runtime.

## Coordenação dos subagentes

Use os níveis de execução e os papéis definidos e detalhados no `AGENTS.md`,
executados por subagentes que o agente principal cria com a ferramenta em uso:

- Nível 0 (direto): o agente principal executa sem subagentes.
- Nível 1 (padrão): subagente no papel Developer com plano curto → revisão por
  subagente no papel Manager, somente leitura.
- Nível 2 (completo): Manager planeja → Developer implementa e valida →
  Manager revisa.

Correções voltam ao Developer e passam por re-revisão até não restarem
apontamentos `BLOCKING`.

- Nível mínimo por área:
  - nível 2 para `src/envelope/`, `src/transport/` e `src/runtime/` (rede, protocolo, ganchos de
    processo e concorrência);
  - nível 1 para o restante;
  - nível 0 só para documentação e configuração sem mudança de comportamento.
- Com plano aprovado pelo dono, o agente principal implementa e um Manager revisa no fim de cada
  fase.

## Arquitetura

Alvo do plano (D1, `docs/plano-sdk-js.md` → "Arquitetura"). As pastas aparecem quando a fase que as
usa começa.

- Entrada e composição:
  - `src/core/`: a fachada `Sentinel` com `Options`, `Scope` e `Client`;
  - `src/index.ts`: reexporta o que é comum.
- Domínio: `src/model/`, com tipos do evento (Event, Exception, StackFrame, Breadcrumb, User,
  SdkInfo) em objetos simples e imutáveis.
- Protocolo:
  - `src/envelope/`: DSN e codificação do envelope;
  - `src/stack/`: parser de stack V8 e `in_app`.
- Infraestrutura: `src/transport/`, com transporte por `fetch`, mapeamento das respostas,
  `Retry-After` e fila em memória com backoff.
- Runtimes: `src/runtime/node.ts`, `deno.ts`, `cloudflare.ts`, `hono.ts`, `browser.ts`, `astro.ts` e
  `react.ts`, os únicos arquivos que podem tocar `process`, `Deno`, `ExecutionContext`, `window`,
  Hono, Astro ou React (Hono e Astro só por tipos estruturais, sem dependência). O `react.ts` é o
  único que importa um pacote: `react`, dependência *peer* opcional (W5). No JSR o `imports` do
  `jsr.json` fixa `npm:react@^19`: o especificador do Deno não aceita `>=18` nem `^18 || ^19`, e `*`
  falha no `deno publish` sem `package.json` (`missing-constraint`). App Deno com React 18 usa o
  pacote do npm (`npm:@didisouzacosta/sentinel`).
- Identidade: `src/version.ts`, com `SDK_NAME = 'sentinel.javascript'` e `SDK_VERSION` igual ao
  `package.json`, o que é conferido por teste.
- Testes:
  - `test/` espelha `src/`, com dublês em `test/support/fakes.ts` (relógio e `fetch`);
  - `test/runtime/` tem as suítes de cada runtime. `node.test.ts` sobe processos filhos
    (`test/runtime/node-fixtures/`) contra um servidor HTTP local; `deno.test.ts` (roda com
    `deno test`) faz o mesmo com `test/runtime/deno-fixtures/`, cada filho só com
    `--allow-net=127.0.0.1`; `deno-hooks.test.ts` testa a lógica dos ganchos do Deno no Vitest;
  - `test/contract.test.ts` e `test/fixtures/handled-error.envelope` formam o contrato com o
    servidor (cópia em `sentinel-lab/packages/workers-sentinel/test/fixtures/sentinel-js-handled-error.envelope`).
- Exemplos: `examples/node/`, `examples/deno/` e `examples/worker/` (AC3).

## Estado, concorrência e efeitos

- Fonte de verdade: o escopo da fachada; cada `capture` copia o escopo. Não há estado global além
  da instância da fachada.
- Concorrência: tudo é assíncrono por `fetch`. `capture` retorna na hora e nunca lança exceção
  (R13).
- Limites: fila em memória com `maxQueue` (padrão 30) e descarte dos mais antigos. 50 breadcrumbs e
  50 tags. No máximo 100 frames.
- Efeitos:
  - rede só para o endpoint do DSN;
  - nenhum arquivo é gravado;
  - no Workers, o envio vai pelo `ctx.waitUntil`;
  - no Node, `beforeExit` e `SIGTERM` fazem `flush`;
  - no Deno, o `beforeunload` faz `flush` uma vez, e um erro não tratado faz `flush` e sai com código 1;
    o SDK não usa nenhuma API do Deno que peça permissão além da rede.

## Regras de implementação

- Injete `fetch`, relógio e temporizadores nas fronteiras, para os testes não tocarem a rede nem
  esperarem tempo real.
- Preserve cancelamento e tratamento de erros: nenhuma função pública lança exceção.
- Não adicione dependências sem aprovação explícita.
- Mantenha segredos fora do repositório. Os testes usam DSNs falsos.
- Preserve alterações locais não relacionadas.

## Estilo e formatação

- Biome (`biome.json`):
  - tabs, 100 colunas e aspas simples;
  - regras `recommended`;
  - organiza os imports;
  - não formata Markdown (`!**/*.md`), para não reescrever as tabelas dos documentos;
  - não entra em `.ai/shared`.
- `npm run format` corrige; `npm run lint` (`biome ci`) é o gate do CI.
- Nomes e comentários de código em inglês; documentos do projeto em português.

## Exceções à base compartilhada

- O `ai-bootstrap` da base `didisouzacosta/AI` não foi executado: ele instala SwiftLint,
  SwiftFormat, `scripts/lint-swift.sh`, skills de SwiftUI e `SWIFT_REFERENCE.md`, que não servem a
  um projeto TypeScript. Foram adotados só o submódulo `.ai/shared`, o link `AGENTS.md`,
  `CLAUDE.md` e estes dois documentos.
- Por isso, `scripts/lint-swift.sh`, `.swiftlint.yml`, `.swiftformat` e as skills de Swift
  ausentes são esperados. O gate de estilo aqui é o Biome.
- O `ai-update` também não se aplica. Para atualizar as regras, avance o submódulo à mão:
  `git submodule update --remote .ai/shared`.

## Testes e validação

- Unidade e runtime Node: `npm test` (Vitest; exclui só as suítes de workerd e Deno).
- Contrato: `RECORD_FIXTURES=1 npm test -- contract` regrava a fixture. Copie para o sentinel-lab no
  mesmo PR.
- workerd: `npm run test:workerd`. O `vitest.workers.config.ts` roda `test/runtime/workerd.test.ts`
  dentro do workerd, com `@cloudflare/vitest-plugin`, sem `nodejs_compat`.
- Deno: `npm run test:deno` (`deno test --no-npm test/runtime/deno.test.ts`) e
  `deno check test/runtime/deno.test.ts`.
- Browser: `npm run build && npm run test:browser` (Playwright, Chromium real; `playwright.config.ts`
  roda `test/browser/*.pw.ts`, com um servidor de páginas e uma ingestão falsa em outra origem).
- Astro: `npm ci --prefix examples/astro` uma vez; `test/browser/astro.pw.ts` constrói e serve o exemplo
  (adaptador do Node) contra a ingestão falsa. Sem o exemplo instalado, o teste é pulado fora do CI.
- React: `test/browser/react.pw.ts` empacota `test/browser/react/app.ts` com esbuild duas vezes, com o
  React 19 da raiz e com o React 18 de `test/browser/react18` (`npm ci --prefix test/browser/react18`
  uma vez; sem ele, os testes do 18 são pulados fora do CI). O `examples/react` (Vite) só é
  conferido por tipos e build no CI.
  Instale o navegador uma vez com `npx playwright install --only-shell chromium`.
- Tamanho: `npm run size` (gzip de `/browser` empacotado com esbuild; falha acima de 8 KiB).
- Tipos: `npm run typecheck`, que roda três projetos:
  - `tsconfig.json`: o código comum, sem tipos de runtime;
  - `tsconfig.node.json`: a entrada Node e os testes;
  - `tsconfig.workers.json`: as entradas Cloudflare e Hono, `examples/worker` e o teste de tipos
    `test/types/worker-handler.ts`, com os tipos reais do Workers.
- Build: `npm run build`, que gera `dist/` com `.js`, `.d.ts` e source maps.
- Lint: `npm run lint`.
- CI: `.github/workflows/ci.yml` roda lint e typecheck, Node 22 e 24, Deno 2, workerd, Chromium e o
  limite de tamanho a cada push e PR.
- Serviços live: a partir da fase 1, um Sentinel local (`wrangler dev` do sentinel-lab). Depois, o
  projeto de teste em produção.
- Validações ainda não executadas: todas as de comportamento (AC1–AC7). A fase 0 só prova que o
  pacote carrega nos três runtimes.

## Entrega

- Checklist de aceitação: os critérios da fase em `docs/plano-sdk-js.md` e o CI verde.
- Um PR por fase. Toda fase termina com duas revisões do diff do PR:
  - um `/code-review`;
  - uma análise de segurança (`security-review`), olhando vazamento de dados (PII, segredos, caminhos),
    o que vai pela rede, entrada não confiável e dependências.
  Os apontamentos reais são corrigidos, ou têm o motivo registrado no PR quando não forem corrigidos.
  O merge vem depois das duas revisões, do CI verde e do ok do dono (regras do dono, 30/11/2026).
- Arquivos de documentação a atualizar:
  - README;
  - CHANGELOG (`[Unreleased]`);
  - a tabela "Andamento" do plano;
  - `.ai/PROJECT_BRIEF.md`.
- Versão e tags: SemVer e tags sem `v` (`0.1.0`), com o CHANGELOG no formato Keep a Changelog. A
  publicação no npm e no JSR é feita pelo dono (fase 4).
- Artefatos temporários a limpar: `dist/`, `*.tgz` e `.wrangler/`, todos no `.gitignore`.
- Riscos conhecidos: ver "Riscos e pontos em aberto" no plano.
