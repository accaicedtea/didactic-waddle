#!/bin/sh
# Crea le cartelle da caricare nei browser e i pacchetti da condividere.
# Sito predefinito: STREAMTUBE_SITE_URL="https://..." ./build.sh
set -eu
cd "$(dirname "$0")"

SITE_URL="${STREAMTUBE_SITE_URL:-}"

rm -rf dist
mkdir -p dist/chrome dist/firefox

for target in chrome firefox; do
  cp background.js content.js inject-sniffer.js popup.html popup.js popup.css \
     options.html options.css options.js offscreen.html offscreen.js dist/$target/
  mkdir -p dist/$target/icons dist/$target/utils
  cp icons/*.png icons/*.svg dist/$target/icons/
  cp utils/stream-assembler.js utils/ffmpeg-helper.js utils/site.js dist/$target/utils/
  cp -R vendor dist/$target/vendor
  if [ "$target" = "chrome" ]; then
    cp manifest.json dist/$target/manifest.json
  else
    cp manifest.firefox.json dist/$target/manifest.json
  fi

  python3 - "$target" "$SITE_URL" <<'PY'
import json
import re
import sys
from urllib.parse import urlparse

target, raw = sys.argv[1], sys.argv[2].strip()
if raw:
    if not re.match(r'^[a-z][a-z0-9+.-]*://', raw, re.I):
        raw = 'https://' + raw
    parsed = urlparse(raw)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc:
        sys.exit('STREAMTUBE_SITE_URL non valido: ' + raw)

path = f'dist/{target}/utils/site.js'
source = open(path, encoding='utf-8').read()
source = source.replace("const DEFAULT_SITE = '';", "const DEFAULT_SITE = " + json.dumps(raw) + ";")
open(path, 'w', encoding='utf-8').write(source)
PY
done

python3 - <<'PY'
import os
import shutil
import zipfile


def pack(source, dest):
    with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED) as archive:
        for root, _dirs, files in os.walk(source):
            for name in files:
                full = os.path.join(root, name)
                archive.write(full, os.path.relpath(full, source))


pack('dist/chrome', 'dist/streamtube-chrome.zip')
shutil.copyfile('dist/streamtube-chrome.zip', 'dist/streamtube-brave.zip')
pack('dist/firefox', 'dist/streamtube-firefox.zip')
shutil.copyfile('dist/streamtube-firefox.zip', 'dist/streamtube-firefox.xpi')
PY

echo "Chrome/Edge:  dist/chrome  ->  dist/streamtube-chrome.zip"
echo "Brave:        dist/chrome  ->  dist/streamtube-brave.zip"
echo "Firefox:      dist/firefox ->  dist/streamtube-firefox.zip (.xpi)"
if [ -n "$SITE_URL" ]; then
  echo "Sito predefinito: $SITE_URL"
else
  echo "Sito predefinito: nessuno (si imposta dalle impostazioni o con STREAMTUBE_SITE_URL)"
fi