#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

RELEASE=0
SPEED=0
WASM=dist/bloodpdf.wasm
SKIP_CLI=0
SKIP_WASM=0

usage() {
  cat <<'EOF'
Usage: ./scripts/build.sh [options]

Options:
  --release    Build optimized release artifacts (--opt z --lto full for Wasm) and report sizes
  --speed      Build dist/bloodpdf-speed.wasm for servers, leaving web bundles alone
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
    --speed)
      RELEASE=1
      SPEED=1
      WASM=dist/bloodpdf-speed.wasm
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
    echo "Building native CLI (release, --opt s --lto full) -> dist/bloodpdf"
    blood build bloodpdf.cli.main --release --opt s --lto full -o dist/bloodpdf
  else
    echo "Building native CLI -> dist/bloodpdf"
    blood build bloodpdf.cli.main -o dist/bloodpdf
  fi
fi

if [ "$SKIP_WASM" -eq 0 ]; then
  if [ "$RELEASE" -eq 1 ]; then
    opt=z
    wasm_opt=-Oz
    if [ "$SPEED" -eq 1 ]; then
      opt=3
      wasm_opt=-O3
    fi
    echo "Building zero-import Wasm (release, --opt $opt --lto full) -> $WASM"
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodpdf.wasm \
      --target wasm32-unknown-unknown --emit cdylib --release --opt "$opt" --lto full \
      -o "$WASM"
    BLOODYWASM_OPT="${BLOODYWASM_OPTIMIZER:-}"
    if [ -z "$BLOODYWASM_OPT" ] && [ -x "$ROOT/../bloodywasm-optimizer/dist/bloodywasm-optimizer" ]; then
      BLOODYWASM_OPT="$ROOT/../bloodywasm-optimizer/dist/bloodywasm-optimizer"
    elif [ -z "$BLOODYWASM_OPT" ] && command -v bloodywasm-optimizer >/dev/null 2>&1; then
      BLOODYWASM_OPT="$(command -v bloodywasm-optimizer)"
    fi
    if [ "$SPEED" -eq 0 ] && [ -n "$BLOODYWASM_OPT" ] && [ -x "$BLOODYWASM_OPT" ]; then
      echo "Pre-optimizing Wasm with bloodywasm-optimizer -Oz --converge ..."
      bwo_pre_before="$(wc -c < "$WASM" | tr -d '[:space:]')"
      "$BLOODYWASM_OPT" -Oz --converge --stats "$WASM" -o "$WASM.bwo"
      bwo_pre_after="$(wc -c < "$WASM.bwo" | tr -d '[:space:]')"
      if [ "$bwo_pre_after" -lt "$bwo_pre_before" ]; then
        chmod 644 "$WASM.bwo"
        mv "$WASM.bwo" "$WASM"
      else
        rm -f "$WASM.bwo"
      fi
    fi
    if command -v wasm-opt >/dev/null 2>&1; then
      echo "Optimizing Wasm with wasm-opt $wasm_opt ..."
      set -- "$wasm_opt"
      if [ "$SPEED" -eq 0 ]; then
        # --low-memory-unused is sound because scripts/wasm-ld sets -z stack-size=1048576
        # (stack & data segments start at >= 0x100000). Never enable --traps-never-happen.
        set -- "$@" --converge --low-memory-unused --merge-similar-functions --const-hoisting \
          --one-caller-inline-max-function-size=10 --flexible-inline-max-function-size=5
      else
        # Without a limit, functions used once are merged into their caller. The
        # giants this makes keep a JIT busy during start and the first documents.
        set -- "$@" --one-caller-inline-max-function-size=100
      fi
      wasm-opt "$@" \
        --strip-debug \
        --strip-producers \
        --enable-bulk-memory \
        --enable-sign-ext \
        --enable-nontrapping-float-to-int \
        --enable-mutable-globals \
        --enable-simd \
        "$WASM" -o "$WASM.opt"
      mv "$WASM.opt" "$WASM"
    fi
    if [ "$SPEED" -eq 0 ] && [ -n "$BLOODYWASM_OPT" ] && [ -x "$BLOODYWASM_OPT" ]; then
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
      -o "$WASM"
  fi

  # Verify Wasm binary magic and 0 host imports (mandatory security gate)
  if ! command -v node >/dev/null 2>&1; then
    echo "FAIL: node is required to verify zero host imports on $WASM" >&2
    exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const bytes = fs.readFileSync(process.argv[1]);
    const mod = new WebAssembly.Module(bytes);
    const imports = WebAssembly.Module.imports(mod);
    const exports = WebAssembly.Module.exports(mod);
    if (imports.length !== 0) {
      console.error("FAIL:", process.argv[1], "has non-zero host imports:", imports);
      process.exit(1);
    }
    console.log(`OK: ${process.argv[1]} verified (0 host imports, ${exports.length} exports, ${bytes.length} bytes)`);
  ' "$WASM"

  if [ "$SPEED" -eq 0 ]; then
    cp "$WASM" web/bloodpdf.wasm
    cp "$WASM" sdk/js/bloodpdf.wasm
  fi
fi

echo ""
if [ "$RELEASE" -eq 1 ]; then
  echo "Release artifact sizes:"
  printf "  %-24s  %-23s  %-23s  %-23s\n" "Artifact" "Raw" "gzip -9" "brotli -Z"
  printf "  %-24s  %-23s  %-23s  %-23s\n" "------------------------" "-----------------------" "-----------------------" "-----------------------"
  if [ "$SKIP_CLI" -eq 0 ] && [ -f dist/bloodpdf ]; then
    report_artifact_sizes "dist/bloodpdf"
  fi
  if [ "$SKIP_WASM" -eq 0 ] && [ -f "$WASM" ]; then
    report_artifact_sizes "$WASM"
  fi
else
  if [ "$SKIP_CLI" -eq 0 ] && [ -f dist/bloodpdf ]; then
    ls -lh dist/bloodpdf
  fi
  if [ "$SKIP_WASM" -eq 0 ] && [ -f dist/bloodpdf.wasm ]; then
    ls -lh dist/bloodpdf.wasm web/bloodpdf.wasm sdk/js/bloodpdf.wasm
  fi
fi
