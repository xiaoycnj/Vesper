const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

async function exercise(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.locator("#onboarding").waitFor({ state: "attached" });
  await page.addInitScript(locale => {
    localStorage.setItem("zf.workbench.pref.featureGuides", "false");
    localStorage.setItem("zf.locale", locale);
  }, process.argv.includes("--english") ? "en" : "zh-CN");
  await page.reload();
  await page.locator("#astra-boot").waitFor({ state: "hidden" });
  const setup = page.locator("#onboarding");
  await setup.locator(".chatgpt-signin").waitFor();
  await setup.locator(".setup-consents input").first().check();
  await setup.getByRole("button", { name: /跳过登录|Skip sign-in/ }).click();
  for (const step of ["language", "check"]) {
    await page.locator(`#onboarding[data-step="${step}"]`).getByRole("button", { name: /^(继续|Continue)$/ }).click();
  }
  await setup.getByRole("button", { name: /进入工作台|Open workbench/ }).click();
  await setup.waitFor({ state: "hidden" });
  const dialog = page.locator("#dialog");
  const prompt = page.locator("#prompt");
  const english = await page.locator("html").getAttribute("lang") === "en";
  const label = (zh, en) => english ? en : zh;
  const copy = label("复制", "Copy"), all = label("全选", "Select all");
  const add = label("添加到输入框", "Add to input"), create = label("新增窗口", "New window");
  const settings = label("画布设置", "Canvas settings"), paste = label("粘贴", "Paste");
  const remove = label("删除", "Delete");
  const menu = page.locator(".context-menu:popover-open");
  const rightClick = async (target, kind, entries, position) => {
    await target.click({ button: "right", position });
    await menu.waitFor();
    assert.equal(await menu.getAttribute("data-kind"), kind);
    assert.deepEqual(await menu.getByRole("menuitem").allTextContents(), entries);
  };
  const pick = name => menu.getByRole("menuitem", { name, exact: true }).click();
  const clip = {
    expect: value => page.waitForFunction(async value => (await navigator.clipboard.readText()) === value, value),
    write: value => page.evaluate(value => navigator.clipboard.writeText(value), value),
  };
  const blank = async surface => (await surface.evaluate(node => ({ x: node.clientWidth - 26, y: 95 })));
  const openBlankMenu = async surface => rightClick(surface, "canvas", [create, settings, all, paste], await blank(surface));
  const menuAt = (surface, x, y) => rightClick(surface, "canvas", [create, settings, all, paste], { x, y });
  const confirmMode = async () => {
    await dialog.locator(".mode-dialog").waitFor();
    await dialog.locator('input[value="chat"]').check();
    await dialog.locator('button[type="submit"]').click();
  };

  await prompt.waitFor();
  await page.locator(".topbar").click({ button: "right", position: { x: 6, y: 20 } });
  assert.equal(await menu.count(), 0);
  await prompt.fill("Existing draft");
  await prompt.evaluate(input => input.setSelectionRange(0, 8));
  await rightClick(prompt, "text", [copy, all, add], { x: 22, y: 12 });
  await pick(copy);
  await clip.expect("Existing");
  await rightClick(prompt, "text", [copy, all, add], { x: 22, y: 12 });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await prompt.evaluate(input => input.selectionEnd - input.selectionStart), "Existing draft".length);

  // Select real DOM text placed inside the transcript, with no provider request.
  const selectedReply = await page.locator("#transcript").evaluate(thread => {
    thread.hidden = false;
    const reply = document.createElement("div");
    reply.className = "reply context-menu-fixture";
    reply.textContent = "Fixture reply text";
    thread.append(reply);
    reply.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.setStart(reply.firstChild, 0);
    range.setEnd(reply.firstChild, 13);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const box = range.getBoundingClientRect();
    return { x: box.left + 6, y: box.top + box.height / 2, text: selection.toString() };
  });
  assert.equal(selectedReply.text, "Fixture reply");
  await page.mouse.click(selectedReply.x, selectedReply.y, { button: "right" });
  await menu.waitFor();
  assert.equal(await menu.getAttribute("data-kind"), "text");
  await pick(add);
  assert.equal(await prompt.inputValue(), "Existing draft\n\nFixture reply");

  await page.locator('[data-action="canvas"]').click();
  const overview = page.locator("#canvas-dashboard .zf-surface");
  await overview.waitFor();
  await menuAt(overview, 65, 60);
  await pick(settings);
  await dialog.locator(".canvas-dashboard-settings").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await menuAt(overview, 65, 60);
  await pick(create);
  await confirmMode();
  const session = overview.locator(".zf-card").first();
  await session.waitFor();
  const sessionId = await session.getAttribute("data-zf-session");
  const card = overview.locator(`.zf-card[data-zf-session="${sessionId}"]`);
  const handle = { x: 12, y: 17 };
  await rightClick(card.locator(".zf-drag-handle"), "window", [copy, remove, all], handle);
  await pick(all);
  assert.equal(await card.getAttribute("data-canvas-selected"), "true");
  await rightClick(card.locator(".zf-drag-handle"), "window", [copy, remove, all], handle);
  await pick(copy);
  await rightClick(card.locator(".zf-drag-handle"), "window", [copy, remove, all], handle);
  await pick(remove);
  await card.waitFor({ state: "detached" });
  await menuAt(overview, 75, 105);
  await pick(paste);
  await card.waitFor();

  await clip.write("Paste into an overview draft");
  await menuAt(overview, 80, 175);
  await pick(paste);
  await confirmMode();
  const pastedDraft = overview.locator(".zf-card .zf-composer-field");
  await pastedDraft.waitFor();
  assert.equal(await pastedDraft.inputValue(), "Paste into an overview draft");

  await page.locator("#canvas-board-original").click();
  const freeform = page.locator("#canvas-surface");
  await menuAt(freeform, 95, 75);
  await pick(create);
  await dialog.getByRole("button", { name: label("便签", "Note"), exact: true }).click();
  const notes = freeform.locator('.canvas-card[data-kind="note"]');
  await notes.waitFor();
  await notes.locator("textarea").fill("Copy this note");
  await rightClick(notes.locator(".canvas-card-head"), "window", [copy, remove, all], handle);
  await pick(copy);
  await clip.expect(label("便签", "Note"));
  // Paste away from the source so the copied window doesn't cover it.
  await menuAt(freeform, 115, 245);
  await pick(paste);
  await notes.nth(1).waitFor();
  assert.equal(await notes.nth(1).locator("textarea").inputValue(), "Copy this note");
  await openBlankMenu(freeform);
  await pick(all);
  assert.equal(await freeform.locator('.canvas-card[data-canvas-selected="true"]').count(), 2);
  await rightClick(notes.nth(1).locator(".canvas-card-head"), "window", [copy, remove, all], handle);
  await pick(remove);
  await notes.first().waitFor({ state: "detached" });
  await clip.write("Paste into a freeform note");
  await menuAt(freeform, 120, 160);
  await pick(paste);
  await notes.waitFor();
  assert.equal(await notes.locator("textarea").inputValue(), "Paste into a freeform note");
  await openBlankMenu(freeform);
  await page.keyboard.press("Escape");
  assert.equal(await menu.count(), 0);
  assert.deepEqual(errors, []);
}

async function main() {
  assert.ok(process.argv[2], "Pass the absolute path to a portable Vesper.exe build");
  const source = path.resolve(process.argv[2]);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-context-menu-"));
  const binary = path.join(directory, "Vesper.exe");
  await fs.copyFile(source, binary);
  await fs.copyFile(path.join(path.dirname(source), "WebView2Loader.dll"), path.join(directory, "WebView2Loader.dll"));
  const provider = http.createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/v1/models") unexpectedRequests.push(request.method + " " + request.url);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
  });
  const unexpectedRequests = [];
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  await fs.writeFile(path.join(directory, "config.toml"), `[storage]
data_dir = 'data'
[policy]
workspace_root = '.'
[[providers]]
id = 'fixture'
kind = 'openai'
base_url = 'http://127.0.0.1:${provider.address().port}/v1'
model = 'fixture-model'
api_key_env = 'VESPER_CONTEXT_MENU_FIXTURE_KEY'
default = true
`);
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const app = spawn(binary, [], { cwd: directory, windowsHide: true, env: {
    ...process.env, VESPER_CONTEXT_MENU_FIXTURE_KEY: "fixture", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --lang=zh-CN`,
  } });
  let browser;
  try {
    const origin = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(origin + "/json/version").then(response => response.ok, () => false)) break;
      assert.equal(app.exitCode, null, "Vesper exited before opening the workbench");
      await delay(200);
    }
    browser = await chromium.connectOverCDP(origin, { timeout: 10000 });
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(10000);
    await page.bringToFront();
    try { await exercise(page); } catch (error) {
      const info = await page.evaluate(() => ({
        onboarding: document.querySelector("#onboarding")?.dataset.step,
        dialog: document.querySelector("#dialog[open]")?.innerText,
        menu: document.querySelector(".context-menu:popover-open")?.innerText,
      }));
      console.error(info);
      await page.screenshot({ path: path.join(directory, "failure.png") }).catch(() => {});
      console.error(`Failure screenshot directory: ${directory}`);
      throw error;
    }
    assert.deepEqual(unexpectedRequests, [], "The test must never send a model inference request");
    console.log("Vesper desktop context menus passed: selection, input, window settings, creation, copy, select all, removal and paste.");
  } finally {
    await browser?.close();
    if (app.exitCode === null) app.kill();
    provider.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
