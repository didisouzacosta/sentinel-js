# Plano: SDK JavaScript próprio do Sentinel (Node, Deno e Cloudflare Workers)

Decidido com o dono em 30/11/2026. A sessão de perguntas ficou registrada nas decisões D1 a D25 abaixo.

## Objetivo

Um SDK JavaScript próprio que envia erros de aplicações de servidor ao [Sentinel](https://github.com/didisouzacosta/sentinel-lab):

- não depende de nenhum pacote `@sentry/*` nem de qualquer outra biblioteca;
- tem a mesma cara do [SentinelKit](https://github.com/didisouzacosta/sentinel-ios), o SDK iOS.

Browser, Astro no cliente e Expo/React Native ficam para planos próprios, sobre o mesmo núcleo.

**Pronto quando:**

- a API do Tem Horário, em produção, reporta erros ao Sentinel com este SDK no lugar do reporter caseiro;
- o pacote está publicado no npm e no JSR;
- os guias do Sentinel recomendam o SDK para Node, Deno e Cloudflare Workers.

## Decisões

| # | Decisão |
|---|---|
| D1 | Um pacote com núcleo comum e entradas por runtime: `/node`, `/deno`, `/cloudflare` e `/hono`. |
| D2 | O fio continua sendo o envelope que o Sentinel já entende; o servidor não muda. |
| D3 | Escopo da v1: erros capturados e não tratados, breadcrumbs, tags, contexto, usuário (só `id`), `release`, `environment` e dados da requisição sem corpo. Fora: tracing, sessões e profiling. |
| D4 | Source maps fora deste plano. A v1 manda os frames como o runtime os produz, com o nome real do arquivo e a função. A stack real do piloto (D18) decide se o plano de source maps vem logo depois. |
| D5 | Repositório próprio, `didisouzacosta/sentinel-js`, público. |
| D6 | Publicado no npm (Node e Workers) e no JSR (Deno). Quem publica é o dono, com os tokens dele. Até lá, os projetos usam a dependência pelo GitHub. |
| D7 | Privacidade por padrão, sem trava de consentimento: sem PII, sem IP, sem corpo de requisição. Headers de autenticação e cookies são removidos no próprio SDK. |
| D8 | Browser e Expo entram depois, em planos próprios, sobre o mesmo núcleo. Plano seguinte (07/12/2026): [`plano-sdk-web-mobile.md`](plano-sdk-web-mobile.md), com browser, Astro, React e React Native. |
| D9 | Nome: `@didisouzacosta/sentinel`. |
| D10 | Mínimos: Node 22+ (era 20+; o Node 20 saiu de suporte em 30/04/2026, e o dono subiu o mínimo em 30/11/2026), Deno 2+, Cloudflare Workers com `compatibility_date` atual e sem exigir `nodejs_compat`. |
| D11 | TypeScript, zero dependências de runtime, só ESM. Build com `tsc` para o npm; no JSR, publicado direto do código-fonte. Parser de stack V8 próprio. |
| D12 | API com os nomes do SentinelKit: `Sentinel.start`, `Sentinel.capture`, e assim por diante. Um guia de migração mostra a troca vinda do SDK do Sentry. |
| D13 | Fila em memória limitada, com nova tentativa, backoff e `Retry-After`, e `Sentinel.flush(timeoutMs)`. No Node, envia o que estiver pendente no `beforeExit` e no `SIGTERM`. No Workers, envia pelo `ctx.waitUntil`. |
| D14 | Testes em três camadas: unidade; contrato (fixture byte a byte, aceita pelo servidor); integração por runtime contra um Sentinel local, e depois produção. |
| D15 | Depois de verificados, os guias do Sentinel (tela de setup, MCP e README) recomendam o SDK para Node, Deno, Bun e Workers. O SDK do Sentry fica como alternativa. O Bun aparece como "não testado". |
| D16 | Plano neste arquivo e resumo no sentinel-lab (`docs/plano-sdk-js.md`). Tarefas no projeto SMS do Kaneo, renomeado para "Sentinel · MCP e SDKs". |
| D17 | Piloto: a API do Tem Horário (Worker com Hono). O SDK entra pela porta `ErrorReporter`, no lugar do `EnvelopeErrorReporter`. O site Astro continua com o reporter caseiro. |
| D18 | No piloto, um erro real forçado em produção serve de critério. Se os frames do app aparecerem só como `index.js:linha`, o plano de source maps no servidor vira o próximo trabalho. |
| D19 | A entrada `/hono` é um middleware que captura o erro do `onError`, põe rota, método e `request_id` nas tags e envia pelo `waitUntil`. Na fase 2, o Hono deixou de ser peer dependency: o middleware usa um tipo estrutural que o `Context` do Hono 4 satisfaz, e o pacote fica sem nenhuma dependência. |
| D20 | `Sentinel.setUser({ id })` aceita só o `id`, nunca e-mail ou IP, e é opcional. |
| D21 | Kaneo como fase opcional: o SDK substitui o stub vazio do `@sentry/node` em `cloudflare/` do fork. |
| D22 | Ordem das fases: 1 núcleo e Node; 2 Cloudflare, Hono e piloto; 3 Deno; 4 publicação e guias; 5 Kaneo. |
| D23 | Mesmo processo do SentinelKit: `AGENTS.md` compartilhado, nível 2 para núcleo e transporte, CHANGELOG no formato Keep a Changelog e tags sem `v`. |
| D24 | O guia "No SDK" do Sentinel passa a mandar `timestamp` como string ISO. Mudança separada no sentinel-lab. |
| D25 | Repositório público. |

Escolhas por convenção (o dono pode trocar):

- `sdk.name` é `sentinel.javascript` e `sdk.version` é a versão do pacote;
- `platform` é `node` (Node e Bun), `javascript` (Deno e Workers) ou `other`;
- o frame é `in_app` quando o caminho não contém `node_modules` nem `node:`/`ext:`/`deno:`;
- a primeira versão é `0.1.0`.

## Contrato com o servidor (o que o Sentinel faz hoje)

Levantado no código do sentinel-lab em 30/11/2026:

- **Endpoint:** `POST {origem}/{prefixo}/api/{projectId}/envelope/` com `Content-Type: application/x-sentry-envelope`, aceita `Content-Encoding: gzip`.
- **Autenticação:** `X-Sentry-Auth: Sentry sentry_version=7, sentry_client=sentinel.javascript/<versão>, sentry_key=<chave>`, igual ao SentinelKit.
- **Respostas:**
  - 200 com `{id}`;
  - 400 `parse_failed`;
  - 401 `missing_auth` / `invalid_auth`;
  - 413 acima de 27 MiB;
  - 429 com `Retry-After` (cota por hora);
  - 503 com `Retry-After` (expurgo ou falha de armazenamento).
- **O que o servidor ajusta:**
  - `event_id` com 32 hex;
  - `timestamp` precisa ser **string ISO**, com no máximo um dia de diferença;
  - `level` entre fatal, error, warning, info e debug;
  - até 50 tags de texto, com até 200 caracteres para serem indexadas;
  - breadcrumbs: o servidor guarda os primeiros 50, então o SDK manda só os 50 últimos;
  - frames: no máximo 100, cortados no meio;
  - transações são descartadas.
- **Agrupamento:** usa `exception.values[0]`: tipo, valor normalizado e os 3 frames do topo (`filename:function:lineno`, preferindo `in_app`). Título `Tipo: valor`. O culprit é `transaction`, ou o frame do topo.
- **Limpeza no servidor:** headers de autenticação e cookies viram `[Filtered]`; o IP do usuário é removido. O SDK faz o mesmo antes de enviar (D7).

## Arquitetura

```text
src/
  core/        Sentinel (fachada), Options, Scope, Client: comum a todos os runtimes
  model/       Event, Exception, StackFrame, Breadcrumb, User, SdkInfo
  envelope/    DSN (parse e URL), EnvelopeEncoder (cabeçalho e itens com length em bytes)
  stack/       parser de stack V8 (Error.stack → frames, ordem do chamador para o chamado), in_app
  transport/   Transport (fetch), resultado 2xx/429/4xx/5xx, RetryAfter, DeliveryQueue (memória, backoff 30 s → 1 h)
  runtime/
    node.ts        uncaughtException, unhandledRejection, beforeExit e SIGTERM, contexts.runtime
    deno.ts        error e unhandledrejection no globalThis, unload, contexts.runtime
    cloudflare.ts  withSentinel(handler) para fetch, scheduled e queue; waitUntil; request do Workers
    hono.ts        middleware de onError, tags de rota, método e request_id, waitUntil
test/          espelha src/, com fixtures/ (envelope de contrato) e support/ (dublês de fetch e de relógio)
examples/      node/, deno/, worker/ (apps mínimos para a integração)
```

**Regras:**

- Só APIs da web nas pastas comuns: `fetch`, `crypto.randomUUID`, `TextEncoder`, `AbortSignal.timeout`. O que é de um runtime (`process`, `Deno`, `ExecutionContext`) fica só em `runtime/`.
- Nenhum estado global além da instância da fachada. O escopo é copiado em cada `capture`.
- Nada é enviado sem DSN válido. Um DSN inválido deixa o SDK desligado e registra uma única linha no console.

## API pública (v1)

```ts
import { Sentinel } from '@didisouzacosta/sentinel/node'; // ou /deno, /cloudflare

Sentinel.start({
  dsn: 'https://<chave>@sentinel.exemplo.com/2',
  environment: 'production',     // padrão: 'production'
  release: 'api@1.4.0',          // opcional
  serverName: undefined,         // opcional; por padrão não vai (pode identificar a máquina)
  beforeSend: (event) => event,  // opcional; null descarta
  captureUnhandled: true,        // ganchos do runtime
  maxQueue: 30,                  // envelopes em memória
});

Sentinel.capture(error);                                   // Error ou valor qualquer
Sentinel.capture({ message: 'Fila cheia', level: 'warning' });
Sentinel.addBreadcrumb({ category: 'db', message: 'query', level: 'info' }); // guarda 50
Sentinel.setTag('route', '/orders');                       // até 50; chave ≤32, valor ≤200
Sentinel.setUser({ id: 'business_123' });                  // só id
Sentinel.withScope((scope) => { scope.setTag('job', 'x'); Sentinel.capture(err); });
await Sentinel.flush(2000);
```

```ts
// Cloudflare Workers
import { Sentinel, withSentinel } from '@didisouzacosta/sentinel/cloudflare';
export default withSentinel((env) => ({ dsn: env.SENTINEL_DSN, release: env.RELEASE }), {
  async fetch(request, env, ctx) { /* ... */ },
});

// Hono
import { sentinel } from '@didisouzacosta/sentinel/hono';
app.use('*', sentinel());   // captura no onError, tags de rota/método/request_id, waitUntil
```

`capture` sempre retorna na hora, com o `event_id`, e nunca lança exceção.

## Requisitos

- **R1 — DSN:**
  - parse de `http(s)://chave@host[:porta][/prefixo]/projeto`, com o prefixo mantido;
  - endpoint `…/api/{projeto}/envelope/`;
  - um DSN inválido deixa o SDK desligado.
- **R2 — Envelope:**
  - cabeçalho com `event_id`, `sent_at` e `sdk`;
  - item `{"type":"event","length":<bytes UTF-8>}`;
  - JSON com chaves em ordem estável;
  - `timestamp` em ISO 8601 UTC com milissegundos.
- **R3 — Stack:**
  - o parser V8 cobre `at fn (arquivo:linha:coluna)`, `at arquivo:linha:coluna`, `async`, `new`, `eval` e `<anonymous>`;
  - frames na ordem do Sentry, do chamador para o chamado;
  - `in_app` pela regra acima;
  - no máximo 100 frames, mantendo os do topo;
  - `cause` vira uma `exception` adicional, até 5 níveis.
- **R4 — Valores não-`Error`:** string, objeto ou `undefined` viram `exception` com `type` `Error` e `value` legível, sem quebrar o envio.
- **R5 — Escopo:**
  - tags (até 50; chave ≤32, valor ≤200, o resto é descartado);
  - breadcrumbs (os 50 últimos);
  - contexto (`runtime`, `os` quando disponível);
  - usuário só com `id`;
  - `withScope` isola as mudanças.
- **R6 — Privacidade:**
  - requisição só com `url` (query com chaves secret, token, key, password e credential mascaradas), `method` e headers sem `authorization`, `cookie`, `set-cookie` e os outros da lista padrão do Sentinel;
  - nunca corpo, IP ou e-mail;
  - `beforeSend` roda por último.
- **R7 — Transporte:**
  - 2xx: aceito;
  - 429: espera `Retry-After` (segundos ou data HTTP; padrão 60 s);
  - outros 4xx: descartado;
  - 5xx e erro de rede: nova tentativa com backoff exponencial de 30 s a 1 h, respeitando `Retry-After`;
  - limite de rede e limite de cota controlados em separado.
- **R8 — Fila:**
  - em memória, com até `maxQueue` envelopes; descarta os mais antigos;
  - `flush(timeout)` resolve quando a fila esvazia ou o tempo acaba, e diz qual dos dois aconteceu;
  - nunca grava em disco.
- **R9 — Node:**
  - `uncaughtException` e `unhandledRejection` capturados com `mechanism.handled = false`;
  - o comportamento padrão do Node é mantido (o processo encerra no `uncaughtException`), depois de tentar o envio por até 2 s;
  - `beforeExit` e `SIGTERM` fazem `flush`.
- **R10 — Deno:**
  - eventos `error` e `unhandledrejection` do `globalThis` capturados;
  - `unload` faz `flush`;
  - funciona com `--allow-net=<host do DSN>`.
- **R11 — Cloudflare:**
  - `withSentinel` cobre `fetch`, `scheduled` e `queue`;
  - um erro não tratado é capturado e relançado, sem mudar a resposta do Worker;
  - o envio vai pelo `ctx.waitUntil`;
  - a requisição do Workers vira `request` (R6);
  - não usa `nodejs_compat`.
- **R12 — Hono:**
  - o middleware captura o erro do `onError` com tags `route`, `method` e `request_id` (quando houver), sem mudar a resposta;
  - funciona com Hono 4 em Workers e em Node.
- **R13 — Robustez:** nenhuma função pública lança exceção. Falhas internas viram uma linha de aviso no console, no máximo uma por minuto.

## Critérios de aceite

- **AC1** — Unidade: DSN, envelope, parser de stack com amostras reais de Node 22/24, Deno 2 e workerd, escopo, privacidade, transporte (com fetch e relógio dublês) e fila. Tudo verde em `npm test`.
- **AC2** — Contrato: `test/fixtures/handled-error.envelope` é gerado pelo SDK e comparado byte a byte (`RECORD_FIXTURES=1` para regravar). Uma cópia idêntica no sentinel-lab (`test/sentinel-js-contract.test.ts`) é aceita pelo servidor e produz uma issue com o título, o nível, a plataforma e o culprit esperados.
- **AC3** — Integração local: `examples/node`, `examples/deno` e `examples/worker` (rodando no workerd) enviam um erro capturado e um não tratado a um Sentinel local (`wrangler dev`), e as duas issues aparecem com stack, tags e `request` sem headers sensíveis.
- **AC4** — Produção: um evento de cada runtime chega a um projeto de teste do Sentinel de produção.
- **AC5** — Piloto: a API do Tem Horário, em produção, troca o `EnvelopeErrorReporter` pelo SDK, sem mudar o domínio. Um erro forçado aparece no Sentinel com as tags `route`, `method`, `request_id` e `user.id`. A avaliação da stack (D18) fica registrada aqui.
- **AC6** — Pacote: `npm pack` e `deno publish --dry-run` passam; o tarball não tem dependências de runtime e cada entrada importa em seu runtime.
- **AC7** — Guias: depois do AC4, os guias do Sentinel para Node, Deno, Bun e Cloudflare Workers recomendam o SDK, cada um com o status correto, e o guia "No SDK" manda `timestamp` em ISO (D24).

## Fases

| Fase | Entrega | Critérios |
|---|---|---|
| 0 — Repositório | `package.json`, `tsconfig`, Biome, Vitest, CI (lint, typecheck e testes em Node 22 e 24, Deno 2 e workerd); `AGENTS.md` e `.ai/` | CI verde |
| 1 — Núcleo e Node | R1–R9, R13, AC1, AC2 (com o PR do teste de contrato no sentinel-lab), `examples/node` | AC1, AC2, AC3 (Node) |
| 2 — Cloudflare, Hono e piloto | R11, R12, `examples/worker`; troca do adaptador na API do Tem Horário (PR no repositório dele) | AC3 (Worker), AC4, AC5 e a decisão de D18 |
| 3 — Deno | R10, `examples/deno` | AC3 (Deno), AC4 (Deno) |
| 4 — Publicação e guias | `0.1.0` com tag e CHANGELOG; publicação no npm e no JSR pelo dono; guias do Sentinel e correção do guia "No SDK" | AC6, AC7 |
| 5 — Kaneo (opcional) | O SDK no lugar do stub `cloudflare/src/stubs/sentry.ts` do fork | Um erro do Kaneo em Workers chega ao Sentinel |

**Processo** (D23):

- nível 2 em `transport/`, `envelope/` e `runtime/`: Manager planeja, Developer implementa com TDD, outro Manager revisa;
- nível 1 no restante;
- um PR por fase;
- toda fase termina com um `/code-review` e uma análise de segurança do diff do PR. Os apontamentos reais são corrigidos antes do merge, ou têm o motivo registrado no PR;
- o merge depende das duas revisões, do CI verde e do ok do dono.

## Riscos e pontos em aberto

- **Base de AGENTS compartilhada:** o `ai-bootstrap` do `didisouzacosta/AI` é feito para Swift e instalaria SwiftLint e SwiftFormat. Na fase 0, adotar só o submódulo, `AGENTS.md`, `CLAUDE.md` e `.ai/PROJECT_GUIDE.md`/`PROJECT_BRIEF.md` (sem as ferramentas de Swift), ou decidir com o dono se a base deve ganhar um perfil para TypeScript.
- **Stacks do Workers:** o wrangler empacota o código (a API do Tem Horário vira um `index.js` de 709 KB). Sem source maps, os frames podem não identificar o arquivo de origem. Isso se mede no piloto (D18).
- **`uncaughtException` no Node:** só é possível tentar enviar antes de o processo encerrar, sem garantia. Por isso o envio tem limite de 2 s (R9).
- **Nome no npm e no JSR:** verificado em 30/11/2026: `@didisouzacosta/sentinel` não existe no npm, e o escopo `@didisouzacosta` não existe no JSR. Criar o escopo no JSR e publicar são ações do dono.
- **O site Astro do Tem Horário** continua com o reporter caseiro até a entrada de browser (D8, plano futuro).

## Andamento

| Fase | Estado |
|---|---|
| 0 — Repositório | ✅ 30/11/2026: pacote ESM sem dependências de runtime, TypeScript 7 com imports `.ts` reescritos no build, Biome, Vitest, testes de carga em Node, Deno e workerd, CI nos três; `AGENTS.md` da base compartilhada sem as ferramentas de Swift (ver `.ai/PROJECT_GUIDE.md`) |
| 1 — Núcleo e Node | ✅ 30/11/2026: R1–R9 e R13; AC1 (unidade), AC2 (fixture byte a byte, aceita pelo servidor em `sentinel-js-contract.test.ts`) e AC3 em Node (exemplo contra um Sentinel local: erro tratado e crash viram issues com tags, usuário e `request` sem credenciais). Mudança em relação ao plano: os frames não levam `abs_path`, porque o caminho absoluto pode trazer a pasta do usuário (D7) |
| 2 — Cloudflare, Hono e piloto | SDK ✅ 30/11/2026 (R11, R12; AC3 no Worker: exemplo no workerd contra um Sentinel local, com Hono e cron). AC4 ✅ em Node (erro tratado e crash do `examples/node`) e no Worker (bundle real da API do Tem Horário no `wrangler dev`), no projeto de teste do Sentinel de produção. AC5: Tem Horário v0.39.0 com o SDK em produção desde 30/11/2026 (deploy verde, `/api/health` na versão); falta um erro real da API de produção aparecer no Sentinel, porque nenhuma rota dá 500 com entrada inválida. O piloto achou um erro, corrigido no PR #5: quadros do runtime (`cloudflare-internal:d1-api`) contavam como do app e viravam o culpado. D18 avaliada: os quadros do app chegam como `index.js:linha` do bundle, com o nome real da função, sem o arquivo de origem, e a pilha assíncrona termina na fronteira do D1. Então o plano de source maps no servidor é o próximo trabalho depois deste plano |
| 3 — Deno | ✅ 30/11/2026: R10 (`/deno`: `error`, `unhandledrejection` e `beforeunload` no `globalThis`, só `--allow-net`); AC3 em Deno (`examples/deno` contra um Sentinel local: erro tratado e crash viram issues com tags, usuário, breadcrumb e `request` sem credenciais) e AC4 em Deno (projeto de teste do Sentinel de produção). Mudanças em relação ao plano: o flush é no `beforeunload` (o `unload` não espera um envio); os caminhos ficam relativos à pasta do módulo principal, porque `Deno.cwd()` pede `--allow-read`; `SIGTERM` fica de fora, porque relançar o sinal pede `--allow-run`; quadros de URLs (`jsr.io`, `deno.land`) e do cache npm do Deno não contam como do app |
| 4 — Publicação e guias | ✅ 07/12/2026: `0.1.0` publicada pelo dono no npm (`@didisouzacosta/sentinel`) e no JSR (`jsr:@didisouzacosta/sentinel`, nota 70), licença MIT, tag `0.1.0`. AC6 ✅ (`check:package` e `deno publish --dry-run` na CI; instalação conferida a partir dos dois registros). AC7 ✅ com o merge do sentinel-lab PR #29 (guias de Node, Workers com Hono e Deno recomendam o SDK; Bun "não testado"; guia "No SDK" com `timestamp` ISO). Observação: o Deno 2.9 só instala uma versão 24 h depois de publicada (`minimumDependencyAge`) |
| 5 — Kaneo | pendente (opcional) |
