# Plano: React Native e Expo (WM6)

Fase 6 do [`plano-sdk-web-mobile.md`](plano-sdk-web-mobile.md) (W6, W9, B4, critério C4). Kaneo: SMS-21 (WM6). Depende da fase 5 (source maps aplicados no servidor, sentinel-lab PR #36).

> **Estado:** etapas 1–4 feitas em 08/12/2026: verificado no Simulador do iOS (iPhone 17, iOS 27.2, build de release contra um Sentinel local): C4, C4a, C4b. Revisão do Manager aplicada (consentimento e fila: revogar durante um envio ou uma leitura, fila maior que 10 esperando consentimento, leitura que falha não apaga o arquivo; dois fatais seguidos; `fatalFlushMs` até 10 s; mapa enxugado antes do envio, porque o Durable Object recusa valores acima de 2 MB e o Sentinel passou a guardar mapas em pedaços). Em 07/12/2026 o dono pediu "um pacote Expo" e escolheu: um pacote Expo **sobre** uma entrada `/react-native` do núcleo, no mesmo repositório. As demais decisões são técnicas, tomadas pelo agente dentro da autonomia dada ("me chame apenas caso exista algum ponto crítico").

## Fontes consultadas (07/12/2026)

- `react-native@0.88.2` (npm): `Libraries/Core/setUpErrorHandling.js` (o `ErrorUtils.setGlobalHandler` do RN chama o `ExceptionsManager`, que derruba o app num erro fatal em release), `Libraries/Core/polyfillPromise.js` (o rastreador de promessas do Hermes só é ligado em `__DEV__`), `scripts/react-native-xcode.sh` (com `SOURCEMAP_FILE`, compila o bytecode do Hermes e compõe o mapa Metro + Hermes com `compose-source-maps.js`) e a flag `useAlwaysAvailableJSErrorHandling` (padrão `false` na 0.88).
- `expo@58.1.1`, `expo-file-system@58.0.16` (`File.writeSync`/`textSync`, síncronos), `expo-constants@58.0.16`.

## Decisões

| # | Decisão |
|---|---|
| R1 | **Duas camadas.** O núcleo ganha `@didisouzacosta/sentinel/react-native`, sem dependências além do próprio React Native (peer opcional): funciona em qualquer app RN, com ou sem Expo. O pacote novo `@didisouzacosta/sentinel-expo` (pasta `expo/` deste repositório) usa essa entrada e preenche o que o Expo sabe: armazenamento, release, contexto do app e o envio dos source maps. |
| R2 | **Erros de JS:** um handler em `ErrorUtils.setGlobalHandler` que chama sempre o anterior (o do RN, a tela vermelha em dev, o crash em release). Fatal vira nível `fatal`; não fatal, `error`; os dois com `handled: false`. Num fatal, o handler do RN só é chamado depois de o evento ser gravado e de uma tentativa de envio, com limite de 2 s (`fatalFlushMs`), como faz o SDK do Sentry. |
| R3 | **Promessas rejeitadas:** o RN só liga o rastreador do Hermes em dev, então um app em release não vê nenhuma. A entrada liga `HermesInternal.enablePromiseRejectionTracker({ allRejections: true })` em dev e em release; em dev, a rejeição também vai para o handler anterior como não fatal, para a LogBox continuar mostrando. Sem Hermes (JSC), promessas não são capturadas (W9: Hermes). |
| R4 | **Fila persistida (B4):** opção `storage` com `getItem`/`setItem`, síncronos ou assíncronos (AsyncStorage, MMKV, um arquivo). A fila inteira, inclusive o que espera consentimento, é gravada a cada mudança numa chave por projeto, com até 30 eventos e 1 MiB (os mais antigos saem). Na abertura seguinte o que ficou é enviado primeiro; o servidor deduplica por `event_id`, então reenviar algo que já chegou é inofensivo. `revokeConsent` apaga o que está gravado. Sem `storage`, a fila fica só na memória. |
| R5 | **Primeiro plano:** quando o `AppState` volta para `active`, a fila tenta de novo na hora (menos durante um rate limit). As mudanças de estado do app viram breadcrumbs (`app.lifecycle`). |
| R6 | **Pilha do Hermes:** as linhas têm a forma do V8 (`at fn (address at …/main.jsbundle:1:1234)`, `at fn (native)`). O parser passa a ignorar o prefixo `address at `. O arquivo vira só o nome do bundle (`main.jsbundle` no iOS, `index.android.bundle` no Android), sem caminho (o caminho tem UUIDs do aparelho) e sem query: é esse o `fileUrl` do source map, e o Sentinel já casa nomes sem URL (fase 5, S3). |
| R7 | **Contexto sem identificador:** `os` (iOS/Android e versão), `device` (no iOS, o `interfaceIdiom`; no Android, `model`, `manufacturer` e a família só quando o `uiMode` não é `normal`: TV, carro, relógio), `runtime` (Hermes e a versão do React Native). Nunca `Serial`, `Fingerprint` nem ids de instalação, que o `Platform.constants` do Android também expõe. Consentimento padrão `required` (W6). |
| R8 | **Pacote Expo (`@didisouzacosta/sentinel-expo`):** `Sentinel.start({ dsn })` sem mais nada. Armazenamento padrão num arquivo (`expo-file-system`, `Paths.cache`, fora dos backups do iCloud e do Android; `storage: false` desliga), com escrita síncrona, para um fatal ser gravado antes do crash; `release` padrão `<slug>@<version>+<buildNumber|versionCode>` lido do `expo-constants`; contexto `app` com nome e versão. Dependências do pacote: o núcleo e os módulos do Expo como *peer* (o app já os tem). |
| R9 | **Source maps sem `sentry-cli`:** um *config plugin* (`plugins: ['@didisouzacosta/sentinel-expo']`) faz o build do iOS gravar o mapa composto (define `SOURCEMAP_FILE`); o Android já grava o dele no build de release. O comando `npx sentinel-expo upload-sourcemaps` acha os mapas, calcula o mesmo `release` e envia para `POST /api/0/projects/{org}/{slug}/sourcemaps/` com `$SENTINEL_AUTH_TOKEN`. |
| R10 | **Versões:** núcleo `0.4.0` (npm e JSR; a entrada `/react-native` só no npm, porque importa `react-native`, que o JSR não resolve); `@didisouzacosta/sentinel-expo` `0.1.0` só no npm. Publicação pelo dono. |
| R12 | **Mapas enxutos:** o comando de envio tira o `sourcesContent` dos arquivos de `node_modules` e os campos `x_facebook_sources`/`x_hermes_function_offsets` (o mapa real cai de 4,3 MB para 1,0 MB, abaixo do limite de 5 MB); `--keep-sources` envia como saiu do build. O token só vai por HTTPS, ou para `localhost`. O consentimento não é lembrado entre aberturas: o app chama `grantConsent()` a cada abertura. |
| R11 | **Sentinel (sentinel-lab):** o catálogo ganha "React Native / Expo", com guia para o pacote Expo e para RN puro, e o passo de CI dos source maps. Um teste de contrato com um envelope gravado do exemplo. |

## Fora desta fase

- Crashes nativos (iOS/Android): no iOS, quem precisar usa o SentinelKit junto.
- Simbolização no modo dev (Metro): os quadros de dev apontam para o bundle do Metro; o painel mostra como vieram.
- EAS Update: os bundles de atualização têm outro nome (`.hbc` com hash). O comando de envio aceita uma pasta de `expo export --source-maps` mais adiante, se houver uso.
- JSC: só Hermes (padrão do Expo e do RN).

## Critérios

- **C4** (do plano): num app Expo de exemplo, um erro fatal é enviado na abertura seguinte e um não fatal na hora; com `consent: 'required'`, nada sai antes do `grantConsent()`.
- **C4a:** num build de release (bytecode do Hermes), com o mapa enviado pelo comando, o Sentinel mostra arquivo, linha e função originais.
- **C4b:** uma promessa rejeitada em release chega.
- **C7** (do plano): `npm run check:package` cobre a entrada nova; o núcleo continua sem dependências obrigatórias.

## Etapas

1. Núcleo: fila com instantâneo e persistência; `/react-native` (handlers, rastreador, AppState, contexto, parser); testes com o RN simulado.
2. Pacote Expo: `start` com padrões, armazenamento em arquivo, config plugin, comando de envio; testes.
3. Exemplo Expo e verificação no Simulador do iOS: dev (fila, consentimento, promessas) e release (crash, abertura seguinte, mapa aplicado).
4. Sentinel: guia, catálogo, teste de contrato.
5. Revisões (Manager, `/code-review`, segurança), PRs, merge; publicação pelo dono.
