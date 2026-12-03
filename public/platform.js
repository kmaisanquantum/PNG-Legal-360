let state = { analytics: null, tenants: [], tickets: [], sessions: [] };

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (toea) => `PGK ${(Number(toea || 0) / 100).toLocaleString("en-PG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dt = (value) => (value ? new Date(value).toLocaleString("en-PG", { dateStyle: "medium", timeStyle: "short" }) : "—");
const badge = (status) => `<span class="status ${esc(status)}">${esc(status)}</span>`;

function toast(message, bad = false) {
  const el = $("platform-toast");
  el.textContent = message;
  el.classList.toggle("bad", bad);
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 3500);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

async function load() {
  const [analytics, tenants, tickets, sessions] = await Promise.all([
    api("/api/platform/analytics"),
    api("/api/platform/tenants"),
    api("/api/platform/tickets"),
    api("/api/platform/impersonation"),
  ]);
  state = { analytics, tenants: tenants.tenants, tickets: tickets.tickets, sessions: sessions.sessions };
  $("platform-status").textContent = "Connected";
  $("platform-status").classList.remove("bad");
}

function showLoadError(error) {
  $("platform-status").textContent = "Database unavailable";
  $("platform-status").classList.add("bad");
  $("platform-view").innerHTML = `
    ${page("Platform data unavailable", "Signed in, but the platform API could not load data")}
    <div class="card">
      <p class="error">${esc(error.message)}</p>
      <p class="muted">The server is reachable and your session is valid. PostgreSQL is not responding, so tenant data cannot be loaded. Check the database service and <code>DATABASE_URL</code>, then reload this page.</p>
    </div>
  `;
  toast("Database unavailable. Platform data could not be loaded.", true);
}

function page(title, subtitle) {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p class="muted">${esc(subtitle || "")}</p></div></div>`;
}

async function render() {
  const hash = location.hash.replace(/^#\/?/, "") || "overview";
  if (hash === "tenants") return renderTenants();
  if (hash === "tickets") return renderTickets();
  if (hash === "impersonation") return renderImpersonation();
  const a = state.analytics;
  $("platform-view").innerHTML = `
    ${page("Platform overview", "Tenants, subscriptions and usage across DeepsLegal360")}
    <div class="grid four">
      <div class="card"><div class="muted">Tenants</div><div class="kpi">${a.tenants.total}</div><small>${a.tenants.active} active · ${a.tenants.suspended} suspended</small></div>
      <div class="card"><div class="muted">MRR</div><div class="kpi">${money(a.subscriptions.mrrToea)}</div><small>${a.subscriptions.active} active plans</small></div>
      <div class="card"><div class="muted">Trial accounts</div><div class="kpi">${a.subscriptions.trial}</div></div>
      <div class="card"><div class="muted">Users / matters</div><div class="kpi">${a.usage.users}</div><small>${a.usage.matters} matters</small></div>
    </div>
    <div class="card" style="margin-top:1rem"><h2>Recent tenants</h2><div class="table-wrap"><table><thead><tr><th>Firm</th><th>Status</th><th>Plan</th><th>Users</th><th>Matters</th><th>Created</th></tr></thead><tbody>
      ${state.tenants.slice(0, 8).map((t) => `<tr><td><a href="#tenants">${esc(t.name)}</a><br><small>${esc(t.slug)}</small></td><td>${badge(t.status)}</td><td>${esc(t.subscription ? t.subscription.planCode : "—")} ${t.subscription ? badge(t.subscription.status) : ""}</td><td>${t.counts.users}</td><td>${t.counts.matters}</td><td>${dt(t.createdAt)}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No tenants.</td></tr>`}
    </tbody></table></div></div>
  `;
}

function renderTenants() {
  $("platform-view").innerHTML = `
    ${page("Tenants", "Suspend, reactivate and inspect firm usage")}
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Firm</th><th>Status</th><th>Plan</th><th>Usage</th><th>Created</th><th>Actions</th></tr></thead><tbody>
      ${state.tenants.map((t) => `<tr><td><strong>${esc(t.name)}</strong><br><small>${esc(t.slug)} · ${esc(t.id)}</small></td><td>${badge(t.status)}</td><td>${esc(t.subscription ? t.subscription.plan.name : "—")}<br><small>${t.subscription ? t.subscription.status : ""}</small></td><td>${t.counts.users} users<br>${t.counts.clients} clients · ${t.counts.matters} matters</td><td>${dt(t.createdAt)}</td><td>
        ${t.status === "ACTIVE" ? `<button class="ghost small" data-suspend="${esc(t.id)}">Suspend</button>` : `<button class="ghost small" data-reactivate="${esc(t.id)}">Reactivate</button>`}
        <button class="ghost small" data-export="${esc(t.id)}">Export</button>
      </td></tr>`).join("")}
    </tbody></table></div></div>
  `;
  document.querySelectorAll("[data-suspend]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("Suspend this tenant? Users will be blocked immediately.")) return;
      await api(`/api/platform/tenants/${btn.dataset.suspend}/suspend`, { method: "POST" });
      toast("Tenant suspended.");
      await load();
      render();
    };
  });
  document.querySelectorAll("[data-reactivate]").forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/platform/tenants/${btn.dataset.reactivate}/reactivate`, { method: "POST" });
      toast("Tenant reactivated.");
      await load();
      render();
    };
  });
  document.querySelectorAll("[data-export]").forEach((btn) => {
    btn.onclick = async () => {
      const data = await api(`/api/platform/tenants/${btn.dataset.export}/export`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "tenant-export.json";
      a.click();
      URL.revokeObjectURL(url);
    };
  });
}

function renderTickets() {
  $("platform-view").innerHTML = `
    ${page("Support tickets", "Tickets raised by firm administrators")}
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Firm</th><th>Subject</th><th>Priority</th><th>Status</th><th>Raised</th><th></th></tr></thead><tbody>
      ${state.tickets.map((t) => `<tr><td>${esc(t.tenantName)}</td><td><strong>${esc(t.subject)}</strong><br><small>${esc(t.body)}</small></td><td>${esc(t.priority)}</td><td>${badge(t.status)}</td><td>${dt(t.createdAt)}</td><td>${t.status !== "RESOLVED" && t.status !== "CLOSED" ? `<button class="ghost small" data-resolve="${esc(t.tenantId)}:${esc(t.id)}">Resolve</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No tickets.</td></tr>`}
    </tbody></table></div></div>
  `;
  document.querySelectorAll("[data-resolve]").forEach((btn) => {
    btn.onclick = async () => {
      const [tenantId, id] = btn.dataset.resolve.split(":");
      const resolution = prompt("Resolution note:");
      if (!resolution) return;
      await api(`/api/platform/tenants/${tenantId}/tickets/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "RESOLVED", resolution }),
      });
      toast("Ticket resolved.");
      await load();
      render();
    };
  });
}

async function renderImpersonation() {
  $("platform-view").innerHTML = `
    ${page("Impersonation", "Only after the firm administrator grants written consent. Every step is audited.")}
    <div class="warning">Do not start a session until the tenant administrator has consented in the practice management app. The platform cannot consent on the firm's behalf.</div>
    <div class="split" style="margin-top:1rem">
      <div class="card"><h2>Request a session</h2><form id="impersonation-form" class="stack">
        <label>Tenant<select name="tenantId" id="imp-tenant" required>${state.tenants.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("")}</select></label>
        <label>Target user<select name="targetUserId" id="imp-user" required></select></label>
        <label>Reason<textarea name="reason" required minlength="5" placeholder="Support investigation reference"></textarea></label>
        <label>Consent reference<input name="consentReference" placeholder="Written authority reference" /></label>
        <button class="primary" type="submit">Create consent request</button>
      </form></div>
      <div class="card"><h2>Sessions</h2><div class="list">${state.sessions.map((s) => `<div class="list-item"><strong>${esc(s.tenantName)} · ${badge(s.status)}</strong><small>Target ${esc(s.targetUserId)} · ${esc(s.reason)}</small><small>Consent: ${esc(s.consentReference || "not granted")}</small><div class="row">${s.status === "CONSENTED" ? `<button class="ghost small" data-start="${esc(s.id)}">Start</button>` : ""}${s.status === "ACTIVE" ? `<button class="ghost small" data-end="${esc(s.id)}">End</button>` : ""}</div></div>`).join("") || `<p class="empty">No impersonation sessions.</p>`}</div></div>
    </div>
  `;
  async function loadUsers() {
    const tenantId = $("imp-tenant").value;
    const res = await api(`/api/platform/tenants/${tenantId}/users`);
    $("imp-user").innerHTML = res.users.map((u) => `<option value="${esc(u.userId)}">${esc(u.name)} (${esc(u.email)}) · ${esc(u.role)}</option>`).join("");
  }
  $("imp-tenant").onchange = loadUsers;
  await loadUsers();
  $("impersonation-form").onsubmit = async (event) => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.target).entries());
    await api("/api/platform/impersonation/request", { method: "POST", body: JSON.stringify(body) });
    toast("Consent request created. Ask the firm administrator to consent.");
    await load();
    render();
  };
  document.querySelectorAll("[data-start]").forEach((btn) => {
    btn.onclick = async () => {
      const res = await api(`/api/platform/impersonation/${btn.dataset.start}/start`, { method: "POST" });
      sessionStorage.setItem("dl360.impersonationToken", res.token);
      toast("Impersonation session started. Token stored for this browser session.");
      await load();
      render();
    };
  });
  document.querySelectorAll("[data-end]").forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/platform/impersonation/${btn.dataset.end}/end`, { method: "POST" });
      sessionStorage.removeItem("dl360.impersonationToken");
      toast("Impersonation session ended and token revoked.");
      await load();
      render();
    };
  });
}

async function renderMfaSetup() {
  const setup = await api("/api/platform/auth/mfa/setup", { method: "POST", body: "{}" });
  $("platform-view").innerHTML = `
    ${page("Protect the platform console", "Super-admin accounts must use an authenticator app")}
    <div class="card">
      <p>Add this secret to Google Authenticator, Microsoft Authenticator or 1Password, then enter the six-digit code.</p>
      <p><code style="word-break:break-all">${esc(setup.secret)}</code></p>
      <p class="muted">${esc(setup.otpauth)}</p>
      <form id="platform-mfa-form" class="stack">
        <label>Authenticator code<input name="code" inputmode="numeric" pattern="\d{6}" maxlength="6" required /></label>
        <button class="primary" type="submit">Enable MFA</button>
        <p id="platform-mfa-error" class="error"></p>
      </form>
    </div>
  `;
  $("platform-mfa-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api("/api/platform/auth/mfa/enable", {
        method: "POST",
        body: JSON.stringify(Object.fromEntries(new FormData(event.target).entries())),
      });
      toast("MFA enabled. Sign in again with your authenticator code.");
      $("platform-app").classList.add("hidden");
      $("platform-auth").classList.remove("hidden");
      $("platform-login").reset();
    } catch (error) {
      $("platform-mfa-error").textContent = error.message;
    }
  };
}

async function boot() {
  try {
    await api("/api/platform/auth/me");
  } catch (error) {
    $("platform-app").classList.add("hidden");
    $("platform-auth").classList.remove("hidden");
    if (!String(error.message).includes("authentication") && !String(error.message).includes("Unauthorized")) {
      $("platform-error").textContent = error.message;
    }
    return;
  }
  $("platform-auth").classList.add("hidden");
  $("platform-app").classList.remove("hidden");
  try {
    await load();
    render();
  } catch (error) {
    showLoadError(error);
  }
}

$("platform-login").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const credentials = Object.fromEntries(new FormData(form).entries());
  try {
    const login = await fetch("/api/platform/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(credentials),
    });
    const data = await login.json().catch(() => null);
    if (!login.ok) throw new Error((data && data.error) || `Request failed (${login.status})`);
    $("platform-auth").classList.add("hidden");
    $("platform-app").classList.remove("hidden");
    $("platform-error").textContent = "";
    form.reset();
    if (data.mfaSetupRequired) {
      await renderMfaSetup();
      return;
    }
    try {
      await load();
      render();
    } catch (error) {
      showLoadError(error);
    }
  } catch (error) {
    $("platform-error").textContent = error.message;
  }
};
$("platform-logout").onclick = async () => {
  await api("/api/platform/auth/logout", { method: "POST" }).catch(() => undefined);
  $("platform-app").classList.add("hidden");
  $("platform-auth").classList.remove("hidden");
};
window.addEventListener("hashchange", () => {
  document.querySelectorAll(".nav a").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === location.hash));
  if (state.analytics) render();
});
boot();
