const $ = id => document.getElementById(id);
const main = document.querySelector("main");
const mobile = matchMedia("(max-width: 800px)");
const question = $("question");
const messages = $("messages");
const login = $("login");
const counts = new Intl.NumberFormat("zh-CN");
let token = "";
let sites = [];
let site;
let run;
let query;
let loading = false;

function element(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text != null) item.textContent = text;
  return item;
}

function icon(id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#icon-" + id);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function sidebar(open) {
  $("sidebar").hidden = !open;
  $("toggle").setAttribute("aria-expanded", String(open));
  main.inert = mobile.matches && open;
  $("backdrop").hidden = !main.inert;
  if (main.inert) $("close-sidebar").focus();
}

function closeDrawer() {
  if (mobile.matches) {
    sidebar(false);
    $("toggle").focus();
  }
}

sidebar(!mobile.matches);
mobile.addEventListener("change", () => sidebar(!mobile.matches));
$("toggle").onclick = () => sidebar($("sidebar").hidden);
$("close-sidebar").onclick = $("backdrop").onclick = closeDrawer;
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && main.inert && !login.open) closeDrawer();
});
$("help-button").onclick = () => $("help").showModal();

function controls() {
  $("send").disabled = !run || !!query || loading || !question.value.trim();
  question.disabled = !run || loading;
  $("site").disabled = !sites.length || loading;
  $("runs").inert = loading;
  $("new-chat").disabled = !run || loading;
  $("refresh").disabled = loading || !!query;
  $("refresh").classList.toggle("loading", loading);
  $("credentials").querySelector("button").disabled = loading;
  $("retry").disabled = loading;
}

function notice(title, text) {
  $("welcome").hidden = messages.hidden = true;
  $("notice").hidden = false;
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  $("retry").hidden = false;
}

function resetConversation() {
  query?.abort();
  query = undefined;
  question.value = "";
  messages.replaceChildren();
  messages.hidden = $("notice").hidden = true;
  $("welcome").hidden = !run;
  $("stream").scrollTop = 0;
  controls();
}

function suggest(text, symbol) {
  const button = element("button", symbol);
  button.append(icon(symbol), element("span", "", text), icon("choose"));
  button.onclick = () => ask(text);
  return button;
}

function welcome() {
  $("as-of").textContent = run.asOf;
  $("source").textContent = run.source;
  const metrics = [
    [run.partCount, "零件记录"],
    [run.taskCount, "排产任务"],
    [run.machineCount, "已排设备"],
  ];
  $("metrics").replaceChildren(...metrics.map(([value, name]) => {
    const row = element("li");
    row.append(element("strong", "", counts.format(value)), name);
    return row;
  }));
  const part = "零件 " + run.examplePart + " 的排产明细";
  const device = "设备 " + run.exampleMachine + " 排了哪些任务？";
  const compare = site.runs.indexOf(run) < site.runs.length - 1;
  $("examples").replaceChildren(element("li", "", part), element("li", "", device));
  $("suggestions").replaceChildren(
    suggest("本次排产概况", "summary"),
    suggest("哪些订单预计延期？", "delay"),
    suggest("哪些设备排的任务最多？", "device"),
    compare ? suggest("与上次排产相比有什么变化？", "compare") : suggest(part, "part"),
  );
}

function selectRun(nextSite, nextRun) {
  const changed = site?.id !== nextSite?.id || run?.id !== nextRun?.id || run?.asOf !== nextRun?.asOf;
  site = nextSite;
  run = nextRun;
  if (changed) resetConversation();
  $("scope").textContent = site?.name ?? "";
  $("batch").replaceChildren();
  $("batch").title = "";
  $("runs").replaceChildren();
  $("examples").replaceChildren();
  $("site").value = site?.id ?? "";
  if (!run) {
    $("as-of").textContent = $("source").textContent = "";
    $("metrics").replaceChildren();
    $("suggestions").replaceChildren();
    notice("暂无排产批次", "请在排产数据导入后刷新，或切换厂区。");
    return;
  }
  const caption = run.id + " · " + run.asOf;
  $("batch").append(icon("layers"), element("span", "", caption));
  $("batch").title = caption;
  site.runs.forEach((item, index) => {
    const button = element("button", "run");
    button.title = [item.asOf, item.id, item.source].join(" · ");
    button.setAttribute("aria-pressed", String(item === run));
    button.append(icon("layers"), element("span", "date", item.asOf), element("span", "id", item.id));
    if (index === 0) button.append(element("span", "latest", "最新"));
    button.onclick = () => {
      closeDrawer();
      selectRun(site, item);
      if (!mobile.matches) question.focus();
    };
    $("runs").append(button);
  });
  welcome();
}

function requireToken() {
  token = "";
  sites = [];
  $("site").replaceChildren();
  $("mode").hidden = true;
  selectRun(undefined, undefined);
  notice("需要访问口令", "请输入口令以查看厂区和排产批次。");
  if (login.open) {
    $("login-error").textContent = "口令无效，请重新输入。";
  } else {
    $("login-error").textContent = "";
    login.showModal();
  }
  $("token").focus();
}

async function request(path, data, signal) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (data) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/" + path, {
    method: data ? "POST" : "GET",
    headers,
    body: data && JSON.stringify(data),
    signal,
    cache: "no-store",
    redirect: "error",
  });
  signal?.throwIfAborted();
  if (response.status === 401) {
    requireToken();
    return;
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "请求失败，请稍后重试。");
  return result;
}

async function loadCatalog() {
  if (loading || query) return;
  loading = true;
  controls();
  try {
    const catalog = await request("catalog");
    if (!catalog) return;
    if (login.open) login.close();
    sites = catalog.sites;
    $("mode").textContent = "DeepSeek 在线";
    $("hint").textContent = "问题将发送至官方 API，请勿输入敏感信息";
    $("mode").hidden = false;
    $("site").replaceChildren(...sites.map(item => new Option(item.name, item.id)));
    const selected = sites.find(item => item.id === site?.id) ?? sites.find(item => item.runs.length) ?? sites[0];
    const selectedRun = selected?.id === site?.id && selected?.runs.find(item => item.id === run?.id);
    selectRun(selected, selectedRun || selected?.runs[0]);
  } catch (error) {
    const message = failure(error);
    if (login.open) {
      $("login-error").textContent = message;
    } else {
      sites = [];
      $("site").replaceChildren();
      $("mode").hidden = true;
      selectRun(undefined, undefined);
      notice("读取批次失败", message);
    }
  } finally {
    loading = false;
    controls();
  }
}

function failure(error) {
  if (error instanceof TypeError || error instanceof SyntaxError) return "无法连接排产服务，请稍后重试。";
  return error.message;
}

$("site").onchange = () => {
  const next = sites.find(item => String(item.id) === $("site").value);
  selectRun(next, next.runs[0]);
};
$("new-chat").onclick = () => {
  closeDrawer();
  resetConversation();
  question.focus();
};
$("refresh").onclick = $("retry").onclick = loadCatalog;
$("credentials").onsubmit = event => {
  event.preventDefault();
  token = $("token").value.trim();
  $("token").value = "";
  $("login-error").textContent = "";
  loadCatalog();
};

function table(columns, rows) {
  const wrap = element("div", "table-wrap");
  wrap.tabIndex = 0;
  const table = element("table");
  const header = table.createTHead().insertRow();
  for (const heading of columns) header.append(element("th", "", heading));
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = value;
  }
  wrap.append(table);
  return wrap;
}

function renderAnswer(content, result) {
  const { answer, columns, rows, source, followups } = result;
  content.replaceChildren(element("p", "", answer));
  if (columns?.length && rows?.length) content.append(table(columns, rows));
  const citation = element("div", "citation");
  const details = [source.siteName, source.runId, source.asOf, source.source].filter(Boolean);
  citation.append(icon("layers"), element("span", "", details.join(" · ")));
  content.append(citation);
  if (followups?.length) {
    const choices = element("div", "followups");
    for (const suggestion of followups) {
      const button = element("button", "secondary", suggestion);
      button.onclick = () => ask(suggestion);
      choices.append(button);
    }
    content.append(choices);
  }
}

async function ask(text) {
  if (!text || !run || query || loading) return;
  const pending = new AbortController();
  query = pending;
  question.value = "";
  controls();
  $("welcome").hidden = true;
  messages.hidden = false;
  messages.querySelector(".followups")?.remove();
  const reply = element("article", "reply");
  const content = element("div", "content");
  content.append(element("p", "waiting", "正在查询排产数据…"));
  reply.append(element("div", "assistant", "APS-Copilot"), content);
  messages.append(element("p", "user", text), reply);
  reply.scrollIntoView({ block: "end" });
  try {
    const result = await request("ask", { siteId: site.id, runId: run.id, question: text }, pending.signal);
    if (query === pending) renderAnswer(content, result);
  } catch (error) {
    if (query !== pending) return;
    const retry = element("button", "secondary", "重试");
    retry.onclick = () => ask(text);
    content.replaceChildren(element("p", "error", failure(error)), retry);
  } finally {
    if (query === pending) {
      query = undefined;
      controls();
      reply.scrollIntoView({ block: "start" });
    }
  }
}

question.oninput = controls;
question.onkeydown = event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    ask(question.value.trim());
  }
};
$("composer").onsubmit = event => {
  event.preventDefault();
  ask(question.value.trim());
};
loadCatalog();
