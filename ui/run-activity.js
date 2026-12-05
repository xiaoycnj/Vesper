import { element } from "./content.js";
import { t } from "./i18n.js";

const toolLabels = {
  "list_image_models": "activityChooseImage",
  "image_gen": "activityGenerateImage",
  "fs.read": "activityRead",
  "fs.search": "activityRead",
  "fs.write": "activityWrite",
  "fs.edit": "activityWrite",
  "fs.patch.apply": "activityWrite",
  "fs.patch.preview": "activityReview",
  "process.exec": "activityCommand",
  "user.question": "activityApproval",
  "plan.review": "activityApproval",
};

export function activityForEvent(event) {
  if (event.kind === "tool.started") return toolLabels[event.payload.name] ?? "activityTool";
  if (event.kind === "tool.finished") return "activityReview";
  if (event.kind === "turn.started") return "activityPlan";
}

export function createActivityLine() {
  const node = element("div", "run-activity");
  node.setAttribute("role", "status");
  const track = element("div", "run-activity-track");
  node.append(track);
  let task = "activityPlan";
  let shownTask = null;
  let since = -Infinity;
  let mode = "";
  let timer;

  function draw() {
    clearTimeout(timer);
    if (mode === "thinking") {
      show("activityThinking", "thinking");
      return;
    }
    if (mode === "answer") {
      node.dataset.visible = "false";
      return;
    }
    // Leave a frame for a newly inserted line to become visible.
    const delay = 5020 - (performance.now() - since);
    if (!shownTask || (shownTask !== task && delay <= 0)) {
      shownTask = task;
      since = performance.now();
    } else if (shownTask !== task) {
      timer = setTimeout(draw, Math.ceil(delay));
    }
    show(shownTask, "task");
  }

  function show(key, type) {
    const text = t(key);
    node.dataset.visible = "true";
    node.dataset.mode = type;
    if (track.textContent !== text) track.replaceChildren(element("span", "run-activity-label", text));
  }

  return {
    node,
    update(next, nextMode) {
      task = next;
      mode = nextMode;
      draw();
    },
    dispose() { clearTimeout(timer); },
  };
}
