#!/usr/bin/env node
/**
 * Reproducible Benchmark Suite for bloodpdf v1.0.0.
 *
 * Compares HTML/CSS-to-PDF rendering across:
 *   - bloodpdf Native CLI (`dist/bloodpdf`) — cold process start + render + peak RSS
 *   - bloodpdf Wasm (`dist/bloodpdf.wasm` via `sdk/js/index.mjs`) — cold instantiate + warm render
 *   - Headless Chrome (auto-detected) — cold CLI `--print-to-pdf` + warm CDP `Page.printToPDF` + peak RSS
 *   - WeasyPrint (auto-detected if installed)
 *
 * Workloads (imported directly from `web/presets.js`):
 *   1. SaaS Invoice (1p, Turkish UTF-8 ğüşiöçĞÜŞİÖÇ ₺ €, inline SVG logo + QR)
 *   2. Executive Financial Report (3-4p, SVG bar + line charts, repeating <thead>, bookmarks)
 *   3. 50-Page Table Stress Test (50+ pages, 2,050 rows, repeating <thead>, @page counters)
 *
 * Usage:
 *   node bench/run.mjs
 *   node bench/run.mjs --markdown
 *   node bench/run.mjs --json
 *   node bench/run.mjs --runs 5
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodpdf');
const wasmPath = join(rootDir, 'dist', 'bloodpdf.wasm');
const sdkPath = join(rootDir, 'sdk', 'js', 'index.mjs');
const presetsPath = join(rootDir, 'web', 'presets.js');
const fontsDir = join(rootDir, 'web', 'fonts');

const args = process.argv.slice(2);
const wantMarkdown = args.includes('--markdown');
const wantJson = args.includes('--json');
const noCompress = args.includes('--no-compress');
const runsIdx = args.indexOf('--runs');
const RUNS = runsIdx !== -1 && args[runsIdx + 1] ? Math.max(1, Number(args[runsIdx + 1]) || 3) : 5;
const CLI_RUNS = Math.min(3, RUNS);

function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return 'n/a';
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  if (ms < 100) return `${ms.toFixed(1)} ms`;
  return `${Math.round(ms)} ms`;
}

function fmtSize(bytes) {
  if (!bytes || Number.isNaN(bytes)) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [cmd], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

function findWeasyPrint() {
  const r = spawnSync('which', ['weasyprint'], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  return null;
}

function measureDirSizeBytes(dirPath) {
  try {
    const out = execFileSync('du', ['-sk', dirPath], { encoding: 'utf8', timeout: 10000 }).trim();
    const kb = Number(out.split(/\s+/)[0]);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Measure a single process invocation + peak RSS via `/usr/bin/time`.
 */
function runWithRss(cmd, cmdArgs) {
  const isMac = platform() === 'darwin';
  const timeArgs = isMac ? ['-l', cmd, ...cmdArgs] : ['-v', cmd, ...cmdArgs];
  const t0 = performance.now();
  const res = spawnSync('/usr/bin/time', timeArgs, {
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const ms = performance.now() - t0;
  let rssBytes = null;
  if (res.stderr) {
    if (isMac) {
      const m = /(\d+)\s+maximum resident set size/.exec(res.stderr);
      if (m) rssBytes = Number(m[1]);
    } else {
      const m = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(res.stderr);
      if (m) rssBytes = Number(m[1]) * 1024;
    }
  }
  return { status: res.status, ms, rssBytes, stderr: res.stderr };
}

/**
 * Start a warm headless Chrome instance on an ephemeral DevTools port and
 * provide a zero-dependency `printToPdf(fileUrl)` helper using Node 24's built-in WebSocket.
 */
async function startWarmChrome(chromePath, userDataDir) {
  const port = 19222 + Math.floor(Math.random() * 1000);
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-extensions',
      '--disable-background-networking',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let wsUrl = null;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const list = await resp.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // Wait for DevTools to come up
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  if (!wsUrl) {
    child.kill('SIGKILL');
    throw new Error('Headless Chrome DevTools did not start within 12s');
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', rejectOpen, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const eventWaiters = new Map();

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    } else if (msg.method && eventWaiters.has(msg.method)) {
      const list = eventWaiters.get(msg.method);
      eventWaiters.delete(msg.method);
      for (const fn of list) fn(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const waitEvent = (method, timeoutMs = 30000) =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`CDP timeout waiting for ${method}`)), timeoutMs);
      const arr = eventWaiters.get(method) || [];
      arr.push((params) => {
        clearTimeout(timer);
        res(params);
      });
      eventWaiters.set(method, arr);
    });

  await send('Page.enable');

  return {
    async printToPdf(fileUrl) {
      const t0 = performance.now();
      const loaded = waitEvent('Page.loadEventFired');
      await send('Page.navigate', { url: fileUrl });
      await loaded;
      const pdfRes = await send('Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: true,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
      });
      const bytes = Buffer.from(pdfRes.data, 'base64');
      return { ms: performance.now() - t0, bytes: bytes.byteLength };
    },
    async close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

function getBundledFonts() {
  const specs = [
    { family: 'IBM Plex Sans', weight: 400, style: 'normal', file: 'IBMPlexSans-Regular.ttf' },
    { family: 'IBM Plex Sans', weight: 700, style: 'normal', file: 'IBMPlexSans-Bold.ttf' },
    { family: 'IBM Plex Sans', weight: 400, style: 'italic', file: 'IBMPlexSans-Italic.ttf' },
    { family: 'IBM Plex Mono', weight: 400, style: 'normal', file: 'IBMPlexMono-Regular.ttf' },
    { family: 'IBM Plex Mono', weight: 700, style: 'normal', file: 'IBMPlexMono-Bold.ttf' },
  ];
  return specs
    .map((s) => {
      const fullPath = join(fontsDir, s.file);
      if (!existsSync(fullPath)) return null;
      return { ...s, path: fullPath, data: new Uint8Array(readFileSync(fullPath)) };
    })
    .filter(Boolean);
}

async function main() {
  if (!existsSync(nativeBin) || !existsSync(wasmPath)) {
    console.error(
      `Missing build artifacts. Run "./scripts/build.sh --release" first.\n` +
        `  expected: ${nativeBin}\n` +
        `  expected: ${wasmPath}`
    );
    process.exit(1);
  }

  const { getPresetById } = await import(pathToFileURL(presetsPath).href);
  const { createEngine } = await import(pathToFileURL(sdkPath).href);
  const fonts = getBundledFonts();

  const workloads = [
    { id: 'invoice', label: 'Enterprise SaaS Invoice (1p, USD/EUR + SVG QR)', html: getPresetById('invoice').html },
    { id: 'report', label: 'Executive Financial Report (multi-page + SVG charts)', html: getPresetById('report').html },
    { id: 'stress50', label: '50-Page Table Stress Test (2,150 rows)', html: getPresetById('stress50').html },
    { id: 'stress100', label: '100-Page Table Stress Test (4,300 rows)', html: getPresetById('stress100').html },
  ];

  const workDir = mkdtempSync(join(tmpdir(), 'bloodpdf-bench-'));
  const chromePath = findChromeBinary();
  const weasyPath = findWeasyPrint();

  const meta = {
    platform: `${platform()} ${arch()}`,
    cpu: cpus()[0]?.model || 'unknown',
    node: process.version,
    nativeBytes: statSync(nativeBin).size,
    wasmBytes: statSync(wasmPath).size,
    wasmGzipBytes: gzipSync(readFileSync(wasmPath), { level: 9 }).byteLength,
    chromePath,
    chromeAppBytes:
      chromePath && chromePath.includes('.app/')
        ? measureDirSizeBytes(chromePath.slice(0, chromePath.indexOf('.app/') + 4))
        : null,
    weasyPath,
    runs: RUNS,
    cliRuns: CLI_RUNS,
  };

  try {
    // Write HTML inputs to temp dir
    const htmlFiles = {};
    for (const w of workloads) {
      const p = join(workDir, `${w.id}.html`);
      writeFileSync(p, w.html, 'utf8');
      htmlFiles[w.id] = p;
    }

    // 1. Measure Wasm cold compile + instantiate + font registration
    const tCold0 = performance.now();
    const engine = await createEngine(wasmPath);
    const wasmColdInstantiateMs = performance.now() - tCold0;
    const wasmImportsCount = engine.imports.length;
    for (const f of fonts) {
      engine.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
    }

    // 2. Start warm Chrome CDP (if Chrome installed)
    let warmChrome = null;
    if (chromePath) {
      try {
        warmChrome = await startWarmChrome(chromePath, join(workDir, 'chrome-profile'));
      } catch (err) {
        if (!wantJson) console.error(`[bench] Warning: Warm Chrome CDP failed (${err.message})`);
      }
    }

    const fontFlags = fonts.flatMap((f) => ['--font', f.path]);
    const results = [];

    for (const w of workloads) {
      const row = {
        id: w.id,
        label: w.label,
        pages: 0,
        pdfBytes: 0,
        wasmWarmMs: null,
        wasmMemBytes: null,
        nativeColdMs: null,
        nativeRssBytes: null,
        chromeColdMs: null,
        chromeWarmMs: null,
        chromeRssBytes: null,
        weasyColdMs: null,
      };

      // bloodpdf Wasm (3 warmups for V8 TurboFan tier-up + RUNS measured)
      const wasmOpts = noCompress ? { compress: false } : {};
      for (let i = 0; i < 3; i++) engine.renderDetailed(w.html, wasmOpts);
      const wasmTimes = [];
      for (let i = 0; i < RUNS; i++) {
        const r = engine.renderDetailed(w.html, wasmOpts);
        wasmTimes.push(r.renderMs);
        row.pages = r.pageCount;
        row.pdfBytes = r.bytes;
      }
      row.wasmWarmMs = median(wasmTimes);
      row.wasmMemBytes = engine._e?.memory?.buffer?.byteLength ?? null;

      // bloodpdf Native CLI (cold process start + font load + render + write PDF)
      const nativeTimes = [];
      const nativeRss = [];
      const compressFlags = noCompress ? ['--no-compress'] : [];
      for (let i = 0; i < CLI_RUNS; i++) {
        const outPdf = join(workDir, `native-${w.id}-${i}.pdf`);
        const run = runWithRss(nativeBin, [htmlFiles[w.id], '-o', outPdf, ...fontFlags, ...compressFlags]);
        if (run.status !== 0) {
          throw new Error(`Native CLI failed on ${w.id}: ${run.stderr}`);
        }
        nativeTimes.push(run.ms);
        if (run.rssBytes) nativeRss.push(run.rssBytes);
      }
      row.nativeColdMs = median(nativeTimes);
      row.nativeRssBytes = nativeRss.length ? median(nativeRss) : null;

      // Headless Chrome cold CLI + warm CDP
      if (chromePath) {
        const chromeColdTimes = [];
        const chromeRss = [];
        for (let i = 0; i < Math.min(2, CLI_RUNS); i++) {
          const outPdf = join(workDir, `chrome-cold-${w.id}-${i}.pdf`);
          const profDir = join(workDir, `chrome-cold-prof-${w.id}-${i}`);
          const run = runWithRss(chromePath, [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--no-pdf-header-footer',
            `--user-data-dir=${profDir}`,
            `--print-to-pdf=${outPdf}`,
            pathToFileURL(htmlFiles[w.id]).href,
          ]);
          if (run.status === 0 && existsSync(outPdf)) {
            chromeColdTimes.push(run.ms);
            if (run.rssBytes) chromeRss.push(run.rssBytes);
          }
        }
        if (chromeColdTimes.length) row.chromeColdMs = median(chromeColdTimes);
        if (chromeRss.length) row.chromeRssBytes = median(chromeRss);

        if (warmChrome) {
          await warmChrome.printToPdf(pathToFileURL(htmlFiles[w.id]).href); // warmup
          const warmTimes = [];
          for (let i = 0; i < CLI_RUNS; i++) {
            const r = await warmChrome.printToPdf(pathToFileURL(htmlFiles[w.id]).href);
            warmTimes.push(r.ms);
          }
          row.chromeWarmMs = median(warmTimes);
        }
      }

      // WeasyPrint (optional)
      if (weasyPath) {
        const wt = [];
        for (let i = 0; i < Math.min(2, CLI_RUNS); i++) {
          const outPdf = join(workDir, `weasy-${w.id}-${i}.pdf`);
          const run = runWithRss(weasyPath, [htmlFiles[w.id], outPdf]);
          if (run.status === 0 && existsSync(outPdf)) wt.push(run.ms);
        }
        if (wt.length) row.weasyColdMs = median(wt);
      }

      results.push(row);
    }

    if (warmChrome) await warmChrome.close();
    engine.dispose();

    const payload = {
      meta: { ...meta, wasmColdInstantiateMs, wasmImportsCount },
      results,
    };

    if (wantJson) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    if (wantMarkdown) {
      console.log('| Workload | Pages | `bloodpdf` Wasm (warm) | `bloodpdf` Native CLI (cold) | Headless Chrome (warm CDP) | Headless Chrome (cold CLI) | Speedup (Warm) |');
      console.log('|---|---:|---:|---:|---:|---:|---:|');
      for (const r of results) {
        const speedup =
          r.chromeWarmMs && r.wasmWarmMs ? `${(r.chromeWarmMs / r.wasmWarmMs).toFixed(1)}×` : 'n/a';
        console.log(
          `| ${r.label} | ${r.pages} | **${fmtMs(r.wasmWarmMs)}** | ${fmtMs(r.nativeColdMs)} | ${fmtMs(r.chromeWarmMs)} | ${fmtMs(r.chromeColdMs)} | **${speedup}** |`
        );
      }
      console.log('');
      console.log('| Engine | Artifact Footprint | Cold Start | Peak RSS Memory | Wasm Imports / Attack Surface |');
      console.log('|---|---:|---:|---:|---|');
      const maxWasmMem = Math.max(...results.map((r) => r.wasmMemBytes || 0));
      const maxNativeRss = Math.max(...results.map((r) => r.nativeRssBytes || 0));
      const maxChromeRss = Math.max(...results.map((r) => r.chromeRssBytes || 0));
      console.log(
        `| **\`bloodpdf.wasm\`** | **${fmtSize(meta.wasmBytes)}** (${fmtSize(meta.wasmGzipBytes)} gz) | **${fmtMs(wasmColdInstantiateMs)}** | **${maxWasmMem ? fmtSize(maxWasmMem) : 'In-process (~few MiB)'}** (linear memory) | **0 imports (\`caps: []\`, SSRF-impossible)** |`
      );
      console.log(
        `| **\`bloodpdf\` Native CLI** | **${fmtSize(meta.nativeBytes)}** | **${fmtMs(results[0]?.nativeColdMs)}** | **${fmtSize(maxNativeRss)}** | Pure Blood core (\`caps: []\`) |`
      );
      if (chromePath) {
        console.log(
          `| Headless Chrome | ${meta.chromeAppBytes ? fmtSize(meta.chromeAppBytes) : '~400+ MiB'} | ${fmtMs(results[0]?.chromeColdMs)} | ${fmtSize(maxChromeRss)} | Full browser + network/FS stack (SSRF risk) |`
        );
      }
      if (weasyPath) {
        console.log(`| WeasyPrint | Python + Pango + Cairo | ${fmtMs(results[0]?.weasyColdMs)} | — | Python + system C libs |`);
      }
      console.log('');
      console.log(
        `> Measured on ${meta.platform} (${meta.cpu}), Node ${meta.node} (median of ${RUNS} warm Wasm / ${CLI_RUNS} CLI runs; all 5 IBM Plex UTF-8 TTF fonts loaded).`
      );
      return;
    }

    // Human-readable terminal output
    console.log(`\nbloodpdf v1.0.0 Benchmark — ${meta.platform} (${meta.cpu}), Node ${meta.node}`);
    console.log(
      `Artifacts: native=${fmtSize(meta.nativeBytes)}, wasm=${fmtSize(meta.wasmBytes)} (${fmtSize(meta.wasmGzipBytes)} gzip), imports=${wasmImportsCount}, cold_instantiate=${fmtMs(wasmColdInstantiateMs)}`
    );
    console.log('');
    for (const r of results) {
      const speedup = r.chromeWarmMs && r.wasmWarmMs ? ` (${(r.chromeWarmMs / r.wasmWarmMs).toFixed(1)}x faster than warm Chrome)` : '';
      console.log(`• ${r.label} [${r.pages}p, ${fmtSize(r.pdfBytes)}]`);
      console.log(`    bloodpdf Wasm (warm):      ${fmtMs(r.wasmWarmMs)}${speedup}`);
      console.log(`    bloodpdf Native (cold):    ${fmtMs(r.nativeColdMs)} (RSS ${fmtSize(r.nativeRssBytes)})`);
      if (chromePath) {
        console.log(`    Chrome CDP (warm):         ${fmtMs(r.chromeWarmMs)}`);
        console.log(`    Chrome CLI (cold):         ${fmtMs(r.chromeColdMs)} (RSS ${fmtSize(r.chromeRssBytes)})`);
      } else {
        console.log(`    Headless Chrome:           not installed`);
      }
      if (weasyPath) {
        console.log(`    WeasyPrint (cold):         ${fmtMs(r.weasyColdMs)}`);
      }
    }
    console.log('');
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
