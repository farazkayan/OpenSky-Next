// Corner shapes follow the system, as in Opensky's other windows.
if (!/Mac/.test(navigator.platform))
  document.documentElement.classList.add("win");
const place = (el, left, top, width, height) =>
  Object.assign(el.style, {
    left: left + "px",
    top: top + "px",
    width: width + "px",
    height: height + "px",
  });
function add(action) {
  const el = document.createElement("div");
  el.className = "mark " + action;
  document.body.append(el);
  return el;
}
// A box stands a little outside its target, but never off the screen.
function drawBox(el, x, y, w, h) {
  const edge = 4;
  const left = Math.max(edge, x - 10);
  const top = Math.max(edge, y - 10);
  const right = Math.min(innerWidth - edge, x + w + 10);
  const bottom = Math.min(innerHeight - edge, y + h + 10);
  place(el, left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}
function drawLine(el, x, y, w, h) {
  place(el, x, y, w, h);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.innerHTML = '<line x2="100%" y2="100%"/>';
  el.append(svg);
}
let agentCursor;
function showAgentCursor(s) {
  if (!agentCursor) {
    agentCursor = document.createElement("div");
    agentCursor.className = "agent-cursor";
    agentCursor.append(pointer());
    document.body.append(agentCursor);
  }
  const x = (s.x * innerWidth) / 1000;
  const y = (s.y * innerHeight) / 1000;
  place(agentCursor, x - 10, y - 3, 34, 34);
  agentCursor.classList.toggle("pressed", !!s.pressed);
  agentCursor.style.opacity = "1";
}
sky.on("cursor", showAgentCursor);
sky.on("cursor-hide", () => {
  if (!agentCursor) return;
  agentCursor.classList.remove("pressed");
  agentCursor.style.opacity = "0";
});
sky.on("clear", () => {
  document.querySelectorAll(".mark, .number").forEach((el) => el.remove());
});
sky.on("mark", (s) => {
  if (s.action === "numbers") {
    document.querySelectorAll(".mark, .number").forEach((el) => el.remove());
    for (const [i, { x, y }] of s.points.entries()) {
      const badge = add("number");
      badge.style.left = x + "px";
      badge.style.top = y + "px";
      badge.textContent = String(i + 1);
    }
    return;
  }
  const el = add(s.action);
  const x = (s.x * innerWidth) / 1000;
  const y = (s.y * innerHeight) / 1000;
  if (s.action === "label") {
    place(el, x, y, 0, 0);
    return placeLabel(el, s);
  }
  const w = ((s.w || 0) * innerWidth) / 1000;
  const h = ((s.h || 0) * innerHeight) / 1000;
  if (s.action === "line") drawLine(el, x, y, w, h);
  else if (s.action === "circle") place(el, x, y, w, h);
  else drawBox(el, x, y, w, h);
  if (s.text) placeCaption(el, s.text);
});
