# StreamTube – HLS/DASH downloader (Brave/Chrome + Firefox)

Rileva gli stream di un sito, li scarica e, quando audio e video sono separati, li unisce con
**ffmpeg.wasm** in un unico file. Supporta HLS, MPEG-DASH, file diretti e YouTube.

## Scarica e installa (Windows, macOS, Linux)

Pagina di installazione: **https://accaicedtea.github.io/didactic-waddle/**
Release con i pacchetti: **https://github.com/accaicedtea/didactic-waddle/releases/latest**

- **Brave**: scarica `streamtube-brave.zip`, estrailo, apri `brave://extensions`, attiva
  *Modalità sviluppatore* e premi *Carica estensione non pacchettizzata* scegliendo la cartella
  estratta. È lo stesso pacchetto Chromium (manifest V3) di Chrome/Edge.
- **Chrome / Edge**: scarica `streamtube-chrome.zip`, estrailo, apri `chrome://extensions`
  (o `edge://extensions`), attiva *Modalità sviluppatore* e premi *Carica estensione non
  pacchettizzata* scegliendo la cartella estratta.
- **Firefox**: scarica `streamtube-firefox.zip`, estrailo, apri
  `about:debugging#/runtime/this-firefox` → *Carica componente aggiuntivo temporaneo…* → `manifest.json`.
  Per l'installazione permanente serve Firefox Developer Edition / Nightly / ESR con
  `xpinstall.signatures.required=false` e il file `streamtube-firefox.xpi`.
- **Aggiornamenti**: pubblichiamo una release a ogni tag `v*`; la pagina di installazione punta
  sempre a `releases/latest`, quindi i pulsanti scaricano l'ultima versione.

L'estensione è cross-platform: è un'estensione del browser, Windows/macOS/Linux cambiano solo
nel comando per estrarre lo ZIP (`Estrai tutto`, doppio clic, `unzip`).

## Cosa fa

- **HLS**: playlist master e media, fMP4 e MPEG-TS, byterange, **AES-128**; tracce audio separate
  nello stesso master (`#EXT-X-MEDIA`) oppure in due manifest distinti (es. `?type=video` e
  `?type=audio` sullo stesso path) vengono scaricate **contemporaneamente** e unite.
- **DASH**: SegmentTemplate, SegmentTimeline, SegmentList, SegmentBase; unisce video e audio
  separati.
- **File diretti**: mp4, webm, mkv, mov, mp3, m4a, aac, flac, ogg…
- **YouTube**: legge `ytInitialPlayerResponse` e le risposte `/youtubei/v1/player`; elenca i
  formati con URL diretto. Se scarichi un formato "solo video", aggiunge automaticamente la
  migliore traccia audio dello stesso video e le unisce.
- **ffmpeg.wasm**: rimux TS→MP4 e mux audio/video, tutto nel browser, nessun binario esterno.
- **Popup**: filtri, copia JSON, svuota, on/off per tab, avanzamento, errori visibili e versione.
- **Download in corso sempre visibile**: barra in alto con titolo, percentuale e pulsante di
  annullamento, su qualunque scheda; i download continuano e completano anche cambiando scheda
  o chiudendo la popup.
- **Cronologia recenti**: gli ultimi 30 download (completati, annullati o in errore) restano
  salvati e si riaprono dal pannello “Recenti” con “Mostra” nel gestore download del browser.
- **Interfaccia**: tema chiaro/scuro con palette grafite e un solo accento ambra, icone a linea
  (nessuna emoji), avanzamento della stagione con barra e pulsante “Apri cartella”.
- **Sito preferito**: pulsante 🌐 nella popup, pagina impostazioni (⚙️) e apertura automatica
  all'avvio, se abilitata.
- **Intera stagione TV**: rileva il pulsante “prossimo episodio”, scarica tutti gli episodi in
  sequenza e li organizza in cartelle per serie/stagione.

## Build e release automatica

Il workflow GitHub Actions `.github/workflows/release.yml` esegue test, build e pubblica la
release `v<versione di manifest.json>` con i quattro pacchetti (Brave, Chrome, Firefox ZIP/XPI), sia su push di un tag `v*` sia
manualmente da Actions → *Build e release* → *Run workflow*. Per usare un sito predefinito nel
pacchetto imposta la variabile di repository `STREAMTUBE_SITE_URL` (Settings → Variables).

```sh
./build.sh
```

Il build crea:

- `dist/chrome/`, `dist/streamtube-chrome.zip` (Chrome, Edge) e `dist/streamtube-brave.zip` (Brave)
- `dist/firefox/` e `dist/streamtube-firefox.zip` / `.xpi`

**Brave/Chrome (sviluppo o condivisione locale)**: estrai lo ZIP, apri `brave://extensions` o `chrome://extensions`,
attiva *Developer mode*, scegli *Load unpacked* e seleziona la cartella. Per la distribuzione
pubblica serve il Chrome Web Store.

**Firefox**: `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on* → seleziona
`manifest.json` dalla cartella estratta (vale fino al riavvio). Per un'installazione permanente
il pacchetto va firmato su addons.mozilla.org (AMO); in alternativa si usa Firefox Developer
Edition/Nightly con la firma obbligatoria disattivata.

Dopo un aggiornamento ricarica l'estensione **e la pagina del sito**. La popup mostra la
versione in alto: deve essere **v2.9.1**.

## Sito preferito e impostazioni

- Clicca 🌐 nella popup per aprire il sito configurato.
- Clicca ⚙️ (o tasto destro sull'icona → Opzioni) per cambiare URL e attivare
  “Apri il sito all'avvio del browser”.
- **Sito predefinito dei pacchetti**: il build può includerlo senza toccare il codice:

```sh
STREAMTUBE_SITE_URL="https://esempio.com/" ./build.sh
```

Senza questa variabile il pacchetto non apre nessun sito all'installazione; gli utenti lo
impostano dalle impostazioni. La pagina impostazioni accetta qualsiasi URL `http/https`.

## Serie TV e stagioni

Quando nella pagina è visibile un pulsante “Episodio successivo” / “Prossimo episodio” (o un
pulsante con classe/etichetta equivalente), la popup mostra un pannello **Serie TV** con:

- serie, stagione ed episodio rilevati dal titolo o dall'URL (la cartella è modificabile);
- pulsante **Scarica stagione**: apre una scheda in background e ripete il download episodio per
  episodio seguendo il pulsante “prossimo episodio”, fino a quando il pulsante non c'è più;
- coda con stato di ogni episodio, pulsanti **Ferma** e **Chiudi**.

Organizzazione dei file:

```
Download/
  Nome Serie/
    Stagione 01/
      Episodio 01 - Titolo.mp4
      Episodio 02 - Titolo.mp4
```

La cartella serie (e l'eventuale sottocartella impostata nelle opzioni) si sommano. La scheda
della stagione si chiude da sola alla fine. Il rilevamento di titolo/stagione/episodio è
euristico: se il sito usa formati strani, correggi il nome della cartella nel pannello.

Il pulsante “prossimo episodio” viene cercato anche **dentro gli iframe del player** (es. JW
Player con classe `next-episode`), frame per frame, e funziona con i siti **SPA** che cambiano
episodio senza ricaricare la pagina. Se il pulsante non viene trovato la popup lo dice,
insieme a quanti frame ha controllato (“pulsante prossimo episodio non trovato · N frame”):
serve a capire se il player è in un iframe non raggiungibile o se il controllo ha un’altra
classe. Se nessun frame risponde, l'estensione prova comunque ad avanzare con lo stesso
segnale che manda il pulsante del player (`postMessage("NEXT_EPISODE")` alla pagina): è il
meccanismo usato dai player tipo JW Player con classe `next-episode`. Dopo ogni episodio l'estensione attende qualche secondo che il nuovo
player ricrei il pulsante prima di considerare finita la stagione.

## Cartella di download

Nelle impostazioni puoi:

- impostare una **sottocartella** dentro la cartella Download del browser (es. `StreamTube`);
- attivare **“Chiedi dove salvare ogni file”**: a ogni download si apre la finestra *Salva con
  nome* e scegli il percorso che vuoi;
- usare **“Apri cartella download”** per aprire la cartella Download del browser.

Per motivi di sicurezza i browser non permettono a un'estensione di impostare un percorso
assoluto con l'API downloads: la sottocartella è sempre relativa alla cartella Download del
browser. Con l'opzione “Chiedi dove salvare” puoi comunque scegliere qualsiasi cartella per
singolo file. La cartella predefinita assoluta si cambia dalle impostazioni del browser
(`brave://settings/downloads` o `about:preferences`).

## Uso del downloader

1. Apri il sito e avvia la riproduzione.
2. Clicca l'icona StreamTube e attendi che compaiano gli stream.
3. Premi **Scarica** sulla voce giusta:
   - manifest con badge **“audio incluso”** → scarica video e audio e li unisce;
   - manifest con badge **“solo audio”** → scarica solo l'audio;
   - YouTube “solo video” → l'audio migliore viene aggiunto automaticamente;
   - **FILE** → download diretto.
4. Gli stream **BLOB/MSE** sono solo informativi: non hanno un file scaricabile (spesso DRM).

Se la popup è vuota: ricarica l'estensione, ricarica la pagina e verifica che la versione sia
v2.9.1. Gli errori di download vengono mostrati in basso nella popup.

## Limiti (importanti)

- **DRM non è supportato**: Netflix, Prime Video, Disney+, Apple TV+, Widevine/PlayReady,
  SAMPLE-AES. Senza la licenza del servizio nessun downloader può decifrarli. L'AES-128
  “semplice” di HLS è invece supportato.
- **ffmpeg.wasm lavora in memoria**: file molto grandi (diversi GB) possono esaurire la memoria
  del browser. Non c'è un limite artificiale di dimensione; se fallisce, l'errore viene mostrato.
- **YouTube**: i formati disponibili solo come `signatureCipher` non hanno un URL diretto e non
  compaiono; l'estensione non decifra le firme.
- **DASH**: viene usato il primo `Period` del manifest.
- **Live**: viene scaricata la finestra attuale della playlist, non l'intera diretta.
- Alcuni host controllano `Referer`/`Origin` (header che il browser non permette di impostare):
  in quel caso il server può rifiutare la richiesta.
- **Firefox**: durante l'elaborazione viene aperta una scheda in background
  “StreamTube – elaborazione”, chiusa automaticamente dopo 15 secondi di inattività.
  Su Chrome l'elaborazione avviene in un offscreen document invisibile.

## Sviluppo

```sh
node --check background.js
node --test tests/*.test.js
./build.sh
```

I componenti ffmpeg sono in `vendor/ffmpeg/`; licenze e provenienza in
`vendor/ffmpeg/NOTICE.txt` (ffmpeg-core è GPL-2.0-or-later).