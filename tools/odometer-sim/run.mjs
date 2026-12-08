/**
 * Runs the real on-device odometer reader against simulated far-away captures.
 *
 * The reader is browser code — canvas, OffscreenCanvas, ONNX Runtime Web's
 * WASM backend — so this drives it in a real headless Chromium rather than
 * stubbing a DOM. Vite serves the kiosk-core sources untouched: the module
 * under test is literally the one the kiosk ships, including its `?url` wasm
 * import, which is the whole point. Nothing here reimplements the pipeline.
 *
 * Usage: node tools/odometer-sim/run.mjs [--locate] [--only=<substring>]
 */
import { createServer } from "vite";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const samplesDir = join(repoRoot, ".odo-samples");
const modelsDir = join(repoRoot, "node_modules/@gutenye/ocr-models/assets");
const boxesFile = join(here, "boxes.json");

// Playwright's chromium-headless-shell, already on this machine. Picked over
// /Applications/Google Chrome.app because the shell takes --headless without
// opening a window or touching the user's real profile.
function findChrome() {
  const cache = join(process.env.HOME, "Library/Caches/ms-playwright");
  const candidates = [];
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache)) {
      if (!entry.startsWith("chromium")) continue;
      for (const sub of ["chrome-headless-shell-mac-arm64/chrome-headless-shell",
                         "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
        const p = join(cache, entry, sub);
        if (existsSync(p)) candidates.push(p);
      }
    }
  }
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(chrome)) candidates.push(chrome);
  if (!candidates.length) throw new Error("No Chromium found.");
  return candidates.sort().reverse()[0];
}

const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".onnx": "application/octet-stream" };

function serveFile(dir) {
  return (req, res, next) => {
    const name = decodeURIComponent(req.url.split("?")[0].replace(/^\//, ""));
    const path = join(dir, name);
    if (!path.startsWith(dir) || !existsSync(path)) return next();
    res.setHeader("Content-Type", MIME[extname(path).toLowerCase()] ?? "application/octet-stream");
    res.end(readFileSync(path));
  };
}

let finish;
const done = new Promise((r) => { finish = r; });
const logs = [];

const server = await createServer({
  configFile: false,
  root: here,
  cacheDir: join(here, ".vite"),
  server: { port: 5199, strictPort: true },
  logLevel: "warn",
  plugins: [{
    name: "sim-fixtures",
    configureServer(s) {
      s.middlewares.use("/samples", serveFile(samplesDir));
      // The reader fetches these by absolute URL; see scripts/copy-ocr-model.mjs
      // for why they can't be imported.
      s.middlewares.use("/ocr", (req, res, next) => {
        const map = { "/ppocr-det.onnx": "ch_PP-OCRv4_det_infer.onnx", "/ppocr-rec.onnx": "ch_PP-OCRv4_rec_infer.onnx" };
        const file = map[req.url.split("?")[0]];
        if (!file) return next();
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(readFileSync(join(modelsDir, file)));
      });
      s.middlewares.use("/__log", (req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => { console.log(body); logs.push(body); res.end("ok"); });
      });
      s.middlewares.use("/__boxes", (req, res) => {
        if (req.method === "GET") {
          res.setHeader("Content-Type", "application/json");
          return res.end(existsSync(boxesFile) ? readFileSync(boxesFile) : "{}");
        }
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => { writeFileSync(boxesFile, body); res.end("ok"); });
      });
      s.middlewares.use("/__done", (req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => { res.end("ok"); finish(body); });
      });
    },
  }],
});
await server.listen();

const args = process.argv.slice(2);
const url = `http://localhost:5199/?${args.map((a) => a.replace(/^--/, "")).join("&")}`;
mkdirSync("/tmp/odo-sim-profile", { recursive: true });
const chrome = findChrome();
console.log(`chromium: ${chrome}\nurl:      ${url}\n`);
const child = spawn(chrome, [
  "--headless", "--disable-gpu", "--no-sandbox", "--mute-audio",
  "--user-data-dir=/tmp/odo-sim-profile",
  "--enable-features=SharedArrayBuffer",
  url,
], { stdio: ["ignore", "ignore", "pipe"] });
child.stderr.on("data", (d) => {
  const text = String(d);
  if (/ERROR|Uncaught|Fatal/.test(text)) process.stderr.write(text);
});

const timeout = setTimeout(() => { console.error("\nTIMED OUT after 20 min"); finish("timeout"); }, 20 * 60_000);
const result = await done;
clearTimeout(timeout);
child.kill("SIGKILL");
await server.close();
console.log(result === "timeout" ? "\n(incomplete)" : "");
process.exit(0);
