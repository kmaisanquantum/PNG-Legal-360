const TOKEN_KEY = "dl360.token";
const QUEUE_KEY = "dl360.timeQueue";
let token = localStorage.getItem(TOKEN_KEY) || "";
let me = null;
let searchResults = null;

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (toea) => `PGK ${(Number(toea || 0) / 100).toLocaleString("en-PG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const timeValue = (entry) => Math.round((entry.minutes / 60) * entry.rateToea);
const dt = (value) => (value ? new Date(value).toLocaleString("en-PG", { dateStyle: "medium", timeStyle: "short" }) : "—");
const day = (value) => (value ? new Date(value).toLocaleDateString("en-PG", { dateStyle: "medium" }) : "—");
const badge = (status) => `<span class="status ${esc(status)}">${esc(String(status || "").replaceAll("_", " "))}</span>`;

function toast(message, bad = false) {
  const el = $("toast");
  el.textContent = message;
  el.classList.toggle("bad", bad);
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 4200);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body && !(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401 && token) {
    signOut(false);
    throw new Error("Session expired. Please sign in again.");
  }
  const type = res.headers.get("content-type") || "";
  const data = type.includes("json") ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const error = new Error((data && data.error) || `Request failed (${res.status})`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function formObject(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "") delete data[key];
    else data[key] = trimmed;
  }
  return data;
}

function options(items, valueKey, labelKey, selected) {
  return items
    .map((item) => `<option value="${esc(item[valueKey])}" ${String(item[valueKey]) === String(selected ?? "") ? "selected" : ""}>${esc(item[labelKey])}</option>`)
    .join("");
}

function setView(html) {
  $("view").innerHTML = html;
  window.scrollTo({ top: 0, behavior: "instant" });
}

function page(title, subtitle, actions = "") {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p class="muted">${esc(subtitle || "")}</p></div><div class="actions">${actions}</div></div>`;
}

function errorCard(error) {
  return `<div class="card danger-zone"><h2>Something went wrong</h2><p>${esc(error.message || String(error))}</p><button class="ghost" onclick="location.reload()">Reload</button></div>`;
}

function signOut(call = true) {
  if (call) api("/api/auth/logout", { method: "POST" }).catch(() => {});
  token = "";
  me = null;
  localStorage.removeItem(TOKEN_KEY);
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
  $("login-form").classList.remove("hidden");
  $("onboard-form").classList.add("hidden");
  history.replaceState(null, "", location.pathname);
}

async function loadMe() {
  me = await api("/api/auth/me");
  if (!me || !me.user) {
    if (me && me.apiKey) return me;
    throw new Error("Not a user session");
  }
  return me;
}

function navItems() {
  if (!me || me.role === "CLIENT") return [{ id: "portal", label: "Client portal" }];
  const items = [{ id: "dashboard", label: "Dashboard", perm: "report:read" }];
  items.push({ id: "clients", label: "Clients", perm: "client:read" });
  items.push({ id: "matters", label: "Matters", perm: "matter:read" });
  items.push({ id: "diary", label: "Court diary", perm: "diary:read" });
  items.push({ id: "billing", label: "Billing", perm: "billing:read" });
  items.push({ id: "trust", label: "Trust accounts", perm: "trust:read" });
  items.push({ id: "documents", label: "Documents", perm: "document:read" });
  items.push({ id: "reports", label: "Reports", perm: "report:read" });
  items.push({ id: "settings", label: "Firm settings", perm: "user:manage" });
  return items.filter((item) => !item.perm || me.permissions.includes(item.perm));
}

function renderShell() {
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("firm-name").textContent = me.tenant.name;
  $("user-chip").innerHTML = `<strong>${esc(me.user.name)}</strong>${esc(me.role)} · ${esc(me.user.email)}`;
  const nav = navItems();
  $("nav").innerHTML = nav.map((item) => `<a href="#/${item.id}" data-nav="${item.id}">${esc(item.label)}</a>`).join("");
  if (me.memberships && me.memberships.length > 1) {
    $("user-chip").innerHTML += `<label style="display:block;margin-top:.5rem;font-size:.75rem">Switch firm<select id="switch-firm">${me.memberships
      .map((m) => `<option value="${esc(m.tenantId)}" ${m.tenantId === me.tenant.id ? "selected" : ""}>${esc(m.tenantName)}</option>`)
      .join("")}</select></label>`;
    $("switch-firm").onchange = async (event) => {
      await api("/api/auth/switch-tenant", { method: "POST", body: JSON.stringify({ tenantId: event.target.value }) });
      await loadMe();
      renderShell();
      route();
    };
  }
  loadNotifications();
  updateOfflineFlag();
  syncQueue();
}

async function boot() {
  $("auth").classList.remove("hidden");
  if (!token) return;
  try {
    await loadMe();
    renderShell();
    route();
  } catch {
    signOut(false);
  }
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").textContent = "";
  const body = formObject(event.target);
  try {
    const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify(body) });
    token = res.token;
    localStorage.setItem(TOKEN_KEY, token);
    await loadMe();
    renderShell();
    route();
  } catch (error) {
    if (error.data && error.data.tenants) {
      $("login-error").textContent = `Choose a firm slug: ${error.data.tenants.map((t) => t.slug).join(", ")}`;
    } else {
      $("login-error").textContent = error.message;
    }
  }
});

$("show-onboard").addEventListener("click", () => {
  $("login-form").classList.toggle("hidden");
  $("onboard-form").classList.toggle("hidden");
});

$("onboard-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("onboard-error").textContent = "";
  const body = formObject(event.target);
  body.gstRateBps = Number(body.gstRateBps || 1000);
  try {
    const res = await api("/api/onboarding", { method: "POST", body: JSON.stringify(body) });
    token = res.token;
    localStorage.setItem(TOKEN_KEY, token);
    await loadMe();
    renderShell();
    route();
  } catch (error) {
    $("onboard-error").textContent = error.message;
  }
});

$("logout").addEventListener("click", () => signOut());
$("menu-toggle").addEventListener("click", () => $("sidebar").classList.toggle("open"));
$("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const q = $("search-input").value.trim();
  if (q.length > 1) renderSearch(q);
});
$("sync-btn").addEventListener("click", syncQueue);
$("notif-btn").addEventListener("click", () => $("notif-panel").classList.toggle("hidden"));

async function loadNotifications() {
  try {
    const data = await api("/api/notifications");
    const unread = data.unread || 0;
    const count = $("notif-count");
    count.textContent = String(unread);
    count.classList.toggle("hidden", unread === 0);
    $("notif-panel").innerHTML = data.notifications.length
      ? data.notifications
          .map(
            (n) => `<div class="list-item" data-notif="${esc(n.id)}"><strong>${esc(n.title)}</strong><small>${esc(n.body || "")} · ${dt(n.createdAt)}</small></div>`
          )
          .join("")
      : `<p class="empty">No notifications.</p>`;
    $("notif-panel").querySelectorAll("[data-notif]").forEach((el) => {
      el.onclick = async () => {
        await api(`/api/notifications/${el.dataset.notif}/read`, { method: "POST" });
        loadNotifications();
      };
    });
  } catch {
    /* notifications are non-critical */
  }
}

/* Offline queue */
function readQueue() {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
  } catch {
    return [];
  }
}
function writeQueue(queue) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  updateOfflineFlag();
}
function updateOfflineFlag() {
  const count = readQueue().length;
  const flag = $("offline-flag");
  flag.textContent = `${count} queued`;
  flag.classList.toggle("hidden", count === 0);
}
function queueTimeEntry(payload) {
  const queue = readQueue();
  payload.clientRef = payload.clientRef || `offline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  queue.push(payload);
  writeQueue(queue);
  toast("Saved offline. It will sync when the connection returns.");
}
async function syncQueue() {
  const queue = readQueue();
  if (!queue.length || !navigator.onLine) return;
  try {
    const res = await api("/api/time-entries/sync", { method: "POST", body: JSON.stringify({ entries: queue }) });
    const failed = new Set((res.results || []).filter((r) => r.status === "FAILED").map((r) => r.clientRef));
    writeQueue(queue.filter((entry) => failed.has(entry.clientRef)));
    const ok = queue.length - failed.size;
    if (ok > 0) toast(`${ok} queued time ${ok === 1 ? "entry" : "entries"} synced.`);
  } catch {
    /* keep the queue */
  }
}
window.addEventListener("online", syncQueue);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

async function route() {
  if (!me) return;
  const hash = location.hash.replace(/^#\/?/, "");
  const [section, id] = hash.split("/");
  $("sidebar").classList.remove("open");
  $("nav").querySelectorAll("a").forEach((a) => a.classList.toggle("active", a.dataset.nav === section));
  try {
    if (me.role === "CLIENT") return renderPortal(section, id);
    switch (section || "dashboard") {
      case "dashboard": return renderDashboard();
      case "clients": return id ? renderClient(id) : renderClients();
      case "matters": return id ? renderMatter(id) : renderMatters();
      case "diary": return renderDiary();
      case "billing": return renderBilling();
      case "trust": return renderTrust();
      case "documents": return renderDocuments();
      case "reports": return renderReports();
      case "settings": return renderSettings();
      case "portal": return renderPortal(section, id);
      default: return renderDashboard();
    }
  } catch (error) {
    setView(errorCard(error));
    toast(error.message, true);
  }
}
window.addEventListener("hashchange", route);

/* ---------- Dashboard ---------- */
async function renderDashboard() {
  const d = await api("/api/reports/dashboard");
  setView(`
    ${page(`Good day, ${me.user.name.split(" ")[0]}`, `${me.tenant.name} · ${me.role}`)}
    <div class="grid four">
      <div class="card"><div class="muted">Open matters</div><div class="kpi">${d.counts.openMatters}</div></div>
      <div class="card"><div class="muted">Clients</div><div class="kpi">${d.counts.clients}</div></div>
      <div class="card"><div class="muted">Outstanding</div><div class="kpi">${money(d.billing.outstandingToea)}</div><small>${money(d.billing.overdueToea)} overdue</small></div>
      <div class="card"><div class="muted">Trust funds held</div><div class="kpi">${money(d.trust.totalToea)}</div><small>${d.trust.clientsWithFunds} clients</small></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Upcoming diary</h2>${d.upcoming.length ? `<div class="list">${d.upcoming.map((e) => `<div class="list-item"><strong>${esc(e.title)}</strong><small>${dt(e.scheduledAt)} · ${esc(e.type.replaceAll("_", " "))} ${e.location ? "· " + esc(e.location) : ""}</small></div>`).join("")}</div>` : `<p class="empty">No hearings or deadlines in the next two weeks.</p>`}</div>
      <div class="card"><h2>My tasks</h2>${d.tasks.length ? `<div class="list">${d.tasks.map((t) => `<div class="list-item"><strong>${esc(t.title)}</strong><small>${t.dueAt ? dt(t.dueAt) : "No due date"} · ${esc(t.priority)}</small></div>`).join("")}</div>` : `<p class="empty">No open tasks.</p>`}</div>
    </div>
    <div class="grid three" style="margin-top:1rem">
      <div class="card"><h3>This month</h3><div class="stat-row"><span>Invoiced</span><strong>${money(d.billing.invoicedThisMonthToea)}</strong></div><div class="stat-row"><span>Received</span><strong>${money(d.billing.receivedThisMonthToea)}</strong></div></div>
      <div class="card"><h3>Approvals</h3><div class="kpi">${d.counts.pendingApprovals}</div><small>Pending workflow steps</small></div>
      <div class="card"><h3>Quick actions</h3><div class="row"><a class="ghost" href="#/matters">Open matter</a><a class="ghost" href="#/billing">Bill time</a><a class="ghost" href="#/trust">Trust ledger</a></div></div>
    </div>
  `);
}

/* ---------- Clients ---------- */
async function renderClients() {
  const data = await api("/api/clients");
  setView(`
    ${page("Clients", "Individuals and organisations, KYC and conflict checks")}
    <div class="split">
      <div class="card">
        <h2>Client register</h2>
        <div class="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Contact</th><th>Tax</th><th>Status</th></tr></thead><tbody>
          ${data.clients.map((c) => `<tr><td><a href="#/clients/${esc(c.id)}">${esc(c.name)}</a></td><td>${esc(c.type)}</td><td>${esc(c.email || c.phone || "—")}</td><td>${c.taxExempt ? "Exempt" : "GST"}</td><td>${c.active ? badge("ACTIVE") : badge("CLOSED")}</td></tr>`).join("")}
        </tbody></table></div>
        ${data.clients.length ? "" : `<p class="empty">No clients yet.</p>`}
      </div>
      <div class="card">
        <h2>New client</h2>
        <form id="client-form" class="stack">
          <label>Type<select name="type"><option value="INDIVIDUAL">Individual</option><option value="ORGANISATION">Organisation</option></select></label>
          <label>Name<input name="name" required maxlength="200" /></label>
          <label>Email<input name="email" type="email" /></label>
          <label>Phone<input name="phone" placeholder="+675 7123 4567" /></label>
          <label>Address<textarea name="address" placeholder="Level 2, Douglas Street, Port Moresby"></textarea></label>
          <label class="checkbox"><input type="checkbox" name="taxExempt" /> GST exempt client</label>
          <label class="checkbox"><input type="checkbox" name="overrideConflict" /> Override a conflict hit (partner approval)</label>
          <label>Conflict override reason<input name="conflictReason" placeholder="Required when overriding" /></label>
          <button class="primary" type="submit">Create client</button>
          <p id="client-error" class="error"></p>
        </form>
      </div>
    </div>
  `);
  $("client-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.taxExempt = event.target.taxExempt.checked;
    body.overrideConflict = event.target.overrideConflict.checked;
    try {
      const created = await api("/api/clients", { method: "POST", body: JSON.stringify(body) });
      toast("Client created.");
      location.hash = `#/clients/${created.client.id}`;
    } catch (error) {
      if (error.status === 409 && error.data && error.data.matches) {
        $("client-error").textContent = `Potential conflict: ${error.data.matches.map((m) => `${m.clientName || m.name || "match"} (${m.reason || "name match"})`).join("; ")}. Tick override and give a reason to proceed.`;
      } else {
        $("client-error").textContent = error.message;
      }
    }
  };
}

async function renderClient(id) {
  const { client } = await api(`/api/clients/${id}`);
  const comms = await api(`/api/clients/${id}/communications`).catch(() => ({ communications: [] }));
  setView(`
    ${page(client.name, `${client.type} · ${client.email || "no email"} · ${client.phone || "no phone"}`, `<a class="ghost" href="#/clients">Back to clients</a>`)}
    <div class="grid three">
      <div class="card"><h3>Profile</h3><p>${esc(client.address || "No address")}</p><p>${client.taxExempt ? "GST exempt" : "GST applies"}</p><p>${client.active ? badge("ACTIVE") : badge("CLOSED")}</p></div>
      <div class="card"><h3>KYC</h3>${client.kycRecords.length ? `<div class="list">${client.kycRecords.map((k) => `<div class="list-item"><strong>${esc(k.status)}</strong><small>${esc(k.documentType || "")} ${esc(k.reference || "")} · ${day(k.createdAt)}</small></div>`).join("")}</div>` : `<p class="empty">No KYC record.</p>`}</div>
      <div class="card"><h3>Portal access</h3><form id="portal-user-form" class="stack"><label>Email<input name="email" type="email" required /></label><label>Name<input name="name" required /></label><label>Temporary password<input name="password" type="password" minlength="12" required /></label><button class="primary" type="submit">Invite client user</button><p id="portal-user-msg" class="error"></p></form></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Matters</h2>${client.matters.length ? `<div class="list">${client.matters.map((m) => `<div class="list-item"><a href="#/matters/${esc(m.id)}"><strong>${esc(m.reference)} · ${esc(m.title)}</strong></a><small>${esc(m.status)} · ${esc(m.billingArrangement)}</small></div>`).join("")}</div>` : `<p class="empty">No matters.</p>`}</div>
      <div class="card"><h2>Communication log</h2>
        <form id="comm-form" class="stack"><label>Channel<select name="channel"><option>PHONE</option><option>EMAIL</option><option>MEETING</option><option>LETTER</option><option>PORTAL</option></select></label><label>Subject<input name="subject" /></label><label>Notes<textarea name="body" required></textarea></label><button class="ghost" type="submit">Log communication</button></form>
        <div class="list" style="margin-top:.6rem">${comms.communications.map((c) => `<div class="list-item"><strong>${esc(c.channel)} · ${esc(c.subject || "")}</strong><small>${esc(c.body)} · ${dt(c.occurredAt)}</small></div>`).join("") || `<p class="empty">No entries.</p>`}</div>
      </div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Add KYC record</h2><form id="kyc-form" class="inline-form"><label class="field">Document type<input name="documentType" placeholder="Passport / IPA certificate" required /></label><label class="field">Reference<input name="reference" /></label><label class="field">Status<select name="status"><option>PENDING</option><option>VERIFIED</option><option>REJECTED</option></select></label><label class="field">Notes<input name="notes" /></label><button class="primary" type="submit">Save KYC</button></form></div>
  `);
  $("portal-user-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api(`/api/clients/${id}/portal-user`, { method: "POST", body: JSON.stringify(formObject(event.target)) });
      $("portal-user-msg").textContent = "Portal user created.";
      toast("Portal user created.");
    } catch (error) {
      $("portal-user-msg").textContent = error.message;
    }
  };
  $("comm-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api(`/api/clients/${id}/communications`, { method: "POST", body: JSON.stringify(formObject(event.target)) });
      toast("Communication logged.");
      renderClient(id);
    } catch (error) {
      toast(error.message, true);
    }
  };
  $("kyc-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api(`/api/clients/${id}/kyc`, { method: "POST", body: JSON.stringify(formObject(event.target)) });
      toast("KYC saved.");
      renderClient(id);
    } catch (error) {
      toast(error.message, true);
    }
  };
}

/* ---------- Matters ---------- */
async function renderMatters() {
  const [matters, clients, lawyers, caseTypes] = await Promise.all([
    api("/api/matters"),
    api("/api/clients"),
    api("/api/lawyers").catch(() => ({ lawyers: [] })),
    api("/api/config/case-types").catch(() => ({ caseTypes: [] })),
  ]);
  setView(`
    ${page("Matters", "Files, parties, tasks, time, documents and billing")}
    <div class="split">
      <div class="card"><h2>Matter register</h2>
        <div class="table-wrap"><table><thead><tr><th>Reference</th><th>Title</th><th>Client</th><th>Status</th><th>Priority</th></tr></thead><tbody>
          ${matters.matters.map((m) => `<tr><td><a href="#/matters/${esc(m.id)}">${esc(m.reference)}</a></td><td>${esc(m.title)}</td><td>${esc(m.client ? m.client.name : "—")}</td><td>${badge(m.status)}</td><td>${esc(m.priority)}</td></tr>`).join("")}
        </tbody></table></div>
        ${matters.matters.length ? "" : `<p class="empty">No matters visible to you.</p>`}
      </div>
      <div class="card"><h2>Open a matter</h2>
        <form id="matter-form" class="stack">
          <label>Client<select name="clientId" required>${options(clients.clients, "id", "name")}</select></label>
          <label>Title<input name="title" required maxlength="240" /></label>
          <label>Case type<select name="caseTypeId"><option value="">Unspecified</option>${options(caseTypes.caseTypes || [], "id", "name")}</select></label>
          <label>Billing arrangement<select name="billingArrangement"><option>HOURLY</option><option>FIXED</option><option>RETAINER</option><option>PRO_BONO</option></select></label>
          <label>Priority<select name="priority"><option>NORMAL</option><option>HIGH</option><option>URGENT</option><option>LOW</option></select></label>
          <label>Responsible lawyer<select name="responsibleLawyerId"><option value="">Me</option>${options(lawyers.lawyers || [], "userId", "user.name")}</select></label>
          <label>Opposing party<input name="opposingParty" placeholder="For conflict checking" /></label>
          <label class="checkbox"><input type="checkbox" name="overrideConflict" /> Override conflict (partner only)</label>
          <label>Override reason<input name="overrideReason" /></label>
          <button class="primary" type="submit">Open matter</button>
          <p id="matter-error" class="error"></p>
        </form>
      </div>
    </div>
  `);
  // Lawyer option labels need a flattened name.
  const lawyerSelect = document.querySelector('#matter-form select[name="responsibleLawyerId"]');
  if (lawyerSelect) {
    lawyerSelect.innerHTML = `<option value="">Me</option>${(lawyers.lawyers || []).map((l) => `<option value="${esc(l.userId)}">${esc(l.user ? l.user.name : l.userId)}</option>`).join("")}`;
  }
  $("matter-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.overrideConflict = event.target.overrideConflict.checked;
    if (!body.caseTypeId) delete body.caseTypeId;
    if (!body.responsibleLawyerId) delete body.responsibleLawyerId;
    try {
      const created = await api("/api/matters", { method: "POST", body: JSON.stringify(body) });
      toast(`Matter ${created.matter.reference} opened.`);
      location.hash = `#/matters/${created.matter.id}`;
    } catch (error) {
      if (error.status === 409) {
        $("matter-error").textContent = `Conflict check: ${(error.data.matches || []).map((m) => m.clientName || m.name || "match").join(", ")}. Partner override required.`;
      } else {
        $("matter-error").textContent = error.message;
      }
    }
  };
}

async function renderMatter(id) {
  const { matter: m } = await api(`/api/matters/${id}`);
  const lawyers = await api("/api/lawyers").catch(() => ({ lawyers: [] }));
  const trustAccounts = await api("/api/trust/accounts").catch(() => ({ accounts: [] }));
  const canWrite = me.permissions.includes("matter:write");
  const lawyerName = (userId) => {
    const found = lawyers.lawyers.find((l) => l.userId === userId);
    return found && found.user ? found.user.name : userId;
  };
  setView(`
    ${page(`${m.reference} · ${m.title}`, `${m.client ? m.client.name : ""} · ${m.billingArrangement}`, `
      <a class="ghost" href="#/matters">Back</a>
      ${canWrite && m.status !== "CLOSED" ? `<button class="ghost" id="close-matter">Close matter</button>` : ""}
      ${canWrite && m.status === "CLOSED" ? `<button class="ghost" id="reopen-matter">Reopen</button>` : ""}
      <button class="ghost" id="matter-conflict">Run conflict check</button>
    `)}
    <div class="grid four">
      <div class="card"><div class="muted">Status</div><div class="kpi" style="font-size:1.1rem">${badge(m.status)}</div></div>
      <div class="card"><div class="muted">Priority</div><div class="kpi" style="font-size:1.1rem">${esc(m.priority)}</div></div>
      <div class="card"><div class="muted">Opened</div><div class="kpi" style="font-size:1.1rem">${day(m.openedAt || m.createdAt)}</div></div>
      <div class="card"><div class="muted">Opposing party</div><div class="kpi" style="font-size:1.1rem">${esc(m.opposingParty || "—")}</div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Tasks</h2>
        <div class="list">${m.tasks.map((t) => `<div class="list-item"><strong>${esc(t.title)} ${badge(t.status)}</strong><small>${t.dueAt ? dt(t.dueAt) : "No due date"} · ${esc(t.assignee ? t.assignee.name : "Unassigned")} · ${esc(t.priority)}</small></div>`).join("") || `<p class="empty">No tasks.</p>`}</div>
        <form id="task-form" class="inline-form" style="margin-top:.7rem"><label class="field wide">Task<input name="title" required /></label><label class="field">Due<input name="dueAt" type="datetime-local" /></label><label class="field">Assignee<select name="assigneeId"><option value="">Unassigned</option>${lawyers.lawyers.map((l) => `<option value="${esc(l.userId)}">${esc(l.user ? l.user.name : l.userId)}</option>`).join("")}</select></label><button class="primary" type="submit">Add task</button></form>
      </div>
      <div class="card"><h2>Time and attendance</h2>
        <div class="list">${m.timeEntries.slice(0, 10).map((t) => `<div class="list-item"><strong>${money(timeValue(t))} · ${t.minutes} min ${t.billable ? "" : "(non-billable)"}</strong><small>${day(t.date)} · ${esc(t.narrative)} · ${esc(t.status)}</small><div class="row" style="margin-top:.3rem">${timeButtons(t)}</div></div>`).join("") || `<p class="empty">No time recorded.</p>`}</div>
        <form id="time-form" class="inline-form" style="margin-top:.7rem"><label class="field">Date<input name="date" type="date" required value="${new Date().toISOString().slice(0, 10)}" /></label><label class="field">Minutes<input name="minutes" type="number" min="1" max="1440" required value="60" /></label><label class="field wide">Narrative<input name="narrative" required /></label><label class="field">Rate (toea)<input name="rateToea" type="number" min="0" placeholder="Use rate card" /></label><label class="checkbox"><input type="checkbox" name="billable" checked /> Billable</label><button class="primary" type="submit">Record time</button></form>
      </div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Documents</h2>
        <div class="list">${m.files.map((f) => `<div class="list-item"><strong>${esc(f.filename)}</strong><small>${esc(f.category)} · ${Math.round(f.sizeBytes / 1024)} KB · ${day(f.createdAt)}</small></div>`).join("") || `<p class="empty">No case files.</p>`}</div>
        <form id="file-form" class="inline-form" style="margin-top:.7rem"><label class="field wide">File<input name="file" type="file" required /></label><label class="field">Category<input name="category" value="GENERAL" /></label><label class="field">Visibility<select name="visibility"><option>INTERNAL</option><option>CLIENT</option><option>RESTRICTED</option></select></label><button class="primary" type="submit">Upload case file</button></form>
        <hr style="border:0;border-top:1px solid var(--line);margin:1rem 0" />
        <h3>AI drafting assistant</h3>
        <p class="warning">Draft for review by a qualified legal professional. AI output must be accepted before it is saved to the matter.</p>
        <form id="ai-form" class="inline-form"><label class="field">Task<select name="kind"><option>SUMMARY</option><option>CHRONOLOGY</option><option>CLASSIFY</option><option>DRAFT</option><option>SEARCH</option></select></label><label class="field wide">Instruction<input name="prompt" required placeholder="Summarise the dispute" /></label><button class="primary" type="submit">Draft</button></form>
        <div id="ai-output" class="list" style="margin-top:.6rem"></div>
      </div>
      <div class="card"><h2>Invoices</h2>
        <div class="list">${m.invoices.map((i) => `<div class="list-item"><strong>${esc(i.number)} ${badge(i.status)}</strong><small>${money(i.totalToea)} · ${day(i.issueDate || i.createdAt)}</small><div class="row" style="margin-top:.35rem">${invoiceButtons(i)}</div></div>`).join("") || `<p class="empty">No invoices.</p>`}</div>
        <button class="ghost full" id="create-invoice" style="margin-top:.6rem">Draft invoice from unbilled time</button>
      </div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Court diary</h2><div class="list">${m.diaryEntries.map((d) => `<div class="list-item"><strong>${esc(d.title)} ${badge(d.status)}</strong><small>${dt(d.scheduledAt)} · ${esc(d.type)} ${d.location ? "· " + esc(d.location) : ""}</small></div>`).join("") || `<p class="empty">No diary entries.</p>`}</div></div>
      <div class="card"><h2>Notes</h2><div class="list">${m.notes.map((n) => `<div class="list-item"><strong>${esc(n.author ? n.author.name : "Note")}</strong><small>${esc(n.body)} · ${dt(n.createdAt)}</small></div>`).join("") || `<p class="empty">No notes.</p>`}</div>
        <form id="note-form" class="inline-form" style="margin-top:.6rem"><label class="field wide">Note<textarea name="body" required></textarea></label><button class="primary" type="submit">Add note</button></form>
      </div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Ethical walls</h2>
        <p class="muted">A named user is blocked from this matter even if assigned. Only a partner or administrator can change a wall.</p>
        <div class="list">${(m.ethicalWalls || []).map((w) => `<div class="list-item"><strong>${esc(lawyerName(w.userId))}</strong><small>${esc(w.reason)} · ${dt(w.createdAt)}</small>${me.role === "PARTNER" || me.role === "ADMIN" ? `<button class="ghost small" data-wall-remove="${esc(w.userId)}">Remove wall</button>` : ""}</div>`).join("") || `<p class="empty">No ethical walls.</p>`}</div>
        ${me.role === "PARTNER" || me.role === "ADMIN" ? `<form id="wall-form" class="inline-form" style="margin-top:.7rem"><label class="field">User<select name="userId" required>${lawyers.lawyers.map((l) => `<option value="${esc(l.userId)}">${esc(l.user ? l.user.name : l.userId)}</option>`).join("")}</select></label><label class="field wide">Reason<input name="reason" required /></label><button class="primary" type="submit">Create wall</button></form>` : ""}
      </div>
      <div class="card"><h2>Closure checklist</h2>
        <div class="list">${(m.closureItems || []).map((c) => `<div class="list-item"><strong>${esc(c.label)} ${c.required ? "" : "(optional)"} ${c.completedAt ? badge("DONE") : badge("TODO")}</strong><small>${c.completedAt ? "Completed " + dt(c.completedAt) : "Outstanding"}</small>${canWrite ? `<button class="ghost small" data-closure-toggle="${esc(c.id)}" data-closure-done="${c.completedAt ? "false" : "true"}">${c.completedAt ? "Reopen item" : "Mark complete"}</button>` : ""}</div>`).join("") || `<p class="empty">No closure items.</p>`}</div>
        ${canWrite ? `<form id="closure-form" class="inline-form" style="margin-top:.7rem"><label class="field wide">Item<input name="label" required /></label><button class="primary" type="submit">Add item</button></form>` : ""}
      </div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Litigation history</h2>
      <div class="list">${(m.litigationEvents || []).map((e) => `<div class="list-item"><strong>${esc(e.eventType)} · ${day(e.eventDate)}</strong><small>${esc(e.description)}${e.court ? " · " + esc(e.court) : ""}${e.outcome ? " · " + esc(e.outcome) : ""}</small>${e.nextStep ? `<small>Next: ${esc(e.nextStep)}</small>` : ""}</div>`).join("") || `<p class="empty">No litigation events.</p>`}</div>
      ${canWrite ? `<form id="litigation-form" class="inline-form" style="margin-top:.7rem"><label class="field">Date<input name="eventDate" type="date" required value="${new Date().toISOString().slice(0, 10)}" /></label><label class="field">Event<input name="eventType" required placeholder="Directions hearing" /></label><label class="field wide">Description<input name="description" required /></label><label class="field">Court<input name="court" /></label><label class="field">Outcome<input name="outcome" /></label><button class="primary" type="submit">Add event</button></form>` : ""}
    </div>
  `);

  if ($("close-matter")) $("close-matter").onclick = async () => {
    const summary = prompt("Closure summary (required):");
    if (!summary) return;
    try {
      await api(`/api/matters/${id}/close`, { method: "POST", body: JSON.stringify({ summary }) });
      toast("Matter closed.");
      renderMatter(id);
    } catch (error) { toast(error.message, true); }
  };
  if ($("reopen-matter")) $("reopen-matter").onclick = async () => {
    try {
      await api(`/api/matters/${id}/reopen`, { method: "POST", body: JSON.stringify({ reason: "Reopened by staff" }) });
      toast("Matter reopened.");
      renderMatter(id);
    } catch (error) { toast(error.message, true); }
  };
  $("matter-conflict").onclick = async () => {
    try {
      const res = await api(`/api/matters/${id}/conflict-check`, { method: "POST", body: JSON.stringify({ query: m.opposingParty || m.title }) });
      toast(`Conflict check: ${res.result}`);
    } catch (error) { toast(error.message, true); }
  };
  $("task-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    if (!body.dueAt) delete body.dueAt;
    if (!body.assigneeId) delete body.assigneeId;
    try { await api(`/api/matters/${id}/tasks`, { method: "POST", body: JSON.stringify(body) }); toast("Task added."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  $("note-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api(`/api/matters/${id}/notes`, { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Note added."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  $("time-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.matterId = id;
    body.minutes = Number(body.minutes);
    body.billable = event.target.billable.checked;
    if (!body.rateToea) delete body.rateToea; else body.rateToea = Number(body.rateToea);
    if (!navigator.onLine) { queueTimeEntry(body); return; }
    try { await api("/api/time-entries", { method: "POST", body: JSON.stringify(body) }); toast("Time recorded."); renderMatter(id); }
    catch (error) { if (!error.status) queueTimeEntry(body); else toast(error.message, true); }
  };
  $("file-form").onsubmit = async (event) => {
    event.preventDefault();
    const fd = new FormData();
    fd.append("file", event.target.file.files[0]);
    fd.append("category", event.target.category.value);
    fd.append("visibility", event.target.visibility.value);
    try { await api(`/api/matters/${id}/documents`, { method: "POST", body: fd }); toast("Case file uploaded."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  $("create-invoice").onclick = async () => {
    try { const res = await api("/api/invoices", { method: "POST", body: JSON.stringify({ matterId: id }) }); toast(`Draft invoice ${res.invoice.number} created.`); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  document.querySelectorAll("[data-invoice-action]").forEach((btn) => {
    btn.onclick = () => invoiceAction(btn.dataset.invoice, btn.dataset.invoiceAction, id);
  });
  document.querySelectorAll("[data-time-action]").forEach((btn) => {
    btn.onclick = () => timeAction(btn.dataset.time, btn.dataset.timeAction, id);
  });
  $("ai-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.matterId = id;
    try {
      const res = await api("/api/ai/assist", { method: "POST", body: JSON.stringify(body) });
      $("ai-output").innerHTML = `<div class="list-item"><strong>${esc(res.label)}</strong><pre style="white-space:pre-wrap;font:inherit">${esc(res.interaction.output)}</pre><small>Sources: ${res.sources.map((s) => esc(s.name)).join(", ")}</small><div class="row" style="margin-top:.4rem"><button class="primary small" id="ai-accept">Accept and save</button><button class="ghost small" id="ai-discard">Discard</button></div></div>`;
      $("ai-accept").onclick = async () => {
        try { await api(`/api/ai/interactions/${res.interaction.id}/accept`, { method: "POST", body: JSON.stringify({ name: `AI draft — ${m.reference}` }) }); toast("AI draft saved as a document."); renderMatter(id); }
        catch (error) { toast(error.message, true); }
      };
      $("ai-discard").onclick = async () => {
        try { await api(`/api/ai/interactions/${res.interaction.id}/discard`, { method: "POST", body: "{}" }); toast("Draft discarded."); $("ai-output").innerHTML = ""; }
        catch (error) { toast(error.message, true); }
      };
    } catch (error) { toast(error.message, true); }
  };
  if ($("wall-form")) $("wall-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api(`/api/matters/${id}/ethical-walls`, { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Ethical wall created."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  document.querySelectorAll("[data-wall-remove]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/matters/${id}/ethical-walls/${btn.dataset.wallRemove}`, { method: "DELETE" }); toast("Ethical wall removed."); renderMatter(id); }
      catch (error) { toast(error.message, true); }
    };
  });
  if ($("closure-form")) $("closure-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api(`/api/matters/${id}/closure-items`, { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Closure item added."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
  document.querySelectorAll("[data-closure-toggle]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/closure-items/${btn.dataset.closureToggle}`, { method: "PATCH", body: JSON.stringify({ completed: btn.dataset.closureDone === "true" }) }); toast("Checklist updated."); renderMatter(id); }
      catch (error) { toast(error.message, true); }
    };
  });
  if ($("litigation-form")) $("litigation-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api(`/api/matters/${id}/litigation`, { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Litigation event added."); renderMatter(id); }
    catch (error) { toast(error.message, true); }
  };
}

function timeButtons(entry) {
  if (entry.status === "DRAFT") return `<button class="ghost small" data-time="${esc(entry.id)}" data-time-action="submit">Submit for approval</button>`;
  if (entry.status === "SUBMITTED") return `<button class="ghost small" data-time="${esc(entry.id)}" data-time-action="approve">Approve</button>`;
  return "";
}

async function timeAction(entryId, action, matterId) {
  try {
    await api(`/api/time-entries/${entryId}/${action}`, { method: "POST", body: "{}" });
    toast(`Time entry ${action === "submit" ? "submitted" : "approved"}.`);
    matterId ? renderMatter(matterId) : renderBilling();
  } catch (error) { toast(error.message, true); }
}

function invoiceButtons(invoice) {
  const actions = [];
  if (["DRAFT", "PENDING_APPROVAL"].includes(invoice.status)) actions.push(["submit", "Submit"]);
  if (invoice.status === "PENDING_APPROVAL") actions.push(["approve", "Approve"]);
  if (invoice.status === "APPROVED") actions.push(["issue", "Issue"]);
  if (["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) actions.push(["pay", "Receive payment"]);
  if (["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(invoice.status)) actions.push(["void", "Void"]);
  return actions.map(([action, label]) => `<button class="ghost small" data-invoice="${esc(invoice.id)}" data-invoice-action="${action}">${label}</button>`).join("");
}

async function invoiceAction(invoiceId, action, matterId) {
  try {
    if (action === "pay") {
      const amount = prompt("Amount received in toea:");
      if (!amount) return;
      const invoiceRes = await api(`/api/invoices/${invoiceId}`);
      const invoice = invoiceRes.invoice;
      await api("/api/payments", {
        method: "POST",
        body: JSON.stringify({
          clientId: invoice.clientId,
          amountToea: Number(amount),
          method: "BANK_TRANSFER",
          allocations: [{ invoiceId, amountToea: Number(amount) }],
        }),
      });
      toast("Payment recorded.");
    } else {
      await api(`/api/invoices/${invoiceId}/${action}`, { method: "POST", body: "{}" });
      toast(`Invoice ${action} completed.`);
    }
    matterId ? renderMatter(matterId) : renderBilling();
  } catch (error) { toast(error.message, true); }
}

/* ---------- Billing ---------- */
async function renderBilling() {
  const [invoices, time, disbursements, matters, ageing, attendance, timers] = await Promise.all([
    api("/api/invoices"),
    api("/api/time-entries").catch(() => ({ entries: [] })),
    api("/api/disbursements").catch(() => ({ disbursements: [] })),
    api("/api/matters"),
    api("/api/reports/outstanding").catch(() => ({ rows: [], totalOutstandingToea: 0 })),
    api("/api/attendance").catch(() => ({ attendance: [] })),
    api("/api/timers").catch(() => ({ timers: [] })),
  ]);
  const issued = invoices.invoices.filter((i) => ["ISSUED", "PARTIALLY_PAID"].includes(i.status));
  setView(`
    ${page("Billing", "Time, disbursements, invoices, GST, receipts and debtor ageing", `<button class="ghost" id="csv-revenue">Export revenue CSV</button>`)}
    <div class="grid three">
      <div class="card"><div class="muted">Outstanding</div><div class="kpi">${money(ageing.totalOutstandingToea)}</div></div>
      <div class="card"><div class="muted">Unbilled time</div><div class="kpi">${money(time.timeEntries.filter((t) => t.status === "APPROVED" && t.billable).reduce((s, t) => s + timeValue(t), 0))}</div></div>
      <div class="card"><div class="muted">Disbursements</div><div class="kpi">${money(disbursements.disbursements.reduce((s, d) => s + d.amountToea, 0))}</div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Invoices</h2><div class="table-wrap"><table><thead><tr><th>Number</th><th>Status</th><th>Total</th><th>Paid</th><th>Issued</th><th></th></tr></thead><tbody>
        ${invoices.invoices.map((i) => `<tr><td>${esc(i.number)}</td><td>${badge(i.status)}</td><td>${money(i.totalToea)}</td><td>${money(i.amountPaidToea)}</td><td>${day(i.issueDate)}</td><td><div class="row">${invoiceButtons(i)}</div></td></tr>`).join("")}
      </tbody></table></div></div>
      <div class="card"><h2>Draft an invoice</h2><form id="billing-invoice-form" class="stack"><label>Matter<select name="matterId" required>${options(matters.matters, "id", "reference")}</select></label><label>Notes<input name="notes" /></label><button class="primary" type="submit">Create draft</button></form>
        <h3 style="margin-top:1rem">Receive a payment</h3><form id="payment-form" class="stack"><label>Invoice<select name="invoiceId" required>${issued.map((i) => `<option value="${esc(i.id)}">${esc(i.number)} · ${money(i.totalToea - i.amountPaidToea)} due</option>`).join("")}</select></label><label>Amount (toea)<input name="amountToea" type="number" min="1" required /></label><label>Method<select name="method"><option>BANK_TRANSFER</option><option>CASH</option><option>CHEQUE</option><option>CARD</option></select></label><label>Reference<input name="reference" /></label><button class="primary" type="submit">Record receipt</button><p id="payment-msg" class="error"></p></form>
      </div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Debtor ageing</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Invoice</th><th>Outstanding</th><th>Days</th><th>Bucket</th></tr></thead><tbody>
        ${(ageing.rows || []).map((r) => `<tr><td>${esc(r.clientName)}</td><td>${esc(r.number)}</td><td>${money(r.outstandingToea)}</td><td>${r.daysOverdue}</td><td>${esc(r.bucket)}</td></tr>`).join("")}
      </tbody></table></div></div>
      <div class="card"><h2>Time entries</h2><div class="table-wrap"><table><thead><tr><th>Date</th><th>Minutes</th><th>Value</th><th>Status</th></tr></thead><tbody>
        ${time.timeEntries.slice(0, 30).map((t) => `<tr><td>${day(t.date)}</td><td>${t.minutes}</td><td>${money(timeValue(t))}</td><td>${badge(t.status)}</td></tr>`).join("")}
      </tbody></table></div></div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Disbursements</h2><div class="table-wrap"><table><thead><tr><th>Date</th><th>Description</th><th>Amount</th><th>Billable</th></tr></thead><tbody>
      ${disbursements.disbursements.map((d) => `<tr><td>${day(d.date)}</td><td>${esc(d.description)}</td><td>${money(d.amountToea)}</td><td>${d.billable ? "Yes" : "No"}</td></tr>`).join("")}
    </tbody></table></div></div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Daily attendance</h2>
        <div class="list">${attendance.attendance.slice(0, 10).map((a) => `<div class="list-item"><strong>${day(a.date)} ${badge(a.status)}</strong><small>${a.checkIn ? "In " + dt(a.checkIn) : ""}${a.checkOut ? " · Out " + dt(a.checkOut) : ""}${a.notes ? " · " + esc(a.notes) : ""}</small></div>`).join("") || `<p class="empty">No attendance recorded.</p>`}</div>
        <form id="attendance-form" class="inline-form" style="margin-top:.7rem"><label class="field">Date<input name="date" type="date" required value="${new Date().toISOString().slice(0, 10)}" /></label><label class="field">Status<select name="status"><option>PRESENT</option><option>REMOTE</option><option>COURT</option><option>LEAVE</option><option>ABSENT</option></select></label><label class="field wide">Notes<input name="notes" /></label><button class="primary" type="submit">Record attendance</button></form>
      </div>
      <div class="card"><h2>Timers</h2>
        <div class="list">${timers.timers.slice(0, 10).map((t) => `<div class="list-item"><strong>${badge(t.status)} · ${esc(t.narrative || t.activityType)}</strong><small>${t.minutes ? t.minutes + " min" : "Running since " + dt(t.startedAt)}</small><div class="row" style="margin-top:.3rem">${t.status === "RUNNING" ? `<button class="ghost small" data-timer-stop="${esc(t.id)}">Stop</button>` : ""}${t.status === "STOPPED" ? `<button class="ghost small" data-timer-commit="${esc(t.id)}">Commit to time entry</button>` : ""}</div></div>`).join("") || `<p class="empty">No timers.</p>`}</div>
        <form id="timer-form" class="inline-form" style="margin-top:.7rem"><label class="field">Matter<select name="matterId" required>${options(matters.matters, "id", "reference")}</select></label><label class="field wide">Narrative<input name="narrative" placeholder="What are you working on?" /></label><button class="primary" type="submit">Start timer</button></form>
      </div>
    </div>
  `);
  $("billing-invoice-form").onsubmit = async (event) => {
    event.preventDefault();
    try { const res = await api("/api/invoices", { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast(`Draft ${res.invoice.number} created.`); renderBilling(); }
    catch (error) { toast(error.message, true); }
  };
  $("payment-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    const invoice = invoices.invoices.find((i) => i.id === body.invoiceId);
    if (!invoice) return;
    body.amountToea = Number(body.amountToea);
    body.clientId = invoice.clientId;
    body.allocations = [{ invoiceId: invoice.id, amountToea: body.amountToea }];
    try { await api("/api/payments", { method: "POST", body: JSON.stringify(body) }); toast("Receipt recorded."); renderBilling(); }
    catch (error) { $("payment-msg").textContent = error.message; }
  };
  document.querySelectorAll("[data-invoice-action]").forEach((btn) => {
    btn.onclick = () => invoiceAction(btn.dataset.invoice, btn.dataset.invoiceAction);
  });
  $("csv-revenue").onclick = () => downloadFile("/api/reports/revenue?format=csv", "revenue.csv");
  $("attendance-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api("/api/attendance", { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Attendance recorded."); renderBilling(); }
    catch (error) { toast(error.message, true); }
  };
  $("timer-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api("/api/timers", { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Timer started."); renderBilling(); }
    catch (error) { toast(error.message, true); }
  };
  document.querySelectorAll("[data-timer-stop]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/timers/${btn.dataset.timerStop}/stop`, { method: "POST", body: "{}" }); toast("Timer stopped."); renderBilling(); }
      catch (error) { toast(error.message, true); }
    };
  });
  document.querySelectorAll("[data-timer-commit]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/timers/${btn.dataset.timerCommit}/commit`, { method: "POST", body: "{}" }); toast("Timer committed to a draft time entry."); renderBilling(); }
      catch (error) { toast(error.message, true); }
    };
  });
}

async function downloadFile(path, filename) {
  try {
    const res = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------- Trust ---------- */
async function renderTrust() {
  const [accounts, summary, entries, clients] = await Promise.all([
    api("/api/trust/accounts"),
    api("/api/trust/summary"),
    api("/api/trust/entries"),
    api("/api/clients"),
  ]);
  const pending = entries.entries.filter((e) => e.status === "PENDING");
  const clientNames = new Map(clients.clients.map((c) => [c.id, c.name]));
  const account = accounts.accounts[0];
  setView(`
    ${page("Trust accounts", "Client funds are segregated from firm operating money. Entries are append-only and maker-checker approved.")}
    <div class="warning">High-risk area. Every withdrawal needs approval by a second authorised user. Corrections are made by reversing entries, never by editing or deleting.</div>
    <div class="grid three" style="margin-top:1rem">
      <div class="card"><div class="muted">Total trust balance</div><div class="kpi">${money(summary.totalToea)}</div></div>
      <div class="card"><div class="muted">Client balances</div><div class="kpi">${summary.balances.length}</div></div>
      <div class="card"><div class="muted">Pending approval</div><div class="kpi">${pending.length}</div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Client trust balances</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Balance</th></tr></thead><tbody>
        ${summary.balances.map((b) => `<tr><td>${esc(b.clientName)}</td><td>${money(b.balanceToea)}</td></tr>`).join("")}
      </tbody></table></div></div>
      <div class="card"><h2>New trust entry</h2><form id="trust-form" class="stack"><label>Account<select name="trustAccountId" required>${options(accounts.accounts, "id", "name")}</select></label><label>Client<select name="clientId" required>${options(clients.clients, "id", "name")}</select></label><label>Type<select name="type"><option>DEPOSIT</option><option>WITHDRAWAL</option></select></label><label>Amount (toea)<input name="amountToea" type="number" min="1" required /></label><label>Description<input name="description" required /></label><button class="primary" type="submit">Post entry</button><p id="trust-msg" class="error"></p></form></div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Ledger</h2><div class="table-wrap"><table><thead><tr><th>Date</th><th>Client</th><th>Type</th><th>Amount</th><th>Status</th><th>Description</th><th></th></tr></thead><tbody>
      ${entries.entries.map((e) => `<tr><td>${day(e.createdAt)}</td><td>${esc(clientNames.get(e.clientId) || e.clientId)}</td><td>${esc(e.type)}</td><td>${money(e.amountToea)}</td><td>${badge(e.status)}</td><td>${esc(e.description)}</td><td>${e.status === "PENDING" ? `<button class="ghost small" data-approve="${esc(e.id)}">Approve</button> <button class="ghost small" data-reject="${esc(e.id)}">Reject</button>` : ""}</td></tr>`).join("")}
    </tbody></table></div></div>
    <div class="card" style="margin-top:1rem"><h2>Bank reconciliation</h2><form id="recon-form" class="inline-form"><label class="field">Account<select name="trustAccountId">${options(accounts.accounts, "id", "name")}</select></label><label class="field">Statement date<input name="statementDate" type="date" required /></label><label class="field">Bank balance (toea)<input name="bankBalanceToea" type="number" required /></label><button class="primary" type="submit">Start reconciliation</button></form><div id="recon-list" class="list" style="margin-top:.6rem"></div></div>
  `);
  $("trust-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.amountToea = Number(body.amountToea);
    try { await api("/api/trust/entries", { method: "POST", body: JSON.stringify(body) }); toast("Trust entry posted."); renderTrust(); }
    catch (error) { $("trust-msg").textContent = error.message; }
  };
  document.querySelectorAll("[data-approve]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/trust/entries/${btn.dataset.approve}/approve`, { method: "POST", body: "{}" }); toast("Entry approved."); renderTrust(); }
      catch (error) { toast(error.message, true); }
    };
  });
  document.querySelectorAll("[data-reject]").forEach((btn) => {
    btn.onclick = async () => {
      const reason = prompt("Rejection reason:");
      if (!reason) return;
      try { await api(`/api/trust/entries/${btn.dataset.reject}/reject`, { method: "POST", body: JSON.stringify({ reason }) }); toast("Entry rejected."); renderTrust(); }
      catch (error) { toast(error.message, true); }
    };
  });
  $("recon-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.bankBalanceToea = Number(body.bankBalanceToea);
    try { const res = await api("/api/trust/reconciliations", { method: "POST", body: JSON.stringify(body) }); toast("Reconciliation created."); renderTrust(); }
    catch (error) { toast(error.message, true); }
  };
  if (account) {
    const recons = await api("/api/trust/reconciliations").catch(() => ({ reconciliations: [] }));
    $("recon-list").innerHTML = recons.reconciliations.map((r) => `<div class="list-item"><strong>${day(r.statementDate)} · ${money(r.bankBalanceToea)}</strong><small>${badge(r.status)} ${r.differenceToea ? "· difference " + money(r.differenceToea) : ""}</small>${r.status !== "SIGNED" ? `<button class="ghost small" data-signoff="${esc(r.id)}">Sign off</button>` : ""}</div>`).join("") || `<p class="empty">No reconciliations.</p>`;
    document.querySelectorAll("[data-signoff]").forEach((btn) => {
      btn.onclick = async () => {
        try { await api(`/api/trust/reconciliations/${btn.dataset.signoff}/signoff`, { method: "POST", body: "{}" }); toast("Reconciliation signed off."); renderTrust(); }
        catch (error) { toast(error.message, true); }
      };
    });
  }
}

/* ---------- Court diary ---------- */
async function renderDiary() {
  const [diary, matters, courts] = await Promise.all([
    api("/api/diary"),
    api("/api/matters"),
    api("/api/config/courts").catch(() => ({ courts: [] })),
  ]);
  setView(`
    ${page("Court diary", "Hearings, filing deadlines, limitation dates and adjournments")}
    <div class="split">
      <div class="card"><h2>Diary</h2><div class="table-wrap"><table><thead><tr><th>When</th><th>Type</th><th>Title</th><th>Status</th><th>Location</th><th></th></tr></thead><tbody>
        ${diary.entries.map((e) => `<tr><td>${dt(e.scheduledAt)}</td><td>${esc(e.type.replaceAll("_", " "))}</td><td>${esc(e.title)}</td><td>${badge(e.status)}</td><td>${esc(e.location || "—")}</td><td>${e.status === "SCHEDULED" ? `<button class="ghost small" data-adjourn="${esc(e.id)}">Adjourn</button>` : ""}</td></tr>`).join("")}
      </tbody></table></div>${diary.entries.length ? "" : `<p class="empty">No diary entries.</p>`}</div>
      <div class="card"><h2>Add diary entry</h2><form id="diary-form" class="stack">
        <label>Matter<select name="matterId"><option value="">Firm-level</option>${options(matters.matters, "id", "reference")}</select></label>
        <label>Type<select name="type"><option>HEARING</option><option>FILING_DEADLINE</option><option>LIMITATION_DEADLINE</option><option>MEETING</option><option>OTHER</option></select></label>
        <label>Title<input name="title" required /></label>
        <label>Date and time<input name="scheduledAt" type="datetime-local" required /></label>
        <label>Court<select name="courtId"><option value="">—</option>${options(courts.courts || [], "id", "name")}</select></label>
        <label>Location<input name="location" /></label>
        <label>Reminder<input name="reminderAt" type="datetime-local" /></label>
        <label>Notes<textarea name="notes"></textarea></label>
        <button class="primary" type="submit">Add to diary</button><p id="diary-msg" class="error"></p>
      </form></div>
    </div>
  `);
  $("diary-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    if (!body.matterId) delete body.matterId;
    if (!body.courtId) delete body.courtId;
    if (!body.reminderAt) delete body.reminderAt;
    try { await api("/api/diary", { method: "POST", body: JSON.stringify(body) }); toast("Diary entry added."); renderDiary(); }
    catch (error) { $("diary-msg").textContent = error.message; }
  };
  document.querySelectorAll("[data-adjourn]").forEach((btn) => {
    btn.onclick = async () => {
      const when = prompt("New date and time (YYYY-MM-DDTHH:MM):");
      if (!when) return;
      const reason = prompt("Reason for adjournment:");
      if (!reason) return;
      try { await api(`/api/diary/${btn.dataset.adjourn}/adjourn`, { method: "POST", body: JSON.stringify({ scheduledAt: new Date(when).toISOString(), reason }) }); toast("Hearing adjourned."); renderDiary(); }
      catch (error) { toast(error.message, true); }
    };
  });
}

/* ---------- Documents ---------- */
async function renderDocuments() {
  const [documents, matters, templates] = await Promise.all([
    api("/api/documents"),
    api("/api/matters"),
    api("/api/document-templates").catch(() => ({ templates: [] })),
  ]);
  setView(`
    ${page("Documents", "Matter repositories, full-text search, versions, templates and retention")}
    <div class="card"><form id="doc-search" class="inline-form"><label class="field wide">Search documents<input name="q" placeholder="Search names and document text" /></label><button class="primary" type="submit">Search</button></form></div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Repository</h2><div class="table-wrap"><table><thead><tr><th>Name</th><th>Category</th><th>Version</th><th>Visibility</th><th>Updated</th><th></th></tr></thead><tbody id="doc-rows">
        ${documents.documents.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.category || "—")}</td><td>v${d.version}</td><td>${esc(d.visibility)}</td><td>${day(d.updatedAt || d.createdAt)}</td><td>${d.signedUrl ? `<a href="${esc(d.signedUrl)}" target="_blank" rel="noopener">Download</a>` : ""}</td></tr>`).join("")}
      </tbody></table></div>${documents.documents.length ? "" : `<p class="empty">No documents.</p>`}</div>
      <div class="card"><h2>Document templates</h2><div class="list">${templates.templates.map((t) => `<div class="list-item"><strong>${esc(t.name)}</strong><small>${esc(t.category || "")} · ${esc((t.body || "").slice(0, 90))}…</small></div>`).join("") || `<p class="empty">No templates.</p>`}</div>
        <h3 style="margin-top:.8rem">New template</h3><form id="template-form" class="stack"><label>Name<input name="name" required /></label><label>Category<input name="category" value="LETTER" /></label><label>Body<textarea name="body" required placeholder="Dear {{client.name}}, we act for you in {{matter.reference}}."></textarea></label><button class="primary" type="submit">Save template</button></form>
      </div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Generate from template</h2><form id="generate-form" class="inline-form"><label class="field">Template<select name="templateId" required>${options(templates.templates, "id", "name")}</select></label><label class="field">Matter<select name="matterId" required>${options(matters.matters, "id", "reference")}</select></label><label class="field">Visibility<select name="visibility"><option>INTERNAL</option><option>CLIENT</option></select></label><button class="primary" type="submit">Generate document</button></form><p id="generate-msg" class="error"></p></div>
  `);
  $("doc-search").onsubmit = async (event) => {
    event.preventDefault();
    const q = formObject(event.target).q;
    try {
      const res = await api(`/api/documents?q=${encodeURIComponent(q)}`);
      $("doc-rows").innerHTML = res.documents.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.category || "—")}</td><td>v${d.version}</td><td>${esc(d.visibility)}</td><td>${day(d.updatedAt || d.createdAt)}</td><td>${d.signedUrl ? `<a href="${esc(d.signedUrl)}" target="_blank" rel="noopener">Download</a>` : ""}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No matches.</td></tr>`;
    } catch (error) { toast(error.message, true); }
  };
  $("template-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api("/api/document-templates", { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("Template saved."); renderDocuments(); }
    catch (error) { toast(error.message, true); }
  };
  $("generate-form").onsubmit = async (event) => {
    event.preventDefault();
    try { const res = await api(`/api/document-templates/${event.target.templateId.value}/generate`, { method: "POST", body: JSON.stringify({ matterId: event.target.matterId.value, visibility: event.target.visibility.value }) }); toast("Document generated."); renderDocuments(); }
    catch (error) { $("generate-msg").textContent = error.message; }
  };
}

/* ---------- Reports ---------- */
async function renderReports() {
  const [revenue, outstanding, workload, performance, profitability, trust, wip] = await Promise.all([
    api("/api/reports/revenue"), api("/api/reports/outstanding"), api("/api/reports/workload"),
    api("/api/reports/lawyer-performance"), api("/api/reports/client-profitability"), api("/api/reports/trust"),
    api("/api/reports/wip").catch(() => ({ rows: [] })),
  ]);
  setView(`
    ${page("Reports", "Revenue, workload, utilisation, debtors and profitability")}
    <div class="grid four">
      <div class="card"><div class="muted">Outstanding</div><div class="kpi">${money(outstanding.totalOutstandingToea)}</div><button class="ghost small" data-csv="/api/reports/outstanding?format=csv" data-name="outstanding.csv">CSV</button> <button class="ghost small" data-pdf="/api/reports/outstanding?format=pdf" data-name="outstanding.pdf">PDF</button></div>
      <div class="card"><div class="muted">Trust held</div><div class="kpi">${money(trust.totalToea)}</div><button class="ghost small" data-csv="/api/reports/trust?format=csv" data-name="trust.csv">CSV</button> <button class="ghost small" data-pdf="/api/reports/trust?format=pdf" data-name="trust.pdf">PDF</button></div>
      <div class="card"><div class="muted">Invoiced (period)</div><div class="kpi">${money(revenue.rows.reduce((s, r) => s + r.invoicedToea, 0))}</div><button class="ghost small" data-csv="/api/reports/revenue?format=csv" data-name="revenue.csv">CSV</button> <button class="ghost small" data-pdf="/api/reports/revenue?format=pdf" data-name="revenue.pdf">PDF</button></div>
      <div class="card"><div class="muted">Received (period)</div><div class="kpi">${money(revenue.rows.reduce((s, r) => s + r.receivedToea, 0))}</div><button class="ghost small" data-csv="/api/reports/expenses?format=csv" data-name="expenses.csv">Expenses CSV</button> <button class="ghost small" data-pdf="/api/reports/expenses?format=pdf" data-name="expenses.pdf">PDF</button></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Revenue by month</h2><div class="table-wrap"><table><thead><tr><th>Month</th><th>Invoiced</th><th>GST</th><th>Paid</th><th>Received</th></tr></thead><tbody>
        ${revenue.rows.map((r) => `<tr><td>${esc(r.month)}</td><td>${money(r.invoicedToea)}</td><td>${money(r.gstToea)}</td><td>${money(r.paidToea)}</td><td>${money(r.receivedToea)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">No invoices in the period.</td></tr>`}
      </tbody></table></div></div>
      <div class="card"><h2>Lawyer workload</h2><div class="table-wrap"><table><thead><tr><th>Lawyer</th><th>Matters</th><th>Tasks</th><th>Minutes</th><th>Billable</th></tr></thead><tbody>
        ${workload.rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.openMatters}</td><td>${r.openTasks}</td><td>${r.minutes}</td><td>${money(r.billableValueToea)}</td></tr>`).join("")}
      </tbody></table></div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Lawyer performance</h2><div class="table-wrap"><table><thead><tr><th>Lawyer</th><th>Minutes</th><th>Billable</th><th>Utilisation</th><th>Billed value</th></tr></thead><tbody>
        ${performance.rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.minutes}</td><td>${r.billableMinutes}</td><td>${r.utilisationPct}%</td><td>${money(r.billedValueToea)}</td></tr>`).join("")}
      </tbody></table></div></div>
      <div class="card"><h2>Client profitability</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Invoiced</th><th>Paid</th><th>Outstanding</th><th>Time value</th></tr></thead><tbody>
        ${profitability.rows.map((r) => `<tr><td>${esc(r.clientName)}</td><td>${money(r.invoicedToea)}</td><td>${money(r.paidToea)}</td><td>${money(r.outstandingToea)}</td><td>${money(r.timeValueToea)}</td></tr>`).join("")}
      </tbody></table></div></div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Work in progress (WIP)</h2><div class="table-wrap"><table><thead><tr><th>Matter</th><th>Client</th><th>Minutes</th><th>Time value</th><th>Disbursements</th><th>WIP</th></tr></thead><tbody>
      ${wip.rows.map((r) => `<tr><td>${esc(r.reference)} · ${esc(r.matter)}</td><td>${esc(r.client)}</td><td>${r.minutes}</td><td>${money(r.timeValueToea)}</td><td>${money(r.disbursementsToea)}</td><td>${money(r.wipToea)}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No unbilled work in progress.</td></tr>`}
    </tbody></table><button class="ghost small" data-csv="/api/reports/wip?format=csv" data-name="wip.csv">CSV</button> <button class="ghost small" data-pdf="/api/reports/wip?format=pdf" data-name="wip.pdf">PDF</button></div>
    <div class="card" style="margin-top:1rem"><h2>Debtor ageing</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Invoice</th><th>Due</th><th>Outstanding</th><th>Days</th><th>Bucket</th></tr></thead><tbody>
      ${(outstanding.rows || []).map((r) => `<tr><td>${esc(r.clientName)}</td><td>${esc(r.number)}</td><td>${day(r.dueDate)}</td><td>${money(r.outstandingToea)}</td><td>${r.daysOverdue}</td><td>${esc(r.bucket)}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No outstanding invoices.</td></tr>`}
    </tbody></table></div></div>
  `);
  document.querySelectorAll("[data-csv]").forEach((btn) => { btn.onclick = () => downloadFile(btn.dataset.csv, btn.dataset.name); });
  document.querySelectorAll("[data-pdf]").forEach((btn) => { btn.onclick = () => downloadFile(btn.dataset.pdf, btn.dataset.name); });
}

/* ---------- Settings ---------- */
async function renderSettings() {
  const [settings, users, apiKeys, subscription, audit] = await Promise.all([
    api("/api/config/settings"), api("/api/users").catch(() => ({ users: [] })),
    api("/api/api-keys").catch(() => ({ apiKeys: [] })), api("/api/subscription").catch(() => null),
    api("/api/audit?limit=40").catch(() => ({ entries: [] })),
  ]);
  const s = settings.settings || {};
  setView(`
    ${page("Firm settings", `${settings.tenant.name} · ${settings.tenant.slug}`)}
    <div class="split">
      <div class="card"><h2>Practice configuration</h2><form id="settings-form" class="stack">
        <label>GST rate (basis points, 1000 = 10%)<input name="gstRateBps" type="number" min="0" max="10000" value="${esc(s.gstRateBps ?? 1000)}" /></label>
        <label>Matter reference format<input name="matterReferenceFormat" value="${esc(s.matterReferenceFormat || "MAT-{YYYY}-{SEQ:4}")}" /></label>
        <label>Invoice number format<input name="invoiceNumberFormat" value="${esc(s.invoiceNumberFormat || "INV-{YYYY}-{SEQ:5}")}" /></label>
        <label>Payment terms (days)<input name="paymentTermsDays" type="number" min="0" max="365" value="${esc(s.paymentTermsDays ?? 14)}" /></label>
        <label class="checkbox"><input type="checkbox" name="aiEnabled" ${s.features && s.features.ai === false ? "" : "checked"} /> AI assistant enabled</label>
        <label class="checkbox"><input type="checkbox" name="portalEnabled" ${s.features && s.features.portal === false ? "" : "checked"} /> Client portal enabled</label>
        <label class="checkbox"><input type="checkbox" name="offlineEnabled" ${s.features && s.features.offline === false ? "" : "checked"} /> Offline time entry queue</label>
        <button class="primary" type="submit">Save settings</button><p id="settings-msg" class="error"></p>
      </form><p class="warning">GST and trust settings must be validated by qualified PNG accounting and legal professionals before production use.</p></div>
      <div class="card"><h2>Subscription</h2>${subscription && subscription.subscription ? `<p><strong>${esc(subscription.subscription.plan.name)}</strong> · ${badge(subscription.subscription.status)}</p><p class="muted">${subscription.trialDaysLeft !== null ? `${subscription.trialDaysLeft} trial days left` : "Current period"}</p><div class="stat-row"><span>Users</span><strong>${subscription.usage.users}/${(subscription.subscription.plan.limits || {}).users ?? "∞"}</strong></div><div class="stat-row"><span>Matters</span><strong>${subscription.usage.matters}/${(subscription.subscription.plan.limits || {}).matters ?? "∞"}</strong></div><div class="stat-row"><span>Storage MB</span><strong>${subscription.usage.storageMb}/${(subscription.subscription.plan.limits || {}).storageMb ?? "∞"}</strong></div><div class="stat-row"><span>AI requests</span><strong>${subscription.usage.aiRequests}/${(subscription.subscription.plan.limits || {}).aiRequests ?? "∞"}</strong></div>` : `<p class="empty">No subscription.</p>`}<button class="ghost" id="export-tenant">Export all firm data (JSON)</button></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Users</h2><div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th></tr></thead><tbody>${users.users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td><td>${badge(u.status)}</td></tr>`).join("")}</tbody></table></div>
        <form id="user-form" class="stack" style="margin-top:.7rem"><label>Name<input name="name" required /></label><label>Email<input name="email" type="email" required /></label><label>Password<input name="password" type="password" minlength="12" required /></label><label>Role<select name="role"><option>LAWYER</option><option>PARALEGAL</option><option>FINANCE</option><option>PARTNER</option><option>ADMIN</option></select></label><button class="primary" type="submit">Create user</button><p id="user-msg" class="error"></p></form></div>
      <div class="card"><h2>API keys</h2><div class="list">${apiKeys.apiKeys.map((k) => `<div class="list-item"><strong>${esc(k.name)} · ${esc(k.prefix)}…</strong><small>${esc(k.scopes.join(", "))}</small><button class="ghost small" data-revoke="${esc(k.id)}">Revoke</button></div>`).join("") || `<p class="empty">No API keys.</p>`}</div>
        <form id="api-key-form" class="stack" style="margin-top:.7rem"><label>Name<input name="name" required /></label><label>Scopes<select name="scopes" multiple size="5"><option>matters:read</option><option>clients:read</option><option>invoices:read</option><option>documents:read</option><option>time:write</option></select></label><button class="primary" type="submit">Create API key</button><p id="api-key-msg" class="error"></p></form></div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Audit trail</h2><div class="table-wrap"><table><thead><tr><th>When</th><th>Action</th><th>Entity</th><th>Actor</th></tr></thead><tbody>${audit.entries.map((a) => `<tr><td>${dt(a.createdAt)}</td><td>${esc(a.action)}</td><td>${esc(a.entity || "")}</td><td>${esc(a.actorId || "system")}</td></tr>`).join("")}</tbody></table></div></div>
  `);
  $("settings-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target);
    body.gstRateBps = Number(body.gstRateBps); body.paymentTermsDays = Number(body.paymentTermsDays);
    body.features = { ai: event.target.aiEnabled.checked, portal: event.target.portalEnabled.checked, offline: event.target.offlineEnabled.checked };
    try { await api("/api/config/settings", { method: "PATCH", body: JSON.stringify(body) }); toast("Settings saved."); renderSettings(); }
    catch (error) { $("settings-msg").textContent = error.message; }
  };
  $("user-form").onsubmit = async (event) => {
    event.preventDefault();
    try { await api("/api/users", { method: "POST", body: JSON.stringify(formObject(event.target)) }); toast("User created."); renderSettings(); }
    catch (error) { $("user-msg").textContent = error.message; }
  };
  $("api-key-form").onsubmit = async (event) => {
    event.preventDefault();
    const scopes = Array.from(event.target.scopes.selectedOptions).map((o) => o.value);
    try { const res = await api("/api/api-keys", { method: "POST", body: JSON.stringify({ name: event.target.name.value, scopes }) }); $("api-key-msg").textContent = `Copy this key now: ${res.key}`; toast("API key created."); }
    catch (error) { $("api-key-msg").textContent = error.message; }
  };
  document.querySelectorAll("[data-revoke]").forEach((btn) => { btn.onclick = async () => { try { await api(`/api/api-keys/${btn.dataset.revoke}`, { method: "DELETE" }); toast("API key revoked."); renderSettings(); } catch (error) { toast(error.message, true); } }; });
  $("export-tenant").onclick = () => downloadFile("/api/tenant/export", "tenant-export.json");
}

/* ---------- Client portal ---------- */
async function renderPortal(section, id) {
  if (section === "portal" && id === "matters") {
    const data = await api("/api/portal/matters");
    return setView(`${page("Your matters", "Only matters for your organisation are shown")}<div class="card"><div class="list">${data.matters.map((m) => `<div class="list-item"><strong>${esc(m.reference)} · ${esc(m.title)}</strong><small>${badge(m.status)} · ${esc(m.billingArrangement)}</small></div>`).join("") || `<p class="empty">No matters.</p>`}</div></div>`);
  }
  const [overview, docs, appointments, enquiries] = await Promise.all([
    api("/api/portal/overview"), api("/api/portal/documents"), api("/api/portal/appointments"), api("/api/portal/enquiries"),
  ]);
  setView(`
    ${page(`Welcome, ${overview.client.name}`, "Your matters, invoices, receipts, documents and requests")}
    <div class="grid four">
      <div class="card"><div class="muted">Open matters</div><div class="kpi">${overview.totals.openMatters}</div></div>
      <div class="card"><div class="muted">Outstanding</div><div class="kpi">${money(overview.totals.outstandingToea)}</div></div>
      <div class="card"><div class="muted">Trust balance</div><div class="kpi">${money(overview.totals.trustBalanceToea)}</div></div>
      <div class="card"><div class="muted">Receipts</div><div class="kpi">${overview.payments.length}</div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Matters</h2><div class="list">${overview.matters.map((m) => `<div class="list-item"><strong>${esc(m.reference)} · ${esc(m.title)}</strong><small>${badge(m.status)} · ${esc(m.billingArrangement)}</small></div>`).join("") || `<p class="empty">No matters.</p>`}</div>
        <h2 style="margin-top:1rem">Updates</h2><div class="list">${overview.updates.map((u) => `<div class="list-item"><strong>${esc(u.title || "Update")}</strong><small>${esc(u.body)} · ${dt(u.createdAt)}</small></div>`).join("") || `<p class="empty">No updates.</p>`}</div></div>
      <div class="card"><h2>Invoices and receipts</h2><div class="list">${overview.invoices.map((i) => `<div class="list-item"><strong>${esc(i.number)} ${badge(i.status)}</strong><small>${money(i.totalToea)} · ${money(i.outstandingToea)} outstanding</small></div>`).join("") || `<p class="empty">No invoices.</p>`}</div>
        <h2 style="margin-top:1rem">Shared documents</h2><div class="list">${docs.documents.map((d) => `<div class="list-item"><strong>${esc(d.name)}</strong><small>${esc(d.category || "")}</small>${d.signedUrl ? `<a href="${esc(d.signedUrl)}" target="_blank" rel="noopener">Download</a>` : ""}</div>`).join("") || `<p class="empty">No documents shared.</p>`}</div></div>
    </div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Request an appointment</h2><form id="portal-appointment" class="stack"><label>Matter<select name="matterId"><option value="">General</option>${overview.matters.map((m) => `<option value="${esc(m.id)}">${esc(m.reference)}</option>`).join("")}</select></label><label>Preferred date and time<input name="preferredAt" type="datetime-local" required /></label><label>Notes<textarea name="notes"></textarea></label><button class="primary" type="submit">Send request</button><p id="portal-appointment-msg" class="error"></p></form>
        <div class="list" style="margin-top:.6rem">${appointments.appointments.map((a) => `<div class="list-item"><strong>${dt(a.preferredAt)} ${badge(a.status)}</strong><small>${esc(a.notes || "")}</small></div>`).join("")}</div></div>
      <div class="card"><h2>Send an enquiry</h2><form id="portal-enquiry" class="stack"><label>Matter<select name="matterId"><option value="">General</option>${overview.matters.map((m) => `<option value="${esc(m.id)}">${esc(m.reference)}</option>`).join("")}</select></label><label>Subject<input name="subject" required /></label><label>Message<textarea name="body" required></textarea></label><button class="primary" type="submit">Send enquiry</button><p id="portal-enquiry-msg" class="error"></p></form>
        <div class="list" style="margin-top:.6rem">${enquiries.enquiries.map((e) => `<div class="list-item"><strong>${esc(e.subject)} ${badge(e.status)}</strong><small>${esc(e.body)}</small></div>`).join("")}</div></div>
    </div>
  `);
  $("portal-appointment").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target); if (!body.matterId) delete body.matterId;
    try { await api("/api/portal/appointments", { method: "POST", body: JSON.stringify(body) }); toast("Appointment requested."); renderPortal(); }
    catch (error) { $("portal-appointment-msg").textContent = error.message; }
  };
  $("portal-enquiry").onsubmit = async (event) => {
    event.preventDefault();
    const body = formObject(event.target); if (!body.matterId) delete body.matterId;
    try { await api("/api/portal/enquiries", { method: "POST", body: JSON.stringify(body) }); toast("Enquiry sent."); renderPortal(); }
    catch (error) { $("portal-enquiry-msg").textContent = error.message; }
  };
}

/* ---------- Search ---------- */
async function renderSearch(q) {
  const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
  setView(`
    ${page(`Search: ${q}`, "Clients, matters, documents and diary")}
    <div class="split">
      <div class="card"><h2>Matters</h2><div class="list">${res.matters.map((m) => `<div class="list-item"><a href="#/matters/${esc(m.id)}"><strong>${esc(m.reference)} · ${esc(m.title)}</strong></a></div>`).join("") || `<p class="empty">No matters.</p>`}</div>
        <h2 style="margin-top:1rem">Documents</h2><div class="list">${res.documents.map((d) => `<div class="list-item"><strong>${esc(d.name)}</strong></div>`).join("") || `<p class="empty">No documents.</p>`}</div></div>
      <div class="card"><h2>Clients</h2><div class="list">${res.clients.map((c) => `<div class="list-item"><a href="#/clients/${esc(c.id)}"><strong>${esc(c.name)}</strong></a></div>`).join("") || `<p class="empty">No clients.</p>`}</div>
        <h2 style="margin-top:1rem">Diary</h2><div class="list">${res.diary.map((d) => `<div class="list-item"><strong>${esc(d.title)}</strong><small>${dt(d.scheduledAt)}</small></div>`).join("") || `<p class="empty">No diary entries.</p>`}</div></div>
    </div>
  `);
}

boot();
