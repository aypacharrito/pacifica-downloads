// Installs an older Pacifica, then uses the app's own update button to move to the expected version.
import {execFileSync, spawn} from "node:child_process";
import {createWriteStream, existsSync, readFileSync, readdirSync} from "node:fs";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import path from "node:path";

const {FROM_URL, EXPECT_VERSION, EXPECT_FEED_BEFORE, EXPECT_FEED_AFTER, RUNNER_TEMP, LOCALAPPDATA} = process.env;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const ps = script => execFileSync("pwsh", ["-NoProfile", "-Command", script], {encoding: "utf8"}).trim();
const fail = message => {console.error("FAILED: " + message); process.exit(1)};

const setup = path.join(RUNNER_TEMP, "old-setup.exe");
const response = await fetch(FROM_URL);
if (!response.ok) fail(`could not download the old installer (HTTP ${response.status})`);
await pipeline(Readable.fromWeb(response.body), createWriteStream(setup));
execFileSync(setup, ["/S"], {stdio: "inherit"});

function findExe() {
  const base = path.join(LOCALAPPDATA, "Programs");
  if (!existsSync(base)) return "";
  for (const name of readdirSync(base)) {
    const exe = path.join(base, name, "Pacifica.exe");
    if (existsSync(exe)) return exe;
  }
  return "";
}
let exe = "";
for (let i = 0; i < 60 && !(exe = findExe()); i++) await sleep(2000);
if (!exe) fail("the old version did not install");
await sleep(5000);
const version = () => {try {return ps(`(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`).split(".").slice(0, 3).join(".")} catch {return ""}};
const feed = () => {try {return /repo: *(\S+)/.exec(readFileSync(path.join(path.dirname(exe), "resources", "app-update.yml"), "utf8"))?.[1]} catch {return ""}};
const started = version();
console.log("installed", started, "| updates from", feed());
if (feed() !== EXPECT_FEED_BEFORE) fail(`expected it to update from ${EXPECT_FEED_BEFORE}`);

try {ps("Stop-Process -Name Pacifica -Force -ErrorAction SilentlyContinue")} catch {}
// The home page needs no sign-in, and the update button answers only on pacificacrm.com.
spawn(exe, ["--remote-debugging-port=9333"], {detached: true, stdio: "ignore", env: {...process.env, PACIFICA_APP_URL: "https://pacificacrm.com/"}}).unref();

async function evaluate(expression) {
  const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
  const page = targets.find(t => t.type === "page" && t.url.startsWith("https://pacificacrm.com"));
  if (!page) return {pages: targets.map(t => t.url.split("?")[0])};
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, bad) => {socket.onopen = done; socket.onerror = bad});
  const answer = await new Promise((done, bad) => {
    socket.onmessage = event => done(JSON.parse(event.data));
    socket.onclose = () => bad(new Error("closed"));
    socket.send(JSON.stringify({id: 1, method: "Runtime.evaluate", params: {expression, awaitPromise: true, returnByValue: true}}));
  });
  socket.close();
  return answer.result?.result?.value;
}
let state, last = "";
for (let i = 0; i < 50; i++) {
  await sleep(5000);
  try {state = await evaluate("window.pacificaDesktop.getUpdateStatus()")} catch (error) {state = {waiting: error.message}}
  const line = JSON.stringify({phase: state?.phase, version: state?.version, message: state?.message, pages: state?.pages, waiting: state?.waiting});
  if (line !== last) console.log(last = line);
  if (state?.phase === "ready") break;
}
if (state?.phase !== "ready") fail("the update never finished downloading");
if (state.version !== EXPECT_VERSION) fail(`it offered ${state.version}, expected ${EXPECT_VERSION}`);
try {console.log("pressed update:", await evaluate("window.pacificaDesktop.installUpdate()"))} catch {console.log("pressed update: the app closed to install")}
for (let i = 0; i < 60 && !(version() === EXPECT_VERSION && feed()); i++) await sleep(3000);
await sleep(5000);
console.log("now installed", version(), "| updates from", feed());
if (version() !== EXPECT_VERSION) fail("the new version was not installed");
if (feed() !== EXPECT_FEED_AFTER) fail(`expected it to update from ${EXPECT_FEED_AFTER} now`);
console.log("PASSED", started, "->", version());
process.exit(0);
