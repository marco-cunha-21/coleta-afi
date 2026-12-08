/**
 * Trava de participante real.
 *
 * `motivosDaTrava` devolve os motivos pelos quais a sessão de um participante real ainda
 * não pode abrir. Lista vazia libera a sessão. Motivos possíveis: texto com o marcador
 * "[A DEFINIR" à vista, pictograma provisório, subconjunto de consistência não declarado,
 * entrada em `coleta.validacao_pendente`, critério técnico de exclusão sem valor, ritmo
 * sem valor e voz-modelo definitiva ausente.
 *
 * Códigos `ENG###` são de bancada e nunca são travados. Qualquer outro código (`P###`) é
 * tratado como participante real.
 *
 * A trava só lê o que o protocolo declara como pendente; os valores são definidos fora
 * daqui. Ela vale para a página. O receptor tem as próprias conferências.
 */

export const MARCADOR_A_DEFINIR = "[A DEFINIR";
export const PICTOGRAMA_PROVISORIO = "🚧";

/**
 * Itens que ainda esperam validação, lidos de `coleta.validacao_pendente` no
 * `protocolo.json`. Cada entrada com texto é um motivo de recusa. A entrada sai do
 * protocolo quando a validação é confirmada.
 */
export const VALIDACAO_PENDENTE = {
  pictogramas: "pictogramas candidatos",
  subconjunto_consistencia: "subconjunto de consistência aprovado pelo pesquisador, à espera da confirmação de uma fonoaudióloga (coleta.subconjunto_consistencia)",
};

export function pendenciasDeValidacao(protocolo) {
  const pendente = ((protocolo && protocolo.coleta) || {}).validacao_pendente;
  if (pendente == null) return [];
  // formato inesperado conta como pendência
  if (typeof pendente !== "object" || Array.isArray(pendente)) return ["(formato ilegível)"];
  return Object.keys(pendente).filter((k) => {
    const v = pendente[k];
    return !(v === null || v === false || (typeof v === "string" && v.trim() === ""));
  });
}

/**
 * Critérios técnicos de exclusão que ainda não têm valor, lidos de
 * `criterios_da_classe_1` no `protocolo.json`. Cada um precisa ser número, ou um grupo de
 * números (início e fim da fala cortada). A duração máxima não exclui a gravação: marca
 * para a escuta. Mesmo assim o limite precisa estar definido.
 */
export const CRITERIOS_DA_CLASSE_1 = {
  saturacao: "saturação",
  fala_cortada: "fala cortada no início ou no fim",
  duracao_maxima_s: "duração máxima",
};

function valorFixado(v) {
  if (typeof v === "number") return Number.isFinite(v);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const folhas = Object.values(v);
    return folhas.length > 0 && folhas.every(valorFixado);
  }
  return false;
}

export function criteriosDaClasse1SemValor(protocolo) {
  const fixados = (protocolo && protocolo.criterios_da_classe_1) || {};
  return Object.keys(CRITERIOS_DA_CLASSE_1).filter((k) => !valorFixado(fixados[k]));
}

/**
 * Ritmo da sessão sem valor: o intervalo mínimo entre uma gravação confirmada e a próxima
 * frase-modelo (`coleta.ritmo`). Precisa ser número não negativo. O intervalo entre Ouvir
 * e Gravar é medido em `captura.js` e não tem valor fixo.
 */
export const RITMO = {
  intervalo_ate_proxima_frase_ms: "intervalo até a próxima frase",
};

export function ritmoSemValorFixado(protocolo) {
  const ritmo = ((protocolo && protocolo.coleta) || {}).ritmo || {};
  return Object.keys(RITMO).filter((k) => {
    const v = ritmo[k];
    return !(typeof v === "number" && Number.isFinite(v) && v >= 0);
  });
}

export function ehEngenharia(pessoa) {
  return /^ENG\d{3}$/.test(String(pessoa || ""));
}

/**
 * @param {object} p
 * @param {string} p.pessoa           pseudônimo do link (`?p=`)
 * @param {string} [p.grupo]          grupo do link (`?g=`), só para o texto do motivo
 * @param {string[]} p.textosVisiveis textos que a família pode ver nesta página
 * @param {object|null} p.protocolo   o `protocolo.json` lido, ou null se não carregou
 * @param {boolean} [p.vozModeloDefinitiva] a página tem a voz-modelo definitiva
 * @returns {string[]} motivos da recusa; vazio quando a sessão pode abrir
 */
export function motivosDaTrava({ pessoa, grupo, textosVisiveis, protocolo,
                                 vozModeloDefinitiva = false }) {
  if (ehEngenharia(pessoa)) return [];
  const motivos = [];
  // Participante real só grava com a voz-modelo definitiva. Sem o argumento, a voz
  // conta como pendente.
  const semVozDefinitiva = () => {
    if (!vozModeloDefinitiva) {
      motivos.push("voz-modelo definitiva pendente (a página só tem a voz sintética "
        + "provisória dos testes de engenharia)");
    }
  };
  if ((textosVisiveis || []).some((t) => String(t || "").includes(MARCADOR_A_DEFINIR))) {
    motivos.push("a página ainda mostra texto marcado \"[A DEFINIR PELAS FONOAUDIÓLOGAS]\" "
      + "(pausa entre blocos e tempo máximo da sessão)");
  }
  if (!protocolo || typeof protocolo !== "object") {
    // sem protocolo não há como conferir, e a sessão não abre
    motivos.push("não consegui ler o protocolo (protocolo.json) para conferir os "
      + "pictogramas e o subconjunto de consistência");
    semVozDefinitiva();
    return motivos;
  }
  const pictogramas = protocolo.pictogramas || {};
  const provisorias = Object.keys(pictogramas).filter((rotulo) =>
    (pictogramas[rotulo] || []).some((s) => String(s).includes(PICTOGRAMA_PROVISORIO)));
  if (provisorias.length) {
    motivos.push(`${provisorias.length} frase(s) ainda com pictograma provisório `
      + `(${PICTOGRAMA_PROVISORIO}), à espera das fonoaudiólogas`);
  }
  const subconjunto = (protocolo.coleta || {}).subconjunto_consistencia;
  if (!Array.isArray(subconjunto) || subconjunto.length === 0) {
    motivos.push("o subconjunto de consistência (coleta.subconjunto_consistencia) não "
      + "está declarado");
  }
  const pendencias = pendenciasDeValidacao(protocolo);
  if (pendencias.length) {
    motivos.push("aguardando validação das fonoaudiólogas: "
      + pendencias.map((k) => VALIDACAO_PENDENTE[k] || k).join(", ")
      + " (coleta.validacao_pendente no config)");
  }
  const semValor = criteriosDaClasse1SemValor(protocolo);
  if (semValor.length) {
    motivos.push("critérios técnicos de exclusão sem valor fixado ("
      + semValor.map((k) => CRITERIOS_DA_CLASSE_1[k]).join(", ")
      + "; audio.criterios_da_classe_1 no config)");
  }
  const ritmoSemValor = ritmoSemValorFixado(protocolo);
  if (ritmoSemValor.length) {
    motivos.push("ritmo da sessão sem valor fixado ("
      + ritmoSemValor.map((k) => RITMO[k]).join(", ")
      + "; coleta.ritmo no config)");
  }
  semVozDefinitiva();
  if (motivos.length && (grupo === "afi" || grupo === "tipico")) {
    motivos.unshift(`sessão de participante real (grupo ${grupo}) recusada`);
  }
  return motivos;
}
