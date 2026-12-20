#!/usr/bin/env bash
# Monta o AppImage x86_64 do Codificador AV1 (Linux com glibc, ex.: EndeavourOS/Arch).
#
# O AppImage leva tudo o que o app precisa para codificar, sem instalar nada:
#   - Node.js 22 LTS (nodejs.org, MIT)
#   - ffmpeg e ffprobe (FFmpeg-Builds do BtbN, build GPL com libsvtav1, libaom e libvmaf)
#   - ab-av1 0.11.5 (binário musl estático do release oficial)
#   - o app (runner, página, núcleo e CLI)
#
# Uso:   packaging/build-appimage.sh
# Saída: dist/Codificador_AV1-<versão>-x86_64.AppImage
#
# Requer no ambiente de build: bash, curl, tar, xz, zstd, sha256sum (~110 MB de download).
# As versões podem ser trocadas por variável de ambiente (NODE_VERSION, FFMPEG_URL,
# AB_AV1_VERSION, APPIMAGETOOL_URL); os downloads ficam em cache em dist/cache.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(sed -n "s/.*const VERSION = '\([^']*\)'.*/\1/p" "$ROOT/lib/av1-core.js" | head -1)"
[ -n "$VERSION" ] || { echo "não achei a versão em lib/av1-core.js" >&2; exit 1; }

DIST="${DIST:-$ROOT/dist}"
CACHE="$DIST/cache"
WORK="$DIST/work"
APPDIR="$WORK/AppDir"

NODE_VERSION="${NODE_VERSION:-v22.24.0}"
FFMPEG_URL="${FFMPEG_URL:-https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-linux64-gpl-8.1.tar.xz}"
AB_AV1_VERSION="${AB_AV1_VERSION:-v0.11.5}"
AB_AV1_URL="${AB_AV1_URL:-https://github.com/alexheretic/ab-av1/releases/download/$AB_AV1_VERSION/ab-av1-$AB_AV1_VERSION-x86_64-unknown-linux-musl.tar.zst}"
APPIMAGETOOL_URL="${APPIMAGETOOL_URL:-https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage}"
OUT="$DIST/Codificador_AV1-${VERSION}-x86_64.AppImage"

for tool in curl tar xz zstd sha256sum; do
  command -v "$tool" >/dev/null || { echo "falta a ferramenta: $tool" >&2; exit 1; }
done

mkdir -p "$CACHE" "$WORK"

fetch() { # fetch <url> <destino>
  local url="$1" dest="$2"
  if [ ! -s "$dest" ]; then
    echo "  baixando $(basename "$dest")"
    curl -fsSL --retry 3 --retry-delay 2 -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
}

echo "== 1/5 baixando componentes =="
NODE_TAR="$CACHE/node-$NODE_VERSION-linux-x64.tar.xz"
fetch "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" "$NODE_TAR"
fetch "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" "$CACHE/node-SHASUMS256.txt"
if ! ( cd "$CACHE" && grep " node-$NODE_VERSION-linux-x64.tar.xz\$" node-SHASUMS256.txt | sha256sum -c --quiet - ); then
  echo "checksum do Node não confere — apague $NODE_TAR e tente de novo" >&2
  exit 1
fi

FFMPEG_TAR="$CACHE/$(basename "$FFMPEG_URL")"
fetch "$FFMPEG_URL" "$FFMPEG_TAR"
AB_TAR="$CACHE/$(basename "$AB_AV1_URL")"
fetch "$AB_AV1_URL" "$AB_TAR"
TOOL="$CACHE/appimagetool-x86_64.AppImage"
fetch "$APPIMAGETOOL_URL" "$TOOL"
chmod +x "$TOOL"

echo "== 2/5 extraindo =="
rm -rf "$WORK/x"
mkdir -p "$WORK/x/node" "$WORK/x/ffmpeg" "$WORK/x/ab-av1"
tar -xJf "$NODE_TAR" -C "$WORK/x/node" --strip-components=1
tar -xJf "$FFMPEG_TAR" -C "$WORK/x/ffmpeg" --strip-components=1
zstd -dc "$AB_TAR" | tar -xf - -C "$WORK/x/ab-av1"
AB_BIN="$(find "$WORK/x/ab-av1" -type f -name 'ab-av1' | head -1)"
[ -n "$AB_BIN" ] || { echo "ab-av1 não encontrado no arquivo baixado" >&2; exit 1; }

echo "== 3/5 montando o AppDir =="
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" \
         "$APPDIR/usr/lib/av1-encoder/runner" \
         "$APPDIR/usr/lib/av1-encoder/lib" \
         "$APPDIR/usr/lib/av1-encoder/cli" \
         "$APPDIR/usr/share/applications" \
         "$APPDIR/usr/share/icons/hicolor/256x256/apps"

install -m 755 "$ROOT/packaging/appimage/AppRun" "$APPDIR/AppRun"
install -m 644 "$ROOT/packaging/appimage/av1-encoder.desktop" "$APPDIR/av1-encoder.desktop"
install -m 644 "$ROOT/packaging/appimage/av1-encoder.png" "$APPDIR/av1-encoder.png"
install -m 644 "$ROOT/packaging/appimage/av1-encoder.desktop" "$APPDIR/usr/share/applications/av1-encoder.desktop"
install -m 644 "$ROOT/packaging/appimage/av1-encoder.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/av1-encoder.png"

install -m 755 "$WORK/x/node/bin/node" "$APPDIR/usr/bin/node"
install -m 755 "$WORK/x/ffmpeg/bin/ffmpeg" "$APPDIR/usr/bin/ffmpeg"
install -m 755 "$WORK/x/ffmpeg/bin/ffprobe" "$APPDIR/usr/bin/ffprobe"
install -m 755 "$AB_BIN" "$APPDIR/usr/bin/ab-av1"

APP="$APPDIR/usr/lib/av1-encoder"
for f in standalone.html standalone.js tool.js tool.css shell.css lib/av1-core.js runner/server.mjs runner/worker.mjs cli/av1-batch.mjs; do
  install -m 644 "$ROOT/$f" "$APP/$f"
done

echo "== 4/5 conferindo o que entrou =="
"$APPDIR/usr/bin/node" --version
"$APPDIR/usr/bin/ab-av1" --version
"$APPDIR/usr/bin/ffmpeg" -hide_banner -version | head -1
"$APPDIR/usr/bin/ffprobe" -hide_banner -version | head -1
"$APPDIR/usr/bin/ffmpeg" -hide_banner -encoders 2>/dev/null > "$WORK/encoders.txt"
"$APPDIR/usr/bin/ffmpeg" -hide_banner -filters 2>/dev/null > "$WORK/filters.txt"
grep -q ' libsvtav1 ' "$WORK/encoders.txt" || { echo "ffmpeg sem libsvtav1" >&2; exit 1; }
grep -q ' libaom-av1 ' "$WORK/encoders.txt" || { echo "ffmpeg sem libaom-av1" >&2; exit 1; }
grep -q ' libvmaf ' "$WORK/filters.txt" || { echo "ffmpeg sem libvmaf" >&2; exit 1; }
echo "  libsvtav1, libaom-av1 e libvmaf presentes"

echo "== 5/5 gerando o AppImage =="
rm -f "$OUT"
# APPIMAGE_EXTRACT_AND_RUN evita depender de FUSE na máquina que monta.
ARCH=x86_64 VERSION="$VERSION" APPIMAGE_EXTRACT_AND_RUN=1 \
  "$TOOL" --no-appstream "$APPDIR" "$OUT"
chmod 755 "$OUT"
echo ""
echo "pronto: $OUT ($(du -h "$OUT" | cut -f1))"
