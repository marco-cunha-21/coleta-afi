// Captura de áudio: abre o microfone, grava quadros crus pela Web Audio API, escreve o
// WAV PCM 16 bits e envia a gravação ao receptor.
//
// A página não usa MediaRecorder, que entrega o áudio já codificado (em geral, opus),
// com codec escolhido pelo navegador. A compressão com perda e a compressão de faixa
// dinâmica alteram a envoltória de amplitude, da qual o índice de variabilidade é
// calculado.
//
// O cabeçalho WAV é escrito aqui. Arquivo ilegível é recusado na ingestão.

import { ritmoSemValorFixado } from "./trava_de_participante.js";

// Pedidas ao getUserMedia antes de qualquer gravação. O iOS pode não atendê-las.
export const FLAGS_DE_CAPTURA = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

// Pré-rolagem: tempo gravado antes de o estímulo aparecer. Vale 0: a pessoa já ouviu a
// frase-modelo quando a família toca em Gravar, e a gravação começa no toque. O
// mecanismo (`gravadorComPreRolagem`) e o campo do envio continuam, para distinguir
// gravações feitas com outro valor. O intervalo entre o fim da frase-modelo e o toque em
// Gravar é medido em `iniciarTomada`.
//
// Cauda: a gravação continua CAUDA_MS depois do toque em Parar (`pararComCauda`), porque
// a família tende a tocar em Parar colado ao fim da fala. A cauda só acrescenta áudio.
// O corte de silêncio é feito depois, na análise.
export const PRE_ROLAGEM_MS = 0;
export const CAUDA_MS = 500;

export async function abrirMicrofone() {
  const fluxo = await navigator.mediaDevices.getUserMedia({ audio: FLAGS_DE_CAPTURA });
  const contexto = new (window.AudioContext || window.webkitAudioContext)();
  return { fluxo, contexto, taxa: contexto.sampleRate };
}

// Grava até `parar()` ser chamado. Devolve os quadros crus, sem processamento.
export function gravador(fluxo, contexto) {
  const fonte = contexto.createMediaStreamSource(fluxo);
  const no = contexto.createScriptProcessor(4096, 1, 1);
  const blocos = [];
  no.onaudioprocess = (evento) => {
    // O navegador reutiliza o buffer do evento; por isso a cópia.
    blocos.push(new Float32Array(evento.inputBuffer.getChannelData(0)));
  };
  fonte.connect(no);
  no.connect(contexto.destination);
  return {
    parar() {
      no.disconnect();
      fonte.disconnect();
      const total = blocos.reduce((n, b) => n + b.length, 0);
      const tudo = new Float32Array(total);
      let i = 0;
      for (const b of blocos) { tudo.set(b, i); i += b.length; }
      return tudo;
    },
  };
}

// Começa a gravar, espera `preRolagemMs` e só então chama `mostrarEstimulo()`.
//
// A pré-rolagem medida vai do início da gravação até o instante em que o estímulo é
// mostrado, no relógio do AudioContext. Se a tomada parar antes de o estímulo aparecer,
// o campo vai `null` ao lado do nominal. O AudioContext pode começar suspenso, e o valor
// medido pode ficar abaixo do tempo de relógio decorrido.
export function gravadorComPreRolagem(fluxo, contexto, mostrarEstimulo,
                                      preRolagemMs = PRE_ROLAGEM_MS) {
  const base = gravador(fluxo, contexto);
  const comecou = contexto.currentTime;
  let medida = null;
  const prometido = new Promise((resolver) => {
    setTimeout(() => {
      medida = Math.round((contexto.currentTime - comecou) * 1000);
      mostrarEstimulo();
      resolver();
    }, preRolagemMs);
  });
  return {
    estimuloMostrado: prometido,
    parar() {
      const amostras = base.parar();
      return {
        amostras,
        // `setTimeout` não é pontual e o AudioContext pode demorar a iniciar. O valor
        // nominal e o medido são enviados.
        pre_rolagem_ms: preRolagemMs,
        pre_rolagem_medida_ms: medida,
      };
    },
  };
}

// Para a gravação depois de `caudaMs` e mede a cauda efetiva, do toque em Parar até o
// fim da captura. O valor medido vai no envio ao lado do nominal. `esperar` e `agora`
// são injetáveis para os testes.
export async function pararComCauda(gravando, caudaMs = CAUDA_MS,
                                    { esperar = (ms) => new Promise((r) => setTimeout(r, ms)),
                                      agora = () => Date.now() } = {}) {
  const tocouParar = agora();
  await esperar(caudaMs);
  const resultado = gravando.parar();
  return { ...resultado, cauda_ms: caudaMs,
           cauda_medida_ms: Math.round(agora() - tocouParar) };
}

// Saturação: o teto é o maior valor que o WAV de 16 bits representa. Devolve o pico
// (módulo máximo, de 0 a 1) e a fração das amostras no teto. Quem chama decide o que
// fazer com a medida.
export const TETO_DE_AMOSTRA = 32767 / 32768;

export function medirSaturacao(amostras) {
  let pico = 0, noTeto = 0;
  for (let i = 0; i < amostras.length; i++) {
    const v = Math.abs(amostras[i]);
    if (v > pico) pico = v;
    if (v >= TETO_DE_AMOSTRA) noTeto += 1;
  }
  return { pico: Math.min(pico, 1),
           fracao_no_teto: amostras.length ? noTeto / amostras.length : 0 };
}

// ---------------------------------------------------------------------------
// Ambiente da sessão, medido uma vez na abertura de cada sessão.
//
// Com a chave `AMBIENTE_NA_SESSAO` ligada, a página grava SILENCIO_DE_ABERTURA_MS de
// silêncio antes da primeira gravação e monta uma ficha com o nível do ruído de fundo,
// as configurações que o navegador aplicou ao microfone e a classe da entrada de áudio
// (Bluetooth ou não). A ficha vai em todos os envios da sessão. Ela descreve a sessão e
// não recusa gravação nem exclui participante.
//
// O rótulo do dispositivo pode trazer o nome do dono ("AirPods de ..."). Ele é lido,
// classificado e descartado aqui; a ficha leva só a classe. `deviceId` e `groupId`
// também ficam fora.
export const SILENCIO_DE_ABERTURA_MS = 3000;

// Limiar do aviso de ruído alto, em dBFS RMS. Ainda sem valor: enquanto for `null`, o
// ruído é medido e registrado, e o aviso não aparece.
export const LIMIAR_DE_RUIDO_DE_FUNDO_DBFS = null;

// Configurações lidas de `track.getSettings()`. As demais não entram na ficha.
export const CONFIGURACOES_BOOLEANAS = ["echoCancellation", "noiseSuppression",
                                        "autoGainControl"];
export const CONFIGURACOES_NUMERICAS = ["sampleRate", "channelCount", "sampleSize",
                                        "latency"];

export const ENTRADA_BLUETOOTH = "bluetooth";
export const ENTRADA_NAO_BLUETOOTH = "nao_bluetooth";
export const ENTRADA_ROTULO_INDISPONIVEL = "rotulo_indisponivel";

// Palavras que, no rótulo do dispositivo, indicam fone sem fio. "BT" só como palavra
// inteira. É heurística: a ausência delas não garante microfone do aparelho.
const PADRAO_BLUETOOTH = /bluetooth|airpods|hands[- ]?free|\bBT\b/i;

export const AVISO_RUIDO_ALTO = "ruido_alto";
export const AVISO_ENTRADA_BLUETOOTH = "entrada_bluetooth";

// dBFS relativo à amostra de módulo 1 (uma senoide de pico 1 dá RMS de -3,0 dBFS),
// arredondado a 0,1 dB. Sinal todo zero devolve null.
function emDbfs(valor) {
  return valor > 0 ? Math.round(200 * Math.log10(valor)) / 10 : null;
}

export function medirRuidoDeFundo(amostras) {
  const n = amostras ? amostras.length : 0;
  let soma = 0, pico = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.abs(amostras[i]);
    soma += v * v;
    if (v > pico) pico = v;
  }
  const rms = n ? Math.sqrt(soma / n) : 0;
  return {
    n_amostras: n,
    ruido_rms_dbfs: emDbfs(rms),
    ruido_pico_dbfs: emDbfs(pico),
    // sem amostras, ou todas zero: microfone mudo ou sem sinal
    sinal_nulo: n === 0 || pico === 0,
  };
}

// true/false quando há limiar e medida; null quando falta um dos dois.
export function ruidoAcimaDoLimiar(ruidoRmsDbfs, limiarDbfs) {
  if (typeof limiarDbfs !== "number" || typeof ruidoRmsDbfs !== "number") return null;
  return ruidoRmsDbfs > limiarDbfs;
}

export function configuracoesDoMicrofone(aplicado) {
  const lido = aplicado || {};
  const saida = {};
  for (const k of CONFIGURACOES_BOOLEANAS) {
    saida[k] = typeof lido[k] === "boolean" ? lido[k] : null;
  }
  for (const k of CONFIGURACOES_NUMERICAS) {
    saida[k] = typeof lido[k] === "number" && Number.isFinite(lido[k]) ? lido[k] : null;
  }
  return saida;
}

export function classificarEntrada(rotulo) {
  const texto = String(rotulo || "").trim();
  if (!texto) return ENTRADA_ROTULO_INDISPONIVEL;
  return PADRAO_BLUETOOTH.test(texto) ? ENTRADA_BLUETOOTH : ENTRADA_NAO_BLUETOOTH;
}

// Monta a ficha a partir do que foi lido. O rótulo é só classificado e não entra na
// ficha.
export function montarFichaDoAmbiente({ amostras, taxa, duracaoMs, aplicado, rotulo,
                                        limiarDbfs = LIMIAR_DE_RUIDO_DE_FUNDO_DBFS }) {
  const ruido = medirRuidoDeFundo(amostras);
  const acima = ruidoAcimaDoLimiar(ruido.ruido_rms_dbfs, limiarDbfs);
  const entrada = classificarEntrada(rotulo);
  const avisos = [];
  if (acima === true) avisos.push(AVISO_RUIDO_ALTO);
  if (entrada === ENTRADA_BLUETOOTH) avisos.push(AVISO_ENTRADA_BLUETOOTH);
  return {
    silencio_ms: duracaoMs,
    silencio_medido_ms: typeof taxa === "number" && taxa > 0
      ? Math.round(ruido.n_amostras / taxa * 1000) : null,
    ruido_rms_dbfs: ruido.ruido_rms_dbfs,
    ruido_pico_dbfs: ruido.ruido_pico_dbfs,
    sinal_nulo: ruido.sinal_nulo,
    limiar_de_ruido_dbfs: typeof limiarDbfs === "number" ? limiarDbfs : null,
    ruido_acima_do_limiar: acima,
    configuracoes_do_microfone: configuracoesDoMicrofone(aplicado),
    taxa_do_contexto: typeof taxa === "number" ? taxa : null,
    entrada_de_audio: entrada,
    avisos,
    falha: null,
  };
}

// Ficha de quando a medida não pôde ser feita (microfone negado, erro do navegador).
// A sessão segue, e a ficha registra a classe da falha.
export function fichaDeFalha(erro) {
  const motivo = String((erro && erro.message) || erro || "erro sem mensagem").slice(0, 200);
  return {
    silencio_ms: null, silencio_medido_ms: null,
    ruido_rms_dbfs: null, ruido_pico_dbfs: null, sinal_nulo: null,
    limiar_de_ruido_dbfs: null, ruido_acima_do_limiar: null,
    configuracoes_do_microfone: configuracoesDoMicrofone(null),
    taxa_do_contexto: null,
    entrada_de_audio: ENTRADA_ROTULO_INDISPONIVEL,
    avisos: [],
    falha: "a medida do ambiente não foi feita: " + motivo,
  };
}

// Grava o silêncio de abertura e monta a ficha. `gravar` e `esperar` são injetáveis
// para os testes.
export async function medirAmbienteDaSessao({ microfone,
                                              duracaoMs = SILENCIO_DE_ABERTURA_MS,
                                              limiarDbfs = LIMIAR_DE_RUIDO_DE_FUNDO_DBFS,
                                              gravar = gravador,
                                              esperar = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const faixa = microfone.fluxo && microfone.fluxo.getAudioTracks
    ? microfone.fluxo.getAudioTracks()[0] : null;
  const aplicado = faixa && typeof faixa.getSettings === "function"
    ? faixa.getSettings() : null;
  const rotulo = faixa ? faixa.label : "";
  const gravando = gravar(microfone.fluxo, microfone.contexto);
  await esperar(duracaoMs);
  const amostras = gravando.parar();
  return montarFichaDoAmbiente({ amostras, taxa: microfone.taxa, duracaoMs, aplicado,
                                 rotulo, limiarDbfs });
}

// Float32 mono para WAV PCM 16 bits.
export function escreverWav(amostras, taxa) {
  const bytesPorAmostra = 2;
  const buffer = new ArrayBuffer(44 + amostras.length * bytesPorAmostra);
  const vista = new DataView(buffer);
  const texto = (posicao, s) => {
    for (let i = 0; i < s.length; i++) vista.setUint8(posicao + i, s.charCodeAt(i));
  };
  const blocoDeDados = amostras.length * bytesPorAmostra;

  texto(0, "RIFF");
  vista.setUint32(4, 36 + blocoDeDados, true);   // tamanho do arquivo − 8
  texto(8, "WAVE");
  texto(12, "fmt ");
  vista.setUint32(16, 16, true);                 // tamanho do bloco fmt
  vista.setUint16(20, 1, true);                  // PCM
  vista.setUint16(22, 1, true);                  // mono
  vista.setUint32(24, taxa, true);
  vista.setUint32(28, taxa * bytesPorAmostra, true);   // bytes por segundo
  vista.setUint16(32, bytesPorAmostra, true);          // alinhamento de bloco
  vista.setUint16(34, 8 * bytesPorAmostra, true);      // bits por amostra
  texto(36, "data");
  vista.setUint32(40, blocoDeDados, true);

  let posicao = 44;
  for (let i = 0; i < amostras.length; i++) {
    // Limita a [-1, 1] antes de converter. Fora da faixa, o inteiro daria a volta e
    // viraria um estalo.
    const v = Math.max(-1, Math.min(1, amostras[i]));
    vista.setInt16(posicao, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    posicao += bytesPorAmostra;
  }
  return buffer;
}

export function paraBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binario = "";
  const passo = 0x8000;   // em pedaços: String.fromCharCode falha com arrays grandes
  for (let i = 0; i < bytes.length; i += passo) {
    binario += String.fromCharCode.apply(null, bytes.subarray(i, i + passo));
  }
  return btoa(binario);
}

// ---------------------------------------------------------------------------
// Envio.
//
// O áudio vai do navegador da família direto para a conta do estudo.
//
// O corpo vai como `text/plain`, embora o conteúdo seja JSON. Com
// `Content-Type: application/json` o navegador faz uma requisição prévia (OPTIONS) de
// CORS, que o Apps Script não responde. `text/plain` é uma requisição simples.

export function montarEnvio({ pessoa, rotulo, sessao, repeticao, conjunto, grupo,
                              condicoes, wavBase64, segredo,
                              preRolagemMs, preRolagemMedidaMs,
                              intervaloModeloGravarMs, intervaloModeloGravacaoMs,
                              modeloTocadoVezes,
                              caudaMs, caudaMedidaMs, saturacao, ambienteDaSessao,
                              tentativas, motivosDasRegravacoes }) {
  // O código do participante é conferido também no navegador: `P###` ou `ENG###`, com
  // três dígitos, o mesmo formato que o receptor exige.
  if (!/^(?:P\d{3}|ENG\d{3})$/.test(String(pessoa || ""))) {
    throw new Error(
      "O identificador do participante precisa estar pseudonimizado (P###). " +
      "Peça o link novo a quem te enviou.");
  }
  if (!segredo) {
    throw new Error("O link está incompleto. Peça o link novo a quem te enviou.");
  }
  return {
    pessoa, rotulo, sessao, conjunto,
    // A repetição entra no nome do arquivo no receptor, que assim reconhece um reenvio
    // da mesma posição.
    repeticao,
    grupo: grupo || undefined,
    condicoes,
    // Número de tomadas até esta. As descartadas não são salvas. `1` significa que não
    // houve regravação.
    tentativas: tentativas === undefined ? undefined : Number(tentativas),
    // Motivo técnico de cada regravação (tamanho = tentativas − 1).
    motivos_das_regravacoes: motivosDasRegravacoes === undefined
      ? undefined : Array.from(motivosDasRegravacoes),
    segredo,
    // `undefined` indica gravação feita sem pré-rolagem.
    pre_rolagem_ms: preRolagemMs,
    pre_rolagem_medida_ms: preRolagemMedidaMs,
    // Intervalo entre o fim da última frase-modelo e o toque em Gravar, intervalo até a
    // gravação começar (inclui a abertura do microfone) e quantas vezes a família tocou
    // em Ouvir nesta tomada. `undefined` indica tomada sem modelo (bancada).
    intervalo_modelo_gravar_ms: intervaloModeloGravarMs,
    intervalo_modelo_gravacao_ms: intervaloModeloGravacaoMs,
    modelo_tocado_vezes: modeloTocadoVezes,
    // Cauda depois de Parar, nominal e medida. `undefined` indica gravação sem cauda.
    cauda_ms: caudaMs,
    cauda_medida_ms: caudaMedidaMs,
    // Pico e fração das amostras no teto. `undefined` indica medida desligada.
    saturacao_pico: saturacao ? saturacao.pico : undefined,
    saturacao_fracao_no_teto: saturacao ? saturacao.fracao_no_teto : undefined,
    // Ficha do ambiente da sessão (`montarFichaDoAmbiente`), repetida em cada gravação.
    // `undefined` indica medida desligada.
    ambiente_da_sessao: ambienteDaSessao || undefined,
    wav_base64: wavBase64,
  };
}

// Prazo do envio: 90 s, para Apps Script lento e internet ruim. Depois disso a página
// desiste e confere na agenda se a gravação chegou. O prazo vale até a resposta ser lida
// inteira, porque a conexão pode travar no meio do corpo.
export const PRAZO_DO_ENVIO_MS = 90000;

export async function enviarGravacao(url, envio, prazoMs = PRAZO_DO_ENVIO_MS) {
  const controle = new AbortController();
  const relogio = setTimeout(() => controle.abort(), prazoMs);
  try {
    const resposta = await fetch(url, {
      method: "POST",
      // text/plain: ver a nota sobre CORS acima
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(envio),
      redirect: "follow",   // o Apps Script responde por redirecionamento para googleusercontent
      signal: controle.signal,
    });
    if (!resposta.ok) {
      // O receptor explica a recusa no corpo da resposta, e a página mostra esse motivo.
      let motivo = "";
      try {
        const corpo = await resposta.text();
        try { motivo = (JSON.parse(corpo) || {}).erro || corpo; }
        catch (_) { motivo = corpo; }
      } catch (_) { motivo = ""; }
      throw new Error(motivo || ("O servidor recusou o envio (HTTP " + resposta.status + ")."));
    }
    return await resposta.json();
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new Error("O envio demorou demais e foi interrompido.");
    }
    throw e;
  } finally {
    clearTimeout(relogio);
  }
}

// Prazo da consulta à agenda: 30 s. A página consulta ao abrir, depois de cada envio
// confirmado e depois de um envio que falhou por conexão.
export const PRAZO_DA_AGENDA_MS = 30000;

// Devolve `{ ok, corpo }`. `corpo` é null quando a resposta não é JSON.
export async function consultarAgenda(url, prazoMs = PRAZO_DA_AGENDA_MS) {
  const controle = new AbortController();
  const relogio = setTimeout(() => controle.abort(), prazoMs);
  try {
    const resposta = await fetch(url, { cache: "no-store", signal: controle.signal });
    let corpo = null;
    try { corpo = await resposta.json(); }
    catch (e) { if (e && e.name === "AbortError") throw e; }
    return { ok: resposta.ok, corpo };
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new Error("A consulta à agenda demorou demais e foi interrompida.");
    }
    throw e;
  } finally {
    clearTimeout(relogio);
  }
}

// ---------------------------------------------------------------------------
// Voz-modelo servida pelo receptor.
//
// As gravações da frase-modelo não ficam ao lado da página. O receptor as entrega no
// mesmo GET da agenda, só para um link válido (`voz_modelo=1`), e a página confere cada
// arquivo antes de tocar:
//   · o sha256 dos bytes recebidos tem de ser o que o receptor declarou;
//   · para participante, tem de ser também o registrado na página
//     (`SHA256_DA_VOZ_MODELO`), para a família ouvir o estímulo registrado.
// Códigos `ENG###` dispensam a segunda conferência.
// Frase ausente, base64 inválido ou sha256 diferente recusam a sessão, com o nome da
// frase.

export class FalhaDaVozModelo extends Error {}

// Prazo da consulta à voz-modelo: doze arquivos de uns 70 kB em base64 numa resposta.
export const PRAZO_DA_VOZ_MODELO_MS = 60000;

export function base64ParaBytes(texto) {
  let bin;
  try {
    bin = atob(String(texto || ""));
  } catch (_) {
    return null;
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function sha256Hex(bytes, subtle = globalThis.crypto && globalThis.crypto.subtle) {
  if (!subtle) throw new FalhaDaVozModelo("o navegador não confere arquivos (sem crypto.subtle)");
  const d = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

// `corpo` é a resposta do receptor; `rotulos`, as frases do protocolo;
// `esperados`, o sha256 registrado de cada frase, ou null na bancada.
// Devolve `{ <rotulo>: { bytes, sha256 } }` ou lança FalhaDaVozModelo.
export async function conferirVozModelo(corpo, { rotulos, esperados = null,
                                                hash = sha256Hex } = {}) {
  if (!corpo || corpo.erro) {
    throw new FalhaDaVozModelo((corpo && corpo.erro) || "o receptor não mandou a frase de exemplo");
  }
  const voz = corpo.voz_modelo;
  if (!voz || typeof voz !== "object") {
    throw new FalhaDaVozModelo("o receptor não mandou a frase de exemplo");
  }
  if (!Array.isArray(rotulos) || !rotulos.length) {
    throw new FalhaDaVozModelo("o protocolo não tem frases");
  }
  const saida = {};
  for (const rotulo of rotulos) {
    const item = voz[rotulo];
    const bytes = item && base64ParaBytes(item.wav_base64);
    if (!bytes || !bytes.length) {
      throw new FalhaDaVozModelo(`a frase de exemplo "${rotulo}" não chegou`);
    }
    const calculado = await hash(bytes);
    if (calculado !== String(item.sha256 || "").toLowerCase()) {
      throw new FalhaDaVozModelo(`a frase de exemplo "${rotulo}" chegou incompleta`);
    }
    if (esperados && esperados[rotulo] !== calculado) {
      throw new FalhaDaVozModelo(
        `a frase de exemplo "${rotulo}" não é a registrada para o estudo`);
    }
    saida[rotulo] = { bytes, sha256: calculado };
  }
  return saida;
}

// ---------------------------------------------------------------------------
// Frase-modelo tocada pela página.
//
// Com a chave `MODELO_PRE_GRAVADO` (index.html) ligada, a página toca uma gravação da
// frase-modelo antes de cada tomada, e o familiar não precisa dizer a frase. A voz de um
// adulto durante a gravação entraria na transcrição, no treino e no índice de
// variabilidade.
//
// A página só toca um arquivo recebido. Sem arquivo, ou se ele não tocar até o fim, a
// página recusa gravar.
//
// Ordem de cada tomada:
//   Ouvir  1. se houver microfone aberto, ele é fechado;
//          2. o modelo toca até o evento `ended` (`tocarModeloDaTomada`); o instante do
//             fim fica guardado e a contagem de toques sobe;
//   Gravar 3. só com o modelo tocado pelo menos uma vez nesta tomada;
//          4. o microfone abre e a gravação começa (`iniciarTomada`); os intervalos
//             entre o fim do modelo, o toque e o começo da gravação vão no envio.
// Com `echoCancellation: false`, o som do alto-falante entraria no arquivo. Por isso o
// modelo toca com o microfone fechado.

// Ritmo da sessão: o intervalo mínimo entre uma gravação confirmada e a próxima
// frase-modelo. O valor vem de `coleta.ritmo` no `protocolo.json`. Códigos `ENG###`
// usam o valor de bancada abaixo quando o protocolo não traz número.
export const RITMO_DE_BANCADA = { intervalo_ate_proxima_frase_ms: 0 };

// O ritmo que vale para esta pessoa: o do protocolo, quando é número; o de bancada,
// só para `ENG###`; ou `null` (a trava recusa participante real sem ritmo definido).
export function ritmoDaSessao(protocolo, bancada) {
  if (!ritmoSemValorFixado(protocolo).length) {
    const r = protocolo.coleta.ritmo;
    return { intervalo_ate_proxima_frase_ms: r.intervalo_ate_proxima_frase_ms,
             origem: "protocolo" };
  }
  return bancada ? { ...RITMO_DE_BANCADA, origem: "bancada" } : null;
}
// Prazo para o modelo terminar. Se `ended` não chegar, a página recusa a tomada.
export const PRAZO_DO_MODELO_MS = 20000;

export class FalhaDoModelo extends Error {}

// Endereço do modelo de uma frase: `<pasta>/<rotulo>.wav`. Sem pasta ou sem rótulo
// devolve "", e `tocarModelo("")` recusa. Barras finais na pasta são removidas.
export function enderecoDoModelo(pasta, rotulo) {
  if (!pasta || !rotulo) return "";
  return `${String(pasta).replace(/\/+$/, "")}/${encodeURIComponent(String(rotulo))}.wav`;
}

// Toca o modelo e resolve quando ele termina. `criarAudio` é injetável para os testes.
export function tocarModelo(url, { criarAudio = (u) => new Audio(u),
                                   prazoMs = PRAZO_DO_MODELO_MS } = {}) {
  if (!url) {
    return Promise.reject(new FalhaDoModelo("modelo sem endereço configurado"));
  }
  return new Promise((resolver, rejeitar) => {
    const som = criarAudio(url);
    const relogio = setTimeout(
      () => rejeitar(new FalhaDoModelo("o modelo não terminou no prazo")), prazoMs);
    som.addEventListener("ended", () => { clearTimeout(relogio); resolver(); });
    som.addEventListener("error", () => {
      clearTimeout(relogio);
      rejeitar(new FalhaDoModelo("o arquivo do modelo não carregou"));
    });
    // No iOS, `play()` só é aceito dentro do gesto do usuário. Esta função é chamada no
    // toque em Ouvir, antes de qualquer `await`, ou recebe em `criarAudio` um elemento já
    // destravado no toque (`destravarModelo`).
    Promise.resolve(som.play()).catch((e) => {
      clearTimeout(relogio);
      rejeitar(new FalhaDoModelo("o navegador não tocou o modelo: " + (e && e.message)));
    });
  });
}

// Destrava o elemento de áudio do modelo dentro do gesto do usuário. No Safari do iOS,
// `play()` só é aceito se o elemento já tocou dentro de um toque. Quando a página espera
// o intervalo entre frases antes de tocar o modelo, o `play()` de `tocarModelo` cai fora
// do gesto. Esta função é chamada de forma síncrona no clique: cria o elemento, chama
// `play()` e `pause()` em seguida (nada chega ao alto-falante) e devolve um `criarAudio`
// que entrega o mesmo elemento a `tocarModelo`. A rejeição do `play()` interrompido é
// esperada. Sem endereço devolve `undefined`.
export function destravarModelo(url, { criarAudio = (u) => new Audio(u) } = {}) {
  if (!url) return undefined;
  const som = criarAudio(url);
  try {
    Promise.resolve(som.play()).catch(() => { /* interrompido pelo pause: esperado */ });
    if (typeof som.pause === "function") som.pause();
  } catch (_) { /* navegador sem play síncrono: o play real decide */ }
  return () => {
    try { som.currentTime = 0; } catch (_) { /* elemento sem posição ajustável */ }
    return som;
  };
}

// Contador de tentativas guardado no `localStorage`, com chave por participante, sessão,
// frase e repetição, para sobreviver ao recarregamento da página. Guarda só a contagem e
// os códigos técnicos dos motivos. Sem `localStorage` (modo privado, armazenamento
// bloqueado), o contador fica em memória e o motivo vai para o console.
export const PREFIXO_DO_CONTADOR = "afi_tentativas";

export function chaveDoContador({ pessoa, sessao, rotulo, repeticao } = {}) {
  const partes = [pessoa, sessao, rotulo, repeticao];
  if (partes.some((v) => v === undefined || v === null || String(v) === "")) return "";
  return [PREFIXO_DO_CONTADOR, ...partes.map((v) => encodeURIComponent(String(v)))].join("|");
}

// O armazenamento do navegador, testado com uma escrita. `null` quando indisponível.
export function armazemDoNavegador(janela = globalThis) {
  try {
    const armazem = janela.localStorage;
    if (!armazem) return null;
    const prova = PREFIXO_DO_CONTADOR + "|prova";
    armazem.setItem(prova, "1");
    armazem.removeItem(prova);
    return armazem;
  } catch (e) {
    console.error("Contador de tentativas só em memória: " + (e && e.message));
    return null;
  }
}

// Tomada em curso. Quando uma gravação começa, o registro da posição ganha o campo
// `pendente`, com o código do motivo que valerá se a tomada for descartada. A
// confirmação do envio apaga o registro, e "Gravar de novo" o regrava sem `pendente`.
// Se a página for fechada com a tomada pendente, a leitura seguinte da mesma posição
// conta essa tomada como regravação.
export const MOTIVO_SEM_FALHA_VISTA = "sem_motivo_tecnico_registrado";

// Lê o contador da posição. Sem registro, ou com registro ilegível ou incoerente,
// devolve o estado inicial (1 tentativa, nenhum motivo). Registro com tomada pendente
// volta com ela já contada e com `tomadaAbandonada: true`, para quem chama regravar o
// registro sem o `pendente`.
export function lerContador(armazem, chave) {
  const inicial = { tentativas: 1, motivos: [] };
  if (!armazem || !chave) return inicial;
  let texto = null;
  try { texto = armazem.getItem(chave); } catch (e) {
    console.error("Contador de tentativas não lido: " + (e && e.message));
    return inicial;
  }
  if (texto === null || texto === undefined) return inicial;
  try {
    const lido = JSON.parse(texto);
    const tentativas = Number(lido && lido.tentativas);
    const motivos = lido && lido.motivos;
    if (Number.isInteger(tentativas) && tentativas >= 1 && Array.isArray(motivos)
        && motivos.length === tentativas - 1 && motivos.every((m) => typeof m === "string")) {
      if (lido.pendente === undefined || lido.pendente === null) {
        return { tentativas, motivos: motivos.slice() };
      }
      // uma tomada começou e não foi confirmada nem descartada pelo botão
      const motivo = (typeof lido.pendente === "string" && lido.pendente)
        ? lido.pendente : MOTIVO_SEM_FALHA_VISTA;
      return { tentativas: tentativas + 1, motivos: [...motivos, motivo],
               tomadaAbandonada: true };
    }
  } catch (_) { /* cai no aviso abaixo */ }
  console.error("Contador de tentativas ilegível em " + chave + "; recomeça em 1.");
  return inicial;
}

// `pendente` (opcional): o código do motivo da tomada em curso.
export function guardarContador(armazem, chave, { tentativas, motivos, pendente }) {
  if (!armazem || !chave) return false;
  const registro = { tentativas, motivos: Array.from(motivos || []) };
  if (pendente) registro.pendente = String(pendente);
  try {
    armazem.setItem(chave, JSON.stringify(registro));
    return true;
  } catch (e) {
    console.error("Contador de tentativas não guardado: " + (e && e.message));
    return false;
  }
}

export function apagarContador(armazem, chave) {
  if (!armazem || !chave) return;
  try { armazem.removeItem(chave); } catch (e) {
    console.error("Contador de tentativas não apagado: " + (e && e.message));
  }
}

export function fecharMicrofone(microfone) {
  if (!microfone) return;
  for (const faixa of microfone.fluxo.getTracks()) faixa.stop();
  if (microfone.contexto && microfone.contexto.close) microfone.contexto.close();
}

// Toque em Ouvir. Fecha o microfone se estiver aberto, toca o modelo até o fim e
// devolve o microfone (sempre null depois) e o instante em que o modelo terminou. Se o
// modelo falhar, nada é aberto nem gravado, e a falha sobe (`FalhaDoModelo`).
// `modeloAnterior` é o registro da tomada em curso ({ fim_em, vezes }), ou null na
// primeira vez. O devolvido tem `vezes` somado.
export async function tocarModeloDaTomada({ microfone, fechar, tocar,
                                           modeloAnterior = null,
                                           agora = () => Date.now() }) {
  if (microfone) { fechar(microfone); microfone = null; }
  await tocar();
  const vezes = ((modeloAnterior && modeloAnterior.vezes) || 0) + 1;
  return { microfone, modelo: { fim_em: agora(), vezes } };
}

// Toque em Gravar. Com o modelo desligado (bancada), abre o microfone se necessário e
// começa a gravar. Com o modelo ligado, exige que ele tenha tocado nesta tomada; sem
// isso, lança `FalhaDoModelo`.
//
// Devolve também os intervalos: do fim do modelo ao toque em Gravar (`toque_ms`) e do
// fim do modelo ao começo da gravação (`gravacao_ms`, inclui a abertura do microfone),
// além de quantas vezes o modelo tocou. Os três vão no envio.
export async function iniciarTomada({ modeloLigado, microfone, abrir,
                                      iniciarGravacao, modelo = null,
                                      agora = () => Date.now() }) {
  if (!modeloLigado) {
    if (!microfone) microfone = await abrir();
    return { microfone, gravando: iniciarGravacao(microfone), intervalo: null };
  }
  if (!modelo || typeof modelo.fim_em !== "number" || !(modelo.vezes >= 1)) {
    throw new FalhaDoModelo("a frase-modelo ainda não tocou nesta tomada");
  }
  const toque = agora();
  if (!microfone) microfone = await abrir();
  const intervalo = { toque_ms: Math.round(toque - modelo.fim_em),
                      gravacao_ms: Math.round(agora() - modelo.fim_em),
                      vezes: modelo.vezes };
  return { microfone, gravando: iniciarGravacao(microfone), intervalo };
}

// Depois de Parar: com o modelo ligado, o microfone fecha, para o modelo da próxima
// tomada tocar sem captura ativa.
export function encerrarTomada({ modeloLigado, microfone, fechar }) {
  if (!modeloLigado) return microfone;
  fechar(microfone);
  return null;
}

// Nova tomada por sessão. Nas sessões de treino (1 e 2), a família pode gravar de novo
// quando algo atrapalhou. Nas sessões 3 a 6, "Gravar de novo" só funciona depois de uma
// falha técnica que a página viu na tomada: recusa do receptor ou queda do envio.
export const SESSOES_SO_COM_FALHA_TECNICA = [3, 4, 5, 6];
export const FALHAS_QUE_LIBERAM_NOVA_TOMADA = ["recusa_do_servidor", "falha_de_conexao"];

export function podeGravarDeNovo(sessao, falhaTecnica) {
  if (!SESSOES_SO_COM_FALHA_TECNICA.includes(Number(sessao))) return true;
  return FALHAS_QUE_LIBERAM_NOVA_TOMADA.includes(falhaTecnica);
}
