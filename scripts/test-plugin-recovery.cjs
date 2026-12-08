const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

const source = process.argv[2];
assert.ok(source, "Pass the candidate Vesper.exe path");
const draft = {
  id:"fixture.client", name:"Fixture client extension", description:"Desktop recovery test fixture",
  client:{
    accent:"#226666",
    shortcuts:[{label:"Fixture shortcut",prompt:"Fixture prompt"}],
    panels:[{title:"Fixture panel",body:"Fixture panel content"}],
  },
};

async function mockCompletion(request, response) {
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.method, "POST");
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const {messages, tools, stream} = JSON.parse(Buffer.concat(chunks));
  assert.match(messages.findLast(item => item.role === "user").content, /Create the fixture plugin/);
  const toolResult = messages.findLast(item => item.role === "tool");
  let delta;
  if (toolResult) {
    delta = {content:"Fixture model has finished."};
  } else {
    assert.ok(tools.some(tool => tool.function.name === "plugin_create"));
    delta = {tool_calls:[{index:0,id:"fixture-plugin-create",type:"function",
      function:{name:"plugin_create",arguments:JSON.stringify(draft)}}]};
  }
  const finish_reason = toolResult ? "stop" : "tool_calls";
  if (stream) {
    response.writeHead(200, {"content-type":"text/event-stream"});
    response.end(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason}]})}\n\ndata: [DONE]\n\n`);
  } else {
    response.writeHead(200, {"content-type":"application/json"});
    response.end(JSON.stringify({choices:[{message:{role:"assistant",...delta},finish_reason}]}));
  }
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-plugin-recovery-"));
  const appDir = path.join(root, "app");
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  await Promise.all([fs.mkdir(appDir), fs.mkdir(dataDir), fs.mkdir(workspace)]);
  const exe = path.join(appDir, "Vesper.exe");
  await fs.copyFile(path.resolve(source), exe);
  await fs.copyFile(path.join(path.dirname(path.resolve(source)), "WebView2Loader.dll"), path.join(appDir, "WebView2Loader.dll"));
  const keep = path.join(dataDir, "keep-fixture.txt");
  await fs.writeFile(keep, "preserve me\n");

  const requests = [];
  const providerErrors = [];
  const provider = http.createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({data:[{id:"fixture-model"}]}));
      return;
    }
    try {
      await mockCompletion(request, response);
    } catch (error) {
      providerErrors.push(error.message);
      response.writeHead(500, {"content-type":"application/json"}).end(JSON.stringify({error:{message:"Unexpected fixture request"}}));
    }
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const config = path.join(root, "config.toml");
  const configText = `[storage]\ndata_dir = ${JSON.stringify(dataDir)}\n[policy]\nworkspace_root = ${JSON.stringify(workspace)}\nallow_write = true\nallow_shell = false\n[[providers]]\nid = 'fixture'\nkind = 'openai'\nbase_url = 'http://127.0.0.1:${provider.address().port}/v1'\nmodel = 'fixture-model'\napi_key_env = 'ZF_RECOVERY_FIXTURE_KEY'\ndefault = true\n`;
  await fs.writeFile(config, configText);

  const socket = http.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const debugUrl = `http://127.0.0.1:${port}`;
  const args = ["--config", config];
  const app = spawn(exe, args, {cwd:root, windowsHide:true, env:{...process.env, ZF_RECOVERY_FIXTURE_KEY:"fixture-only",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --lang=zh-CN --disable-background-timer-throttling`}});
  let browser;

  async function waitForDebug() {
    for (let i = 0; i < 150; i++) {
      const ready = await fetch(`${debugUrl}/json/list`, {signal:AbortSignal.timeout(1000)}).then(async reply => {
        if (!reply.ok) return false;
        const targets = await reply.json();
        return Array.isArray(targets) && targets.some(target => target.type === "page" && target.webSocketDebuggerUrl);
      }).catch(() => false);
      if (ready) return;
      await delay(150);
    }
    throw new Error("Vesper WebView2 page target did not become ready");
  }

  async function rpc(page, method, params = {}) {
    return page.evaluate(async ([rpcMethod, rpcParams]) => {
      const reply = await fetch("/rpc", {method:"POST", headers:{"content-type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:rpcMethod,params:rpcParams})}).then(response => response.json());
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    }, [method, params]);
  }

  async function connect() {
    let lastError;
    for (let attempt = 0; attempt < 20; attempt++) {
      await waitForDebug();
      try {
        browser = await chromium.connectOverCDP(debugUrl, {timeout:5000});
        const page = browser.contexts()[0]?.pages()[0];
        if (!page) throw new Error("Vesper WebView2 connected without a page");
        page.setDefaultTimeout(15000);
        return page;
      } catch (error) {
        lastError = error;
        await browser?.close().catch(() => {});
        browser = null;
        await delay(300);
      }
    }
    throw lastError || new Error("Could not connect to Vesper WebView2");
  }

  async function terminateRestartedInstance() {
    const command = `
      $ErrorActionPreference = 'Stop'
      Get-Process -Name Vesper -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $env:VESPER_SMOKE_EXE } |
        ForEach-Object { Stop-Process -InputObject $_ -Force }
      exit 0
    `;
    const encoded = Buffer.from(command,"utf16le").toString("base64");
    execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", encoded], {
      env:{...process.env,VESPER_SMOKE_EXE:exe}, windowsHide:true, timeout:10000, stdio:["ignore","ignore","pipe"],
    });
  }

  try {
    let page = await connect();
    await page.addInitScript(() => {
      localStorage.setItem("zf.locale", "zh-CN");
      localStorage.setItem("zf.workbench.pref.featureGuides", "false");
    });
    await page.reload();
    const onboarding = page.locator("#onboarding");
    await onboarding.waitFor({state:"visible"});
    await onboarding.getByRole("checkbox", {name:/我已阅读/}).check();
    await onboarding.getByRole("button", {name:"跳过登录", exact:true}).click();
    await onboarding.locator(".setup-language + .choice-trigger").click();
    await page.getByRole("option", {name:"简体中文", exact:true}).click();
    const theme = onboarding.locator(".setup-swatch").filter({hasText:"晶雾浅色"});
    await theme.waitFor();
    const continueButton = onboarding.getByRole("button", {name:"继续", exact:true});
    await continueButton.click();
    await page.waitForFunction(() => {
      const next = document.querySelector("#onboarding[data-step='check'] .setup-actions .primary-button");
      return next && !next.disabled;
    });
    await continueButton.click();
    await onboarding.locator(".setup-assistant-name input").fill("Recovery Fixture");
    await onboarding.getByRole("button", {name:"进入工作台", exact:true}).click();
    await onboarding.waitFor({state:"hidden", timeout:60000});
    await rpc(page, "desktop.start", { ZF_RECOVERY_FIXTURE_KEY: "fixture-only" });
    await rpc(page, "kernel.health");

    const archive = path.join(workspace,"plugins","market",`${draft.id}.zplug`);
    const newConversation = page.locator(".new-chat");
    const prompt = page.locator("#prompt");
    async function requestDraft(approve) {
      await newConversation.click();
      await page.locator('#conversation-mode-picker input[value="work"] + span').click();
      await prompt.fill("Create the fixture plugin");
      await prompt.press("Enter");
      const approval = page.locator(".approval").filter({hasText:"plugin.create"});
      await approval.waitFor();
      await assert.rejects(fs.stat(archive), {code:"ENOENT"});
      await approval.locator(`[data-approved="${approve}"]`).click();
      await page.locator(".reply").getByText("Fixture model has finished.",{exact:true}).waitFor();
    }
    await requestDraft(false);
    await assert.rejects(fs.stat(archive), {code:"ENOENT"});
    await requestDraft(true);
    assert.ok((await fs.stat(archive)).size > 0);
    assert.deepEqual((await rpc(page,"plugin.market.list")).installed, []);
    const result = page.locator("details.tool-result").filter({hasText:"plugin.create"});
    await result.locator("summary").click();
    await result.getByRole("button",{name:"在插件市场审阅草稿"}).click();
    const review = page.locator(".plugin-review");
    await review.getByText(/Fixture panel content/).waitFor();
    const consent = review.getByRole("checkbox", {name:/允许此插件添加客户端/});
    assert.equal(await consent.isChecked(),false);
    assert.deepEqual(await rpc(page,"plugin.clientExtensions"), []);
    await consent.check();
    await review.getByRole("button",{name:"确认安装",exact:true}).click();
    await page.getByRole("button",{name:"停用客户端扩展",exact:true}).waitFor();
    await page.locator('#dialog [data-action="close-dialog"]').click();
    await newConversation.click();
    const shortcut = page.getByRole("button",{name:"Fixture shortcut",exact:true});
    await page.locator(".client-plugin-panel").getByText("Fixture panel content",{exact:true}).waitFor();
    await shortcut.click();
    assert.equal(await prompt.inputValue(),"Fixture prompt");
    assert.equal(await page.locator("#welcome").evaluate(node => node.style.getPropertyValue("--plugin-accent")),draft.client.accent);
    assert.deepEqual(providerErrors,[]);
    const completions = () => requests.filter(request => request.startsWith("POST ")).length;
    const postsBeforeRecovery = completions();
    assert.ok(postsBeforeRecovery >= 2);

    const session = await rpc(page, "session.create", {title:"Preserved recovery fixture", mode:"work", metadata:{fixture:true}});
    await fs.writeFile(path.join(dataDir, "plugin-recovery.json"), JSON.stringify({disabled:false,oobe_required:false,active:{},failures:["fixture.python"]}));
    await page.reload();
    await page.getByRole("heading", {name:"检测到插件异常", exact:true}).waitFor();
    await page.getByText(/fixture\.python/).waitFor();
    await page.getByRole("button", {name:"不加载插件并重启", exact:true}).click();
    await browser.close();
    browser = null;

    for (let i = 0; i < 300 && app.exitCode === null; i++) await delay(100);
    assert.notEqual(app.exitCode, null, "original Vesper process did not exit for safe restart");
    for (let i = 0; i < 100; i++) {
      const available = await fetch(`${debugUrl}/json/version`, {signal:AbortSignal.timeout(1000)}).then(reply => reply.ok, () => false);
      if (!available) break;
      await delay(100);
    }
    page = await connect();
    const newOnboarding = page.locator("#onboarding");
    await newOnboarding.waitFor({state:"visible", timeout:60000});
    const recovery = await rpc(page, "plugin.recovery.status");
    assert.equal(recovery.disabled, true);
    assert.equal(recovery.oobe_required, true);
    assert.deepEqual(recovery.failures, ["fixture.python"]);
    const plugins = await rpc(page, "plugin.list");
    assert.equal(plugins.safe_mode, true);
    assert.deepEqual(await rpc(page,"plugin.clientExtensions"), []);
    assert.equal((await rpc(page,"plugin.market.list")).installed[0].grant_client, false);
    assert.ok((await fs.stat(archive)).size > 0);
    const preserved = await rpc(page, "session.get", {id:session.id});
    assert.equal(preserved.title, "Preserved recovery fixture");
    assert.equal(await fs.readFile(keep, "utf8"), "preserve me\n");
    assert.equal(await fs.readFile(config, "utf8"), configText);
    assert.equal(completions(), postsBeforeRecovery, "safe restart must not send model requests");
    console.log("Plugin creation and recovery UI passed: draft denied, approved, reviewed and activated; safe restart disabled plugins, reopened OOBE and preserved session/config/files.");
  } finally {
    await browser?.close().catch(() => {});
    try {
      await terminateRestartedInstance();
    } finally {
      if (app.exitCode === null) app.kill();
      await new Promise(resolve => provider.close(resolve));
    }
    await delay(300);
    const [resolvedRoot, resolvedTemp] = await Promise.all([fs.realpath(root),fs.realpath(os.tmpdir())]);
    assert.equal(path.dirname(resolvedRoot),resolvedTemp);
    assert.ok(path.basename(resolvedRoot).startsWith("vesper-plugin-recovery-"));
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await fs.rm(resolvedRoot, {recursive:true, force:true, maxRetries:2, retryDelay:250});
        break;
      } catch (error) {
        if (attempt === 7) throw error;
        await delay(500);
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
