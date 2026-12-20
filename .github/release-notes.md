## StreamTube 2.9.1

Estensione per Brave, Chrome, Edge e Firefox: rileva gli stream video della pagina (HLS, DASH, YouTube), unisce audio e video con ffmpeg e salva intere stagioni. Funziona su Windows, macOS e Linux.

### Pacchetti

| File | Per |
|------|-----|
| `streamtube-brave.zip` | Brave (manifest V3, stesso pacchetto di Chrome/Edge) |
| `streamtube-chrome.zip` | Chrome, Edge (manifest V3) |
| `streamtube-firefox.zip` | Firefox — caricamento temporaneo da `about:debugging` |
| `streamtube-firefox.xpi` | Firefox Developer Edition / Nightly / ESR (installazione permanente senza firma) |

### Installazione

**Brave** (Windows, macOS, Linux)

1. Scarica ed estrai `streamtube-brave.zip` (dentro deve esserci `manifest.json`).
2. Apri `brave://extensions`.
3. Attiva **Modalità sviluppatore**.
4. **Carica estensione non pacchettizzata** → scegli la cartella estratta.

**Chrome · Edge** (Windows, macOS, Linux)

1. Scarica ed estrai `streamtube-chrome.zip` (dentro deve esserci `manifest.json`).
2. Apri `chrome://extensions` (o `edge://extensions`).
3. Attiva **Modalità sviluppatore** (Edge: *Modalità sviluppo*).
4. **Carica estensione non pacchettizzata** (Edge: *Carica decompressa*) → scegli la cartella estratta.

**Firefox**

- Temporaneo: `about:debugging#/runtime/this-firefox` → **Carica componente aggiuntivo temporaneo…** → `manifest.json` dalla cartella di `streamtube-firefox.zip`.
- Permanente: in Firefox Developer Edition / Nightly / ESR imposta `xpinstall.signatures.required` a `false` in `about:config`, poi `about:addons` → ingranaggio → **Installa componente aggiuntivo da file…** → `streamtube-firefox.xpi`.

Guida completa: https://accaicedtea.github.io/didactic-waddle/

### Cosa c'è dentro

- Sniffer di stream in tutti i frame: HLS, DASH, file diretti, YouTube, AES-128, manifest audio/video separati
- Unione audio+video con ffmpeg.wasm, senza limiti di dimensione
- Serie TV: pulsante “prossimo episodio” anche in iframe e siti SPA, coda della stagione, file ordinati per serie/stagione/episodio
- Download in corso visibili su ogni scheda, con percentuale, annullamento e cronologia recente
- Impostazioni: sito da aprire, sottocartella download, “Salva con nome”
- Interfaccia chiara/scura con icone a linea

DRM e contenuti protetti non vengono aggirati.
