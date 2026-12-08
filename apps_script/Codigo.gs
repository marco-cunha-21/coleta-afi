/**
 * Receptor de gravações em Google Apps Script. Roda na conta do projeto.
 *
 * O áudio vai do navegador da família direto para o Drive dessa conta, sem passar por
 * computador pessoal. Voz é dado pessoal sensível (LGPD, art. 5º, II) e o titular é
 * adolescente (art. 14).
 *
 * Como o receptor guarda cada gravação:
 *   · o arquivo recebe nome pseudonimizado (código do participante, sessão, frase e
 *     repetição), sem data, e por isso um reenvio não cria segundo arquivo;
 *   · cada participante tem uma chave própria, que pode ser revogada sozinha;
 *   · a resposta só traz `confirmado` depois de o arquivo existir no Drive;
 *   · o código do participante é conferido contra o grupo, e a sessão, o conjunto e a
 *     repetição são conferidos contra o protocolo;
 *   · ao lado de cada `.wav` fica um arquivo `.json` (o sidecar) com as condições da
 *     sessão, o SHA-256 do áudio e a data do recebimento.
 *
 * Limites:
 *   · o nome pseudonimizado não torna a gravação anônima, porque voz é dado biométrico;
 *   · retenção e descarte são decididos pela pesquisadora responsável;
 *   · o conteúdo do áudio não é validado aqui. Isso é feito na ingestão.
 *
 * Nenhum identificador de pasta e nenhuma chave ficam no código. Tudo entra em
 * Configurações do projeto → Propriedades do script:
 *   · PASTA_RAIZ_ID        id da pasta que recebe as gravações
 *   · SEGREDO_P001         chave do participante (uma propriedade por participante)
 *   · PASTA_VOZ_MODELO_ID  id da pasta com os doze `<rotulo>.wav` da frase-modelo
 * Depois de configurar, rodar `testeDeEngenharia` no editor.
 */

// ── Contrato com a página ────────────────────────────────────────────────
// Os mesmos nomes de campo aparecem no código da página.
var CAMPOS_OBRIGATORIOS = [
  'pessoa', 'rotulo', 'sessao', 'repeticao', 'conjunto', 'segredo', 'wav_base64'
];
var CAMPOS_DO_CANAL = ['dispositivo', 'ambiente'];
var PREFIXO_DO_SEGREDO = 'SEGREDO_';
var PROPRIEDADE_DA_PASTA = 'PASTA_RAIZ_ID';
var TAMANHO_MINIMO_BYTES = 1000;
// Teto de 20 MB por envio.
var TAMANHO_MAXIMO_BYTES = 20 * 1024 * 1024;

// Identificador deste código: os 12 primeiros dígitos do SHA-256 do arquivo sem a
// linha abaixo. O diagnóstico o devolve, para comparar a versão implantada com a do
// repositório.
var VERSAO_DO_RECEPTOR = 'f2435b2cfd03';

// Protocolo das sessões que o receptor confere. É cópia de `coleta.sessoes` do
// `protocolo.json`. O receptor grava o `conjunto` do protocolo e recusa envio marcado
// com outro, para um defeito da página não misturar treino e teste.
var PROTOCOLO_DAS_SESSOES = {
  1: { conjunto: 'treino', repeticoes: 4 },
  2: { conjunto: 'treino', repeticoes: 4 },
  3: { conjunto: 'consistencia', repeticoes: 12 },
  4: { conjunto: 'consistencia', repeticoes: 12 },
  5: { conjunto: 'teste', repeticoes: 3 },
  6: { conjunto: 'teste', repeticoes: 3 }
};
// Códigos `ENG###` só entram com o grupo `engenharia`. Códigos `P###`, só com um
// grupo de participante.
var GRUPOS_DE_PARTICIPANTE_REAL = ['afi', 'tipico'];
var GRUPO_DE_ENGENHARIA = 'engenharia';

// ── Voz-modelo ───────────────────────────────────────────────────────────
// As gravações da frase-modelo ficam numa pasta do Drive desta conta e só são
// entregues a um link válido. A página confere o SHA-256 de cada arquivo. Os rótulos
// são os de `frases_alvo` no `protocolo.json`.
var PROPRIEDADE_DA_VOZ_MODELO = 'PASTA_VOZ_MODELO_ID';
var ROTULOS_DA_VOZ_MODELO = [
  'deixa_eu_fazer', 'espera_um_pouco', 'estou_com_dor', 'eu_consigo',
  'eu_nao_gosto', 'me_ajuda', 'nao_estou_bem', 'nao_quero', 'posso_ir_junto',
  'preciso_descansar', 'vamos_conversar', 'vem_aqui'
];
// Teto por arquivo. A frase-modelo tem uns 70 kB.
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
 * O código do participante é o único identificador que entra no nome do arquivo. Só
 * `P###` ou `ENG###` são aceitos, com três dígitos fixos: aceitar `P1`, `P01` e `P001`
 * criaria pastas diferentes para a mesma pessoa. É o mesmo formato que o programa de
 * análise exige.
 */
function _validarPseudonimo(pessoa) {
  if (!/^(?:P\d{3}|ENG\d{3})$/.test(String(pessoa))) {
    throw new Error(
      'O identificador do participante precisa estar pseudonimizado. ' +
      'Peça o link novo a quem te enviou.');
  }
}

/**
 * Uma chave por participante. A de ENG001 fica em `SEGREDO_ENG001`. Revogar o link de
 * uma família é apagar a propriedade dela, sem mexer nas outras.
 *
 * O Apps Script não garante comparação em tempo constante. A proteção vem de a chave
 * ser longa e aleatória.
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
 * O código tem de combinar com o grupo, para uma gravação de bancada não entrar como
 * participante, nem o contrário.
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
 * A sessão tem de existir no protocolo, o `conjunto` tem de ser o que o protocolo dá a
 * ela e a repetição tem de caber no número de repetições.
 */
function _conferirProtocolo(sessao, conjunto, repeticao) {
  var s = Number(sessao);
  var esperado = PROTOCOLO_DAS_SESSOES[s];
  if (!(String(sessao) === String(s) && esperado)) {
    throw new Error(
      'A gravação não foi guardada: a sessão ' + sessao + ' não existe no ' +
      'protocolo. Não é nada que a família tenha feito. A página monta esse ' +
      'campo sozinha. Avise quem enviou o link.');
  }
  if (String(conjunto) !== esperado.conjunto) {
    throw new Error(
      'A sessão ' + s + ' é de ' + esperado.conjunto + ' pelo protocolo, mas o ' +
      'envio chegou marcado como \'' + conjunto + '\'. A gravação NÃO foi salva: ' +
      'gravar com o conjunto errado misturaria treino e teste. Não é nada que a ' +
      'família tenha feito. A página monta esse campo sozinha. Avise quem ' +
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

/** Chave do início da sessão: o instante da primeira gravação dela guardada aqui. */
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
 * Nome determinístico, igual ao `nomeDeterministico` de `agenda.js`. Sem data: com
 * data, um reenvio depois da meia-noite criaria outro arquivo.
 */
function _nomeBase(pessoa, sessao, rotulo, repeticao) {
  var r = String(repeticao);
  while (r.length < 2) r = '0' + r;
  return [String(pessoa), 's' + String(sessao), String(rotulo), 'r' + r].join('_');
}

/**
 * O canal da sessão: o par (aparelho, cômodo) da primeira gravação da sessão. Cada
 * sessão é feita toda no mesmo canal. Fica em propriedade do script, que é mais rápida
 * de ler a cada envio do que um arquivo do Drive.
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
 * A mensagem chega inteira à tela da família, e a página reconhece o trecho "canal de
 * gravação mudou" para reabrir as perguntas da sessão.
 */
function _mensagemDeCanalMudou(sessao, mudancas) {
  return 'A gravação não foi guardada: o canal de gravação mudou dentro da ' +
    'sessão ' + sessao + ' (' + mudancas.join('; ') + '). Cada sessão precisa ser ' +
    'feita toda no mesmo aparelho e no mesmo cômodo. Volte para como estava no ' +
    'começo da sessão e grave de novo. Se não der, pare por hoje e continue em ' +
    'outro dia.';
}

/**
 * Confere o canal do envio com o da sessão. Devolve o canal a registrar quando a sessão
 * ainda não tem um, e null quando não há o que registrar. O registro é feito depois de
 * o `.wav` existir (`_registrarCanal`), para não ficar canal registrado em sessão sem
 * gravação.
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

// Chamado sob a mesma trava da conferência, depois de o `.wav` existir no Drive e antes
// do sidecar, no envio normal e no reenvio do mesmo áudio. Se a execução cair depois do
// `.wav`, a sessão fica com o canal registrado, e o sidecar que faltar é refeito pelo
// reenvio. Resta uma janela entre a criação do `.wav` e esta chamada: uma queda ali
// deixa a sessão com gravação e sem canal. Se outra posição da mesma sessão chegar
// antes do reenvio, com outro canal, ela registra o canal dela, o reenvio da primeira é
// recusado e o `.wav` da primeira fica sem sidecar, o que a ingestão recusa.
function _registrarCanal(pessoa, sessao, canal) {
  if (canal) _propriedades().setProperty(_chaveDoCanal(pessoa, sessao), JSON.stringify(canal));
}

/**
 * Ficha do ambiente da sessão (ruído de fundo, configurações do microfone, classe da
 * entrada de áudio), montada pela página em `captura.js`. Só os campos conhecidos são
 * copiados, com o tipo esperado. Um campo a mais, como o rótulo do dispositivo (que
 * pode ter o nome do dono), não chega ao sidecar. A ficha é descritiva e nunca recusa
 * o envio.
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

// A falha da medida do ambiente chega como texto do navegador, que pode trazer rótulo
// de dispositivo ou caminho. Só a classe vai ao sidecar. A primeira classe que casa
// vence.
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

// Medidas numéricas da tomada que a página envia. Só número finito é guardado. Valor
// ausente fica null. Valor com tipo errado também fica null, e o nome do campo vai
// para `medidas_descartadas`.
var MEDIDAS_NUMERICAS_DA_PAGINA = [
  'pre_rolagem_ms', 'pre_rolagem_medida_ms',
  // intervalo do fim do modelo ao toque em Gravar, intervalo até a gravação começar e
  // quantas vezes o modelo tocou
  'intervalo_modelo_gravar_ms', 'intervalo_modelo_gravacao_ms',
  'modelo_tocado_vezes',
  // folga automática de uma versão anterior da página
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

// Contagem das tomadas, como vai no sidecar. Ausente continua ausente.
function _tentativasDoEnvio(envio) {
  return (envio.tentativas === undefined || envio.tentativas === null)
    ? null : Number(envio.tentativas);
}

// Motivo técnico de cada regravação, em lista fechada. Código fora da lista vira
// `MOTIVO_FORA_DA_LISTA`: a regravação continua contada, e nenhum texto livre é
// copiado para o sidecar.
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
  // classe fora da lista vira "desconhecida"
  saida.entrada_de_audio = CLASSES_DA_ENTRADA.indexOf(a.entrada_de_audio) >= 0
    ? a.entrada_de_audio : 'desconhecida';
  saida.avisos = Array.isArray(a.avisos)
    ? a.avisos.filter(function (c) { return AVISOS_DO_AMBIENTE.indexOf(c) >= 0; }) : [];
  // o motivo da falha sai como classe, sem o texto original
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
    // Relato da sessão (pré-registro, campos 11 e 16): não é gravação.
    if (envio && envio.tipo === 'relato_da_sessao') return _receberRelato(envio);

    for (var i = 0; i < CAMPOS_OBRIGATORIOS.length; i++) {
      var c = CAMPOS_OBRIGATORIOS[i];
      if (envio[c] === undefined || envio[c] === null || envio[c] === '') {
        return _resposta({
          confirmado: false,
          erro: 'O envio não trouxe: ' + c + '. A página monta esses campos ' +
                'sozinha. Se algum faltou, o defeito é da página.'
        });
      }
    }

    _validarPseudonimo(envio.pessoa);

    // a chave é conferida depois do código do participante e antes de qualquer escrita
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

    // Trava, para dois envios simultâneos da mesma sessão não registrarem canais
    // diferentes.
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

    // Reenvio: se o nome já existe, a posição já tem gravação e o arquivo guardado não
    // é sobrescrito. A resposta é `confirmado`, porque a página só avança com a
    // confirmação. O SHA-256 separa dois casos. Mesmo áudio: reenvio depois de a
    // resposta se perder na rede. Áudio diferente: outra tomada para a mesma posição,
    // que não é guardada, e a resposta informa isso.
    var existentes = pasta.getFilesByName(nome);
    if (existentes.hasNext()) {
      var jaEstava = existentes.next();
      var mesmoAudio = _sha256Hex(jaEstava.getBlob().getBytes()) === _sha256Hex(bytes);
      var resposta = {
        confirmado: true, id: jaEstava.getId(), nome: nome, ja_existia: true,
        mesmo_audio: mesmoAudio, audio_novo_guardado: false
      };
      // Mesmo áudio sem sidecar: a execução anterior caiu entre o `.wav` e o sidecar.
      // O sidecar é refeito com este envio e com a data de criação do `.wav`. Se a
      // sessão ainda não tem canal, o reenvio do mesmo áudio o registra antes. O canal
      // informado com um áudio diferente não é registrado.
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
        // fica o registro da regravação e do motivo, sem o áudio
        resposta.registro_da_tomada_nao_guardada = _registrarTomadaNaoGuardada(
          pasta, base, envio, bytes, new Date().toISOString());
      }
      return _resposta(resposta);
    }

    var arquivo = pasta.createFile(Utilities.newBlob(bytes, 'audio/wav', nome));
    _registrarCanal(envio.pessoa, envio.sessao, canalNovo);

    _criarSidecar(pasta, base, envio, bytes, new Date().toISOString(), false);

    // `confirmado` só depois de o arquivo existir no Drive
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

// Grava o sidecar da gravação `base`. `recebidoEm` é o recebimento do `.wav`: o
// instante atual, no envio normal, ou a data de criação do `.wav`, quando o sidecar é
// refeito num reenvio.
function _criarSidecar(pasta, base, envio, bytes, recebidoEm, refeito) {
  // As datas são do recebimento, e um envio preso na fila chega depois da gravação.
  // O início da sessão é o recebimento da primeira gravação dela.
  var chaveDoInicio = _chaveDoInicio(envio.pessoa, envio.sessao);
  var inicio = _propriedades().getProperty(chaveDoInicio);
  if (!inicio) {
    inicio = recebidoEm;
    _propriedades().setProperty(chaveDoInicio, inicio);
  }

  var medidas = _medidasDaPagina(envio);
  // sidecar com as condições, sem o áudio
  var sidecar = {
    pessoa: envio.pessoa,
    rotulo: envio.rotulo,
    sessao: envio.sessao,
    repeticao: envio.repeticao,
    conjunto: envio.conjunto,
    grupo: String(envio.grupo),
    condicoes: envio.condicoes || null,
    // Quantas tomadas até esta. Ausente continua ausente.
    tentativas: _tentativasDoEnvio(envio),
    // Motivo técnico de cada regravação, um código por regravação (`_motivosDoEnvio`).
    motivos_das_regravacoes: _motivosDoEnvio(envio),
    // Pré-rolagem, intervalos, cauda e saturação, nominais e medidos, filtrados por
    // tipo (`_medidasDaPagina`). Ausente continua ausente.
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
    // os nomes que a ingestão lê
    gravado_em: recebidoEm,
    sessao_inicio: inicio,
    datas_sao_do_recebimento: true,
    sha256_audio: _sha256Hex(bytes),
    bytes: bytes.length
  };
  // Sidecar refeito num reenvio: as condições e a contagem são as deste envio.
  if (refeito) sidecar.sidecar_refeito_no_reenvio = true;
  pasta.createFile(Utilities.newBlob(
    JSON.stringify(sidecar, null, 1), 'application/json', base + '.json'));
}

// Uma tomada diferente chegou para uma posição que já tem gravação, e o áudio dela não
// é guardado. Fica um registro ao lado da gravação guardada, com a contagem de tomadas
// e os motivos técnicos, sem áudio e sem as condições em texto livre. Um arquivo por
// tomada não guardada. O reenvio da mesma tomada (mesmo SHA-256) não cria registro
// novo. O nome do registro não se confunde com o de gravação nem com o do sidecar.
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
 * Retomada: informa o que já chegou daquele participante, para a página saber onde
 * continuar. A resposta não traz id de pasta, nome de pasta, caminho nem chave.
 *
 * Sem parâmetros, devolve só o diagnóstico de instalação.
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
                       canais: _canais(p.pessoa), relatos: _relatos(p.pessoa) });
  } catch (erro) {
    return _resposta({ erro: String((erro && erro.message) || erro) });
  }
}

/**
 * Confere se a pasta existe e se esta conta a alcança. Um id colado errado só
 * apareceria no primeiro envio de uma família.
 *
 * O diagnóstico é público e não devolve o id nem o nome da pasta. "Acessível" quer
 * dizer que esta conta abre a pasta. O compartilhamento da pasta não é conferido.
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
 * Os doze arquivos da frase-modelo, em base64, com o SHA-256 de cada um. Só é chamada
 * depois da conferência da chave. Arquivo ausente, nome repetido ou arquivo grande
 * demais lançam erro com o nome da frase.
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
 * Quantas das doze frases-modelo a conta encontra, sem revelar id nem nome de pasta.
 * `null` quando a propriedade falta.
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
 * As posições já recebidas, lidas dos nomes dos arquivos, com a data de cada uma. A
 * página usa a data para a regra de uma sessão por dia.
 *
 * `getDateCreated()` é a data do arquivo no Drive, ou seja, a do recebimento. Ela
 * difere da data da gravação quando o envio fica preso na fila.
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
        // ISO 8601 em UTC
        recebida_em: arquivo.getDateCreated().toISOString(),
      });
    }
  }
  return saida;
}

/**
 * O canal de cada sessão já começada, lido das propriedades `CANAL_<pessoa>_s<N>`. A
 * página usa esses valores para preencher aparelho e cômodo quando reabre no meio de
 * uma sessão. "Algo diferente hoje" e a posição do celular não são devolvidos.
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
 * Relato da sessão: a família informa, depois da sessão, se o adolescente teve ajuda
 * além da frase-modelo ("sim" ou "nao"). Fica guardado em
 * `<pessoa>/sessao_<n>/<pessoa>_s<n>_relato_da_sessao.json` e numa propriedade, para a
 * página saber que já foi respondido. Vale o primeiro relato da sessão. Outro envio
 * para a mesma sessão é confirmado sem trocar o guardado.
 */
var RESPOSTAS_DA_AJUDA = ['sim', 'nao'];

function _chaveDoRelato(pessoa, sessao) {
  return 'RELATO_' + String(pessoa) + '_s' + String(sessao);
}

function _receberRelato(envio) {
  _validarPseudonimo(envio.pessoa);
  if (!_segredoConfere(envio.pessoa, envio.segredo)) {
    return _resposta({ confirmado: false,
                       erro: 'Link inválido. Peça o link novo a quem te enviou.' });
  }
  var sessao = Number(envio.sessao);
  if (!PROTOCOLO_DAS_SESSOES[sessao]) {
    return _resposta({ confirmado: false,
      erro: 'A sessão do relato não existe no protocolo. Não é nada que a família tenha ' +
            'feito: avise quem enviou o link.' });
  }
  var ajuda = String(envio.ajuda_alem_do_modelo || '');
  if (RESPOSTAS_DA_AJUDA.indexOf(ajuda) < 0) {
    return _resposta({ confirmado: false, erro: 'Escolha Sim ou Não.' });
  }
  var trava = LockService.getScriptLock();
  if (!trava.tryLock(20000)) {
    return _resposta({ confirmado: false,
      erro: 'O sistema está ocupado. Espere alguns segundos e envie de novo.' });
  }
  try {
    var chave = _chaveDoRelato(envio.pessoa, sessao);
    if (_propriedades().getProperty(chave)) {
      return _resposta({ confirmado: true, ja_existia: true });
    }
    var pasta = _pasta(_propriedade(PROPRIEDADE_DA_PASTA), envio.pessoa, sessao);
    var nome = String(envio.pessoa) + '_s' + sessao + '_relato_da_sessao.json';
    if (!pasta.getFilesByName(nome).hasNext()) {
      pasta.createFile(Utilities.newBlob(JSON.stringify({
        pessoa: String(envio.pessoa), sessao: sessao, tipo: 'relato_da_sessao',
        ajuda_alem_do_modelo: ajuda, recebido_em: new Date().toISOString()
      }, null, 1), 'application/json', nome));
    }
    _propriedades().setProperty(chave, ajuda);
    return _resposta({ confirmado: true, ja_existia: false });
  } finally {
    trava.releaseLock();
  }
}

/** {"<sessão>": "sim" | "nao"}: os relatos já guardados. */
function _relatos(pessoa) {
  var prefixo = 'RELATO_' + String(pessoa) + '_s';
  var chaves = _propriedades().getKeys();
  var saida = {};
  for (var i = 0; i < chaves.length; i++) {
    if (chaves[i].indexOf(prefixo) !== 0) continue;
    var sessao = chaves[i].slice(prefixo.length);
    if (/^\d+$/.test(sessao)) saida[sessao] = String(_propriedades().getProperty(chaves[i]));
  }
  return saida;
}

/**
 * Revoga o link de uma família e apaga as propriedades dela. Roda no editor do Apps
 * Script.
 *
 * Apaga primeiro a chave, para nada novo chegar, e depois as propriedades que o
 * receptor grava por sessão: `CANAL_<pessoa>_s<N>`, `INICIO_<pessoa>_s<N>` e
 * `RELATO_<pessoa>_s<N>`. Só casa o código inteiro: revogar P001 não toca em P0011.
 * Não apaga gravação no Drive.
 */
function revogarParticipante(pessoa) {
  pessoa = String(pessoa);
  _propriedades().deleteProperty(PREFIXO_DO_SEGREDO + pessoa);
  var prefixos = ['CANAL_' + pessoa + '_s', 'INICIO_' + pessoa + '_s',
                  'RELATO_' + pessoa + '_s'];
  var chaves = _propriedades().getKeys();
  var apagadas = 0;
  for (var i = 0; i < chaves.length; i++) {
    for (var j = 0; j < prefixos.length; j++) {
      var resto = chaves[i].indexOf(prefixos[j]) === 0 ?
        chaves[i].slice(prefixos[j].length) : null;
      if (resto !== null && /^\d+$/.test(resto)) {
        _propriedades().deleteProperty(chaves[i]);
        apagadas++;
        break;
      }
    }
  }
  return 'Segredo de ' + pessoa + ' removido, e ' + apagadas + ' propriedade(s) de ' +
    'sessão apagada(s). O link antigo deixa de funcionar. As gravações no Drive ' +
    'continuam lá: apague a pasta e esvazie a lixeira.';
}

/**
 * Teste de instalação, com uma gravação de engenharia. Roda no editor, e o resultado
 * aparece no Registro de execução.
 *
 * Passos:
 *   · confere a pasta (o mesmo diagnóstico do endereço /exec);
 *   · cria uma chave temporária para o código ENG900;
 *   · envia pelo `doPost` meio segundo de um tom sintético, sem voz;
 *   · envia de novo e confere que o reenvio não criou segunda gravação;
 *   · pede a retomada (`doGet`) e confere que a gravação aparece;
 *   · apaga a chave temporária.
 *
 * O teste não cobre a página no celular, o endereço /exec publicado, a rede nem as
 * cotas. Ele deixa no Drive a pasta ENG900 com dois arquivos, que pode ser apagada
 * depois. Se ENG900 já tiver chave, o teste para sem alterar nada.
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
 * Meio segundo de tom sintético de 440 Hz, 16 kHz, 16 bits, mono.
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
