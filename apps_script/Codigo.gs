/**
 * Receptor de gravações em Google Apps Script, numa conta controlada pela
 * pesquisadora responsável.
 *
 * Por que existe: o áudio de fala é dado pessoal sensível por duas vias (saúde e
 * biométrico, LGPD art. 5º II) e o titular é adolescente (art. 14). Enviar o áudio
 * até a máquina de um pesquisador poria o dado num equipamento pessoal, fora de
 * controle institucional.
 *
 * O que este script garante:
 *   · o áudio vai do navegador da família direto para o Drive da conta;
 *   · a família nunca baixa arquivo, e nada é escrito no aparelho dela;
 *   · o arquivo nasce com nome pseudonimizado, nunca com nome de pessoa;
 *   · o nome é determinístico, então reenvio não duplica gravação;
 *   · cada participante tem o seu segredo, revogável sem mexer nos outros;
 *   · sem gravação confirmada no Drive, a resposta não é `confirmado`;
 *   · o código combina com o grupo, a sessão existe no protocolo e o `conjunto`
 *     é o que o protocolo dá a ela; o sidecar leva o sha256 do áudio e as datas
 *     (do recebimento) que a ingestão exige.
 *
 * O que ele não faz:
 *   · não anonimiza: voz é biometria, e pseudonimizar o nome do arquivo não
 *     torna a gravação anônima;
 *   · não decide retenção nem descarte, que cabem à pesquisadora responsável;
 *   · não registra o áudio em log, nem trecho dele;
 *   · não valida o áudio (Fase 1 do pipeline): o Apps Script não tem como. A
 *     validação acontece depois, na importação para o banco.
 *
 * Troca de conta: nada aqui depende de qual conta Google é. Trocar de conta é
 * criar o projeto na conta nova, colar este arquivo e refazer as propriedades.
 *
 * Nenhum id de pasta nem conta mora no código. Tudo entra em Configurações do
 * projeto → Propriedades do script:
 *   · PASTA_RAIZ_ID   = COLE_AQUI_O_ID_DA_PASTA   (só a parte depois de folders/)
 *   · SEGREDO_P001    = (valor do arquivo de segredos; um por participante)
 *   · PASTA_VOZ_MODELO_ID = id da pasta com os doze `<rotulo>.wav` da frase-modelo
 * Depois, rodar `testeDeEngenharia` no editor, antes de qualquer família.
 *
 * Instalação: ver `apps_script/INSTALACAO.md`.
 */

// ── Contrato com a página ────────────────────────────────────────────────
// Estes nomes são lidos pelo teste de contrato a partir deste arquivo e do
// código da página. Mudar um lado sem o outro quebra o teste de propósito.
var CAMPOS_OBRIGATORIOS = [
  'pessoa', 'rotulo', 'sessao', 'repeticao', 'conjunto', 'segredo', 'wav_base64'
];
var CAMPOS_DO_CANAL = ['dispositivo', 'ambiente'];
var PREFIXO_DO_SEGREDO = 'SEGREDO_';
var PROPRIEDADE_DA_PASTA = 'PASTA_RAIZ_ID';
var TAMANHO_MINIMO_BYTES = 1000;
// 20 MB é o mesmo teto do receptor Python. WAV não comprimido é grande por
// escolha; um POST sem limite é porta aberta.
var TAMANHO_MAXIMO_BYTES = 20 * 1024 * 1024;

// Impressão deste código: os 12 primeiros dígitos do sha256 do arquivo sem a
// linha abaixo. O diagnóstico a devolve, e quem instala compara com a do
// repositório para saber se a versão implantada é a testada. O teste do
// repositório a recalcula e falha se o código mudou sem ela.
var VERSAO_DO_RECEPTOR = 'db8078307331';

// O protocolo das sessões, que este receptor confere. É cópia de `config.yaml` →
// `coleta.sessoes` (o Apps Script não lê o config); `tests/test_receptor_apps_script.py`
// confere, valor a valor, que é igual ao que `src/agenda.py` lê, e mudar um lado sem
// o outro quebra o teste. Gravar o `conjunto` como a página manda deixaria um defeito
// da página gravar teste como treino, e o `splits.py` nunca recalcula.
var PROTOCOLO_DAS_SESSOES = {
  1: { conjunto: 'treino', repeticoes: 4 },
  2: { conjunto: 'treino', repeticoes: 4 },
  3: { conjunto: 'consistencia', repeticoes: 12 },
  4: { conjunto: 'consistencia', repeticoes: 12 },
  5: { conjunto: 'teste', repeticoes: 3 },
  6: { conjunto: 'teste', repeticoes: 3 }
};
// Os mesmos de `io_store.GRUPOS_DE_PARTICIPANTE_REAL`. ENG### só com
// `engenharia`; P### só com grupo real.
var GRUPOS_DE_PARTICIPANTE_REAL = ['afi', 'tipico'];
var GRUPO_DE_ENGENHARIA = 'engenharia';

// ── Voz-modelo (decisão do pesquisador de 16/11/2026) ────────────────────
// A frase-modelo é a voz de uma fonoaudióloga da equipe. No GitHub Pages ela
// ficaria pública, ao alcance de quem soubesse o endereço; servida daqui, só sai
// para quem tem um link válido, e o arquivo fica numa pasta do Drive desta conta.
// A página confere cada arquivo contra o sha256 de `voz_modelo/MANIFESTO.json`.
// Os rótulos são cópia de `protocolo.json` → `frases_alvo`; o teste confere.
var PROPRIEDADE_DA_VOZ_MODELO = 'PASTA_VOZ_MODELO_ID';
var ROTULOS_DA_VOZ_MODELO = [
  'deixa_eu_fazer', 'espera_um_pouco', 'estou_com_dor', 'eu_consigo',
  'eu_nao_gosto', 'me_ajuda', 'nao_estou_bem', 'nao_quero', 'posso_ir_junto',
  'preciso_descansar', 'vamos_conversar', 'vem_aqui'
];
// Teto por arquivo: a frase-modelo tem uns 70 kB; 2 MB recusa arquivo trocado
// por engano (uma gravação longa, um vídeo) antes de ele sair da conta.
var TAMANHO_MAXIMO_DA_VOZ_MODELO = 2 * 1024 * 1024;

function _propriedades() {
  return PropertiesService.getScriptProperties();
}

function _propriedade(nome) {
  var v = _propriedades().getProperty(nome);
  if (!v) {
    throw new Error(
      'Propriedade de script "' + nome + '" não está definida. ' +
      'Configurações do projeto → Propriedades do script. ' +
      'Sem ela o receptor não sabe para onde gravar.');
  }
  return v;
}

function _resposta(objeto) {
  return ContentService
    .createTextOutput(JSON.stringify(objeto))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * O código do participante é o único identificador que entra no nome do arquivo.
 * Recusa qualquer coisa que não seja P### ou ENG###: se um nome de pessoa chegar
 * aqui por engano, ele não vira nome de arquivo no Drive.
 */
/**
 * Três dígitos fixos, com zeros à esquerda preservados. Aceitar de um a quatro
 * dígitos faria `P1`, `P01`, `P001` e `P0001` virarem pastas diferentes no Drive
 * para o que a planilha clínica registra como a mesma pessoa.
 *
 * É o mesmo formato que o lado Python exige (`io_store.CODIGO_DE_PARTICIPANTE`):
 * com formatos diferentes nas duas portas de entrada de áudio, um link gerado com
 * `P01` seria recusado pelo servidor e aceito pelo receptor, e a família
 * descobriria isso no meio de uma sessão.
 */
function _validarPseudonimo(pessoa) {
  if (!/^(?:P\d{3}|ENG\d{3})$/.test(String(pessoa))) {
    throw new Error(
      'O identificador do participante precisa estar pseudonimizado. ' +
      'Peça o link novo a quem te enviou.');
  }
}

/**
 * Um segredo por participante. O segredo de ENG001 fica em `SEGREDO_ENG001`.
 *
 * Por que não um segredo só para todos: com segredo único, revogar o link de
 * uma família obriga a trocar o link de todas. Com um por participante, revogar
 * é apagar uma propriedade.
 *
 * Comparação em tempo constante não é garantida aqui: o Apps Script não dá essa
 * garantia. O segredo é longo e aleatório, e é isso que sustenta a proteção, não
 * a forma da comparação.
 */
function _segredoConfere(pessoa, oferecido) {
  var esperado = _propriedades().getProperty(PREFIXO_DO_SEGREDO + String(pessoa));
  if (!esperado) return false;
  var a = String(esperado);
  var b = String(oferecido || '');
  if (a.length !== b.length) return false;
  var diferenca = 0;
  for (var i = 0; i < a.length; i++) {
    diferenca |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  }
  return diferenca === 0;
}

/**
 * O código tem de combinar com o grupo. Sem essa conferência, ENG com grupo `afi`
 * ou P### com grupo `xyz` seriam guardados, e a gravação de bancada entraria no
 * estudo como participante real (ou vice-versa).
 */
function _conferirGrupo(pessoa, grupo) {
  var g = String(grupo || '');
  var ehEngenharia = /^ENG/.test(String(pessoa));
  var ok = ehEngenharia ? g === GRUPO_DE_ENGENHARIA
                        : GRUPOS_DE_PARTICIPANTE_REAL.indexOf(g) >= 0;
  if (!ok) {
    throw new Error(
      'A gravação não foi guardada: o link não traz o grupo certo para este ' +
      'código. Não é nada que a família tenha feito. Avise quem enviou o link.');
  }
}

/**
 * A sessão tem de existir no protocolo, o `conjunto` tem de ser o que o
 * protocolo dá a ela e a repetição tem de caber no número de repetições.
 * A mensagem do conjunto é a do receptor Python
 * (`receptor._conferir_conjunto_com_o_protocolo`).
 */
function _conferirProtocolo(sessao, conjunto, repeticao) {
  var s = Number(sessao);
  var esperado = PROTOCOLO_DAS_SESSOES[s];
  if (!(String(sessao) === String(s) && esperado)) {
    throw new Error(
      'A gravação não foi guardada: a sessão ' + sessao + ' não existe no ' +
      'protocolo. Não é nada que a família tenha feito — a página monta esse ' +
      'campo sozinha. Avise quem enviou o link.');
  }
  if (String(conjunto) !== esperado.conjunto) {
    throw new Error(
      'A sessão ' + s + ' é de ' + esperado.conjunto + ' pelo protocolo, mas o ' +
      'envio chegou marcado como \'' + conjunto + '\'. A gravação NÃO foi salva: ' +
      'gravar com o conjunto errado misturaria treino e teste. Não é nada que a ' +
      'família tenha feito — a página monta esse campo sozinha. Avise quem ' +
      'enviou o link.');
  }
  var r = Number(repeticao);
  if (!(Math.floor(r) === r && r >= 1 && r <= esperado.repeticoes)) {
    throw new Error(
      'A gravação não foi guardada: a repetição ' + repeticao + ' não existe na ' +
      'sessão ' + s + ' (vai de 1 a ' + esperado.repeticoes + '). Não é nada que ' +
      'a família tenha feito. Avise quem enviou o link.');
  }
}

/** sha256 em hexadecimal. `computeDigest` devolve bytes com sinal. */
function _sha256Hex(bytes) {
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  var h = '';
  for (var i = 0; i < d.length; i++) {
    var v = d[i] & 0xFF;
    h += (v < 16 ? '0' : '') + v.toString(16);
  }
  return h;
}

/** O início da sessão: o instante da primeira gravação dela que este receptor guardou. */
function _chaveDoInicio(pessoa, sessao) {
  return 'INICIO_' + String(pessoa) + '_s' + String(sessao);
}

/** Pasta <raiz>/<pessoa>/sessao_<n>, criada sob demanda. */
function _pasta(raizId, pessoa, sessao) {
  var atual = DriveApp.getFolderById(raizId);
  var partes = [String(pessoa), 'sessao_' + String(sessao)];
  for (var i = 0; i < partes.length; i++) {
    var existentes = atual.getFoldersByName(partes[i]);
    atual = existentes.hasNext() ? existentes.next() : atual.createFolder(partes[i]);
  }
  return atual;
}

/**
 * Nome determinístico: é o que impede o reenvio de virar gravação a mais.
 * Sem data de propósito: com data, um reenvio depois da meia-noite criaria
 * arquivo novo e a gravação contaria duas vezes.
 * Tem de ser igual ao `nomeDeterministico` de `pagina_coleta/agenda.js`.
 */
function _nomeBase(pessoa, sessao, rotulo, repeticao) {
  var r = String(repeticao);
  while (r.length < 2) r = '0' + r;
  return [String(pessoa), 's' + String(sessao), String(rotulo), 'r' + r].join('_');
}

/**
 * O canal da sessão: o par (aparelho, cômodo) da primeira gravação da sessão.
 *
 * O canal delimita a sessão. Se o aparelho ou o cômodo declarado mudou dentro da
 * sessão, a sessão acabou.
 * Guardado em propriedade do script, não no Drive: é leitura por gravação, e
 * ler um arquivo do Drive a cada envio custaria segundos.
 */
function _chaveDoCanal(pessoa, sessao) {
  return 'CANAL_' + String(pessoa) + '_s' + String(sessao);
}

function _canalDaGravacao(condicoes) {
  var c = condicoes || {};
  var valores = [];
  for (var i = 0; i < CAMPOS_DO_CANAL.length; i++) {
    var v = c[CAMPOS_DO_CANAL[i]];
    if (!v) return null;            // canal incompleto é desconhecido, não igual
    valores.push(String(v));
  }
  return valores;
}

/**
 * A mensagem é a mesma do receptor Python, palavra por palavra. Ela sobe inteira
 * até a tela da família, e a página reconhece o trecho "canal de gravação mudou"
 * para reabrir as perguntas da sessão. Reescrever aqui criaria duas versões da
 * mesma regra e quebraria a página em silêncio.
 * Travado por `tests/test_receptor_apps_script.py`.
 */
function _mensagemDeCanalMudou(sessao, mudancas) {
  return 'A gravação não foi guardada: o canal de gravação mudou dentro da ' +
    'sessão ' + sessao + ' (' + mudancas.join('; ') + '). Cada sessão precisa ser ' +
    'feita toda no mesmo aparelho e no mesmo cômodo. Volte para como estava no ' +
    'começo da sessão e grave de novo. Se não der, pare por hoje e continue em ' +
    'outro dia.';
}

/**
 * Confere o canal do envio com o da sessão. Devolve o canal a registrar quando
 * a sessão ainda não tem um, e null quando não há nada a registrar. O registro
 * fica para depois de o `.wav` existir (`_registrarCanal`): um canal guardado por
 * um envio que caiu antes do arquivo deixaria a sessão com canal e sem gravação,
 * e a agenda, que só repõe o canal de sessão com gravação recebida, reabriria as
 * perguntas vazias, recusando cada resposta escrita de outro jeito.
 */
function _conferirCanal(pessoa, sessao, condicoes) {
  var agora = _canalDaGravacao(condicoes);
  if (agora === null) return null;               // sem condições: nada a comparar
  var chave = _chaveDoCanal(pessoa, sessao);
  var guardado = _propriedades().getProperty(chave);
  if (!guardado) return agora;
  var antes = JSON.parse(guardado);
  var mudancas = [];
  var rotulos = { dispositivo: 'aparelho', ambiente: 'cômodo' };
  for (var i = 0; i < CAMPOS_DO_CANAL.length; i++) {
    if (antes[i] !== agora[i]) {
      mudancas.push(rotulos[CAMPOS_DO_CANAL[i]] + ': “' + antes[i] + '” → “' + agora[i] + '”');
    }
  }
  if (mudancas.length) {
    throw new Error(_mensagemDeCanalMudou(sessao, mudancas));
  }
  return null;
}

// Chamado sob a mesma trava da conferência, logo depois de o `.wav` da posição
// existir no Drive e antes do sidecar, tanto no envio normal quanto no reenvio
// do mesmo áudio para um `.wav` que já existe. Assim uma execução que cai depois
// do `.wav` deixa a sessão com o canal registrado (a conferência seguinte recusa
// outro canal, e a agenda repõe as respostas na reabertura), e o sidecar que
// faltar é refeito pelo reenvio do mesmo áudio. Sobra uma janela entre a
// criação do `.wav` e esta chamada: uma queda ali deixa a sessão com gravação e
// sem canal, e o canal que vale nesse caso não está definido aqui. Se, antes do
// reenvio, outra posição da mesma sessão chega com outro canal, ela é aceita e
// registra o canal dela; o reenvio da primeira passa a ser recusado por canal, e
// o `.wav` da primeira fica sem sidecar, o que a ingestão recusa.
function _registrarCanal(pessoa, sessao, canal) {
  if (canal) _propriedades().setProperty(_chaveDoCanal(pessoa, sessao), JSON.stringify(canal));
}

/**
 * Ficha do ambiente da sessão (ruído de fundo, configurações do microfone,
 * classe da entrada de áudio), como a página a monta em `captura.js`,
 * `montarFichaDoAmbiente`. Aqui só se copiam os campos conhecidos, com o tipo
 * esperado; o resto é descartado. Assim um campo a mais vindo de outra versão da
 * página, como o rótulo bruto do dispositivo (que pode ter o nome do dono), não
 * chega ao sidecar. Ausente continua ausente (null). Nunca recusa o envio: a
 * ficha é descrição, não condição para guardar a gravação.
 */
var CAMPOS_NUMERICOS_DO_AMBIENTE = ['silencio_ms', 'silencio_medido_ms', 'ruido_rms_dbfs',
  'ruido_pico_dbfs', 'limiar_de_ruido_dbfs', 'taxa_do_contexto'];
var CAMPOS_LOGICOS_DO_AMBIENTE = ['sinal_nulo', 'ruido_acima_do_limiar'];
var CONFIGURACOES_BOOLEANAS_DO_MICROFONE = ['echoCancellation', 'noiseSuppression',
  'autoGainControl'];
var CONFIGURACOES_NUMERICAS_DO_MICROFONE = ['sampleRate', 'channelCount', 'sampleSize',
  'latency'];
var CLASSES_DA_ENTRADA = ['bluetooth', 'nao_bluetooth', 'rotulo_indisponivel'];
var AVISOS_DO_AMBIENTE = ['ruido_alto', 'entrada_bluetooth'];

// A falha da medida do ambiente chega como texto do navegador (a mensagem do
// erro), que pode trazer rótulo de dispositivo ou caminho. Só a classe vai ao
// sidecar: nome do erro padrão da captura de áudio ou trecho típico da mensagem
// dos navegadores. A primeira classe que casa vence. A mesma tabela está em
// `src/receptor.py` (`CLASSES_DA_FALHA`); o teste confere as duas.
var CLASSES_DA_FALHA = [
  ['permissao_negada',
   'NotAllowedError|PermissionDenied|permission denied|permission dismissed' +
   '|not allowed|denied'],
  ['microfone_nao_encontrado',
   'NotFoundError|DevicesNotFound|not found|can ?not be found'],
  ['microfone_ocupado_ou_ilegivel',
   'NotReadableError|TrackStartError|could not start|in use|failed to allocate'],
  ['restricao_nao_atendida', 'OverconstrainedError|constraint'],
  ['contexto_inseguro', 'SecurityError|secure context|insecure'],
  ['interrompida', 'AbortError|aborted'],
  ['sem_suporte', 'NotSupportedError|not supported|getUserMedia|mediaDevices']
];
var FALHA_DE_OUTRA_CLASSE = 'outra';

function _classeDaFalha(falha) {
  if (falha === undefined || falha === null) return null;
  if (typeof falha !== 'string') return FALHA_DE_OUTRA_CLASSE;
  for (var i = 0; i < CLASSES_DA_FALHA.length; i++) {
    if (new RegExp(CLASSES_DA_FALHA[i][1], 'i').test(falha)) return CLASSES_DA_FALHA[i][0];
  }
  return FALHA_DE_OUTRA_CLASSE;
}

function _numeroOuNulo(v) {
  return (typeof v === 'number' && isFinite(v)) ? v : null;
}

function _logicoOuNulo(v) {
  return typeof v === 'boolean' ? v : null;
}

// Medidas numéricas da tomada que a página envia. Os mesmos nomes e o mesmo
// filtro de `MEDIDAS_NUMERICAS_DA_PAGINA` e `medidas_da_pagina` em
// src/receptor.py: só número finito é guardado; ausente fica null; presente com
// tipo errado também fica null, e o nome vai para `medidas_descartadas`, para
// que o descarte não seja silencioso nem copie texto livre para o sidecar.
var MEDIDAS_NUMERICAS_DA_PAGINA = [
  'pre_rolagem_ms', 'pre_rolagem_medida_ms',
  // dois toques (08/10/2026): intervalo do fim do modelo ao toque em Gravar,
  // intervalo até a gravação começar, e quantas vezes o modelo tocou
  'intervalo_modelo_gravar_ms', 'intervalo_modelo_gravacao_ms',
  'modelo_tocado_vezes',
  // folga automática da página de um toque só (até 07/10/2026): aceita de
  // página antiga, não enviada pela atual
  'folga_apos_modelo_ms', 'folga_apos_modelo_medida_ms',
  'cauda_ms', 'cauda_medida_ms',
  'saturacao_pico', 'saturacao_fracao_no_teto'
];

function _medidasDaPagina(envio) {
  var saida = {}, descartadas = [];
  for (var i = 0; i < MEDIDAS_NUMERICAS_DA_PAGINA.length; i++) {
    var campo = MEDIDAS_NUMERICAS_DA_PAGINA[i];
    var bruto = envio[campo];
    saida[campo] = _numeroOuNulo(bruto);
    if (bruto !== undefined && bruto !== null && saida[campo] === null) {
      descartadas.push(campo);
    }
  }
  return { valores: saida, descartadas: descartadas };
}

// Contagem e motivos das regravações, como vão no sidecar. Ausente continua
// ausente (página antiga): não vira 1 nem lista vazia.
function _tentativasDoEnvio(envio) {
  return (envio.tentativas === undefined || envio.tentativas === null)
    ? null : Number(envio.tentativas);
}

// Motivo técnico de cada regravação: a mesma lista fechada de
// `MOTIVOS_DE_REGRAVACAO` em src/receptor.py. Código fora dela vira
// `MOTIVO_FORA_DA_LISTA`: a regravação continua contada, e o texto que uma
// página de outra versão ou alterada mandar no lugar do código não é copiado
// para o sidecar nem para o registro da tomada não guardada. O receptor Python
// recusa o marcador como recusa qualquer código desconhecido.
var MOTIVOS_DE_REGRAVACAO = [
  'recusa_do_servidor', 'falha_de_conexao', 'sem_motivo_tecnico_registrado'
];
var MOTIVO_FORA_DA_LISTA = 'codigo_desconhecido';

function _motivosDoEnvio(envio) {
  if (!Array.isArray(envio.motivos_das_regravacoes)) return null;
  return envio.motivos_das_regravacoes.map(function (m) {
    return (typeof m === 'string' && MOTIVOS_DE_REGRAVACAO.indexOf(m) >= 0)
      ? m : MOTIVO_FORA_DA_LISTA;
  });
}

function _ambienteDaSessao(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  var saida = {};
  var i;
  for (i = 0; i < CAMPOS_NUMERICOS_DO_AMBIENTE.length; i++) {
    saida[CAMPOS_NUMERICOS_DO_AMBIENTE[i]] = _numeroOuNulo(a[CAMPOS_NUMERICOS_DO_AMBIENTE[i]]);
  }
  for (i = 0; i < CAMPOS_LOGICOS_DO_AMBIENTE.length; i++) {
    saida[CAMPOS_LOGICOS_DO_AMBIENTE[i]] = _logicoOuNulo(a[CAMPOS_LOGICOS_DO_AMBIENTE[i]]);
  }
  var lido = (a.configuracoes_do_microfone && typeof a.configuracoes_do_microfone === 'object')
    ? a.configuracoes_do_microfone : {};
  var config = {};
  for (i = 0; i < CONFIGURACOES_BOOLEANAS_DO_MICROFONE.length; i++) {
    config[CONFIGURACOES_BOOLEANAS_DO_MICROFONE[i]] =
      _logicoOuNulo(lido[CONFIGURACOES_BOOLEANAS_DO_MICROFONE[i]]);
  }
  for (i = 0; i < CONFIGURACOES_NUMERICAS_DO_MICROFONE.length; i++) {
    config[CONFIGURACOES_NUMERICAS_DO_MICROFONE[i]] =
      _numeroOuNulo(lido[CONFIGURACOES_NUMERICAS_DO_MICROFONE[i]]);
  }
  saida.configuracoes_do_microfone = config;
  // classe fora da lista vira "desconhecida": texto livre nunca é copiado
  saida.entrada_de_audio = CLASSES_DA_ENTRADA.indexOf(a.entrada_de_audio) >= 0
    ? a.entrada_de_audio : 'desconhecida';
  saida.avisos = Array.isArray(a.avisos)
    ? a.avisos.filter(function (c) { return AVISOS_DO_AMBIENTE.indexOf(c) >= 0; }) : [];
  // o motivo da falha sai como classe de lista fechada, nunca como o texto
  saida.falha = _classeDaFalha(a.falha);
  return saida;
}

function doPost(e) {
  var trava = null;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return _resposta({ confirmado: false, erro: 'Envio vazio. Grave de novo.' });
    }
    var envio = JSON.parse(e.postData.contents);

    for (var i = 0; i < CAMPOS_OBRIGATORIOS.length; i++) {
      var c = CAMPOS_OBRIGATORIOS[i];
      if (envio[c] === undefined || envio[c] === null || envio[c] === '') {
        return _resposta({
          confirmado: false,
          erro: 'O envio não trouxe: ' + c + '. A página monta esses campos ' +
                'sozinha — se algum faltou, é defeito dela, não da família.'
        });
      }
    }

    _validarPseudonimo(envio.pessoa);

    // o segredo é conferido depois do pseudônimo, para que um código malformado
    // não vire consulta a propriedade, e antes de qualquer escrita.
    if (!_segredoConfere(envio.pessoa, envio.segredo)) {
      return _resposta({
        confirmado: false,
        erro: 'Link inválido. Peça o link novo a quem te enviou.'
      });
    }

    // grupo × código e sessão × conjunto × repetição, antes de qualquer escrita
    _conferirGrupo(envio.pessoa, envio.grupo);
    _conferirProtocolo(envio.sessao, envio.conjunto, envio.repeticao);

    var bytes = Utilities.base64Decode(envio.wav_base64);
    if (bytes.length < TAMANHO_MINIMO_BYTES) {
      return _resposta({ confirmado: false, erro: 'A gravação chegou vazia. Grave de novo.' });
    }
    if (bytes.length > TAMANHO_MAXIMO_BYTES) {
      return _resposta({
        confirmado: false,
        erro: 'A gravação ficou grande demais e não foi guardada. Isso normalmente ' +
              'significa gravação muito longa. Grave de novo, mais curta.'
      });
    }

    // Sem trava, dois envios simultâneos da mesma família poderiam os dois ver
    // "canal ainda não registrado" e gravar canais diferentes como o primeiro.
    trava = LockService.getScriptLock();
    if (!trava.tryLock(20000)) {
      return _resposta({
        confirmado: false,
        erro: 'O sistema está ocupado. Espere alguns segundos e grave de novo.'
      });
    }

    var canalNovo = _conferirCanal(envio.pessoa, envio.sessao, envio.condicoes);

    var pasta = _pasta(_propriedade(PROPRIEDADE_DA_PASTA), envio.pessoa, envio.sessao);
    var base = _nomeBase(envio.pessoa, envio.sessao, envio.rotulo, envio.repeticao);
    var nome = base + '.wav';

    // Reenvio não duplica: se o nome já existe, a posição já tem gravação.
    // Não sobrescreve: o original é imutável. Responde confirmado, porque a
    // posição está guardada e a página avança só com a confirmação; sem ela, a
    // página pediria o reenvio da mesma posição indefinidamente.
    // O sha256 separa os dois casos. Mesmo áudio: reenvio depois de a resposta
    // se perder na rede. Áudio diferente: outra tomada para a mesma posição, que
    // NÃO é guardada; a resposta diz isso, com o motivo, em vez de parecer um
    // envio aceito.
    var existentes = pasta.getFilesByName(nome);
    if (existentes.hasNext()) {
      var jaEstava = existentes.next();
      var mesmoAudio = _sha256Hex(jaEstava.getBlob().getBytes()) === _sha256Hex(bytes);
      var resposta = {
        confirmado: true, id: jaEstava.getId(), nome: nome, ja_existia: true,
        mesmo_audio: mesmoAudio, audio_novo_guardado: false
      };
      // Mesmo áudio sem sidecar: a execução anterior caiu entre a criação do
      // `.wav` e a do sidecar. Sem ele a ingestão recusa a gravação, e a página,
      // que recebe a confirmação, apaga o contador da posição; a gravação e a
      // contagem sumiriam juntas. O sidecar é refeito com este envio, que é o
      // mesmo áudio, e com a data de criação do `.wav`, que é a do recebimento.
      // Se a sessão ainda não tem canal (o envio que criou o arquivo caiu antes
      // de registrá-lo), o reenvio do mesmo áudio o registra, antes de refazer
      // o sidecar: uma nova queda no sidecar deixa então a sessão com o canal
      // registrado, como no envio normal. Um áudio diferente foi descartado: o
      // canal digitado com ele não descreve a gravação guardada e não é
      // registrado.
      if (mesmoAudio) _registrarCanal(envio.pessoa, envio.sessao, canalNovo);
      if (mesmoAudio && !pasta.getFilesByName(base + '.json').hasNext()) {
        _criarSidecar(pasta, base, envio, bytes, jaEstava.getDateCreated().toISOString(), true);
        resposta.sidecar_refeito = true;
      }
      if (!mesmoAudio) {
        resposta.aviso = 'Esta posição já tinha uma gravação guardada, com áudio ' +
          'diferente deste. O áudio novo NÃO foi guardado; continua valendo a ' +
          'gravação anterior. Não é nada que a família tenha feito: avise quem ' +
          'enviou o link.';
        // a regravação e o motivo dela não se perdem com o áudio descartado
        resposta.registro_da_tomada_nao_guardada = _registrarTomadaNaoGuardada(
          pasta, base, envio, bytes, new Date().toISOString());
      }
      return _resposta(resposta);
    }

    var arquivo = pasta.createFile(Utilities.newBlob(bytes, 'audio/wav', nome));
    _registrarCanal(envio.pessoa, envio.sessao, canalNovo);

    _criarSidecar(pasta, base, envio, bytes, new Date().toISOString(), false);

    // só agora é `confirmado`: o arquivo existe no Drive e tem id.
    return _resposta({
      confirmado: true, id: arquivo.getId(), nome: nome, ja_existia: false,
      audio_novo_guardado: true
    });
  } catch (erro) {
    return _resposta({ confirmado: false, erro: String((erro && erro.message) || erro) });
  } finally {
    if (trava) { try { trava.releaseLock(); } catch (_) { /* nada a fazer */ } }
  }
}

// Grava o sidecar da gravação `base`. `recebidoEm` é o recebimento do `.wav`:
// agora, no envio normal; a data de criação do `.wav`, quando o sidecar é
// refeito num reenvio.
function _criarSidecar(pasta, base, envio, bytes, recebidoEm, refeito) {
  // As datas que a ingestão exige. São do recebimento, não da gravação no
  // aparelho: um envio preso na fila chega depois. O início da sessão é o
  // recebimento da primeira gravação dela guardada aqui.
  var chaveDoInicio = _chaveDoInicio(envio.pessoa, envio.sessao);
  var inicio = _propriedades().getProperty(chaveDoInicio);
  if (!inicio) {
    inicio = recebidoEm;
    _propriedades().setProperty(chaveDoInicio, inicio);
  }

  var medidas = _medidasDaPagina(envio);
  // sidecar com as condições; o áudio nunca entra no log nem no JSON de saída
  var sidecar = {
    pessoa: envio.pessoa,
    rotulo: envio.rotulo,
    sessao: envio.sessao,
    repeticao: envio.repeticao,
    conjunto: envio.conjunto,
    grupo: String(envio.grupo),
    condicoes: envio.condicoes || null,
    // Quantas tomadas até esta. Ausente não vira 1: ausente quer dizer
    // "página antiga, não se sabe", e isso é diferente de "não regravou".
    tentativas: _tentativasDoEnvio(envio),
    // O motivo técnico de cada regravação: um código por regravação, os mesmos
    // de `MOTIVOS_DE_REGRAVACAO` em src/receptor.py. Ausente continua ausente
    // (página antiga). Código fora da lista vira marcador (`_motivosDoEnvio`);
    // a conferência de tamanho é do receptor Python.
    motivos_das_regravacoes: _motivosDoEnvio(envio),
    // Pré-rolagem, intervalos dos dois toques (ou a folga da página antiga),
    // cauda depois de Parar e saturação: nominais e medidas, filtradas por
    // tipo (`_medidasDaPagina`).
    // Ausente continua ausente (chave desligada, tomada sem modelo ou página
    // antiga).
    pre_rolagem_ms: medidas.valores.pre_rolagem_ms,
    pre_rolagem_medida_ms: medidas.valores.pre_rolagem_medida_ms,
    intervalo_modelo_gravar_ms: medidas.valores.intervalo_modelo_gravar_ms,
    intervalo_modelo_gravacao_ms: medidas.valores.intervalo_modelo_gravacao_ms,
    modelo_tocado_vezes: medidas.valores.modelo_tocado_vezes,
    folga_apos_modelo_ms: medidas.valores.folga_apos_modelo_ms,
    folga_apos_modelo_medida_ms: medidas.valores.folga_apos_modelo_medida_ms,
    cauda_ms: medidas.valores.cauda_ms,
    cauda_medida_ms: medidas.valores.cauda_medida_ms,
    saturacao_pico: medidas.valores.saturacao_pico,
    saturacao_fracao_no_teto: medidas.valores.saturacao_fracao_no_teto,
    medidas_descartadas: medidas.descartadas,
    // ficha do ambiente da sessão, só com os campos conhecidos
    ambiente_da_sessao: _ambienteDaSessao(envio.ambiente_da_sessao),
    recebido_em: recebidoEm,
    // os nomes que `io_store` e `scripts/ingerir_do_drive.py` leem
    gravado_em: recebidoEm,
    sessao_inicio: inicio,
    datas_sao_do_recebimento: true,
    sha256_audio: _sha256Hex(bytes),
    bytes: bytes.length
  };
  // Sidecar refeito num reenvio do mesmo áudio: as condições e a contagem são
  // as deste envio, não as da execução que caiu.
  if (refeito) sidecar.sidecar_refeito_no_reenvio = true;
  pasta.createFile(Utilities.newBlob(
    JSON.stringify(sidecar, null, 1), 'application/json', base + '.json'));
}

// Uma tomada diferente chegou para uma posição que já tem gravação, e o áudio
// dela não é guardado. O que a página mandou sobre a regravação (quantas
// tomadas e o motivo técnico de cada uma) só existe neste envio: a página apaga
// o contador da posição quando recebe a confirmação. Por isso fica um registro
// ao lado da gravação guardada, sem áudio e sem as condições em texto livre.
// O original continua imutável. Um arquivo por tomada não guardada; o reenvio
// da mesma tomada (mesmo sha256) não cria registro novo. O nome não termina em
// `.wav` nem é o sidecar `<base>.json`, então a retomada (`doGet`) e a ingestão
// do Drive não o confundem com gravação.
function _registrarTomadaNaoGuardada(pasta, base, envio, bytes, agora) {
  var sha = _sha256Hex(bytes);
  var k = 1;
  while (true) {
    var nome = base + '.tomada_nao_guardada_' + k + '.json';
    var achados = pasta.getFilesByName(nome);
    if (!achados.hasNext()) break;
    var lido = null;
    try { lido = JSON.parse(achados.next().getBlob().getDataAsString()); } catch (_) { lido = null; }
    if (lido && lido.sha256_audio === sha) return nome;
    k++;
  }
  var registro = {
    pessoa: envio.pessoa,
    rotulo: envio.rotulo,
    sessao: envio.sessao,
    repeticao: envio.repeticao,
    conjunto: envio.conjunto,
    grupo: String(envio.grupo),
    audio_guardado: false,
    motivo_de_nao_guardar: 'posicao_ja_tinha_gravacao_com_audio_diferente',
    tentativas: _tentativasDoEnvio(envio),
    motivos_das_regravacoes: _motivosDoEnvio(envio),
    recebido_em: agora,
    sha256_audio: sha,
    bytes: bytes.length
  };
  pasta.createFile(Utilities.newBlob(
    JSON.stringify(registro, null, 1), 'application/json', nome));
  return nome;
}

/**
 * Retomada: o que já chegou daquele participante.
 *
 * Nunca devolve id de pasta, nome de pasta, caminho no Drive, o segredo, nem o
 * segredo de ninguém. A página só precisa saber quais posições já existem para
 * saber onde continuar.
 *
 * Sem parâmetros, devolve só o diagnóstico de instalação, que também não revela
 * segredo nem pasta.
 */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (!p.pessoa && !p.segredo) {
      var pasta = _diagnosticoDaPasta();
      var voz = _diagnosticoDaVozModelo();
      return _resposta({
        receptor: 'projeto-afi',
        versao: VERSAO_DO_RECEPTOR,
        pasta_configurada: pasta.configurada,
        pasta_acessivel: pasta.acessivel,
        aviso: pasta.aviso,
        participantes_configurados: _contarSegredos(),
        voz_modelo_arquivos: voz.arquivos,
        voz_modelo_aviso: voz.aviso
      });
    }
    _validarPseudonimo(p.pessoa);
    if (!_segredoConfere(p.pessoa, p.segredo)) {
      return _resposta({ erro: 'Link inválido. Peça o link novo a quem te enviou.' });
    }
    if (p.voz_modelo) {
      return _resposta({ pessoa: String(p.pessoa), voz_modelo: _vozModelo() });
    }
    return _resposta({ pessoa: String(p.pessoa), recebidas: _recebidas(p.pessoa),
                       canais: _canais(p.pessoa) });
  } catch (erro) {
    return _resposta({ erro: String((erro && erro.message) || erro) });
  }
}

/**
 * A pasta existe e esta conta a alcança?
 *
 * Não basta a propriedade existir: um id colado errado (o endereço inteiro, um
 * pedaço dele, a pasta de outra conta) passaria na conferência da instalação e
 * só apareceria no primeiro envio de uma família.
 *
 * Não devolve o id nem o nome da pasta: o diagnóstico é público, qualquer um
 * com a URL o lê.
 * "Acessível" quer dizer que esta conta abre a pasta. Não diz quem mais tem
 * acesso a ela: isso é o compartilhamento do Drive, que o script não confere.
 */
function _diagnosticoDaPasta() {
  var id = _propriedades().getProperty(PROPRIEDADE_DA_PASTA);
  if (!id) {
    return { configurada: false, acessivel: false,
      aviso: 'Falta a propriedade PASTA_RAIZ_ID. Sem ela o receptor não sabe ' +
             'para onde gravar.' };
  }
  if (/[\/:?]/.test(id)) {
    return { configurada: true, acessivel: false,
      aviso: 'O valor de PASTA_RAIZ_ID parece um endereço inteiro. Cole só a ' +
             'sequência que vem depois de folders/, sem barras.' };
  }
  try {
    DriveApp.getFolderById(id).getName();
    return { configurada: true, acessivel: true, aviso: null };
  } catch (erro) {
    return { configurada: true, acessivel: false,
      aviso: 'A pasta de PASTA_RAIZ_ID não foi encontrada por esta conta. Confira ' +
             'o id e se a conta em que o script está é a dona da pasta.' };
  }
}

/**
 * Os doze arquivos da frase-modelo, em base64, com o sha256 de cada um.
 *
 * Só chega aqui quem passou pela conferência do segredo. Falta de arquivo, nome
 * repetido ou arquivo grande demais lança erro com a frase que falta: a página
 * nunca grava sem o modelo tocar, e um modelo trocado em silêncio mudaria o
 * estímulo de uma família sem ninguém saber.
 */
function _vozModelo() {
  var pasta = DriveApp.getFolderById(_propriedade(PROPRIEDADE_DA_VOZ_MODELO));
  var saida = {};
  for (var i = 0; i < ROTULOS_DA_VOZ_MODELO.length; i++) {
    var rotulo = ROTULOS_DA_VOZ_MODELO[i];
    var achados = pasta.getFilesByName(rotulo + '.wav');
    if (!achados.hasNext()) {
      throw new Error('A frase de exemplo "' + rotulo + '" não está no receptor. ' +
                      'Avise quem te enviou o link.');
    }
    var arquivo = achados.next();
    if (achados.hasNext()) {
      throw new Error('Há dois arquivos da frase de exemplo "' + rotulo + '" no ' +
                      'receptor. Avise quem te enviou o link.');
    }
    var bytes = arquivo.getBlob().getBytes();
    if (bytes.length > TAMANHO_MAXIMO_DA_VOZ_MODELO) {
      throw new Error('O arquivo da frase de exemplo "' + rotulo + '" é grande ' +
                      'demais para ser a frase-modelo. Avise quem te enviou o link.');
    }
    saida[rotulo] = { wav_base64: Utilities.base64Encode(bytes),
                      sha256: _sha256Hex(bytes) };
  }
  return saida;
}

/**
 * Quantas das doze frases-modelo a conta encontra, sem revelar id nem nome de
 * pasta (o diagnóstico é público). `null` quando a propriedade falta.
 */
function _diagnosticoDaVozModelo() {
  var id = _propriedades().getProperty(PROPRIEDADE_DA_VOZ_MODELO);
  if (!id) {
    return { arquivos: null,
      aviso: 'Falta a propriedade PASTA_VOZ_MODELO_ID. Sem ela a página não ' +
             'consegue tocar a frase de exemplo.' };
  }
  try {
    var pasta = DriveApp.getFolderById(id);
    var n = 0;
    for (var i = 0; i < ROTULOS_DA_VOZ_MODELO.length; i++) {
      if (pasta.getFilesByName(ROTULOS_DA_VOZ_MODELO[i] + '.wav').hasNext()) n++;
    }
    return { arquivos: n, aviso: n === ROTULOS_DA_VOZ_MODELO.length ? null :
      'Faltam frases-modelo na pasta de PASTA_VOZ_MODELO_ID: ' + n + ' de ' +
      ROTULOS_DA_VOZ_MODELO.length + '.' };
  } catch (erro) {
    return { arquivos: null,
      aviso: 'A pasta de PASTA_VOZ_MODELO_ID não foi encontrada por esta conta.' };
  }
}

/** Conta quantos participantes têm segredo, sem revelar nenhum. */
function _contarSegredos() {
  var chaves = _propriedades().getKeys();
  var n = 0;
  for (var i = 0; i < chaves.length; i++) {
    if (chaves[i].indexOf(PREFIXO_DO_SEGREDO) === 0) n++;
  }
  return n;
}

/**
 * As posições já recebidas, lidas dos nomes dos arquivos, e a data de cada uma.
 *
 * A regra de uma sessão por dia precisa saber quando as gravações anteriores
 * foram feitas. O servidor Python sabe, porque lê o sidecar; sem a data aqui, a
 * regra não existiria no caminho do Apps Script, e não existiria em silêncio,
 * porque a página não teria como saber que lhe falta o dado. A separação por dias
 * é o motivo de existirem seis sessões: é ela que impede o sistema de aprender
 * "a voz daquele dia".
 *
 * `getDateCreated()` é a data do arquivo no Drive, não a da gravação. Elas
 * diferem quando o envio fica preso na fila e sobe depois, inclusive no dia
 * seguinte. A data é do recebimento, e quem aplicar a política precisa saber
 * disso para não recusar uma sessão legítima por causa de um envio atrasado.
 */
function _recebidas(pessoa) {
  var raiz = DriveApp.getFolderById(_propriedade(PROPRIEDADE_DA_PASTA));
  var daPessoa = raiz.getFoldersByName(String(pessoa));
  if (!daPessoa.hasNext()) return [];
  var pastaPessoa = daPessoa.next();
  var saida = [];
  var sessoes = pastaPessoa.getFolders();
  while (sessoes.hasNext()) {
    var arquivos = sessoes.next().getFiles();
    while (arquivos.hasNext()) {
      var arquivo = arquivos.next();
      var nome = arquivo.getName();
      if (!/\.wav$/.test(nome)) continue;
      // <pessoa>_s<sessao>_<rotulo>_r<NN>.wav
      var m = /^(.+?)_s(\d+)_(.+)_r(\d+)\.wav$/.exec(nome);
      if (!m) continue;
      saida.push({
        sessao: Number(m[2]),
        rotulo: m[3],
        repeticao: Number(m[4]),
        // ISO 8601 em UTC, para não depender do fuso da conta Google.
        recebida_em: arquivo.getDateCreated().toISOString(),
      });
    }
  }
  return saida;
}

/**
 * O canal de cada sessão já começada.
 *
 * A página calcula a agenda sozinha e, ao reabrir no meio de uma sessão,
 * preenche as respostas do canal para a família só conferir (se ela digitasse
 * diferente, o envio seguinte seria recusado por "canal de gravação mudou").
 * Vem das propriedades `CANAL_<pessoa>_s<N>` que o `doPost` já grava.
 *
 * Só aparelho e cômodo (os campos do canal, `CAMPOS_DO_CANAL`). Nunca "algo
 * diferente hoje", que pode conter dado de saúde, e nunca a posição do celular,
 * que este receptor não guarda: a família a preenche de novo.
 */
function _canais(pessoa) {
  var prefixo = 'CANAL_' + String(pessoa) + '_s';
  var chaves = _propriedades().getKeys();
  var saida = {};
  for (var i = 0; i < chaves.length; i++) {
    if (chaves[i].indexOf(prefixo) !== 0) continue;
    var sessao = chaves[i].slice(prefixo.length);
    if (!/^\d+$/.test(sessao)) continue;
    try {
      var valores = JSON.parse(_propriedades().getProperty(chaves[i]));
      saida[sessao] = { dispositivo: String(valores[0]), ambiente: String(valores[1]) };
    } catch (_) { /* canal ilegível: a família responde de novo */ }
  }
  return saida;
}

/**
 * Revoga o link de uma família. Roda no editor do Apps Script, à mão.
 * Não apaga gravação nenhuma: só impede envios novos daquele link.
 */
function revogarParticipante(pessoa) {
  _propriedades().deleteProperty(PREFIXO_DO_SEGREDO + String(pessoa));
  return 'Segredo de ' + pessoa + ' removido. O link antigo deixa de funcionar.';
}

/**
 * Teste de instalação, com uma gravação de engenharia.
 *
 * Roda no editor (escolher `testeDeEngenharia` e clicar em Executar), antes de
 * qualquer família. O resultado aparece no Registro de execução.
 *
 * O que ele faz, e só isso:
 *   · confere a pasta (o mesmo diagnóstico do endereço /exec);
 *   · cria um segredo temporário para o código ENG900;
 *   · manda pelo mesmo doPost da família meio segundo de um tom SINTÉTICO
 *     (nenhuma voz, nenhum dado de pessoa);
 *   · manda de novo, e confere que o reenvio não criou segunda gravação;
 *   · pede a retomada (doGet) e confere que a gravação aparece;
 *   · apaga o segredo temporário, aconteça o que acontecer (sem canal declarado,
 *     o teste não cria a regra de canal de ENG900).
 *
 * O que ele não testa: a página no celular, o endereço /exec publicado
 * ("Qualquer pessoa"), a rede, as cotas, nem quem mais tem acesso à pasta.
 * Deixa no Drive a pasta ENG900 com dois arquivos, de propósito: é a prova
 * visível de que a gravação chegou. Pode ser apagada depois.
 * Se ENG900 já tiver segredo, o teste para sem tocar em nada.
 */
var PESSOA_DO_TESTE = 'ENG900';

function testeDeEngenharia() {
  var mensagem = _testeDeEngenharia();
  Logger.log(mensagem);
  return mensagem;
}

function _testeDeEngenharia() {
  var chave = PREFIXO_DO_SEGREDO + PESSOA_DO_TESTE;
  if (_propriedades().getProperty(chave)) {
    return 'FALHOU: já existe ' + chave + ' nas propriedades do script. O teste ' +
      'não mexe nele. Apague essa propriedade (se foi de um teste antigo) e rode de novo.';
  }
  var pasta = _diagnosticoDaPasta();
  if (!pasta.acessivel) return 'FALHOU: ' + pasta.aviso;

  var segredo = Utilities.getUuid() + Utilities.getUuid();
  _propriedades().setProperty(chave, segredo);
  try {
    var corpo = JSON.stringify({
      // a sessão 1 é de treino pelo protocolo, e ENG só entra como engenharia
      pessoa: PESSOA_DO_TESTE, grupo: GRUPO_DE_ENGENHARIA, rotulo: 'teste_de_instalacao',
      sessao: 1, repeticao: 1, conjunto: 'treino', segredo: segredo,
      tentativas: 1, wav_base64: Utilities.base64Encode(_wavSintetico())
    });
    var r1 = JSON.parse(doPost({ postData: { contents: corpo } }).getContent());
    if (!r1.confirmado) return 'FALHOU no envio: ' + r1.erro;
    var r2 = JSON.parse(doPost({ postData: { contents: corpo } }).getContent());
    if (!r2.confirmado || !r2.ja_existia || r2.id !== r1.id) {
      return 'FALHOU: o reenvio da mesma gravação não foi reconhecido como repetido.';
    }
    var ret = JSON.parse(doGet({ parameter: { pessoa: PESSOA_DO_TESTE, segredo: segredo } })
      .getContent());
    if (!ret.recebidas || ret.recebidas.length < 1) {
      return 'FALHOU: a gravação foi guardada, mas a retomada não a encontrou.';
    }
    return 'OK: a gravação de teste chegou ao Drive (pasta ' + PESSOA_DO_TESTE +
      ' / sessao_1, arquivo ' + r1.nome + '), o reenvio não duplicou e a ' +
      'retomada a encontrou. ' + (r1.ja_existia
        ? 'Ela já estava lá de um teste anterior. ' : '') +
      'O segredo temporário foi apagado. A pasta ' + PESSOA_DO_TESTE +
      ' pode ser apagada depois.';
  } catch (erro) {
    return 'FALHOU: ' + String((erro && erro.message) || erro);
  } finally {
    _propriedades().deleteProperty(chave);
    _propriedades().deleteProperty(_chaveDoInicio(PESSOA_DO_TESTE, 1));
  }
}

/**
 * Meio segundo de tom de 440 Hz, 16 kHz, 16 bits, mono, SINTÉTICO.
 * Bytes com sinal (-128..127), como o Apps Script espera.
 */
function _wavSintetico() {
  var taxa = 16000, n = 8000, dados = n * 2;
  var b = [];
  function texto(t) { for (var i = 0; i < t.length; i++) b.push(t.charCodeAt(i)); }
  function u32(v) { b.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255); }
  function u16(v) { b.push(v & 255, (v >> 8) & 255); }
  texto('RIFF'); u32(36 + dados); texto('WAVE');
  texto('fmt '); u32(16); u16(1); u16(1); u32(taxa); u32(taxa * 2); u16(2); u16(16);
  texto('data'); u32(dados);
  for (var k = 0; k < n; k++) {
    u16(Math.round(3000 * Math.sin(2 * Math.PI * 440 * k / taxa)) & 65535);
  }
  for (var j = 0; j < b.length; j++) { if (b[j] > 127) b[j] -= 256; }
  return b;
}
