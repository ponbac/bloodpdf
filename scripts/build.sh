#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

RELEASE=0
SKIP_CLI=0
SKIP_WASM=0

usage() {
  cat <<'EOF'
Usage: ./scripts/build.sh [options]

Options:
  --release    Build optimized release artifacts (--opt z --lto full for Wasm) and report sizes
  --wasm-only  Build only zero-import Wasm module (skip native CLI)
  --cli-only   Build only native CLI binary (skip Wasm)
  -h, --help   Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      RELEASE=1
      ;;
    --wasm-only)
      SKIP_CLI=1
      ;;
    --cli-only)
      SKIP_WASM=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

mkdir -p "$ROOT/dist" "$ROOT/web" "$ROOT/sdk/js"
cd "$ROOT"

format_size_pair() {
  bytes="$1"
  awk -v b="$bytes" 'BEGIN { printf "%8d B (%6.1f KiB)", b, b / 1024.0 }'
}

report_artifact_sizes() {
  file="$1"
  raw="$(wc -c < "$file" | tr -d '[:space:]')"
  gz="$(gzip -9 -c "$file" | wc -c | tr -d '[:space:]')"
  raw_fmt="$(format_size_pair "$raw")"
  gz_fmt="$(format_size_pair "$gz")"
  if command -v brotli >/dev/null 2>&1; then
    br="$(brotli -Z -c "$file" | wc -c | tr -d '[:space:]')"
    br_fmt="$(format_size_pair "$br")"
  else
    br_fmt="        n/a (no brotli)"
  fi
  printf "  %-24s  %s  %s  %s\n" "$file" "$raw_fmt" "$gz_fmt" "$br_fmt"
}

if [ "$SKIP_CLI" -eq 0 ]; then
  if [ "$RELEASE" -eq 1 ]; then
    echo "Building native CLI (release, --opt 2 --lto full) -> dist/bloodpdf"
    blood build bloodpdf.cli.main --release --opt 2 --lto full -o dist/bloodpdf
  else
    echo "Building native CLI -> dist/bloodpdf"
    blood build bloodpdf.cli.main -o dist/bloodpdf
  fi
fi

if [ "$SKIP_WASM" -eq 0 ]; then
  if [ "$RELEASE" -eq 1 ]; then
    echo "Building zero-import Wasm (release, --opt z --lto full) -> dist/bloodpdf.wasm"
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodpdf.wasm \
      --target wasm32-unknown-unknown --emit cdylib --release --opt z --lto full \
      -o dist/bloodpdf.wasm
    if command -v wasm-opt >/dev/null 2>&1; then
      echo "Optimizing Wasm size with wasm-opt -Oz ..."
      wasm-opt -Oz \
        --converge \
        --merge-similar-functions \
        --const-hoisting \
        --strip-debug \
        --strip-producers \
        --enable-bulk-memory \
        --enable-sign-ext \
        --enable-nontrapping-float-to-int \
        --enable-mutable-globals \
        --enable-simd \
        dist/bloodpdf.wasm -o dist/bloodpdf.wasm.opt
      mv dist/bloodpdf.wasm.opt dist/bloodpdf.wasm
    fi
    BLOODYWASM_OPT="${BLOODYWASM_OPTIMIZER:-}"
    if [ -z "$BLOODYWASM_OPT" ] && [ -x "$ROOT/../bloodywasm-optimizer/dist/bloodywasm-optimizer" ]; then
      BLOODYWASM_OPT="$ROOT/../bloodywasm-optimizer/dist/bloodywasm-optimizer"
    elif [ -z "$BLOODYWASM_OPT" ] && command -v bloodywasm-optimizer >/dev/null 2>&1; then
      BLOODYWASM_OPT="$(command -v bloodywasm-optimizer)"
    fi
    if [ -n "$BLOODYWASM_OPT" ] && [ -x "$BLOODYWASM_OPT" ]; then
      echo "Optimizing Wasm size with bloodywasm-optimizer -Oz --converge ..."
      bwo_before="$(wc -c < dist/bloodpdf.wasm | tr -d '[:space:]')"
      "$BLOODYWASM_OPT" -Oz --converge --stats dist/bloodpdf.wasm -o dist/bloodpdf.wasm.bwo
      bwo_after="$(wc -c < dist/bloodpdf.wasm.bwo | tr -d '[:space:]')"
      if [ "$bwo_after" -lt "$bwo_before" ]; then
        chmod 644 dist/bloodpdf.wasm.bwo
        mv dist/bloodpdf.wasm.bwo dist/bloodpdf.wasm
      else
        rm -f dist/bloodpdf.wasm.bwo
      fi
    fi
  else
    echo "Building zero-import Wasm -> dist/bloodpdf.wasm"
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodpdf.wasm \
      --target wasm32-unknown-unknown --emit cdylib \
      -o dist/bloodpdf.wasm
  fi

  # Verify Wasm binary magic and 0 host imports (mandatory security gate)
  if ! command -v node >/dev/null 2>&1; then
    echo "FAIL: node is required to verify zero host imports on dist/bloodpdf.wasm" >&2
    exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const bytes = fs.readFileSync("dist/bloodpdf.wasm");
    const mod = new WebAssembly.Module(bytes);
    const imports = WebAssembly.Module.imports(mod);
    const exports = WebAssembly.Module.exports(mod);
    if (imports.length !== 0) {
      console.error("FAIL: dist/bloodpdf.wasm has non-zero host imports:", imports);
      process.exit(1);
    }
    console.log(`OK: dist/bloodpdf.wasm verified (0 host imports, ${exports.length} exports, ${bytes.length} bytes)`);
  '

  cp dist/bloodpdf.wasm web/bloodpdf.wasm
  cp dist/bloodpdf.wasm sdk/js/bloodpdf.wasm
fi

echo ""
if [ "$RELEASE" -eq 1 ]; then
  echo "Release artifact sizes:"
  printf "  %-24s  %-23s  %-23s  %-23s\n" "Artifact" "Raw" "gzip -9" "brotli -Z"
  printf "  %-24s  %-23s  %-23s  %-23s\n" "------------------------" "-----------------------" "-----------------------" "-----------------------"
  if [ "$SKIP_CLI" -eq 0 ] && [ -f dist/bloodpdf ]; then
    report_artifact_sizes "dist/bloodpdf"
  fi
  if [ "$SKIP_WASM" -eq 0 ] && [ -f dist/bloodpdf.wasm ]; then
    report_artifact_sizes "dist/bloodpdf.wasm"
  fi
else
  if [ "$SKIP_CLI" -eq 0 ] && [ -f dist/bloodpdf ]; then
    ls -lh dist/bloodpdf
  fi
  if [ "$SKIP_WASM" -eq 0 ] && [ -f dist/bloodpdf.wasm ]; then
    ls -lh dist/bloodpdf.wasm web/bloodpdf.wasm sdk/js/bloodpdf.wasm
  fi
fi
