const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

async function main() {
  const root = path.resolve(__dirname, "..");
  const target = path.join(root, "target");
  await fs.mkdir(target, { recursive: true });
  const portable = process.argv.includes("--portable");
  const directory = await fs.mkdtemp(path.join(portable ? os.tmpdir() : target, "accounts-smoke-"));
  const config = path.join(directory, "fixture.toml");
  if (!portable) {
    await fs.writeFile(config, "[storage]\ndata_dir='state'\n[policy]\nworkspace_root=" + JSON.stringify(directory) + "\n");
  }
  const binary = path.join(directory, "Vesper.exe");
  const source = process.argv.slice(2).find(argument => argument !== "--portable") || path.join(target, "release", "zf-desktop.exe");
  const loaderDir = portable ? path.dirname(source) : root;
  await fs.copyFile(source, binary);
  await fs.copyFile(path.join(loaderDir, "WebView2Loader.dll"), path.join(directory, "WebView2Loader.dll"));
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const app = spawn(binary, portable ? [] : ["--config", config], { cwd: directory, windowsHide: true,
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --lang=zh-CN` } });
  let browser;
  try {
    const origin = `http://127.0.0.1:${port}`;
    for (let count = 0; count < 100; count++) {
      if (await fetch(origin + "/json/version").then(result => result.ok, () => false)) break;
      assert.equal(app.exitCode, null, "Vesper exited before opening the workbench");
      await delay(200);
    }
    browser = await chromium.connectOverCDP(origin, { timeout: 10000 });
    const page = browser.contexts()[0].pages()[0];
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const rpcCalls = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/rpc" && request.method() === "POST") {
        rpcCalls.push(request.postDataJSON().method);
      }
    });
    page.setDefaultTimeout(15000);
    const setup = page.locator("#onboarding");
    await setup.locator(".chatgpt-signin").waitFor();
    if (portable) await fs.access(path.join(directory, "config.toml"));
    assert.equal(await setup.getAttribute("data-step"), "welcome");
    assert.equal(await setup.locator(".provider-google").evaluate(image => image.complete && image.naturalWidth > 0), true);
    assert.equal(await setup.locator(".vesper-account-logo").evaluate(image => image.complete && image.naturalWidth > 0), true);
    const theme = await page.locator("html").getAttribute("data-theme");
    await setup.locator(".setup-top button").first().click();
    assert.notEqual(await page.locator("html").getAttribute("data-theme"), theme);
    for (let pass = 0; pass < 2; pass++) {
      if (await setup.locator("h1").textContent() !== "Welcome to Vesper") {
        await setup.locator(".vesper-welcome-locale").click();
      }
    }
    assert.equal(await setup.locator("h1").textContent(), "Welcome to Vesper");
    await page.screenshot({ path: path.join(directory, "welcome.png"), animations: "disabled" });
    await setup.getByRole("button", { name: "Continue with ChatGPT", exact: true }).click();
    const consent = setup.locator(".setup-consents input").first();
    assert.equal(await consent.evaluate(input => input === document.activeElement), true);
    assert.equal(await setup.getAttribute("data-step"), "welcome");
    assert.equal(rpcCalls.includes("chatgpt.start"), false);
    await consent.check();
    await setup.getByRole("button", { name: "Skip sign-in", exact: true }).click();
    assert.equal(await setup.getAttribute("data-step"), "language");
    await setup.getByRole("button", { name: "Continue", exact: true }).click();
    assert.equal(await setup.getAttribute("data-step"), "check");
    await setup.getByRole("button", { name: "Continue", exact: true }).click();
    await setup.getByRole("button", { name: "Open workbench", exact: true }).click();
    await setup.waitFor({ state: "hidden" });
    const release = page.locator("#status-dialog[open]").filter({ hasText: "What's new" });
    await release.locator(".status-close").click();
    await page.locator("#profile-launch").click();
    const dialog = page.locator("#dialog");
    await dialog.getByRole("heading", { name: "Accounts and sign-in", exact: true }).waitFor();
    await page.locator("#status-dialog[open] .status-close").click();
    await dialog.getByRole("button", { name: "Continue with ChatGPT", exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Continue with Zhufeng Community", exact: true }).click();
    await dialog.locator(".community-login input[name=password]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("[data-action=settings]").click();
    await page.locator("#status-dialog[open] .status-close").click();
    await dialog.getByRole("button", { name: "Accounts and sign-in", exact: true }).click();
    await dialog.getByRole("button", { name: "Continue with ChatGPT", exact: true }).waitFor();
    assert.equal(rpcCalls.includes("chatgpt.start"), false);

    // Fixture responses exercise the desktop picker without an account or model network request.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      const scope = "chatgpt:fixture-account";
      const provider = { id: "chatgpt-fixture", default: true, kind: "responses", account_scope: scope };
      const models = [{ id: "fixture-z", name: "Z first" }, { id: "fixture-a", name: "A second" }];
      const accounts = { accounts: [{ id: "fixture-account", name: "Fixture", active: true,
        connected: true, signed_in: true, plan_usage: true, account_scope: scope }], active_id: "fixture-account" };
      localStorage.removeItem("zf.workbench.pref.onboarded");
      let signedIn = false;
      const results = {
        "desktop.status": { ready: true, missing_keys: [] },
        "kernel.health": { providers: [provider] },
        "workspace.info": { providers: [{ ...provider, name: "ChatGPT", model: models[0].id, models }] },
        "desktop.preload": { model_state: "ready" }, "community.status": { connected: false },
        "chatgpt.start": { attempt_id: "fixture-attempt" },
        "session.list": [], "session.create": { id: "fixture-session", title: "Fixture", metadata: {} },
      };
      window.fetch = (input, init) => {
        const request = input === "/rpc" && init?.body && JSON.parse(init.body);
        if (["chatgpt.accounts", "chatgpt.restore", "chatgpt.poll"].includes(request?.method)) {
          if (request.method === "chatgpt.poll") signedIn = true;
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: request.id,
            result: signedIn ? accounts : { accounts: [] } }));
        }
        if (request?.method === "run.start") {
          window.vesperSmokeRunOptions = request.params.options;
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: request.id,
            error: { code: -32000, message: "Fixture captured the request" } }));
        }
        if (request && Object.hasOwn(results, request.method)) {
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: request.id, result: results[request.method] }));
        }
        return original(input, init);
      };
    });
    await page.reload();
    await setup.getByRole("button", { name: "Continue with ChatGPT", exact: true }).waitFor();
    await setup.locator(".setup-consents input").check();
    await setup.getByRole("button", { name: "Continue with ChatGPT", exact: true }).click();
    await setup.locator(".setup-language + .choice-trigger").waitFor();
    assert.equal(await setup.getAttribute("data-step"), "language");
    assert.equal(await setup.locator(".chatgpt-signin").count(), 0);
    await setup.getByRole("button", { name: "Continue", exact: true }).click();
    assert.equal(await setup.getAttribute("data-step"), "check");
    await setup.getByRole("button", { name: "Continue", exact: true }).click();
    await setup.getByRole("button", { name: "Open workbench", exact: true }).click();
    await setup.waitFor({ state: "hidden" });
    await page.locator("#profile-launch .provider-openai").waitFor();
    assert.match(await page.locator("#profile-launch").innerText(), /Fixture/);
    assert.equal(await page.locator("#status-dialog[open]").count(), 0);
    await page.locator("#model-pill").click();
    await page.locator("#reasoning-popover .reasoning-model").click();
    const picker = page.locator("#model-picker");
    const choices = picker.locator(".model-choice");
    assert.deepEqual(await choices.evaluateAll(rows => rows.map(row => row.dataset.modelId)), ["fixture-z", "fixture-a"]);
    await picker.locator(".model-search").fill("unlisted-model");
    assert.equal(await choices.count(), 0);
    await picker.locator(".model-search").fill("A second");
    await picker.locator('.model-choice[data-model-id="fixture-a"]').click();
    await page.locator("#prompt").fill("Check the selected plan model");
    await page.locator("#send").click();
    await page.waitForFunction(() => Boolean(window.vesperSmokeRunOptions));
    const selected = await page.evaluate(() => window.vesperSmokeRunOptions);
    assert.equal(selected.provider_id, "chatgpt-fixture");
    assert.equal(selected.provider_account_scope, "chatgpt:fixture-account");
    assert.equal(selected.model, "fixture-a");
    assert.deepEqual(errors, []);
    console.log(`Vesper account UI passed with temporary data in ${directory}`);
  } finally {
    await browser?.close();
    if (app.exitCode === null) app.kill();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
