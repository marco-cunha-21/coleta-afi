# coleta-afi

Página de gravação do estudo AFI-Talk. A família abre a página no próprio celular, por um link pessoal, e grava um adolescente dizendo doze frases curtas em seis sessões em casa. O programa de análise, as simulações e a documentação do estudo estão em [afi-talk](https://github.com/marco-cunha-21/afi-talk).

Este repositório não tem gravações nem dados de participantes. A coleta ainda não começou. [English version](README.md).

## O que a página faz

Cada frase aparece como um pictograma da ARASAAC ou uma sequência curta de pictogramas, sem palavra escrita embaixo, para que a tarefa seja repetir uma frase ouvida e não vire leitura em voz alta. Em cada gravação a família toca em três botões:

1. **Ouvir**: o celular fala a frase-modelo.
2. **Gravar**: o microfone abre quando o adolescente está pronto.
3. **Parar**: a gravação termina, e a família pode ouvir e enviar. Nas sessões de treino, a família pode gravar de novo se algo atrapalhou. Nas sessões 3 a 6, gravar de novo só é liberado depois de uma falha que a própria página viu: o receptor recusou o envio ou a conexão caiu.

O botão Gravar só destrava depois de a frase-modelo tocar naquela tomada. Antes de cada sessão a página pergunta o aparelho, o cômodo e a posição do celular, com respostas fechadas, menos o modelo do aparelho. Depois da última gravação de cada sessão, pergunta se o adolescente teve alguma ajuda além da frase-modelo.

## Protocolo

`protocolo.json` é o protocolo que a página segue: as doze frases, os pictogramas e as seis sessões.

| Sessões | Conjunto | Frases | Repetições por frase | Gravações por sessão |
|---|---|---|---|---|
| 1 e 2 | treino | 12 | 4 | 48 |
| 3 e 4 | consistência | 4 de um subconjunto de 8 | 12 | 48 |
| 5 e 6 | teste | 12 | 3 | 36 |

São 264 gravações por participante. A página aceita uma sessão por dia.

## Como funciona

| Arquivo | Papel |
|---|---|
| `index.html` | A página: tela, andamento da sessão, perguntas feitas uma vez por sessão, envio |
| `captura.js` | Captura do áudio e envio |
| `agenda.js` | Ordem das gravações de cada participante e sessão |
| `rng_python.js` | Reimplementação do Mersenne Twister e do `shuffle` do `random` do Python |
| `trava_de_participante.js` | Trava que mantém fechada a sessão de participante real enquanto algo do protocolo estiver marcado como não definido |
| `diagnostico.html`, `diagnostico_microfone.js` | Tela de engenharia que lê as configurações de microfone que o navegador aplicou |
| `protocolo.json` | Frases, pictogramas, sessões e limites de exclusão |
| `apps_script/Codigo.gs` | O receptor: confere cada envio e guarda a gravação |
| `pictogramas/` | Os pictogramas da ARASAAC, com `MANIFESTO.json` (identificador, origem e SHA-256 de cada arquivo) |

Algumas decisões de projeto:

- **Áudio sem compressão.** A página não usa `MediaRecorder`, que entrega o áudio já codificado, com codec escolhido pelo navegador. Ela lê os quadros crus pela Web Audio API e escreve o arquivo WAV PCM de 16 bits, porque a compressão com perda e a compressão de faixa dinâmica alteram a envoltória de amplitude, de onde sai uma das medidas do estudo.
- **Sem processamento do navegador, onde ele permite.** Cancelamento de eco, supressão de ruído e controle automático de ganho são pedidos desligados. A tela de diagnóstico mostra o que o navegador aplicou na prática.
- **A mesma agenda do programa de análise.** Não há servidor de agenda. A página calcula a ordem das gravações a partir do protocolo e do código do participante, e o resultado tem de ser igual, posição por posição, ao que o programa em Python do afi-talk calcula. Para isso, `rng_python.js` reimplementa a semeadura e o `shuffle` do módulo `random` do Python.
- **Nenhum endereço e nenhuma chave no código.** O endereço de envio e a chave de cada família vêm no link pessoal. Sem eles a página se recusa a gravar.
- **Voz-modelo não publicada.** As gravações da frase-modelo não estão neste repositório. O receptor as entrega só a um link válido, e a página confere cada arquivo contra o SHA-256 registrado antes de tocar.
- **Códigos de engenharia.** Códigos no formato `ENG###` servem para ensaio de bancada e nunca são tratados como participantes.

O receptor (`apps_script/Codigo.gs`) é um aplicativo web do Google Apps Script que roda na conta do projeto e guarda cada gravação na pasta do projeto no Drive, com nome de arquivo pseudonimizado. Antes de escrever qualquer coisa, ele confere a chave da família, o código do participante contra o grupo, e a sessão, o conjunto e a repetição contra o protocolo. Também guarda a resposta da família sobre ajuda depois de cada sessão. Os identificadores das pastas e as chaves são propriedades do script e não estão no código. `VERSAO_DO_RECEPTOR` são os 12 primeiros dígitos do SHA-256 do arquivo sem essa linha, e o receptor a devolve na resposta de diagnóstico, para que a versão implantada possa ser comparada com esta.

## Versão usada na coleta

A versão publicada aqui é a dos ensaios antes da primeira sessão. O commit e o SHA-256 de cada arquivo servido às famílias são publicados em uma atualização datada do pré-registro do estudo antes da primeira sessão.

## Como rodar no computador

A página é estática. Qualquer servidor de arquivos mostra a tela:

```
python3 -m http.server 8000
```

Abrir `http://localhost:8000/` sem um link pessoal mostra o aviso de link incompleto, que é o comportamento esperado. Gravar exige um endereço de receptor e uma chave, que não são públicos.

## Licenças

O código está sob a licença MIT (`LICENSE`). Os textos estão sob CC BY 4.0 (`LICENSE-CONTENT.md`). Os pictogramas são da ARASAAC (https://arasaac.org), de autoria de Sergio Palao e propriedade do Governo de Aragão, sob CC BY-NC-SA 4.0; um deles foi adaptado pelo projeto. Veja `ATTRIBUTION.md`.

## Autor

Marco Cunha
