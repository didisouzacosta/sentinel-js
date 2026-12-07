# Plano: SDKs próprios para browser, Astro, React e React Native, e o Sentinel sem SDKs do Sentry

Pedido do dono (07/12/2026), por voz: o Sentinel deve ter só SDKs que nós mesmos mantemos. Entram SDKs próprios para **browser, Astro, React e React Native**. O que ainda depende de um SDK do Sentry sai do Sentinel. **Android fica para depois.**

Este plano continua o [plano do SDK JavaScript](plano-sdk-js.md) (D8: "Browser e Expo entram depois, em planos próprios, sobre o mesmo núcleo").

> **Estado:** decisões confirmadas pelo dono em 07/12/2026 (W4, W5, W6 e W10 como recomendado).

## Situação hoje

| Plataforma no Sentinel | Hoje | Neste plano |
|---|---|---|
| iOS | SentinelKit (nosso) | fica |
| Node, Deno, Cloudflare Workers, Hono | Sentinel JS 0.1.0 (nosso) | fica; as notas "prefere o SDK do Sentry?" saem |
| Bun | Sentinel JS pela entrada `/node`, não testado | fica, como "não testado" |
| No SDK (envelope) | um trecho de ~30 linhas, sem SDK | fica: não depende do Sentry |
| Browser | `@sentry/browser` | **SDK nosso** (`/browser`) |
| Astro | `@sentry/browser` + o guia do Workers | **SDK nosso** (`/astro`) |
| React | não existe guia | **SDK nosso** (`/react`) |
| React Native / Expo | não existe guia | **SDK nosso** (`/react-native`) |
| Android | `sentry-android` (testado, com ProGuard) | **sai** do catálogo; volta com um SDK nosso, em plano futuro |
| PHP | `sentry/sentry` (testado) | **sai** |
| Python | `sentry-sdk` | **sai** |
| Outros (Go, Ruby, .NET…) | qualquer SDK do Sentry | **sai** |

O que **não** é SDK, e por isso fica fora da remoção (cada item tem uma decisão abaixo):
- o protocolo do envelope (a ingestão): os nossos SDKs falam esse protocolo (D2 do plano anterior);
- o `sentry-cli` para enviar dSYMs e mapas ProGuard;
- o Symbolicator, que simboliza os crashes do iOS no servidor;
- a API `/api/0`, que o MCP oficial do Sentry usa.

## Decisões

| # | Decisão |
|---|---|
| W1 | **Um pacote só**, o mesmo `@didisouzacosta/sentinel`, com novas entradas: `/browser`, `/astro`, `/react` e `/react-native`. O núcleo (escopo, envelope, fila, privacidade, parser de pilha) é o mesmo; cada entrada liga os ganchos do seu ambiente. |
| W2 | **A remoção vem primeiro, mas em duas etapas.** Agora saem do catálogo PHP, Python, Android e "Outros", e as notas de alternativa do Sentry saem dos guias de Node, Deno, Workers e Bun. Browser e Astro trocam de guia quando os SDKs deles saírem (fases 2 e 3), para o Sentinel nunca ficar sem guia para eles. |
| W3 | **A ingestão continua aceitando o envelope de qualquer cliente.** Um app que já usa um SDK do Sentry continua enviando; ele só deixa de ter guia e suporte. Um projeto cuja plataforma saiu do catálogo cai no guia "No SDK (envelope)". |
| W4 | **Ferramentas que não são SDK ficam:** `sentry-cli` para dSYMs (há também o script só com curl, a API e o MCP), o Symbolicator no servidor e a API `/api/0`. Sem o guia do Android, o envio de mapas ProGuard fica sem uso, mas o código e os testes ficam até o SDK Android. |
| W5 | **React sem dependência obrigatória.** O React 19 aceita `onCaughtError`/`onUncaughtError`/`onRecoverableError` no `createRoot`; a entrada `/react` exporta esses handlers, sem importar o React. Um `<ErrorBoundary>` pronto exige importar o React: ele entra como dependência *peer* opcional (`react >= 18`) só para quem usar o componente. |
| W6 | **Consentimento.** Servidores não têm trava (D7). No browser e no React Native, o app roda no aparelho da pessoa. Por isso há a opção `consent: 'required' \| 'notRequired'`, com padrão `notRequired` no browser (sem cookie, sem IP, sem PII) e `required` no React Native, como o SentinelKit no iOS (nada sai antes de `Sentinel.grantConsent()`). |
| W7 | **Privacidade igual à do SDK de servidor:** usuário só com `id`; URL com valores secretos mascarados; sem corpo de requisição, cookies ou texto digitado. Breadcrumbs automáticos só de navegação e de `fetch` com falha (método, URL mascarada, status), nunca do console. |
| W8 | **Pilhas legíveis dependem de source maps.** Hoje o Sentinel guarda source maps por release, mas só o painel os aplica; o agrupamento, o MCP e o Slack veem os quadros minificados. O plano de source maps no servidor (D18 do plano anterior) vira dependência: o browser pode sair antes dele, com o painel resolvendo; o React Native (bundle do Hermes) sai depois dele. O envio dos source maps é pela API ou pelo MCP, sem `sentry-cli`. |
| W9 | **React Native:** Expo e React Native puro, com Hermes. Captura erros de JavaScript (`ErrorUtils.setGlobalHandler`) e promessas rejeitadas. Um erro fatal derruba o app, então o evento é gravado num armazenamento que o app passa (interface com `getItem`/`setItem`, como `AsyncStorage` ou `expo-secure-store`) e enviado na próxima abertura. Crashes nativos (iOS/Android) ficam fora. |
| W10 | **Testes de verdade em cada ambiente:** browser num Chromium real (Playwright), Astro num site de exemplo, React com React DOM real, React Native com o Hermes e um app Expo de exemplo. Playwright e as ferramentas de React/Expo entram como dependências de desenvolvimento O dono aprovou essas dependências em 07/12/2026. |
| W11 | **Pilotos:** o site Astro do Tem Horário troca o `reportError` caseiro pelo `/astro` (fase 3). Para React Native não há app nosso hoje: o piloto é o app Expo de exemplo, até existir um app. |
| W12 | **Versões:** `0.2.0` com browser e Astro, `0.3.0` com React, `0.4.0` com React Native. Cada uma é publicada no npm e no JSR pelo dono. Na prática o `0.2.0` saiu só com o browser (fase 2) e o Astro sai no `0.2.1` (fase 3), o que mantém o `0.3.0` para o React. |

## Requisitos

- **B1 — Browser (`/browser`):**
  - captura `error` e `unhandledrejection` da janela, sem impedir o comportamento normal do browser;
  - envia por `fetch` com `keepalive`; no `pagehide` o que estiver na fila vai por `fetch` com `keepalive` e `credentials: 'omit'` (mesmo em backoff), e no `visibilitychange` para oculta só o que pode sair agora. `navigator.sendBeacon` fica como reserva para navegadores sem `keepalive` no fetch (Firefox antes do 133). Mudança da fase 2, na revisão do Manager: o beacon sempre manda os cookies da origem do Sentinel;
  - a requisição vira o contexto da página (URL mascarada, `user-agent`), sem cookies;
  - `release` e `environment`; quadros com `in_app` pela origem da página;
  - funciona com CSP: o guia diz o `connect-src` necessário.
- **B2 — Astro (`/astro`):** uma integração do Astro (`astro.config` → `integrations: [sentinel({ dsn })]`) que injeta o `/browser` nas páginas. As rotas de servidor usam a entrada do runtime delas (`/cloudflare` no adaptador do Cloudflare, `/node` no do Node), com o `sentinelMiddleware` do `/astro`: captura o que a rota lança, com o padrão da rota e o método, e manda pelo `waitUntil` no Cloudflare.
- **B3 — React (`/react`):**
  - handlers para o `createRoot` do React 19, com o `componentStack` no evento;
  - `<ErrorBoundary fallback={…}>` para React 18 e 19;
  - nada muda no que o React mostra.
  - *Como saiu (fase 4):* `rootErrorHandlers()` e `<ErrorBoundary>` ficam na mesma entrada, que importa o `react`. Quem importa só os handlers também carrega o React, o que não muda nada num app React (o React já está lá) e mantém uma entrada só; quem não usa React não importa `/react` e não precisa dele. O `componentStack` vai em `contexts.react`. Os handlers fazem depois o padrão do React (`reportError` ou o console), e um erro visto duas vezes (handler da raiz e boundary, ou o `error` da página) vira um evento só.
- **B4 — React Native (`/react-native`):**
  - erros de JS fatais e não fatais, e promessas rejeitadas;
  - fila persistida pelo armazenamento do app, enviada na próxima abertura e quando o app volta para o primeiro plano;
  - parser de pilha do Hermes;
  - contexto do aparelho sem identificador (sistema, versão do app, modelo genérico).
- **B5 — Remoção no Sentinel (sentinel-lab):**
  - catálogo `lib/platforms.ts`, painel (Connect), MCP (`list_platforms`, `get_setup_guide`) e README sem PHP, Python, Android e "Outros";
  - guias de Node, Deno, Workers e Bun sem as notas do Sentry;
  - Browser e Astro passam a usar o SDK nosso nas fases 2 e 3;
  - saem os testes de laboratório que usam SDKs oficiais do Sentry (`lab/node-test.mjs`, `lab/php`, `lab/native-test.mjs`, `lab/web`) e o exemplo `template/example-error-sender`, que usa `@sentry/cloudflare`, troca para o Sentinel JS;
  - o teste de compatibilidade com SDKs do Sentry na ingestão (`test/lab-sdk-compat.test.ts`) fica, porque garante o W3.

## Critérios de aceite

- **C1** — Browser: um erro não tratado e um capturado, num Chromium real, chegam a um Sentinel local com pilha, release e página sem dados sensíveis; um erro logo antes de fechar a aba chega pelo envio de saída (`keepalive`, sem cookies).
- **C2** — Astro: o site de exemplo e o site do Tem Horário (staging) mandam erros do browser e das rotas de servidor.
- **C3** — React: o erro de um componente chega com o `componentStack`; a tela de erro do app continua a mesma.
- **C4** — React Native: num app Expo de exemplo, um erro fatal é enviado na abertura seguinte e um não fatal na hora; com `consent: 'required'`, nada sai antes do `grantConsent()`.
- **C5** — Pilhas legíveis: com o source map enviado, o browser e o React Native mostram arquivo e linha originais (no painel na fase 2; em todo lugar depois do plano de source maps no servidor).
- **C6** — Remoção: o catálogo, o painel, o MCP e o README do Sentinel só têm guias de SDKs nossos e o "No SDK"; nenhum guia nem teste de laboratório depende de um SDK do Sentry; projetos antigos com plataformas removidas abrem o guia "No SDK".
- **C7** — Pacote: `npm run check:package` cobre as entradas novas e o pacote continua sem dependências obrigatórias.

## Fases

| Fase | Entrega | Critérios |
|---|---|---|
| 1 — Remoção no Sentinel | PHP, Python, Android e "Outros" saem; notas do Sentry saem dos guias de servidor; testes de laboratório com SDKs do Sentry saem; exemplo do template no Sentinel JS | parte de C6 |
| 2 — Browser | `/browser`, `examples/browser`, testes em Chromium; guia Browser do Sentinel troca para o SDK; `0.2.0` | C1, C5 (no painel) |
| 3 — Astro | `/astro`, `examples/astro`; piloto no site do Tem Horário; guia Astro troca para o SDK; `0.2.1` | C2, resto de C6 |
| 4 — React | `/react`, `examples/react`; guia React novo no Sentinel; `0.3.0` | C3 |
| 5 — Source maps no servidor | plano próprio (D18): o Sentinel aplica os source maps na ingestão, para agrupamento, MCP e Slack | C5 completo |
| 6 — React Native | `/react-native`, app Expo de exemplo, guia novo no Sentinel; `0.4.0` | C4 |

**Processo** (o mesmo do plano anterior):
- nível 2 para `runtime/`, `transport/` e `envelope/`;
- um PR por fase;
- cada fase termina com revisão do Manager, `/code-review` e análise de segurança;
- merge com CI verde;
- publicação no npm e no JSR pelo dono.

## Riscos e pontos em aberto

- **Remover PHP, Python e Android tira guias que estão testados.** Quem usa hoje continua enviando (W3), mas sem guia. Se um desses voltar a ser necessário, o caminho é um SDK nosso.
- **Android:** sair do catálogo deixa o envio de mapas ProGuard sem uso (W4).
- **Browser sem source maps no servidor:** o agrupamento usa quadros minificados, então um mesmo erro pode virar issues diferentes entre builds. Isso se resolve na fase 5.
- **React Native:** o Hermes muda o formato da pilha e os source maps têm um passo a mais (`hermes` → bundle). Crashes nativos ficam fora; no iOS, quem precisar usa o SentinelKit junto.
- **Tamanho no browser:** o núcleo tem de caber em poucos KB depois do gzip; a fase 2 mede e define um limite. Medido na fase 2: 7,5 KiB gzip para `/browser` empacotado e minificado; o CI falha acima de 8 KiB (`npm run size`).
