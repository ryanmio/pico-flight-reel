/** Make a reel from the terminal: the page, driven by a headless Chrome,
 * doing exactly what a visitor's browser does and saving the file it
 * makes.
 *
 *   npm run render -- KR4OGH 178 2026-11-11            callsign, channel, launch day
 *   npm run render -- KR4OGH 178 2026-11-11 PT02       with a name for the flight
 *   npm run render -- KR4OGH 178 2026-11-11 --seconds 30 --units km
 *   npm run render -- ZS1ERZ 24 2025-12-16 --band 10m   a flight not on 20 m
 *
 * Writes renders/<callsign>[-<name>]-flight-reel.mp4. Needs the system
 * Chrome. There is no second renderer here: a film from this is the film
 * the page would have handed over.
 */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const plain = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const [callsign, channel, from, name] = plain;
if (!callsign || !channel || !from) {
  console.error("usage: npm run render -- <callsign> <channel> <launch day> [name] [--seconds 15|30|60|120] [--units mi|km]");
  process.exit(1);
}
const query = new URLSearchParams({ cs: callsign, ch: channel, from });
if (name) query.set("name", name);
if (option("band")) query.set("band", option("band"));
if (option("seconds")) query.set("s", option("seconds"));
if (option("units")) query.set("u", option("units"));

const server = await createServer({ root, logLevel: "warn", server: { port: 4340, host: "127.0.0.1" } });
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({
  channel: "chrome", headless: true,
  args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=metal"],
});
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  page.on("pageerror", (e) => console.error(`page error: ${e.message}`));
  await page.goto(`${origin}/?${query}`);
  const visible = (id) => page.waitForFunction((i) => !document.getElementById(i).hidden, id, { timeout: 600000 });
  // Made, or refused with a reason on the veil.
  await Promise.race([visible("tools"), visible("veil-back")]);
  if (await page.isHidden("#tools")) throw new Error(await page.textContent("#veil-text"));
  console.log(await page.textContent("#caption"));
  await page.click("#save");
  const progress = setInterval(async () => {
    const text = await page.textContent("#saving-text").catch(() => "");
    if (text) process.stdout.write(`\r${text}          `);
  }, 2000);
  try {
    await Promise.race([visible("saved"), page.waitForFunction(
      () => document.getElementById("saving").hidden && document.getElementById("saved").hidden,
      null, { timeout: 1800000, polling: 1000 })]);
  } finally {
    clearInterval(progress);
  }
  if (await page.isHidden("#saved")) throw new Error(await page.textContent("#save-note"));
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download")]);
  const dir = join(root, "renders");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, download.suggestedFilename());
  await download.saveAs(out);
  console.log(`\rwrote ${out} (${await page.textContent("#saved-size")})`);
} catch (e) {
  failed = true;
  console.error(`\n${e.message}`);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
