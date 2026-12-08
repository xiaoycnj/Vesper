const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {execFileSync} = require("node:child_process");
const {once} = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {setTimeout: delay} = require("node:timers/promises");
const {chromium} = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

const project = path.resolve(__dirname,"..");
const binary = path.resolve(process.argv[2] || path.join(project,"target/release/zf-desktop.exe"));
const output = path.join(project,"target/chat-ui-validation");

async function closeWindow(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    execFileSync("powershell.exe",["-NoProfile","-Command",
      "$p=Get-Process -Id "+child.pid+" -ErrorAction SilentlyContinue; if($p){[void]$p.CloseMainWindow()}"],
      {windowsHide:true,timeout:5000,stdio:"ignore"});
  } catch {}
  for (let attempt=0;attempt<40 && child.exitCode===null;attempt++) await delay(100);
  if (child.exitCode===null) child.kill();
}

async function main() {
  console.log("Chat UI fixture: preparing isolated app");
  await fs.mkdir(output,{recursive:true});
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"vesper-chat-ui-"));
  const appDir = path.join(root,"app"), dataDir = path.join(root,"data"), workspace = path.join(root,"workspace");
  await Promise.all([fs.mkdir(appDir),fs.mkdir(dataDir),fs.mkdir(workspace)]);
  const exe = path.join(appDir,"Vesper.exe");
  await fs.copyFile(binary,exe);
  await fs.copyFile(path.join(project,"WebView2Loader.dll"),path.join(appDir,"WebView2Loader.dll"));

  const reply = Array.from({length:24},(_,index)=>
    `第${index+1}段：这是用于检查长回复阅读密度、滚动跟随和回到底部控件的本地模拟内容。`)
    .join("\n\n");
  const provider = http.createServer(async (request,response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({data:[{id:"fixture-chat"}]}));
      return;
    }
    assert.equal(request.method,"POST");
    assert.equal(request.url,"/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.stream,true);
    const frames = [...reply.matchAll(/.{1,120}/gs)].map(match =>
      `data: ${JSON.stringify({choices:[{index:0,delta:{content:match[0]},finish_reason:null}]})}\n\n`);
    response.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache"});
    for (const frame of frames) {
      response.write(frame);
      await delay(3);
    }
    response.end(`data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:"stop"}]})}\n\ndata: [DONE]\n\n`);
  }).listen(0,"127.0.0.1");
  await once(provider,"listening");

  const config = path.join(root,"config.toml");
  await fs.writeFile(config,`[storage]\ndata_dir = ${JSON.stringify(dataDir)}\n[policy]\nworkspace_root = ${JSON.stringify(workspace)}\nallow_write = true\nallow_shell = false\n[[providers]]\nid = 'fixture'\nkind = 'openai'\nbase_url = 'http://127.0.0.1:${provider.address().port}/v1'\nmodel = 'fixture-chat'\napi_key_env = 'ZF_CHAT_UI_FIXTURE_KEY'\ndefault = true\n`);

  const portProbe = http.createServer().listen(0,"127.0.0.1");
  await once(portProbe,"listening");
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(exe,["--config",config],{cwd:root,windowsHide:true,env:{...process.env,
    ZF_CHAT_UI_FIXTURE_KEY:"fixture-only",WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --lang=zh-CN --disable-background-timer-throttling`}});
  child.on("error",error=>console.error("Vesper launch error:",error.message));
  child.on("exit",(code,signal)=>console.log("Chat UI fixture: Vesper exited",{code,signal}));
  child.stderr?.on("data",chunk=>process.stderr.write(chunk));
  let browser;
  const keepAlive = setInterval(()=>{},1000);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await fetch(origin+"/json/version").then(response=>response.ok,()=>false)) { ready = true; break; }
      assert.equal(child.exitCode,null,"Vesper exited before opening WebView2");
      await delay(150);
    }
    assert.ok(ready,"Vesper WebView2 debug endpoint did not appear");
    console.log("Chat UI fixture: connecting to WebView2");
    browser = await chromium.connectOverCDP(origin,{timeout:15000});
    browser.on("disconnected",()=>console.error("Chat UI fixture: WebView2 CDP disconnected"));
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror",error=>errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem("zf.locale","zh-CN");
      localStorage.setItem("zf.workbench.pref.featureGuides","false");
      localStorage.setItem("zf.workbench.pref.theme",JSON.stringify("light"));
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
        writeText:async text=>localStorage.setItem("fixture.copied",text),
      }});
    });
    await page.reload();
    const onboarding = page.locator("#onboarding");
    await onboarding.waitFor({state:"visible"});
    await onboarding.getByRole("checkbox",{name:/我已阅读/}).check();
    await onboarding.getByRole("button",{name:"跳过登录",exact:true}).click();
    await onboarding.locator(".setup-language + .choice-trigger").click();
    await page.getByRole("option",{name:"简体中文",exact:true}).click();
    await onboarding.getByRole("button",{name:"继续",exact:true}).click();
    await page.waitForFunction(() => {
      const button = document.querySelector("#onboarding[data-step='check'] .setup-actions .primary-button");
      return button && !button.disabled;
    });
    await onboarding.getByRole("button",{name:"继续",exact:true}).click();
    await onboarding.locator(".setup-assistant-name input").fill("UI Fixture");
    await onboarding.getByRole("button",{name:"进入工作台",exact:true}).click();
    await onboarding.waitFor({state:"hidden",timeout:60000});
    await page.getByRole("button",{name:"内核已连接",exact:true}).waitFor({timeout:60000});
    console.log("Chat UI fixture: workbench ready");
    await page.locator("#status-dialog[open]").locator(".status-close").click().catch(()=>{});

    const prompt = page.locator("#prompt");
    console.log("Chat UI fixture: checking composer resize");
    const initialHeight = await prompt.evaluate(node=>node.getBoundingClientRect().height);
    await prompt.fill(Array.from({length:7},(_,index)=>`第${index+1}行输入`).join("\n"));
    const expandedHeight = await prompt.evaluate(node=>node.getBoundingClientRect().height);
    assert.ok(expandedHeight > initialHeight+40,`textarea did not grow: ${initialHeight} -> ${expandedHeight}`);
    await prompt.fill("请给我一份较长的阅读示例");
    await prompt.press("Enter");
    console.log("Chat UI fixture: waiting for SSE completion");
    await page.locator(".reply").getByText("第24段：这是用于检查长回复阅读密度、滚动跟随和回到底部控件的本地模拟内容。",{exact:true}).waitFor();
    console.log("Chat UI fixture: streamed answer ready");

    const jump = page.locator("#jump-latest");
    console.log("Chat UI fixture: checking latest-message control");
    await page.locator("#viewport").evaluate(node=>{node.scrollTop=0;node.dispatchEvent(new Event("scroll"));});
    await jump.waitFor({state:"visible"});
    await jump.click();
    await jump.waitFor({state:"hidden"});
    console.log("Chat UI fixture: checking prompt copy");
    await page.locator(".run-actions").getByRole("button",{name:"复制提问",exact:true}).click();
    await page.waitForFunction(()=>localStorage.getItem("fixture.copied") === "请给我一份较长的阅读示例");

    const contentSize = await page.locator(".reply").first().evaluate(node=>getComputedStyle(node).fontSize);
    console.log("Chat UI fixture: checking themes and viewport sizes");
    for (const theme of ["dark","light"]) {
      await page.setViewportSize({width:1280,height:900});
      await page.locator(".rail").getByRole("button",{name:"设置",exact:true}).click();
      const appearance = page.locator("#dialog");
      await appearance.getByRole("button",{name:"外观",exact:true}).click();
      await appearance.locator(`.appearance-swatch[data-mode="${theme}"]`).click();
      assert.equal(await page.locator("html").getAttribute("data-theme"),theme);
      assert.equal(await page.locator(".reply").first().evaluate(node=>getComputedStyle(node).fontSize),contentSize);
      for (const width of [1280,390]) {
        await page.setViewportSize({width,height:900});
        console.log("Chat UI fixture: checking width",width);
        await page.waitForTimeout(120);
        const overflow = await page.evaluate(() => {
          const workspace = document.querySelector(".workspace");
          const viewport = document.querySelector("#viewport");
          const composer = document.querySelector("#composer");
          return {workspace:workspace.scrollWidth>workspace.clientWidth,
            viewport:viewport.scrollWidth>viewport.clientWidth,composer:composer.scrollWidth>composer.clientWidth};
        });
        assert.deepEqual(overflow,{workspace:false,viewport:false,composer:false},`${theme}/${width}: ${JSON.stringify(overflow)}`);
      }
      await appearance.locator(".dialog-head [data-action='close-dialog']").click();
      if (theme === "dark") {
        for (const width of [1280,390]) {
          await page.setViewportSize({width,height:900});
          await page.screenshot({path:path.join(output,`chat-${width}-${theme}.png`),animations:"disabled"});
        }
      }
    }
    assert.deepEqual(errors,[]);
    console.log("Chat UI passed: streamed long answer, auto-growing composer, copy prompt, jump to latest, light/dark rendering and wide/narrow viewport overflow checks.");
  } catch (error) {
    try {
      const debugBrowser = browser?.contexts()[0];
      const page = debugBrowser?.pages()[0];
      await page?.screenshot({path:path.join(output,"failure.png")});
      await fs.writeFile(path.join(output,"failure.txt"),await page?.locator("body").innerText() ?? "No active page");
    } catch {}
    console.error("Chat UI fixture failed:",root,error);
    throw error;
  } finally {
    await browser?.close().catch(()=>{});
    await closeWindow(child);
    provider.closeAllConnections();
    provider.close(error=>{if(error) console.error("Chat fixture server close:",error.message);});
    console.log("Chat UI fixture retained for inspection:",root);
    clearInterval(keepAlive);
  }
}

main().then(()=>process.exit(0),error=>{console.error(error);process.exit(1);});
