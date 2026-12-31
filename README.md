# Codificador AV1

Codifica um lote de vídeos em AV1 com **CRF escolhido por VMAF**, usando
[ab-av1](https://github.com/alexheretic/ab-av1) por baixo. Nasceu do
`conversor_av1_gui.py` (a interface Tkinter em `D:\AI\ab-av1`) e virou este app
independente — com as melhorias que a interface antiga não tinha.

Projeto independente, sem dependências npm. Duas interfaces:

| Interface | Como | Depende de |
|---|---|---|
| **App** | `iniciar-av1-encoder.cmd` → `http://127.0.0.1:8901` | Node.js, ab-av1, ffmpeg |
| **AppImage (Linux)** | `Codificador_AV1-<versão>-x86_64.AppImage` | nada — node, ab-av1 e ffmpeg vão dentro |
| **CLI** | `node cli/av1-batch.mjs <pastas...>` | Node.js, ab-av1, ffmpeg |

O núcleo (`lib/av1-core.js`) é o mesmo nos dois: validação de opções, montagem
dos argumentos do ab-av1, leitura da saída, planejamento da fila, economia e
relatório vivem num único lugar — e é o que os testes exercitam.

![Painel do Codificador AV1](docs/app.webp)


## Por que existe um serviço local

O navegador não pode executar `ab-av1`, então a página conversa por HTTP com o
**runner** (`runner/server.mjs`), que:

- escuta **somente em 127.0.0.1**;
- varre pastas e lê metadados com `ffprobe`;
- executa o ab-av1 (um arquivo por vez — o SVT-AV1 já satura a CPU);
- mede o progresso, persiste a fila e o histórico em `.data/jobs/`;
- serve o próprio app standalone.

```
navegador (http://127.0.0.1:8901)
        │  HTTP/JSON
        ▼
runner 127.0.0.1:8901  ──spawn──▶  ab-av1  ──spawn──▶  ffmpeg / SvtAv1EncApp
        │
        └── .data/jobs/<id>.json + <id>.log.jsonl (histórico sobrevive a reinício)
```

## Requisitos

| Item | Observação |
|---|---|
| Node.js 18+ | testado no 26 |
| `ab-av1` | `cargo install ab-av1` (o projeto usa 0.11.5) ou `AB_AV1_PATH` |
| `ffmpeg` / `ffprobe` | no `PATH`, ou `FFMPEG_PATH` / `FFPROBE_PATH` |
| Windows, Linux ou macOS | pausa e cancelamento tratam as diferenças de plataforma |

## Instalar

### AppImage (Linux x86_64)

Baixe o `Codificador_AV1-<versão>-x86_64.AppImage` na página de
[releases](https://github.com/brodrigos/av1-encoder/releases), dê permissão de
execução e rode:

```bash
chmod +x Codificador_AV1-1.10.1-x86_64.AppImage
./Codificador_AV1-1.10.1-x86_64.AppImage              # abre o painel numa janela própria
./Codificador_AV1-1.10.1-x86_64.AppImage --no-open    # só o serviço, na porta 8901
```

#### Janela do app, sem terminal

O painel abre numa **janela de app** (`--app`) do Chrome, Chromium, Edge ou
Brave — sem abas e sem barra de endereço, com perfil próprio em
`~/.local/share/av1-encoder/app-window`, que não se mistura com o navegador do
dia a dia. Sem nenhum deles instalado, cai no navegador padrão (`xdg-open`),
como antes. `AV1_BROWSER=/caminho/do/navegador` força qual usar.

O atalho `.desktop` do AppImage não abre terminal (`Terminal=false`): iniciado
pelo menu do sistema, o serviço roda em segundo plano e a saída vai para
`~/.local/share/av1-encoder/servico.log`. Para encerrar, use o botão
**Encerrar serviço** no cartão do serviço (`POST /api/shutdown`): o runner
interrompe o encode em andamento — o job fica como interrompido e dá para
retomar — e sai. Se o painel já estiver fechado: `Ctrl+C` no terminal (quando
houver) ou `pkill -f 'av1-encoder/runner/server.mjs'`.

O AppImage traz **Node.js 22, ffmpeg/ffprobe (com libsvtav1, libaom e libvmaf)
e ab-av1 0.11.5** — não é preciso instalar nada para codificar. O runtime é
estático, então não precisa de `libfuse2` (o FUSE do kernel basta); se o sistema
não tiver FUSE (container), use `--appimage-extract-and-run`. Feito para Linux
x86_64 com glibc (EndeavourOS, Arch, Ubuntu). A fila e o histórico ficam em
`~/.local/share/av1-encoder` (respeita `XDG_DATA_HOME`), nunca dentro do
AppImage, que é somente leitura. Para gerar o seu: `packaging/build-appimage.sh`,
que fixa as versões de tudo (Node, ffmpeg, ab-av1, appimagetool e runtime do
AppImage) — nada de `latest` nem `continuous`.

#### Atualização automática

Rodando como AppImage, o serviço consulta o último release ao iniciar (e a
cada 6 horas). Se houver versão mais nova, baixa o AppImage em segundo plano,
confere o SHA256 publicado pelo GitHub e substitui o arquivo em uso; o cartão
do serviço mostra o andamento e avisa quando a troca terminar. Feche e abra o
serviço de novo para usar a versão nova — nada é reiniciado no meio de um
encode. O botão **Verificar atualização** no cartão do serviço força a consulta
na hora e mostra o resultado, inclusive "Você está na última versão".
`AV1_NO_UPDATE=1` desliga. Rodando do código não há atualização automática:
não existe arquivo para trocar.

### A partir do código

```bash
git clone https://github.com/brodrigos/av1-encoder av1-encoder
cd av1-encoder

# inicia o serviço local (ou: iniciar-av1-encoder.cmd no Windows)
node runner/server.mjs
```

No Windows, o `iniciar-av1-encoder.cmd` cria uma vez o atalho `Codificador AV1.lnk`
na pasta do projeto, com o ícone `packaging/windows/av1-encoder.ico` — use-o para
abrir pelo Explorer ou fixar na barra de tarefas. A aba do navegador mostra o
mesmo ícone (`icon.svg` / `favicon.ico`) nos dois sistemas, e o AppImage usa o
mesmo `icon.png` da raiz.

O runner abre a página em `http://127.0.0.1:8901` — numa janela de app do
Chromium quando há um instalado, senão no navegador padrão. Ele precisa estar
rodando para o painel funcionar: é quem serve a interface e executa o ab-av1. Offline,
o painel mostra o comando para iniciar o serviço em vez de um erro seco.

![Serviço local offline](docs/offline.webp)

## O que melhorou em relação à interface antiga

O `conversor_av1_gui.py` funcionava, mas errava em pontos que custam horas de
encode. Cada item abaixo tem código e teste neste repositório.

| Antes | Agora |
|---|---|
| Barra de progresso lia o `%` do **VMAF** (não do encode) e parecia travada | Progresso do encode medido pelo **tamanho do arquivo** contra o previsto pelo crf-search; análise e encode têm faixas próprias |
| ETA = `decorrido / processados × restantes` (ignora tamanho e previsão) | Usa a previsão do ab-av1 ("taking 88 minutes") e, na falta dela, o throughput medido por bytes; informa a origem da estimativa |
| "Pause" usava `SIGSTOP`, que **não existe no Windows** | "Pausar" termina o arquivo atual e não começa o próximo; "Parar arquivo atual" mata a árvore de processos (`taskkill /T`) |
| `Failed to find a suitable crf` aparecia como `Código: 1` | Status próprio com sugestão concreta: subir tamanho máximo, baixar VMAF, reduzir preset; botão "Repetir com critérios mais folgados" |
| Fechar o app perdia fila, progresso e relatório | Fila e histórico persistem em `.data/`; após reinício o job aparece como **interrompido** e pode ser retomado |
| Caminhos digitados à mão | Navegador de pastas com unidades, pastas e caminho editável |
| Só a pasta inteira, sem saber o que tem dentro | Varredura recursiva com `ffprobe` (duração, resolução, codec, áudio) antes de gastar CPU |
| Pular existente por `exists()` | Só considera pronto arquivo **> 0 byte**; resto interrompido volta para a fila |
| Saída sem a data de criação (o MKV/MP4 ficava com a data de hoje) | Tags do original (data de criação, GPS, iPhone…), capítulos e datas do arquivo aplicados à saída sem reencodar |
| Organizar por CRF podia sobrescrever nome existente | Movimentação com sufixo `_1`, `_2` quando já existe |
| Um erro derrubava o lote | Falha registrada por arquivo, com "Reprocessar falhas" |
| Relatório CSV só com o que o regex pegava | CSV/JSON com entrada, saída, economia real, VMAF, CRF, tempo e erro; exportação pela interface |
| Nenhuma forma de ver o comando | Prévia do comando exato e log completo (filtrável, baixável) |

## Como funciona

1. **Escanear** — lista os vídeos (recursivo, até 6 níveis) e lê metadados.
2. **Planejar** — define a saída de cada arquivo, pula quem já tem resultado e
   marca arquivo vazio como inválido.
3. **Analisar** — `ab-av1 crf-search` amostra o vídeo e descobre o CRF que
   entrega o VMAF mínimo dentro do tamanho máximo.
4. **Codificar** — `ab-av1 auto-encode` repete a busca (ou usa o cache de
   amostras) e gera o arquivo no contêiner escolhido.
5. **Preservar metadados** — com `ffmpeg -c copy` (sem reencodar), aplica à
   saída as tags do original (data de criação, GPS, modelo do iPhone, título…),
   as tags das faixas e os capítulos, e copia as datas do arquivo. Em MP4/MOV
   usa `use_metadata_tags` para manter `com.apple.quicktime.*`; no Windows
   também ajusta a data de criação do arquivo. Se o original não tiver nada, o
   passo é pulado; se o remux falhar, o arquivo codificado é mantido e o log
   avisa.
6. **Medir** — VMAF, CRF, tamanho final, economia e tempo por arquivo.

![Fila e resultado](docs/fila.webp)

### Modos

- **Codificar** (padrão): gera o arquivo.
- **Só analisar**: só descobre CRF/VMAF/tamanho previsto. Com "Organizar por
  CRF" ligado, move o **original** para `CRF_xx/` — triagem, não encode.

### Nomes de saída

`filme.mkv` → `filme_av1.mkv` (sufixo e contêiner configuráveis). Pasta de
saída vazia = ao lado do original. O nome gerado nunca sobrescreve o original;
"sobrescrever" apaga apenas o **arquivo de saída**.

### Pausa, cancelamento e retomada

- **Pausar**: o arquivo atual termina; o próximo não começa. Retomar continua
  do primeiro arquivo pendente.
- **Cancelar**: encerra o processo atual e marca o restante como cancelado.
- **Interrompido**: se o serviço morrer, o job fica nesse estado; "Retomar"
  recoloca os arquivos interrompidos na fila.
- Fechar a janela do navegador **não** interrompe o encode: quem manda é o runner.
- **Nova rodada** fecha o resultado e volta à fila escaneada, mantendo a
  seleção; uma nova varredura também limpa a visão do job anterior (o job
  continua no histórico).

## Aba Immich (converter o acervo do servidor)

A aba **Immich** do painel trabalha direto com o seu servidor Immich
(`http://192.168.1.130:2283` por padrão): lista os vídeos, analisa, converte
para AV1 **sem substituir no servidor** e, só numa terceira fase, substitui
com **backup obrigatório** do original. Usa o mesmo serviço local, o mesmo
ab-av1/ffmpeg e o mesmo núcleo, em três fases:

1. **Análise** — baixa cada vídeo (conferindo o SHA-1 contra o checksum do
   Immich), roda `ab-av1 crf-search` com o VMAF alvo (**padrão 97**, o
   "sem perda" do pipeline; o conversor de pastas usa 95) e guarda CRF, VMAF e
   tamanho previsto. Vídeos já em AV1 são pulados; previsão maior que o
   original ou economia abaixo do mínimo (padrão 5%) viram "Sem ganho". O
   original baixado é apagado ao fim da análise. **Nada é alterado no
   Immich.**
2. **Conversão** — baixa o original de novo, codifica no CRF escolhido (em
   paralelo: 1–8 arquivos ao mesmo tempo), aplica os metadados e as datas do
   original e só aceita o arquivo depois de conferir: codec AV1, resolução,
   duração, mesmas faixas de áudio/legenda (hash SHA-256 igual ao original),
   tags/capítulos/descrição preservados, data de modificação igual e
   decodificação completa (`-xerror`). O VMAF é recalculado no **arquivo
   inteiro** (não só nas amostras); se ficar abaixo do alvo − 0,5, o encode é
   refeito com CRF − 2 (até 2 vezes). Se ainda assim não passar, a tarefa falha
   e o Immich não é tocado. O resultado fica na pasta de trabalho (`encoded/`).
   O contêiner segue a família do original (MP4/MOV → MP4, WebM → WebM, o resto
   → MKV); legendas/faixas que o MP4 ou o WebM não aceitam mandam para MKV.
3. **Substituição** — exige uma pasta de backup escolhida por você, **fora da
   pasta de trabalho**. Para cada vídeo: confere o checksum do original no
   Immich e o SHA-1 do convertido no disco; baixa o original para
   `<backup>/<id>/<nome>` conferindo o SHA-1 (na transferência e de novo no
   disco), grava um `backup.json` com as datas e só então envia o convertido.
   - **Immich ≤ 2.x**: `PUT /api/assets/:id/original` — o mesmo item é
     atualizado (o Immich guarda uma cópia do original na lixeira). Depois
     confere o checksum no servidor; se divergir, tenta restaurar o backup.
   - **Immich ≥ 3.x** (a API de substituir o original foi removida): envia o
     convertido como item novo (com `x-immich-checksum`, idempotente), confere
     o checksum, copia álbuns/favoritos/links/pilha (`/api/assets/copy`),
     tags/descrição/nota (melhor esforço) e manda o item antigo para a
     lixeira, conferindo `isTrashed`. **O antigo só libera espaço quando a
     lixeira do Immich for esvaziada.**
   O convertido sai da pasta de trabalho; o backup fica. Se qualquer
   conferência falhar, o original não é tocado (e, no modo cópia, o antigo não
   vai para a lixeira).

### Retomar depois de desligar o PC

Tudo é salvo em `.data/immich/session.json` a cada passo; `.data/immich/`
também guarda `config.json` (URL, pastas e opções — a chave de API nunca volta
pela interface) e o log da sessão. Se o serviço ou o PC cair no meio de um
arquivo, ao abrir de novo ele volta para a fila (análise→pendente,
conversão→analisada, substituição→verificada) e a fase fica **pausada**,
esperando **Retomar**. A substituição reaproveita o backup já conferido e, no
modo cópia, o item novo já enviado (id salvo), sem enviar de novo.

**Pausar** termina o arquivo atual e não começa os próximos; **Cancelar**
interrompe agora e devolve o que estava em andamento para a fila (o que já foi
concluído fica salvo). **Reenfileirar falhas** coloca as tarefas que falharam
naquela fase de volta na fila. Listar os vídeos de novo mantém o andamento
dos que já existem, adiciona os novos, marca os que sumiram do servidor e
redefine a análise de quem mudou no Immich (checksum ou tamanho).

**Reanalisar sem ganho** refaz a análise **só** dos vídeos com a flag
"Sem ganho", com um VMAF alvo menor escolhido na hora (precisa ser menor que
o alvo usado na análise do vídeo). O valor fica gravado em cada vídeo e é o
que a conversão usa para conferir o VMAF; **Reanalisar todos** volta ao VMAF
alvo das opções. Na listagem, o nome do arquivo é um link que abre o vídeo no
Immich (`/photos/<id>`). Ao lado do texto de apresentação, um **donut** mostra
em que porcentagem está a etapa em andamento (ou a última executada), com a
contagem de vídeos concluídos; o total é a base inteira que participa da fase
(não só os faltantes: na análise, todos os vídeos listados; na conversão, os
que já passaram pela análise; na substituição, os já convertidos), e os já
concluídos contam no percentual. Ele usa a lista gravada na sessão e soma o
andamento dos arquivos em execução. Em sessões antigas, sem a fila salva, o
percentual é calculado pelos status das tarefas — o donut aparece mesmo
pausado.

**Limite de threads com o PC em uso**: campo "Limite de threads com o PC em uso (0 = automático)" na aba Immich. No Linux, o serviço mede a cada 2 s a CPU usada por processos que não são dele e lê `/proc/meminfo`:

- Pressão (PC em uso): CPU de fora ≥ 30% da máquina, RAM livre < 10% (MemAvailable/MemTotal) ou swap ≥ 50% usada. Duas amostras seguidas (~4 s) ligam o modo limitado.
- Ocioso: CPU de fora ≤ 10%, RAM livre ≥ 15% e swap ≤ 30% usada, por 4 amostras seguidas (~8 s); aí o limite sai e tudo volta a usar todos os núcleos.
- No modo limitado, a análise roda o SVT-AV1 com `lp=N` e o VMAF com `n_threads=N` (0 = metade dos núcleos, até 4); a conversão e a verificação usam o mesmo limite. Medi nesta máquina: o pico de RAM do ffmpeg/libvmaf em 1080p foi 284 MB com 1 thread, 381 MB com 2, 575 MB com 4 e 861 MB com 8; em 4K, 982 MB (1), 1,36 GB (2), 2,13 GB (4) — com 8 threads o processo foi morto por falta de memória na VM de 3 GB. O VMAF não muda com o número de threads (mesma nota).
- Na análise em andamento, o arquivo atual recomeça só quando o limite efetivo muda, com trava de 1 reinício por minuto e no máximo 2 por arquivo; depois disso o novo limite vale a partir do próximo arquivo. O original baixado é reaproveitado e os já analisados ficam.

**Baixa prioridade (segundo plano)**: opção das abas Conversor e Immich, ligada por padrão nas duas.
No Linux, `ab-av1`, `ffmpeg` e `ffprobe` rodam com `nice -n 19` (CPU só com
sobra) e `ionice -c 3` (disco só com sobra); os processos filhos herdam as
duas prioridades. Assim dá para jogar ou usar o PC normalmente enquanto
codifica: o jogo passa na frente, e com o PC parado a codificação usa a
máquina inteira. Fechar a janela do painel não para o serviço nem a fase —
para parar use Pausar/Cancelar ou "Encerrar serviço". Em sessões antigas, sem a fila salva, o
percentual é calculado pelos status das tarefas — o donut aparece mesmo
pausado.

### Relatório

A aba mostra a economia **prevista** (análise), a **confirmada** (tamanho real
dos arquivos aprovados na verificação) e a já **substituída**, além de VMAF e
CRF médios, e exporta **CSV** e **JSON** com uma linha por vídeo: ID, nome,
status, data, duração, tamanho, codec original, CRF, VMAF da análise e o
conferido, tamanho previsto, convertido, economia em bytes/%, contêiner,
verificação, caminho do backup, estratégia, id do item novo, motivo e erro.

## Opções

| Opção | Padrão | Para quê |
|---|---|---|
| Modo | codificar | codificar ou só analisar |
| Encoder | `libsvtav1` | `libaom-av1`, `librav1e`, `av1_nvenc`, `av1_qsv`… |
| Preset | 8 | 0–13; maior = mais rápido e maior arquivo |
| VMAF mínimo | 95 | alvo de qualidade; 93–94 economiza mais |
| Tamanho máximo | 80% | limite de saída; é o que mais faz a busca falhar |
| CRF mín/máx | auto | limita a faixa da busca |
| Amostras | auto | nº de trechos; mais = mais preciso e lento |
| Duração da amostra | 20s | tamanho de cada trecho |
| Formato de pixel | auto | `yuv420p`, `yuv420p10le`, `yuv422p10le`, `yuv444p10le` |
| Keyint | auto | `300` ou `10s` |
| Args SVT / encoder | — | `--svt film-grain=8`, `--enc x265-params=…` |
| Filtro de vídeo | — | ex.: `scale=1280:-1,fps=24` (vale também para o VMAF) |
| Áudio | copiar | `libopus`, `aac` ou descartar (`--video-only`) |
| Pular existentes | ligado | evita reprocessar; ignora saída de 0 byte |
| Sobrescrever | desligado | apaga a saída antes de codificar |
| Preservar metadados | ligado | copia do original tags (data de criação, GPS, iPhone…), capítulos e datas do arquivo |
| Organizar por CRF | desligado | move para `CRF_xx/` ao terminar |
| Cache de amostras | ligado | reaproveita amostras entre execuções |

## CLI

```bash
# lote com saída separada
node cli/av1-batch.mjs "D:\Videos\Filmes" -o "D:\Videos\AV1"

# só descobrir o CRF (sem gerar arquivo)
node cli/av1-batch.mjs "D:\Videos\Filmes" --mode analyze

# ver os comandos sem executar
node cli/av1-batch.mjs "D:\Videos" -o out --dry-run

# qualidade mais alta, mais lento, relatório em CSV + JSON
node cli/av1-batch.mjs filme.mkv --preset 4 --min-vmaf 97 --csv relatorio.csv --json

# encoder de hardware
node cli/av1-batch.mjs "D:\Videos" -o out --encoder av1_nvenc --preset fast
```

`--help` lista todas as opções. O CLI usa o mesmo planejamento, a mesma leitura
de saída e o mesmo relatório do painel; `Ctrl+C` encerra a árvore de processos.
`--no-metadata` desliga a cópia de metadados e datas do original.

## API do runner

| Rota | O que faz |
|---|---|
| `GET /api/status` | versões de ab-av1/ffmpeg/ffprobe, CPU, modo fake, estado da atualização automática |
| `POST /api/update/check` | força a checagem de atualização agora e devolve o estado (`update`) |
| `GET /api/browse?path=` | navegação de pastas (unidades, subpastas) |
| `POST /api/scan` | varredura recursiva de vídeos |
| `POST /api/probe` | metadados via ffprobe (até 200 por chamada) |
| `POST /api/plan` | plano da fila + comandos de exemplo |
| `POST /api/jobs` | cria um job |
| `GET /api/jobs` | histórico |
| `GET /api/jobs/:id?logSince=n` | job + progresso + linhas novas do log |
| `POST /api/jobs/:id/pause\|resume\|cancel\|stop-current\|retry-failed` | controle |
| `GET /api/jobs/:id/report.csv\|report.json` | relatório |
| `DELETE /api/jobs/:id` | remove do histórico |
| `POST /api/reveal` | abre a pasta no explorador |
| `GET /api/immich/config` / `POST /api/immich/config` | configuração do Immich (URL, chave, pastas, opções); a chave não é devolvida |
| `POST /api/immich/test` | testa conexão/chave e descobre versão e estratégia de substituição |
| `POST /api/immich/scan` | lista os vídeos do Immich e atualiza a fila |
| `GET /api/immich/session?logSince=n` | estado, resumo, elegibilidade, caminhos e log |
| `GET /api/immich/assets?offset&limit&status&q` | tarefas (paginadas) e resumo |
| `POST /api/immich/start` | inicia uma fase (`{phase:'analyze'\|'convert'\|'replace', reanalyze?}`) |
| `POST /api/immich/pause\|resume\|cancel\|retry-failed` | controle das fases |
| `GET /api/immich/report.csv\|report.json` | relatório de economia (CSV/JSON) |
| `GET /...` | arquivos estáticos da interface |

## Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `AV1_PORT` | 8901 | porta do runner |
| `AB_AV1_PATH` | `ab-av1` no PATH | executável do ab-av1 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | PATH | binários do ffmpeg |
| `AV1_DATA_DIR` | `.data/` | onde ficam jobs e logs |
| `AV1_ENCODER_FAKE=1` | — | encoder de mentira para testes/CI |
| `AV1_NO_UPDATE=1` | — | desliga a atualização automática do AppImage |

## Testes

```bash
node tests/test-core.mjs        # núcleo: parsing real, opções, fila, CSV, metadados
node tests/test-runner.mjs      # fila, pausa/cancelamento, persistência e HTTP
node tests/test-metadata.mjs    # metadados: tags, capítulos e datas (ffmpeg real; pula sem ele)
node tests/test-updater.mjs     # atualizador: versão, SHA256 e troca do AppImage
node tests/test-immich.mjs      # aba Immich: núcleo, cliente, Immich falso e fluxo real com ffmpeg/ab-av1 (pula o E2E sem eles)
node tests/check-encoding.mjs   # UTF-8 válido em todos os arquivos
cd tests && npm install && node test-ui.mjs   # painel em jsdom (opcional)
```

O `test-runner` usa o encoder fake: percorre o mesmo caminho de código
(spawn substituído, eventos, reducer, persistência, relatório) sem mídia nem
GPU e sem tocar no seu acervo. O `test-metadata` usa ffmpeg/ffprobe de
verdade quando existem (os testes de integração são pulados sem eles). A CI
roda núcleo, runner, atualizador, codificação e painel.

## Estrutura

```
av1-encoder/
├── standalone.html         # página
├── standalone.js           # shell mínimo da página
├── tool.js / tool.css      # painel (abas Conversor e Immich)
├── immich-panel.js         # aba Immich
├── shell.css               # tokens/componentes base
├── icon.svg / favicon.ico / icon.png  # ícone do app (aba, AppImage e desktop)
├── iniciar-av1-encoder.cmd # launcher Windows (cria atalho com ícone)
├── lib/av1-core.js         # núcleo puro compartilhado
├── runner/worker.mjs       # fila, ab-av1, persistência
├── runner/immich.mjs       # pipeline do Immich: análise, conversão, verificação e substituição com backup
├── runner/immich-client.mjs # cliente HTTP do Immich (download/envio em streaming)
├── runner/metadata.mjs     # tags, capítulos e datas do original → saída
├── runner/updater.mjs      # atualização automática do AppImage
├── runner/open-panel.mjs   # abre o painel (janela --app do Chromium ou navegador padrão)
├── runner/server.mjs       # HTTP + estático + varredura + ffprobe
├── cli/av1-batch.mjs       # linha de comando
├── packaging/              # AppImage: AppRun, .desktop e build-appimage.sh;
│                           # windows/av1-encoder.ico (ícone do atalho no Windows)
├── fixtures/               # saídas reais do ab-av1 usadas nos testes
├── tests/                  # núcleo, runner, interface, codificação
└── .github/workflows/ci.yml
```

## Problemas comuns

**"Serviço local offline"** — inicie `node runner/server.mjs` (ou o `.cmd`). Se
trocou a porta com `--port`, abra a página nessa porta.

**O painel abriu numa aba do navegador, não numa janela própria** — não há
Chrome, Chromium, Edge nem Brave instalado. Instale um deles ou aponte
`AV1_BROWSER` para o caminho do executável.

**"ab-av1 não encontrado"** — `cargo install ab-av1`; se já existe fora do PATH,
defina `AB_AV1_PATH` **antes** de iniciar o runner.

**"Failed to find a suitable crf"** — o alvo é agressivo demais. Suba o tamanho
máximo (ex.: 120%), baixe o VMAF em 1–2 pontos ou reduza o preset. O botão
"Repetir com critérios mais folgados" aplica isso.

**Encode lento** — é o esperado: SVT-AV1 preset 4–6 usa todos os núcleos por
horas. Preset 8 é o equilíbrio; 10–12 para testes rápidos.

**Job "interrompido"** — o serviço foi encerrado no meio. Abra o job e clique
em Retomar; os arquivos pendentes voltam para a fila.

**A data de criação do AV1 ficou a de hoje** — confira se "Preservar metadados"
está ligado (padrão). A data dentro do contêiner (`creation_time`) e a data de
modificação do arquivo são copiadas do original; no Windows a data de criação
também. O original precisa ter a data no contêiner — se não tiver, nada é
inventado, mas as datas do arquivo ainda são copiadas. No Linux não há como
definir a data de criação do sistema de arquivos; a data dentro do vídeo e a
de modificação continuam sendo as do original.

## Segurança

- O runner escuta apenas em `127.0.0.1` e recusa requisição de outra origem: só a própria página, servida por ele, fala com o serviço. Requisição sem `Origin` (curl, CLI) continua valendo, e `Host` precisa ser loopback.
- Nada é enviado para a internet; não há telemetria nem upload. Na aba Immich, a única comunicação externa é com o servidor Immich que você configurar.
- A chave de API do Immich fica em `.data/immich/config.json` nesta máquina, nunca é devolvida pela API do runner e só é enviada ao endereço do Immich configurado.
- Na substituição, o backup do original na pasta escolhida precisa passar na conferência de SHA-1 antes de qualquer envio ao Immich.
- O navegador só recebe caminhos e números; a execução é local.
