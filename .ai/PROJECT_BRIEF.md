# Sentinel JS — Brief do produto

## Identidade do produto

- Nome: Sentinel JS (pacote `@didisouzacosta/sentinel`).
- Plataforma: servidor JavaScript (Node 22+, Deno 2+ e Cloudflare Workers, com middleware para
  Hono).
- Problema que resolve: os apps de servidor do dono ou não reportam erros, ou usam um reporter
  caseiro (Tem Horário), ou dependem do SDK do Sentry (Kaneo, desligado no Workers por um stub).
- Público principal: os próprios projetos do dono e quem usar o Sentinel Lab.
- Proposta de valor:
  - um SDK próprio, pequeno, sem dependências e com privacidade por padrão;
  - mesma cara do SentinelKit (iOS);
  - fala o formato envelope que o servidor já entende.

## Experiência principal

### Fluxos

- Fluxo de entrada: `Sentinel.start({ dsn, environment, release })`, ou `withSentinel(...)` no
  Workers, ou `app.use(sentinel())` no Hono.
- Fluxo principal: um erro capturado (`Sentinel.capture`) ou não tratado vira um evento, que vai
  para uma fila em memória e é enviado por `fetch`. No Workers, o envio vai pelo `waitUntil`.
- Fluxos alternativos:
  - `Sentinel.flush(timeoutMs)` antes de encerrar;
  - `beforeSend` para filtrar ou descartar eventos;
  - DSN inválido deixa o SDK desligado.

### Estados

- Desligado: sem DSN válido; nada é enviado.
- Ligado: eventos na fila em memória.
- Limitado: depois de um 429, espera o `Retry-After`.
- Em backoff: depois de 5xx ou erro de rede, de 30 s até 1 h.
- Descartado: 4xx que não seja 429, ou fila cheia (descarta o mais antigo).

## Recursos e limites

- Recursos disponíveis (fase 1): a entrada `./node`, com captura, escopo, privacidade, transporte e
  fila, e os ganchos de processo do Node.
- Recursos planejados, mas ainda não conectados (fases 2 a 5 do plano):
  - as entradas `/cloudflare`, `/hono` e `/deno`;
  - a publicação.
- Limites conhecidos (D3, D4):
  - sem tracing, sessões, profiling ou source maps;
  - no Workers, as stacks apontam para o bundle até existir resolução de source maps no servidor.

## Dados e persistência

- Modelos: evento no formato aceito pelo Sentinel (envelope com um item `event`).
- Fonte primária dos dados: os erros do processo em que o SDK roda.
- Armazenamento local: nenhum. A fila fica só em memória (D13).
- Serviço externo: o Sentinel Lab (`/api/{projeto}/envelope/`).
- Privacidade (D7, R6):
  - sem corpo de requisição, IP ou e-mail;
  - headers de autenticação e cookies removidos;
  - usuário só com `id`.

## Validação

- Validações concluídas:
  - fase 0: o pacote carrega em Node, workerd e Deno;
  - fase 1: AC1 (92 testes), AC2 (fixture aceita pelo servidor) e AC3 em Node (exemplo contra um
    Sentinel local em 30/11/2026);
  - fase 2: AC3 no Worker, AC4 em Node e no Worker, piloto no Tem Horário (v0.39.0 em produção);
  - fase 3: AC3 e AC4 em Deno (30/11/2026).
  - fase 4: AC6 e AC7; 0.1.0 publicada no npm e no JSR (07/12/2026).
- Validações pendentes: AC5 (um erro real da API do Tem Horário em produção).
- Condições de serviço:
  - um Sentinel local (`wrangler dev` do sentinel-lab) para a integração;
  - o projeto de teste em produção para o AC4;
  - a API do Tem Horário para o piloto (AC5).

## Mapa de fontes

- Identidade do SDK: `src/version.ts`, reexportada por `src/index.ts`.
- Fachada: `src/core/sentinel.ts` (`createSentinel`). O Node a instancia em `src/runtime/node.ts`.
- Evento: `src/core/client.ts`, `src/core/exception.ts`, `src/stack/parse.ts`, `src/core/scope.ts` e
  `src/core/privacy.ts`.
- Envio: `src/envelope/`, `src/transport/transport.ts` e `src/transport/queue.ts`.

## Pendências e decisões

- Pendência: a fase 2 (Cloudflare, Hono e piloto) é a próxima. Kaneo SMS-12 (JS2).
- Decisão: as decisões D1–D25 estão no plano; as convenções de build estão no guia.
- Decisão (30/11/2026): o mínimo passou de Node 20 para Node 22, porque o 20 saiu de suporte em
  30/04/2026 (D10).
- Próximo passo: fase 2, com processo nível 2 em `runtime/`.
