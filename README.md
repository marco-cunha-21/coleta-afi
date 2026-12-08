# coleta-afi

Recording page of the AFI-Talk study. Families open it on their own phone, through a personal link, and record an adolescent saying twelve short phrases over six sessions at home. The analysis program, the simulations and the documentation of the study are in [afi-talk](https://github.com/marco-cunha-21/afi-talk).

This repository holds no recordings and no participant data. Data collection has not started. [Versão em português](README.pt-BR.md).

## What the page does

Each phrase is shown as one ARASAAC pictogram or a short sequence of pictograms, with no written word under it, so that the task is repeating a phrase that was heard and does not become reading aloud. For each recording the family taps three buttons:

1. **Ouvir** (Listen): the phone plays the model phrase.
2. **Gravar** (Record): the microphone opens when the adolescent is ready.
3. **Parar** (Stop): the recording ends, and the family can listen to it and send it. In the training sessions the family can record again if something got in the way. In sessions 3 to 6, recording again is enabled only after a failure that the page itself saw: the receiver refused the upload or the connection dropped.

Recording is only unlocked after the model phrase has played for that take. Before each session the page asks about the phone, the room and the position of the phone, with closed choices for all but the phone model. After the last recording of each session it asks whether the adolescent had any help beyond the model phrase.

## Protocol

`protocolo.json` is the protocol the page follows: the twelve phrases, their pictograms and the six sessions.

| Sessions | Set | Phrases | Repetitions per phrase | Recordings per session |
|---|---|---|---|---|
| 1 and 2 | training | 12 | 4 | 48 |
| 3 and 4 | consistency | 4 of a subset of 8 | 12 | 48 |
| 5 and 6 | test | 12 | 3 | 36 |

That gives 264 recordings per participant. One session per day is accepted.

## How it works

| File | Role |
|---|---|
| `index.html` | The page: screen, session flow, questions asked once per session, upload |
| `captura.js` | Audio capture and upload |
| `agenda.js` | Order of the recordings for each participant and session |
| `rng_python.js` | Port of the Mersenne Twister and of the `shuffle` of Python's `random` |
| `trava_de_participante.js` | Lock that keeps a real participant's session closed while anything in the protocol is still marked as undefined |
| `diagnostico.html`, `diagnostico_microfone.js` | Engineering screen that reads back the microphone settings the browser applied |
| `protocolo.json` | Phrases, pictograms, sessions and exclusion thresholds |
| `apps_script/Codigo.gs` | The receiver: checks each upload and stores it |
| `pictogramas/` | The ARASAAC pictograms, with `MANIFESTO.json` (identifier, source and SHA-256 of each file) |

Some design decisions:

- **Uncompressed audio.** The page does not use `MediaRecorder`, which delivers audio already encoded with a codec chosen by the browser. It reads raw frames through the Web Audio API and writes a 16-bit PCM WAV file itself, because lossy and dynamic-range compression change the amplitude envelope that one of the study's measures is computed from.
- **No browser processing, where the browser allows it.** Echo cancellation, noise suppression and automatic gain control are requested off. The diagnostic screen shows what the browser applied in practice.
- **Same schedule as the analysis program.** There is no schedule server. The page computes the order of the recordings from the protocol and the participant code, and the result has to match, position by position, the one the Python program in afi-talk computes. For that, `rng_python.js` reimplements the seeding and the `shuffle` of Python's `random` module.
- **No address and no key in the code.** The upload address and each family's key travel in the personal link. Without them the page refuses to record.
- **Model voice not published.** The recordings of the model phrase are not in this repository. The receiver delivers them only to a valid link, and the page checks each file against its registered SHA-256 before playing it.
- **Engineering codes.** Codes of the form `ENG###` are for bench rehearsal and are never treated as participants.

The receiver (`apps_script/Codigo.gs`) is a Google Apps Script web app that runs in the project account and stores each recording in the project's Drive folder, under a pseudonymized file name. It checks the family's key, the participant code against the group, and the session, set and repetition against the protocol before writing anything. It also stores the family's answer about help after each session. The folder identifiers and the keys are script properties and are not in the code. `VERSAO_DO_RECEPTOR` is the first 12 digits of the SHA-256 of the file without that line, and the receiver returns it in its diagnostic response, so that the deployed version can be compared with this one.

## Version used in data collection

The version published here is the one used in the rehearsals before the first session. The commit and the SHA-256 of each file served to the families are published in a dated update of the study's preregistration before the first session.

## Running it locally

The page is static. Any static server shows the screen:

```
python3 -m http.server 8000
```

Opening `http://localhost:8000/` without a personal link shows the message that the link is incomplete, which is the expected behavior. Recording needs a receiver address and a key, which are not public.

## Licenses

The code is under the MIT license (`LICENSE`). The texts are under CC BY 4.0 (`LICENSE-CONTENT.md`). The pictograms are from ARASAAC (https://arasaac.org), authored by Sergio Palao and owned by the Government of Aragón, under CC BY-NC-SA 4.0; one of them was adapted by the project. See `ATTRIBUTION.md`.

## Author

Marco Cunha
