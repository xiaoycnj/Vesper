const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

const original = "title\r\nBefore\r\nend\r\n";
const sourceHash = createHash("sha256").update(original).digest("hex");
const charts = ["bar", "hbar", "line", "donut"].map(kind => fence("dsh-ui", JSON.stringify({
  type: "chart", kind, title: kind + " chart", categories: ["Start", "End"],
  series: [{ name: "Count", values: [2, 4] }],
})));
const svg = '<svg viewBox="0 0 720 240"><rect x="40" y="40" width="160" height="90" fill="#2563eb"/><text x="52" y="86" fill="#ffffff">File review</text></svg>';
const final = [
  "File updated.", ...charts,
  fence("dsh-ui", '{"type":"stack","items":[{"type":"metric","label":"Edits","value":1},{"type":"steps","items":[{"label":"Review","status":"done"}]}]}'),
  fence("dsh-visual File diagram", svg),
  fence("dsh-visual", '<svg viewBox="0 0 720 240"><foreignObject/></svg>'),
  fence("mermaid", "graph TD\nA --> B"),
  fence("iui", '{"title":"Checklist","blocks":[{"type":"checklist","items":[{"label":"Review file"}]}]}'),
].join("\n\n");

function fence(language, content) {
  return "~~~" + language + "\n" + content + "\n~~~";
}

function startProvider(errors, calls) {
  return http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.setHeader("Content-Type", "application/json");
      response.end('{"data":[{"id":"fixture-model"}]}');
      return;
    }
    void (async () => {
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, tools, stream } = JSON.parse(Buffer.concat(chunks));
      const names = tools.map(tool => tool.function.name);
      const input = messages.findLast(message => message.role === "user").content;
      const chat = String(input).includes("Check chat mode");
      const previous = messages.filter(message => message.role === "tool");
      calls.push({ chat, names, replies: previous.length });
      assert.ok(names.includes("visual_guide"));
      let delta = { content: final };
      if (chat) {
        assert.ok(names.every(name => !name.startsWith("fs_") && name !== "process_exec"));
        delta = { content: fence("dsh-visual Chat diagram", svg) };
      } else {
        const steps = [
          ["fs_search", { query: "Before", extension: "txt" }],
          ["fs_read", { path: "review.txt", offset: 2, limit: 1 }],
          ["fs_edit", { path: "review.txt", old_string: "Before\nend", new_string: "After\nend", source_hash: sourceHash }],
          ["visual_guide", {}],
        ];
        if (previous.length === 1) assert.match(previous[0].content, /review\.txt/);
        if (previous.length === 2) {
          assert.match(previous[1].content, /2 \| Before/);
          assert.match(previous[1].content, new RegExp(sourceHash));
        }
        if (previous.length === 3) assert.match(previous[2].content, /"written":true/);
        if (previous.length === 4) assert.match(previous[3].content, /# Visual guide/);
        if (steps[previous.length]) {
          const [name, args] = steps[previous.length];
          assert.ok(names.includes(name));
          delta = { tool_calls: [{ index: 0, id: "call_" + name, type: "function",
            function: { name, arguments: JSON.stringify(args) } }] };
        }
      }
      const finish_reason = delta.tool_calls ? "tool_calls" : "stop";
      if (stream) {
        response.setHeader("Content-Type", "text/event-stream");
        response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
        response.end("data: [DONE]\n\n");
      } else {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ choices: [{ message: { role: "assistant", ...delta }, finish_reason }] }));
      }
    })().catch(error => {
      errors.push(error.message);
      response.writeHead(500).end('{"error":{"message":"Unexpected fixture request"}}');
    });
  });
}

async function exercise(page, file) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const setup = page.locator("#onboarding");
  await setup.waitFor({ state: "attached" });
  await page.addInitScript(() => {
    localStorage.setItem("zf.locale", "en");
    localStorage.setItem("zf.workbench.pref.featureGuides", "false");
  });
  await page.reload();
  await setup.locator(".chatgpt-signin").waitFor();
  await setup.locator(".setup-consents input").first().check();
  await setup.getByRole("button", { name: "Skip sign-in", exact: true }).click();
  for (const step of ["language", "check"]) {
    await page.locator(`#onboarding[data-step="${step}"]`).getByRole("button", { name: "Continue", exact: true }).click();
  }
  await setup.getByRole("button", { name: "Open workbench", exact: true }).click();
  await setup.waitFor({ state: "hidden" });
  await page.locator("#conversation-mode-picker label").filter({ hasText: /^Work$/ }).click();
  await page.locator("#prompt").fill("Locate and edit the fixture file");
  await page.locator("#send").click();

  const approval = page.locator(".approval").filter({ hasText: "fs.edit" });
  await approval.locator(".tool-diff").waitFor();
  assert.match(await approval.innerText(), /-Before\r?\n\+After/);
  assert.equal(await fs.readFile(file, "utf8"), original);
  await approval.locator('[data-approved="true"]').click();
  await page.locator('.dsh-visual-card[data-visual-type="svg"]').waitFor();
  assert.equal(await fs.readFile(file, "utf8"), "title\r\nAfter\r\nend\r\n");
  for (const type of ["bar", "hbar", "line", "donut", "cards", "svg", "source"]) {
    assert.equal(await page.locator(`.dsh-visual-card[data-visual-type="${type}"]`).count(), 1, type);
  }
  await page.locator('.dsh-visual-card[data-visual-type="line"] summary').click();
  assert.match(await page.locator('.dsh-visual-card[data-visual-type="line"] table').innerText(), /End\s+4/);
  assert.equal(await page.locator("#transcript foreignObject").count(), 0);
  await page.locator(".studio-iui").getByText("Review file").waitFor();
  const search = page.locator(".tool-result").filter({ hasText: "fs.search" });
  await search.locator("summary").click();
  assert.match(await search.innerText(), /review\.txt[\s\S]*2 │ Before/);
  await search.getByRole("button", { name: "review.txt" }).click();
  await page.locator("#dialog[open] .artifact-text").waitFor();
  assert.match(await page.locator(".artifact-text").innerText(), /After/);
  await page.keyboard.press("Escape");
  const read = page.locator(".tool-result").filter({ hasText: "fs.read" });
  await read.locator("summary").click();
  assert.match(await read.innerText(), /2 │ Before/);

  await page.locator('[data-action="new"]').first().click();
  await page.locator("#conversation-mode-picker label").filter({ hasText: /^Chat$/ }).click();
  await page.locator("#prompt").fill("Check chat mode");
  await page.locator("#send").click();
  await page.locator('.dsh-visual-card[data-visual-type="svg"]').getByText("Chat diagram").waitFor();
  assert.deepEqual(errors, []);
}

async function main() {
  assert.ok(process.argv[2], "Pass the absolute path to a portable Vesper.exe build");
  const source = path.resolve(process.argv[2]);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-dsh-"));
  const exe = path.join(directory, "Vesper.exe");
  const workspace = path.join(directory, "project");
  const file = path.join(workspace, "review.txt");
  const errors = [], calls = [];
  const provider = startProvider(errors, calls).listen(0, "127.0.0.1");
  await once(provider, "listening");
  await fs.mkdir(workspace);
  await fs.writeFile(file, original);
  await fs.copyFile(source, exe);
  await fs.copyFile(path.join(path.dirname(source), "WebView2Loader.dll"), path.join(directory, "WebView2Loader.dll"));
  await fs.writeFile(path.join(directory, "config.toml"), `[storage]
data_dir = 'data'
[policy]
workspace_root = 'project'
allow_write = true
allow_shell = false
[[providers]]
id = 'fixture'
kind = 'openai'
base_url = 'http://127.0.0.1:${provider.address().port}/v1'
model = 'fixture-model'
api_key_env = 'VESPER_DSH_FIXTURE_KEY'
default = true
`);
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const app = spawn(exe, [], { cwd: directory, windowsHide: true, env: {
    ...process.env, VESPER_DSH_FIXTURE_KEY: "fixture", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  } });
  let browser;
  try {
    const origin = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (await fetch(origin + "/json/version").then(response => response.ok, () => false)) break;
      assert.equal(app.exitCode, null);
      await delay(200);
    }
    browser = await chromium.connectOverCDP(origin, { timeout: 10000 });
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(12000);
    try {
      await exercise(page, file);
    } catch (error) {
      await page.screenshot({ path: path.join(directory, "failure.png") }).catch(() => {});
      console.error({ directory, errors, calls,
        visuals: await page.locator("[data-visual-type]").evaluateAll(nodes => nodes.map(node => node.dataset.visualType)) });
      throw error;
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(calls.map(call => [call.chat, call.replies]),
      [[false, 0], [false, 1], [false, 2], [false, 3], [false, 4], [true, 0]]);
    console.log("Vesper desktop passed: search, paged read, approved CRLF edit, file preview, charts, SVG, IUI and Chat isolation.");
  } finally {
    await browser?.close();
    if (app.exitCode === null) app.kill();
    await new Promise(resolve => provider.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
