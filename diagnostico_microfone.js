/**
 * Diagnóstico do microfone.
 *
 * `captura.js` pede `echoCancellation`, `noiseSuppression` e `autoGainControl` desligados.
 * Esta tela lê de volta o que o navegador aplicou. O iOS pode não atender ao pedido.
 *
 * Só para códigos de engenharia (`ENG###`). `P###` é recusado antes de o microfone abrir.
 * Nada é gravado nem enviado: a tela lê as configurações da faixa de áudio, mostra e fecha
 * o microfone.
 *
 * Limite: a tela não detecta processamento feito pelo aparelho antes do navegador (no
 * sistema ou no hardware). Para isso é preciso gravar um sinal de nível conhecido e
 * comparar com o nível gravado.
 */
import { FLAGS_DE_CAPTURA } from "./captura.js";
import { ehEngenharia } from "./trava_de_participante.js";

export const BANDEIRAS = ["echoCancellation", "noiseSuppression", "autoGainControl"];

export const NOMES_DAS_BANDEIRAS = {
  echoCancellation: "cancelamento de eco",
  noiseSuppression: "supressão de ruído",
  autoGainControl: "controle automático de ganho",
};

export const RECUSA_PARA_PARTICIPANTE =
  "Esta tela é só para testes de engenharia (código ENG###).";

// Três estados. O iOS costuma omitir essas configurações em getSettings(), e um valor
// ausente fica como "não informado", sem contar como atendido.
export const IGUAL = "igual";
export const DIVERGENTE = "divergente";
export const NAO_INFORMADO = "nao_informado";

export function podeAbrirDiagnostico(pessoa) {
  return ehEngenharia(pessoa);
}

// Só o começo do deviceId, que basta para distinguir aparelhos. O valor muda por origem
// e não identifica pessoa.
export function resumirDeviceId(id) {
  const texto = String(id || "");
  if (!texto) return "(não informado)";
  if (texto === "default") return "default";
  return texto.length <= 8 ? texto : texto.slice(0, 8) + "…";
}

export function compararBandeiras(pedido, aplicado) {
  const lido = aplicado || {};
  return BANDEIRAS.map((chave) => {
    const valor = lido[chave];
    let estado;
    if (typeof valor !== "boolean") estado = NAO_INFORMADO;
    else estado = valor === pedido[chave] ? IGUAL : DIVERGENTE;
    return {
      chave,
      nome: NOMES_DAS_BANDEIRAS[chave],
      pedido: pedido[chave],
      aplicado: typeof valor === "boolean" ? valor : null,
      estado,
    };
  });
}

/**
 * @param {object} p
 * @param {string} p.pessoa        código do link (`?p=`); só `ENG###` passa
 * @param {object} [p.pedido]      o que a página pede (padrão: FLAGS_DE_CAPTURA)
 * @param {object|null} p.aplicado o que `track.getSettings()` devolveu
 * @param {number} [p.taxaDoContexto] `AudioContext.sampleRate`: é a taxa do WAV
 * @param {string} [p.userAgent]
 */
export function montarDiagnostico({ pessoa, pedido = FLAGS_DE_CAPTURA, aplicado,
                                    taxaDoContexto, userAgent }) {
  if (!podeAbrirDiagnostico(pessoa)) throw new Error(RECUSA_PARA_PARTICIPANTE);
  const lido = aplicado || {};
  const bandeiras = compararBandeiras(pedido, lido);
  const divergentes = bandeiras.filter((b) => b.estado === DIVERGENTE);
  const naoInformadas = bandeiras.filter((b) => b.estado === NAO_INFORMADO);
  const avisos = [];
  for (const b of divergentes) {
    avisos.push(`DIVERGE: pedido ${b.nome} = ${b.pedido}, o navegador aplicou ${b.aplicado}`);
  }
  for (const b of naoInformadas) {
    avisos.push(`NÃO INFORMADO: o navegador não disse se aplicou ${b.nome} ` +
      "(ausência não confirma o pedido)");
  }
  if (!aplicado) avisos.unshift("o navegador não tem getSettings(): nada foi lido");
  return {
    pessoa,
    bandeiras,
    divergencias: divergentes.length,
    nao_informadas: naoInformadas.length,
    tudo_confere: divergentes.length === 0 && naoInformadas.length === 0,
    avisos,
    sampleRate: typeof lido.sampleRate === "number" ? lido.sampleRate : null,
    taxa_do_contexto: typeof taxaDoContexto === "number" ? taxaDoContexto : null,
    channelCount: typeof lido.channelCount === "number" ? lido.channelCount : null,
    deviceId: resumirDeviceId(lido.deviceId),
    userAgent: String(userAgent || ""),
  };
}

// Lê a primeira faixa de áudio do fluxo. Sem `getSettings`, devolve null e o diagnóstico
// informa isso.
export function lerAplicado(fluxo) {
  const faixa = fluxo && fluxo.getAudioTracks ? fluxo.getAudioTracks()[0] : null;
  if (!faixa || typeof faixa.getSettings !== "function") return null;
  return faixa.getSettings() || {};
}
