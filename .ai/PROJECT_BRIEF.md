# Sentinel JS — Brief do produto

## Identidade do produto

- Nome: Sentinel JS (pacote `@didisouzacosta/sentinel`).
- Plataforma: servidor JavaScript (Node 20+, Deno 2+ e Cloudflare Workers, com middleware para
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

- Recursos disponíveis: nenhum ainda. A fase 0 entrega só o esqueleto do pacote e a prova de que ele
  carrega em Node, Deno e workerd.
- Recursos planejados, mas ainda não conectados (fases 1 a 5 do plano):
  - captura, escopo, privacidade, transporte e fila;
  - as entradas por runtime e o middleware do Hono;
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

- Validações concluídas (fase 0):
  - `npm test`, `npm run test:workerd` e `npm run test:deno` passam localmente (Node 26, workerd e
    Deno 2.9);
  - typecheck, lint e build passam.
- Validações pendentes: AC1–AC7 (`docs/plano-sdk-js.md`).
- Condições de serviço:
  - um Sentinel local (`wrangler dev` do sentinel-lab) para a integração;
  - o projeto de teste em produção para o AC4;
  - a API do Tem Horário para o piloto (AC5).

## Mapa de fontes

- Identidade do SDK: `src/version.ts`, reexportada por `src/index.ts`.
- Todos os outros fluxos ainda não têm código. O alvo de cada pasta está em `.ai/PROJECT_GUIDE.md`
  → "Arquitetura".

## Pendências e decisões

- Pendência: a fase 1 (núcleo e Node) é a próxima. Kaneo SMS-11 (JS1).
- Decisão: as decisões D1–D25 estão no plano; as convenções de build estão no guia.
- Risco: o Node 20 saiu de suporte em 30/04/2026. A D10 fixou Node 20+, e cabe ao dono decidir se
  sobe o mínimo para 22.
- Próximo passo: fase 1, com processo nível 2 em `envelope/`, `transport/` e `runtime/`.
