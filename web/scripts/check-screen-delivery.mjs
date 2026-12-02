// Run with bun scripts/check-screen-delivery.mjs. No supplier, app server, or account is required.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const executable = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find(existsSync);
assert(executable, "Set CHROME_BIN to an installed Chromium executable");
const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "helpers/screen-delivery-fixture.ts")],
    target: "browser",
    format: "esm",
    define: { "import.meta.env": "{}" },
});
assert(bundle.success, String(bundle.logs));
const script = await bundle.outputs[0].text();
const html = `<!doctype html><script type="module">
    try {
        const { checkDelivery } = await import("/check.js");
        await fetch("/done", { method: "POST", body: JSON.stringify({ passed: await checkDelivery() }) });
    } catch (error) {
        await fetch("/done", { method: "POST", body: JSON.stringify({ error: String(error.stack || error) }) });
    }
</script>`;
const finished = Promise.withResolvers();
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/check.js") return new Response(script, { headers: { "content-type": "application/javascript" } });
        if (path === "/done" && request.method === "POST") {
            finished.resolve(await request.json());
            return new Response(null, { status: 204 });
        }
        return new Response(html, { headers: { "content-type": "text/html" } });
    },
});
const profile = await mkdtemp(join(tmpdir(), "flint-screen-delivery-"));
const browser = Bun.spawn([executable, "--headless", "--disable-background-networking", "--no-default-browser-check", "--no-first-run", "--no-proxy-server", "--user-data-dir=" + profile, server.url.href], { stdout: "ignore", stderr: "pipe" });
const timeout = setTimeout(() => finished.reject(new Error("Delivery check timed out")), 30_000);
try {
    const result = await Promise.race([
        finished.promise,
        browser.exited.then(async (code) => {
            throw new Error("Chromium exited with " + code + ": " + (await new Response(browser.stderr).text()).slice(-1000));
        }),
    ]);
    assert(!result.error, result.error);
    console.log("PASS", result.passed);
} finally {
    clearTimeout(timeout);
    browser.kill();
    await browser.exited;
    server.stop(true);
    await rm(profile, { recursive: true, force: true });
}
