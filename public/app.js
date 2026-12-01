const TOKEN_KEY = "dl360.token";
let token = sessionStorage.getItem(TOKEN_KEY) || "";
let tenants = [];
let users = [];
let currentId = null;
let slugTouched = false;

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

function toast(message, bad = false) {
  const el = $("toast");
  el.textContent = message;
  el.classList.toggle("bad", bad);
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 3200);
}

function showGate(message = "") {
  $("app").classList.add("hidden");
  $("gate").classList.remove("hidden");
  $("gate-error").textContent = message;
  $("gate-token").focus();
}

async function enterWorkspace() {
  $("gate").classList.add("hidden");
  $("app").classList.remove("hidden");
  await Promise.all([checkHealth(), loadUsers(), refreshTenants()]);
}

async function checkHealth() {
  const pill = $("health-pill");
  try {
    const data = await api("/api/health");
    pill.textContent = data.db === "ok" ? "Database connected" : "Database degraded";
    pill.className = `pill ${data.db === "ok" ? "ok" : "bad"}`;
  } catch {
    pill.textContent = "API unreachable";
    pill.className = "pill bad";
  }
}

async function loadUsers() {
  try {
    users = (await api("/api/users")).users;
  } catch {
    users = [];
  }
  const select = $("member-user");
  select.innerHTML = users.length
    ? users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)} · ${esc(u.email)}</option>`).join("")
    : '<option value="">No users yet</option>';
  select.disabled = users.length === 0;
  $("member-form").querySelector("button").disabled = users.length === 0;
}

async function refreshTenants() {
  try {
    tenants = (await api("/api/tenants")).tenants;
  } catch (error) {
    toast(error.message, true);
    return;
  }
  renderTenants();
  if (currentId && !tenants.some((t) => t.id === currentId)) currentId = null;
  if (currentId) await selectTenant(currentId);
  else showEmpty();
}

function renderTenants() {
  const list = $("tenant-list");
  if (!tenants.length) {
    list.innerHTML = '<p class="empty-note">No firms yet. Create one below.</p>';
    return;
  }
  list.innerHTML = tenants
    .map(
      (t) => `
      <button class="tenant-item ${t.id === currentId ? "active" : ""}" data-id="${esc(t.id)}">
        <strong>${esc(t.name)}</strong>
        <small>${esc(t.slug)} · ${esc(t.plan)}</small>
      </button>`
    )
    .join("");
  list.querySelectorAll(".tenant-item").forEach((btn) => {
    btn.addEventListener("click", () => selectTenant(btn.dataset.id));
  });
}

function showEmpty() {
  $("panel").classList.add("hidden");
  $("empty").classList.remove("hidden");
  $("tenant-title").textContent = "Select a firm";
  $("tenant-meta").textContent = "Choose a firm from the sidebar to view its workspace.";
}

async function selectTenant(id) {
  currentId = id;
  renderTenants();
  try {
    const [detail, members, audit] = await Promise.all([
      api(`/api/tenants/${id}`),
      api(`/api/tenants/${id}/members`),
      api(`/api/tenants/${id}/audit`),
    ]);
    renderDetail(detail);
    renderMembers(members.members);
    renderAudit(audit.entries);
    $("empty").classList.add("hidden");
    $("panel").classList.remove("hidden");
  } catch (error) {
    toast(error.message, true);
  }
}

function renderDetail({ tenant, counts }) {
  $("tenant-title").textContent = tenant.name;
  $("tenant-meta").textContent = `${tenant.slug} · created ${new Date(tenant.createdAt).toLocaleDateString()}`;
  $("stat-plan").textContent = tenant.plan;
  $("stat-members").textContent = counts.members;
  $("stat-audit").textContent = counts.auditEntries;
  $("stat-currency").textContent = tenant.currency;
}

function renderMembers(members) {
  const body = $("members-body");
  if (!members.length) {
    body.innerHTML = '<tr class="empty-row"><td colspan="3">No members in this firm yet.</td></tr>';
    return;
  }
  body.innerHTML = members
    .map(
      (m) => `
      <tr>
        <td>${esc(m.user.name)}</td>
        <td>${esc(m.user.email)}</td>
        <td><span class="role">${esc(m.role)}</span></td>
      </tr>`
    )
    .join("");
}

function renderAudit(entries) {
  const list = $("audit-list");
  if (!entries.length) {
    list.innerHTML = '<li><span class="meta">No audit entries yet.</span></li>';
    return;
  }
  list.innerHTML = entries
    .map((e) => {
      const detail = e.detail && Object.keys(e.detail).length ? JSON.stringify(e.detail) : "";
      return `
        <li>
          <span class="action">${esc(e.action)}</span>
          <span class="meta">${esc(e.entity)}${e.entityId ? ` · ${esc(e.entityId)}` : ""} · ${new Date(e.createdAt).toLocaleString()}</span>
          ${detail ? `<span class="detail">${esc(detail)}</span>` : ""}
        </li>`;
    })
    .join("");
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

$("gate-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  token = $("gate-token").value.trim();
  try {
    await api("/api/tenants");
    sessionStorage.setItem(TOKEN_KEY, token);
    await enterWorkspace();
  } catch (error) {
    showGate(error.message === "Unauthorized" ? "That token was not accepted." : error.message);
  }
});

$("sign-out").addEventListener("click", () => {
  sessionStorage.removeItem(TOKEN_KEY);
  token = "";
  currentId = null;
  showGate();
});

$("refresh-tenants").addEventListener("click", () => refreshTenants());

$("tenant-name").addEventListener("input", (event) => {
  if (!slugTouched) $("tenant-slug").value = slugify(event.target.value);
});
$("tenant-slug").addEventListener("input", () => {
  slugTouched = $("tenant-slug").value.length > 0;
});

$("tenant-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = {
    name: $("tenant-name").value.trim(),
    slug: $("tenant-slug").value.trim(),
    plan: $("tenant-plan").value,
  };
  try {
    const { tenant } = await api("/api/tenants", { method: "POST", body: JSON.stringify(body) });
    $("tenant-form").reset();
    slugTouched = false;
    await refreshTenants();
    await selectTenant(tenant.id);
    toast("Firm created.");
  } catch (error) {
    toast(error.message, true);
  }
});

$("member-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentId) return;
  const body = { userId: $("member-user").value, role: $("member-role").value };
  try {
    await api(`/api/tenants/${currentId}/members`, { method: "POST", body: JSON.stringify(body) });
    await selectTenant(currentId);
    toast("Member added.");
  } catch (error) {
    toast(error.message, true);
  }
});

$("audit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentId) return;
  const body = { action: $("audit-action").value.trim(), entity: $("audit-entity").value.trim() };
  try {
    await api(`/api/tenants/${currentId}/audit`, { method: "POST", body: JSON.stringify(body) });
    $("audit-form").reset();
    await selectTenant(currentId);
    toast("Audit entry recorded.");
  } catch (error) {
    toast(error.message, true);
  }
});

(async function boot() {
  if (!token) {
    showGate();
    return;
  }
  try {
    await api("/api/tenants");
    await enterWorkspace();
  } catch {
    sessionStorage.removeItem(TOKEN_KEY);
    token = "";
    showGate("Session expired. Enter your access token again.");
  }
})();
