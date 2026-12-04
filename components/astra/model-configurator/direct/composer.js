// Original AstraAgent studio.js model panel, positioning, popovers and slider,
// plus the provider-scoped list renderer from model-manager.js.
import {elem,svgIcon,modelLogo,chevron,busyButton,actionButton} from "./primitives.js";
import {enhanceSelect} from "/choices.js";
export function createAstraComposer({t,ready,showConnection,showSettings,refreshModels,onChange,openPlanUsage}) {
const $=selector=>document.querySelector(selector);
const state={settings:{models:[]}};
let providerRows=[];
const root=$("#model-pill").closest(".model-wrap");
for(const id of ["provider-select","runtime-model","reasoning-select"]) {
  const field=elem(id==="provider-select"?"select":"input");
  field.id=id;
  if(id!=="provider-select") field.type="hidden";
  root.append(field);
}
const safely=callback=>async event=>{try{await callback(event);}catch(error){console.error(error.message);}};
function saveRuntime(){
  const name=$("#runtime-model").value;
  onChange({provider:$("#provider-select").value,name:name==="AutoRouter"?"":name,
    auto:name==="AutoRouter",reasoning:$("#reasoning-select").value||"default"});
}
// Composer model menu and reasoning control.
const picker=elem('section','model-picker floating-control');picker.id='model-picker';picker.hidden=true;picker.setAttribute('aria-label','选择模型');
const pickerTitle=elem('div','picker-caption','选择模型');const providerLabel=elem('label','picker-provider','API 接入');providerLabel.append($('#provider-select'));picker.append(pickerTitle,providerLabel);
const search=elem('input','model-search');search.placeholder='搜索或输入模型 ID';search.setAttribute('aria-label','搜索或输入模型 ID');search.maxLength=200;picker.append(search);
const modelList=elem('div','picker-models');modelList.setAttribute('role','listbox');modelList.setAttribute('aria-label','模型');picker.append(modelList);
const modelFooter=elem('div','picker-footer');const fetchModels=elem('button','','刷新模型列表');fetchModels.type='button';const modelSettings=elem('button','','接口设置');modelSettings.type='button';modelFooter.append(fetchModels,modelSettings);picker.append(modelFooter);const modelStatus=elem('p','picker-status');modelStatus.setAttribute('role','status');picker.append(modelStatus);document.body.append(picker);
const planUsage=actionButton('', safely(async () => openPlanUsage?.()));
planUsage.hidden=true;
modelFooter.append(planUsage);
const reasoningButton=elem('button','reasoning-pill','默认');reasoningButton.type='button';reasoningButton.id='reasoning-pill';reasoningButton.setAttribute('aria-expanded','false');reasoningButton.setAttribute('aria-controls','reasoning-popover');$('#model-pill').after(reasoningButton);
const reasoningPopover=elem('section','reasoning-popover floating-control');reasoningPopover.id='reasoning-popover';reasoningPopover.hidden=true;reasoningPopover.setAttribute('aria-label','思考强度');
const reasoningTop=elem('div','reasoning-top');reasoningTop.append(svgIcon('tools'));const strengthLabel=elem('strong','','默认');const resetReasoning=elem('button','','↺');resetReasoning.type='button';resetReasoning.setAttribute('aria-label','重置思考强度');reasoningTop.append(strengthLabel,resetReasoning);
const reasoningModel=elem('button','reasoning-model');reasoningModel.type='button';const rail=elem('div','reasoning-rail');const fill=elem('div','reasoning-fill');const ticks=elem('div','reasoning-ticks');for(let i=0;i<8;i++)ticks.append(elem('i'));
const slider=elem('input','reasoning-slider');slider.type='range';slider.min='0';slider.max='7';slider.step='1';slider.setAttribute('aria-label','思考强度');rail.append(fill,ticks,slider);const labels=elem('div','reasoning-labels');labels.append(elem('span','','默认'),elem('span','','最高'));reasoningPopover.append(reasoningTop,reasoningModel,rail,labels);document.body.append(reasoningPopover);
const strengths=['default','none','minimal','low','medium','high','xhigh','max'],strengthNames=['默认','关闭','极低','低','中','高','超高','最高'];let availableModels=[],modelFetch=0;
function chosenModel(){return $('#runtime-model').value.trim()||(providerRows.find(p=>p.id===$('#provider-select').value)||state.settings).model||''}
function syncComposerControls(){const model=chosenModel();$('#model-pill').replaceChildren(modelLogo(model),elem('span','model-name',model||t('chooseModel')),chevron());$('#model-pill').title=model||'选择模型';reasoningModel.textContent=(model||'尚未选择模型')+' ›';const index=Math.max(0,strengths.indexOf($('#reasoning-select').value));slider.value=index;slider.setAttribute('aria-valuetext',strengthNames[index]);strengthLabel.textContent=strengthNames[index];reasoningButton.textContent='思考 · '+strengthNames[index]+' ⌄';rail.style.setProperty('--progress',(index/7*100)+'%');rail.classList.toggle('maxed',index===7);reasoningPopover.classList.toggle('maxed',index===7);reasoningButton.classList.toggle('maxed',index===7)}
function placeControl(panel,anchor){
 const r=anchor.getBoundingClientRect();
 const dialog=panel.parentElement.matches('dialog[open]')?panel.parentElement:null;
 const bounds=dialog?.getBoundingClientRect();
 const left=bounds?bounds.left+dialog.clientLeft:0,top=bounds?bounds.top+dialog.clientTop:0;
 const width=dialog?.clientWidth??innerWidth,height=dialog?.clientHeight??innerHeight;
 panel.style.width=Math.min(panel===picker?310:294,width-24)+'px';
 panel.style.maxHeight=(dialog?Math.max(0,Math.min(420,r.top-top-22)):Math.max(180,Math.min(420,height-24)))+'px';
 panel.style.left=Math.max(12,Math.min(r.right-left-panel.offsetWidth,width-panel.offsetWidth-12))+'px';
 panel.style.top=Math.max(12,r.top-top-panel.offsetHeight-10)+'px';
}
let reasoningTrigger=null;
function closeComposerControls(focus=false){
 const trigger=reasoningTrigger||$('#model-pill');
 picker.hidden=true;
 reasoningPopover.hidden=true;
 reasoningTrigger?.setAttribute('aria-expanded','false');
 reasoningTrigger=null;
 if(reasoningPopover.parentElement!==document.body)document.body.append(reasoningPopover);
 $('#model-pill').setAttribute('aria-expanded','false');
 $('#model-pill').setAttribute('aria-controls',reasoningButton.hidden?'reasoning-popover':'model-picker');
 if(focus)trigger.focus({preventScroll:true});
}
function toggleReasoningControl(trigger){
 const wasOpen=reasoningTrigger===trigger&&!reasoningPopover.hidden;
 closeComposerControls();
 if(wasOpen)return;
 syncComposerControls();
 const host=trigger.closest('dialog[open]')||document.body;
 if(reasoningPopover.parentElement!==host)host.append(reasoningPopover);
 reasoningTrigger=trigger;
 trigger.setAttribute('aria-controls','reasoning-popover');
 trigger.setAttribute('aria-expanded','true');
 reasoningPopover.hidden=false;
 placeControl(reasoningPopover,trigger);
 (slider.disabled?resetReasoning:slider).focus({preventScroll:true});
}
function openModelPicker(){if (!ready()) {showConnection();return;} const wasOpen=!picker.hidden;closeComposerControls();if(wasOpen)return;picker.hidden=false;$('#model-pill').setAttribute('aria-controls','model-picker');$('#model-pill').setAttribute('aria-expanded','true');search.value='';renderModelChoices();placeControl(picker,$('#model-pill'));search.focus({preventScroll:true})}
function useModel(model){
  const selected = providerRows.find(item=>item.id===$('#provider-select').value);
  if (selected?.account_scope && (!model || !selected.models.some(item=>item.id===model))) return;
  if (selected?.id==="zhufeng-community" && model && model!=="AutoRouter" && !selected.models.some(item=>item.id===model)) return;
  $('#runtime-model').value=model;saveRuntime();syncComposerControls();closeComposerControls();$('#model-pill').focus()}
let renderModelChoices;
search.oninput=()=>{renderModelChoices();placeControl(picker,$('#model-pill'))};search.onkeydown=e=>{
  if (e.key==='ArrowDown' || e.key==='ArrowUp') {
    e.preventDefault();
    const choices=modelList.querySelectorAll('button:not(:disabled)');
    (e.key==='ArrowDown'?choices[0]:choices[choices.length-1])?.focus();
  } else if(e.key==='Enter' && search.value.trim()) {
    e.preventDefault();
    const match=[...modelList.querySelectorAll('button')].find(button=>button.dataset.modelId===search.value.trim());
    (match || modelList.querySelector('.model-choice[data-match]'))?.click();
  }
};
modelList.addEventListener('keydown',event=>{
  if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
  event.preventDefault();
  const entries=[...modelList.querySelectorAll('button:not(:disabled)')];
  const current=entries.indexOf(document.activeElement);
  const next=event.key==='Home'?0:event.key==='End'?entries.length-1:
    (current+(event.key==='ArrowDown'?1:-1)+entries.length)%entries.length;
  entries[next]?.focus();
});
$('#model-pill').onclick=openModelPicker;$('#model-pill').setAttribute('aria-controls','model-picker');$('#model-pill').setAttribute('aria-expanded','false');
reasoningButton.onclick=()=>toggleReasoningControl(reasoningButton);
slider.oninput=()=>{$('#reasoning-select').value=strengths[Number(slider.value)];saveRuntime();syncComposerControls()};resetReasoning.onclick=()=>{$('#reasoning-select').value='default';saveRuntime();syncComposerControls()};reasoningModel.onclick=openModelPicker;
modelSettings.onclick=()=>{closeComposerControls();showSettings()};
fetchModels.onclick=safely(async()=>{const generation=++modelFetch,pid=$('#provider-select').value;busyButton(fetchModels,true,'读取中…');modelStatus.textContent='';try{const result=await refreshModels(pid);if(generation!==modelFetch||pid!==$('#provider-select').value)return;availableModels=result.models;renderModelChoices();modelStatus.textContent='已读取 '+result.models.length+' 个模型';placeControl(picker,$('#model-pill'))}catch(e){modelStatus.textContent=e.message}finally{busyButton(fetchModels,false)}});
$('#provider-select').addEventListener('change',()=>{
  availableModels=[];
  ++modelFetch;
  $('#runtime-model').value='';
  search.value='';
  modelStatus.textContent='';
  renderModelChoices();
  placeControl(picker,$('#model-pill'));
});
$('#runtime-model').addEventListener('change',syncComposerControls);$('#reasoning-select').addEventListener('change',syncComposerControls);
document.addEventListener('pointerdown',e=>{if(!e.target.closest('.floating-control,#model-pill,#reasoning-pill,[data-reasoning-trigger]'))closeComposerControls()});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&(!picker.hidden||!reasoningPopover.hidden)){e.preventDefault();e.stopImmediatePropagation();closeComposerControls(true)}},true);window.addEventListener('resize',()=>closeComposerControls());document.addEventListener('scroll',event=>{
  if (event.target.closest?.('.floating-control')) return;
  if (!picker.hidden) placeControl(picker,$('#model-pill'));
  if (!reasoningPopover.hidden && reasoningTrigger) placeControl(reasoningPopover,reasoningTrigger);
},true);
function selectedModelCatalog() {
  return (
    (
      providerRows.find((p) => p.id === $("#provider-select").value) ||
      state.settings
    ).models || []
  );
}
function friendlyModelName(id) {
  return selectedModelCatalog().find((m) => m.id === id)?.name || id;
}
// experience.js uses the model pill as a single entry to the reasoning and model panels.
reasoningButton.hidden=true;
$('#model-pill').setAttribute('aria-controls','reasoning-popover');
reasoningModel.setAttribute('aria-controls','model-picker');
const previousSyncComposer=syncComposerControls;
syncComposerControls=function(){
  previousSyncComposer();
  const index=Math.max(0,strengths.indexOf($('#reasoning-select').value));
  const model=chosenModel();
  $('#model-pill').replaceChildren(modelLogo(model),elem('span','model-name',model||t('chooseModel')),
    elem('span','model-strength',strengthNames[index]),chevron());
  $('#model-pill').classList.toggle('maxed',index===7);
};
function openReasoning(){
  if (!ready()) {showConnection();return;}
  toggleReasoningControl($('#model-pill'));
}
$('#model-pill').onclick=openReasoning;
reasoningModel.onclick=openModelPicker;
const previousManagerSync = syncComposerControls;
syncComposerControls = function () {
  previousManagerSync();
  const id = chosenModel(),
    name = friendlyModelName(id);
  const unavailable = state.settings.unavailable && !$("#provider-select").value;
  const label = $("#model-pill .model-name");
  if (label) label.textContent = unavailable ? t("chatgptSelectModel") : name || "选择模型";
  reasoningModel.replaceChildren(
    modelLogo(id),
    elem("span", name ? "model-display-name" : "", name || "选择模型"),
    chevron(),
  );
  reasoningModel.title = id;
  const selected=selectedModelCatalog().find(model=>model.id===id);
  slider.disabled=!id || id==="AutoRouter" || $("#provider-select").value==="zhufeng-community" || selected?.reasoning===false;
  if (slider.disabled) slider.title="此模型线路未开放思考强度";
  else slider.removeAttribute("title");
};
renderModelChoices = function () {
  modelList.replaceChildren();
  const config =
      providerRows.find((p) => p.id === $("#provider-select").value) ||
      state.settings,
    current = chosenModel(),
    query = search.value.trim().toLowerCase();
  if (config.unavailable) {
    planUsage.hidden = true;
    fetchModels.disabled = true;
    modelList.append(elem('p', 'picker-status', t('chatgptSelectModel')));
    return;
  }
  fetchModels.disabled = false;
  planUsage.hidden = !config.account_scope;
  planUsage.textContent = t('chatgptUsage');
  const candidates = config.account_scope ? config.models.map(model => model.id) : [
    ...new Set(
      [
        config.model,
        current === 'AutoRouter' ? '' : current,
        ...(config.models || []).map((m) => m.id),
        ...availableModels,
      ].filter(Boolean),
    ),
  ];
  const fallback = actionButton("", () => useModel(""), "model-choice");
  fallback.dataset.modelId = config.model || "";
  fallback.setAttribute("role", "option");
  fallback.setAttribute("aria-selected", String(!$("#runtime-model").value));
  const d = elem("span", "", "默认");
  d.append(
    elem("small", "", friendlyModelName(config.model) || "使用接口默认模型"),
  );
  fallback.append(
    modelLogo(config.model),
    d,
    elem("span", "checkmark", !$("#runtime-model").value ? "✓" : ""),
  );
  if (!query && !config.account_scope) modelList.append(fallback);
  for (const id of candidates.filter((id) =>
    (id + " " + friendlyModelName(id)).toLowerCase().includes(query),
  )) {
    const button = actionButton("", () => useModel(id), "model-choice");
    button.dataset.modelId = id;
    button.dataset.match = '';
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(current === id));
    const label = elem("span", "model-display-name", friendlyModelName(id));
    if (friendlyModelName(id) !== id) label.append(elem("small", "", id));
    button.append(
      modelLogo(id),
      label,
      elem("span", "checkmark", current === id ? "✓" : ""),
    );
    modelList.append(button);
  }
  const automatic = actionButton("", () => useModel("AutoRouter"), "model-choice");
  automatic.dataset.modelId="AutoRouter";
  automatic.setAttribute("role","option");
  automatic.setAttribute("aria-selected",String(current==="AutoRouter"));
  automatic.append(svgIcon("review"),elem("span","model-display-name",t("autoRouter")),elem("span","checkmark",current==="AutoRouter"?"✓":""));
  if (!config.account_scope && (!query || "autorouter".includes(query))) modelList.prepend(automatic);
  if (!config.account_scope && config.id!=="zhufeng-community" && query && !candidates.some((id) => id.toLowerCase() === query)) {
    const custom = actionButton(
      "使用模型 ID：" + search.value.trim(),
      () => useModel(search.value.trim()),
      "model-choice custom-model",
    );
    custom.dataset.modelId = search.value.trim();
    custom.prepend(modelLogo(search.value));
    modelList.append(custom);
  }
};

enhanceSelect($("#provider-select"));
function sync(providers,selection) {
  const oldProvider=$("#provider-select").value;
  providerRows=providers;
  state.settings=providers.find(item=>item.default)||{models:[]};
  const stalePlan=selection.provider?.startsWith("chatgpt-") && !providers.some(item=>item.id===selection.provider);
  if (stalePlan) state.settings={models:[], unavailable:true};
  const active=providers.find(item=>item.id===selection.provider)||state.settings;
  const control=$("#provider-select");
  if ([...control.options].map(item=>item.value+":"+item.text).join("|")!==providers.map(item=>item.id+":"+item.name).join("|")) {
    control.replaceChildren(...providers.map(item=>new Option(item.name,item.id)));
  }
  control.querySelector('option[value=""]')?.remove();
  if (stalePlan) {
    const placeholder=new Option(t("chatgptSelectModel"), "");
    placeholder.disabled=true;
    control.prepend(placeholder);
  }
  control.value=active.id||"";
  if (oldProvider!==control.value) availableModels=[];
  $("#runtime-model").value=selection.auto?"AutoRouter":selection.name||"";
  $("#reasoning-select").value=selection.reasoning||"default";
  if (picker.hidden) search.value="";
  syncComposerControls();
}
return {sync,close:closeComposerControls};
}
