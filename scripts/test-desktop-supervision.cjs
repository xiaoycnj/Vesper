const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.ZF_PLAYWRIGHT_PATH || "playwright");

const baseline = process.argv.includes("--baseline");
const count = 240;

function mockProvider(errors) {
  let nextFile = 0;
  return http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"data":[{"id":"fixture-model"}]}');
      return;
    }
    void (async () => {
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, stream, tools } = JSON.parse(Buffer.concat(chunks));
      const task = messages.findLast(message => message.role === "user")?.content;
      assert.match(task, /Prepare a temporary supervision note/);
      const edited = messages.some(message => message.role === "tool");
      let delta = { content: "Review note created." };
      if (!edited) {
        assert.ok(tools.some(tool => tool.function.name === "fs_write"));
        const file = "review-" + ++nextFile + ".txt";
        delta = { tool_calls: [{ index: 0, id: "fixture-" + nextFile, type: "function",
          function: { name: "fs_write", arguments: JSON.stringify({ path:file, content:"Team fixture\n" }) } }] };
      }
      const finish_reason = edited ? "stop" : "tool_calls";
      if (stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end("data: " + JSON.stringify({choices:[{index:0, delta, finish_reason}]}) + "\n\ndata: [DONE]\n\n");
      } else {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({choices:[{message:{role:"assistant",...delta},finish_reason}]}));
      }
    })().catch(error => {
      errors.push(error.message);
      response.writeHead(500).end('{"error":{"message":"Unexpected model request"}}');
    });
  });
}

async function exercise(page, workspace) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const onboarding = page.locator("#onboarding");
  await onboarding.waitFor({ state:"attached" });
  await page.addInitScript(() => {
    localStorage.setItem("zf.locale","en");
    localStorage.setItem("zf.workbench.pref.featureGuides","false");
    localStorage.setItem("zf-in-dsh/settings-v2",JSON.stringify({showBlank:true}));
  });
  await page.reload();
  await onboarding.locator(".chatgpt-signin").waitFor();
  await onboarding.locator(".setup-consents input").first().check();
  await onboarding.getByRole("button",{name:"Skip sign-in",exact:true}).click();
  for (const step of ["language","check"]) {
    await page.locator(`#onboarding[data-step="${step}"]`).getByRole("button",{name:"Continue",exact:true}).click();
  }
  await onboarding.getByRole("button",{name:"Open workbench",exact:true}).click();
  await onboarding.waitFor({state:"hidden"});

  const fixture = await page.evaluate(async count => {
    let id = 0;
    async function rpc(method, params) {
      const response = await fetch("/rpc",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:++id,method,params})});
      const reply = await response.json();
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    }
    const add = (title, metadata = {}) => rpc("session.create",{title,mode:"work",metadata});
    const first = await add("Test card 000");
    for (let i = 1; i < count-3; i++) await add("Test card " + String(i).padStart(3,"0"));
    const source = await add("Team coordinator");
    const a = await add("Team alpha",{team:{team:"Fixture team",codename:"Alpha"}});
    const b = await add("Team beta",{team:{team:"Fixture team",codename:"Beta"}});
    return { first:first.id, source:source.id, a:a.id, b:b.id };
  }, count);

  await page.locator('[data-action="canvas"]').click();
  const canvas = page.locator("#canvas-dashboard .zf-surface");
  await page.locator("#canvas-dashboard .zf-toolbar").getByText(new RegExp("^" + count + " windows")).waitFor();
  if (baseline) {
    await canvas.getByText("Too many sessions — close some, then reopen the canvas.").waitFor();
    console.log(JSON.stringify({build:"baseline",logicalCards:count,mountedCards:await canvas.locator(".zf-card").count()}));
    return;
  }
  const cards = canvas.locator(".zf-card");
  await cards.first().waitFor();
  const initial = await cards.count();
  assert.ok(initial < count / 4, `expected viewport-sized DOM, got ${initial}`);
  const old = canvas.locator(`[data-zf-session="${fixture.first}"]`);
  assert.equal(await old.count(),0);
  const locator = page.getByRole("searchbox",{name:"Find a session"});
  await locator.fill("Test card 000");
  await locator.press("Enter");
  await old.waitFor();
  const afterJump = await cards.count();
  assert.ok(afterJump < count / 4);
  console.log(JSON.stringify({build:"updated",logicalCards:count,mountedInitially:initial,mountedAfterSearch:afterJump,searchTarget:"Test card 000"}));

  await page.locator('#canvas-dashboard [data-action="exit-canvas"]').click();
  await page.locator('[data-action="dashboard"]').click();
  const dialog = page.locator("#dialog");
  await dialog.getByRole("button",{name:"Team",exact:true}).click();
  await dialog.getByRole("button",{name:"Dispatch to team",exact:true}).click();
  const form = dialog.locator(".supervision-dispatch");
  await form.locator(".choice-trigger").click();
  await form.getByRole("option",{name:"Team coordinator",exact:true}).click();
  await form.locator(`input[value="${fixture.a}"]`).check();
  await form.locator(`input[value="${fixture.b}"]`).check();
  await form.locator("textarea").fill("Prepare a temporary supervision note");
  await form.getByRole("button",{name:"Dispatch to team",exact:true}).click();
  await form.getByText("Dispatched · Team alpha").waitFor();
  await form.getByText("Dispatched · Team beta").waitFor();
  await form.getByRole("button",{name:"Task monitor"}).click();
  const alpha = dialog.locator(".supervision-row").filter({hasText:"Team alpha"});
  const beta = dialog.locator(".supervision-row").filter({hasText:"Team beta"});
  await alpha.getByText("1 pending approvals").waitFor();
  await beta.getByText("1 pending approvals").waitFor();
  async function rpc(method, params) {
    return page.evaluate(async ({ method, params }) => {
      const response = await fetch("/rpc",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
      return response.json();
    },{method,params});
  }
  const scoped = (await rpc("project.supervision",{sessions:[fixture.b]})).result.runs;
  assert.equal(scoped.length,1);
  assert.equal(scoped[0].session_id,fixture.b);
  assert.ok(!["input","output","options","arguments"].some(key=>key in scoped[0]));
  const pending = (await rpc("approval.list",{run_id:scoped[0].id})).result;
  assert.equal(pending.length,1);
  assert.deepEqual((await fs.readdir(workspace)).filter(name=>name.startsWith("review-")),[]);
  await beta.getByRole("button",{name:"Stop run"}).click();
  const stopped = beta.and(dialog.locator('[data-status="cancelled"]'));
  await stopped.getByText("Stopped",{exact:true}).waitFor();
  assert.equal(await stopped.getByRole("button",{name:"Open approvals"}).count(),0);
  assert.deepEqual((await rpc("approval.list",{run_id:scoped[0].id})).result,[]);
  assert.match((await rpc("approval.resolve",{id:pending[0].id,approved:true})).error.message,/approval is not pending/);
  await alpha.getByRole("button",{name:"Open approvals"}).click();
  const approval = page.locator(".approval").filter({hasText:"fs.write"});
  await approval.locator(".tool-diff").waitFor();
  assert.match(await approval.innerText(),/\+Team fixture/);
  await approval.locator('[data-approved="true"]').click();
  await page.locator(".reply").getByText("Review note created.").waitFor();
  const files = (await fs.readdir(workspace)).filter(name=>name.startsWith("review-"));
  assert.equal(files.length,1);
  assert.equal(await fs.readFile(path.join(workspace,files[0]),"utf8"),"Team fixture\n");
  await page.locator('[data-action="dashboard"]').click();
  await alpha.and(dialog.locator('[data-status="completed"]')).waitFor();
  await beta.getByText("Stopped",{exact:true}).waitFor();
  await alpha.getByText("Awaiting sign-off").waitFor();
  await alpha.getByRole("button",{name:"Mark for rework"}).click();
  await alpha.getByText("Needs changes",{exact:true}).waitFor();
  await alpha.getByRole("button",{name:"Accept result"}).click();
  await alpha.getByText("Accepted",{exact:true}).waitFor();
  await dialog.getByRole("button",{name:"Team",exact:true}).click();
  await dialog.getByRole("button",{name:"Task monitor",exact:true}).click();
  await alpha.getByText("Accepted",{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log("Desktop team supervision passed: dispatch, approvals, cancellation, one actual file, rework and saved acceptance.");
}

async function main() {
  assert.ok(process.argv[2],"Pass the portable Vesper.exe path");
  const source = path.resolve(process.argv[2]);
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"vesper-supervision-"));
  const exe = path.join(root,"Vesper.exe"), workspace = path.join(root,"project");
  await fs.mkdir(workspace);
  await fs.copyFile(source,exe);
  await fs.copyFile(path.join(path.dirname(source),"WebView2Loader.dll"),path.join(root,"WebView2Loader.dll"));
  const errors = [];
  const provider = mockProvider(errors).listen(0,"127.0.0.1");
  await once(provider,"listening");
  await fs.writeFile(path.join(root,"config.toml"),`[storage]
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
api_key_env = 'VESPER_SUPERVISION_FIXTURE_KEY'
default = true
`);
  const socket = net.createServer().listen(0,"127.0.0.1");
  await once(socket,"listening");
  const {port} = socket.address();
  await new Promise(resolve=>socket.close(resolve));
  const app = spawn(exe,[],{cwd:root,windowsHide:true,env:{...process.env,VESPER_SUPERVISION_FIXTURE_KEY:"fixture",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});
  let browser;
  try {
    const origin = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (await fetch(origin+"/json/version").then(r=>r.ok,()=>false)) break;
      assert.equal(app.exitCode,null);
      await delay(200);
    }
    browser = await chromium.connectOverCDP(origin,{timeout:10000});
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(16000);
    try { await exercise(page,workspace); }
    catch (error) {
      console.error({root,errors});
      await page.screenshot({path:path.join(root,"failure.png")}).catch(()=>{});
      throw error;
    }
    assert.deepEqual(errors,[]);
  } finally {
    await browser?.close();
    if (app.exitCode === null) app.kill();
    await new Promise(resolve=>provider.close(resolve));
  }
}

main().catch(error=>{console.error(error);process.exitCode=1});
