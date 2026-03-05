// ─── State ────────────────────────────────────────────────────
let allIncidents = [];
let groupedIncidents = [];
let charts = {};

// ─── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  try {
    const res = await fetch('/auth/me');
    if (res.ok) {
      const user = await res.json();
      showDashboard(user);
      loadOnCall();
      await loadIncidents();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }

  // Event listeners
  document.getElementById('refresh-btn').addEventListener('click', () => loadIncidents());
  document.getElementById('apply-filters')?.addEventListener('click', () => loadIncidents());
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.querySelector('.modal-backdrop')?.addEventListener('click', closeModal);
  document.getElementById('filter-search')?.addEventListener('input', debounce(applySearchFilter, 300));

  // Set default date range: last 30 days
  const today = new Date();
  const thirtyDaysAgo = new Date(today);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const dateFromEl = document.getElementById('filter-date-from');
  const dateToEl = document.getElementById('filter-date-to');
  if (dateFromEl) dateFromEl.value = formatDateInput(thirtyDaysAgo);
  if (dateToEl) dateToEl.value = formatDateInput(today);
});

function showLogin() {
  document.getElementById('login-screen').classList.remove('hidden');
  document.getElementById('dashboard').classList.add('hidden');
}

function showDashboard(user) {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('dashboard').classList.remove('hidden');
  if (user.avatarUrl) {
    document.getElementById('user-avatar').src = user.avatarUrl;
  }
  document.getElementById('user-name').textContent = user.displayName;
}

// ─── On-Call ──────────────────────────────────────────────────
async function loadOnCall() {
  try {
    const res = await fetch('/api/oncall');
    const oncalls = await res.json();
    const nameEl = document.getElementById('oncall-name');
    const scheduleEl = document.getElementById('oncall-schedule');
    if (oncalls.length > 0) {
      nameEl.textContent = oncalls.map(oc => oc.user).join(' | ');
      const endTime = oncalls[0].end ? formatDateTime(oncalls[0].end) : '';
      scheduleEl.textContent = oncalls[0].schedule + (endTime ? ` \u2022 Until ${endTime}` : '');
    } else {
      nameEl.textContent = 'No one currently on call';
    }
  } catch {
    document.getElementById('oncall-name').textContent = 'Unable to load';
  }
}

// ─── Data Loading ─────────────────────────────────────────────
async function loadIncidents() {
  const listEl = document.getElementById('incidents-list');
  listEl.innerHTML = '<div class="loading"><span class="spinner"></span> Loading incidents from Jira...</div>';

  const params = new URLSearchParams();
  const status = document.getElementById('filter-status')?.value;
  const priority = document.getElementById('filter-priority')?.value;
  const dateFrom = document.getElementById('filter-date-from')?.value;
  const dateTo = document.getElementById('filter-date-to')?.value;

  if (status && status !== 'all') params.set('status', status);
  if (priority && priority !== 'all') params.set('priority', priority);
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);

  try {
    const res = await fetch(`/api/incidents?${params}`);
    if (res.status === 401) { showLogin(); return; }
    const data = await res.json();
    allIncidents = data.issues || [];
    populateFilterOptions(allIncidents);
    groupedIncidents = groupByTitle(allIncidents);
    renderGroups(groupedIncidents);
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state"><div class="empty-state-icon">&#9888;</div><p>Failed to load incidents. Please try refreshing.</p></div>`;
    console.error(err);
  }
}

// ─── Grouping Logic ───────────────────────────────────────────
function normalizeTitle(title) {
  return title
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')  // UUIDs
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}[:\d.Z]*/g, '<TIMESTAMP>')                     // timestamps
    .replace(/\b\d{10,13}\b/g, '<ID>')                                                           // epoch timestamps / long IDs
    .replace(/\b\d+\b/g, '<N>')                                                                  // other numbers
    .replace(/\s+/g, ' ')
    .trim();
}

function groupByTitle(incidents) {
  const groups = new Map();

  for (const inc of incidents) {
    const normalized = normalizeTitle(inc.summary);
    if (!groups.has(normalized)) {
      groups.set(normalized, {
        normalizedTitle: normalized,
        displayTitle: inc.summary,
        incidents: [],
      });
    }
    groups.get(normalized).incidents.push(inc);
  }

  // Sort by count descending
  return Array.from(groups.values()).sort((a, b) => b.incidents.length - a.incidents.length);
}

// ─── Summary Stats ────────────────────────────────────────────
function renderSummary(incidents, groups) {
  const totalEl = document.getElementById('stat-total');
  const openEl = document.getElementById('stat-open');
  const topErrorEl = document.getElementById('stat-top-error');
  const avgResEl = document.getElementById('stat-avg-resolution');

  if (!totalEl) return; // Summary section not in DOM

  totalEl.textContent = incidents.length;

  const openCount = incidents.filter(i => i.statusCategory !== 'done').length;
  if (openEl) openEl.textContent = openCount;

  if (topErrorEl) {
    if (groups.length > 0) {
      const top = groups[0];
      topErrorEl.textContent = `${truncate(top.displayTitle, 50)} (${top.incidents.length}x)`;
    } else {
      topErrorEl.textContent = 'N/A';
    }
  }

  // Average resolution time
  if (avgResEl) {
    const resolved = incidents.filter(i => i.resolutionDate);
    if (resolved.length > 0) {
      const totalHours = resolved.reduce((sum, i) => {
        const created = new Date(i.created);
        const resolvedAt = new Date(i.resolutionDate);
        return sum + (resolvedAt - created) / (1000 * 60 * 60);
      }, 0);
      const avg = totalHours / resolved.length;
      avgResEl.textContent = avg < 24 ? `${Math.round(avg)}h` : `${(avg / 24).toFixed(1)}d`;
    } else {
      avgResEl.textContent = 'N/A';
    }
  }
}

// ─── Charts ───────────────────────────────────────────────────
function renderCharts(incidents, groups) {
  renderTrendChart(incidents);
  renderErrorsChart(groups);
  renderPriorityChart(incidents);
}

function renderTrendChart(incidents) {
  const el = document.getElementById('trend-chart');
  if (!el) return;
  const ctx = el.getContext('2d');
  if (charts.trend) charts.trend.destroy();

  // Group by week
  const weekMap = {};
  for (const inc of incidents) {
    const d = new Date(inc.created);
    const weekStart = new Date(d);
    weekStart.setDate(d.getDate() - d.getDay());
    const key = weekStart.toISOString().slice(0, 10);
    weekMap[key] = (weekMap[key] || 0) + 1;
  }

  const sortedWeeks = Object.keys(weekMap).sort();
  charts.trend = new Chart(ctx, {
    type: 'line',
    data: {
      labels: sortedWeeks.map(w => formatWeekLabel(w)),
      datasets: [{
        label: 'Incidents',
        data: sortedWeeks.map(w => weekMap[w]),
        borderColor: '#4f46e5',
        backgroundColor: 'rgba(79, 70, 229, 0.1)',
        fill: true,
        tension: 0.3,
        pointRadius: 4,
      }],
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, ticks: { stepSize: 1 } },
      },
    },
  });
}

function renderErrorsChart(groups) {
  const el = document.getElementById('errors-chart');
  if (!el) return;
  const ctx = el.getContext('2d');
  if (charts.errors) charts.errors.destroy();

  const top10 = groups.slice(0, 10);
  charts.errors = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: top10.map(g => truncate(g.displayTitle, 40)),
      datasets: [{
        label: 'Occurrences',
        data: top10.map(g => g.incidents.length),
        backgroundColor: [
          '#ef4444', '#f59e0b', '#3b82f6', '#10b981', '#8b5cf6',
          '#ec4899', '#06b6d4', '#f97316', '#84cc16', '#6366f1',
        ],
        borderRadius: 6,
      }],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      plugins: { legend: { display: false } },
      scales: {
        x: { beginAtZero: true, ticks: { stepSize: 1 } },
      },
    },
  });
}

function renderPriorityChart(incidents) {
  const el = document.getElementById('priority-chart');
  if (!el) return;
  const ctx = el.getContext('2d');
  if (charts.priority) charts.priority.destroy();

  const priorityMap = {};
  for (const inc of incidents) {
    const p = inc.priority || 'Unset';
    priorityMap[p] = (priorityMap[p] || 0) + 1;
  }

  const priorityColors = {
    Highest: '#ef4444',
    High: '#f97316',
    Medium: '#f59e0b',
    Low: '#3b82f6',
    Lowest: '#6b7280',
    Unset: '#d1d5db',
  };

  const labels = Object.keys(priorityMap);
  charts.priority = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{
        data: labels.map(l => priorityMap[l]),
        backgroundColor: labels.map(l => priorityColors[l] || '#9ca3af'),
      }],
    },
    options: {
      responsive: true,
      plugins: {
        legend: { position: 'bottom', labels: { boxWidth: 12, padding: 8 } },
      },
    },
  });
}

// ─── Render Groups ────────────────────────────────────────────
function renderGroups(groups) {
  const listEl = document.getElementById('incidents-list');
  document.getElementById('group-count').textContent = `${groups.length} groups`;

  if (groups.length === 0) {
    listEl.innerHTML = '<div class="empty-state"><div class="empty-state-icon">&#10004;</div><p>No incidents found for the selected filters.</p></div>';
    return;
  }

  listEl.innerHTML = groups.map((group, idx) => {
    const countClass = group.incidents.length >= 5 ? '' : group.incidents.length >= 3 ? 'medium' : 'low';
    const latestDate = formatDate(group.incidents[0].created);
    const resolvedCount = group.incidents.filter(i => i.statusCategory === 'done').length;
    const parentKeys = [...new Set(group.incidents.filter(i => i.parentKey).map(i => i.parentKey))];

    // Find resolution hints from resolved incidents
    const resolvedIncidents = group.incidents.filter(i => i.resolution);
    const resolutionHint = resolvedIncidents.length > 0
      ? `${resolvedIncidents.length} of ${group.incidents.length} were resolved (${resolvedIncidents.map(i => i.resolution).filter((v,i,a) => a.indexOf(v) === i).join(', ')})`
      : null;

    const assignees = [...new Map(group.incidents.filter(i => i.assignee).map(i => [i.assignee.displayName, i.assignee])).values()];

    return `
      <div class="incident-group">
        <div class="group-header" onclick="toggleGroup(${idx})">
          <span class="group-expand">&#9654;</span>
          <span class="group-count-badge ${countClass}">${group.incidents.length}</span>
          <span class="group-title">${escapeHtml(group.displayTitle)}</span>
          <div class="group-assignees">
            ${assignees.length > 0 ? assignees.map(a => `<span class="group-assignee"><img src="${a.avatarUrl}" alt="">${escapeHtml(a.displayName)}</span>`).join('') : '<span class="group-assignee"><em>Unassigned</em></span>'}
          </div>
          <div class="group-meta">
            ${parentKeys.length > 0 ? `<span class="group-meta-item">&#128279; ${parentKeys.length} Problem(s)</span>` : ''}
            <span class="group-meta-item">&#10004; ${resolvedCount}/${group.incidents.length} resolved</span>
            <span class="group-meta-item">&#128197; Latest: ${latestDate}</span>
          </div>
        </div>
        <div class="group-body" id="group-${idx}">
          ${resolutionHint ? `<div class="group-resolution-hint"><strong>Resolution history:</strong> ${resolutionHint}. Click on resolved incidents to see comments and solution details.</div>` : ''}
          ${group.incidents.map(inc => renderIncidentRow(inc)).join('')}
          <div class="similar-resolved-section" id="similar-resolved-${idx}">
            <div class="similar-resolved-loading"><span class="spinner"></span> Loading similar resolved incidents...</div>
          </div>
          <div class="ai-advice-section">
            <button class="btn btn-sm btn-ai" onclick="getAiAdvice(${idx}, event)">Get AI Advice</button>
            <div class="ai-advice-content" id="ai-advice-${idx}"></div>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderIncidentRow(inc) {
  const statusClass = inc.statusCategory === 'done' ? 'status-done'
    : inc.status?.toLowerCase().includes('progress') ? 'status-inprogress'
    : 'status-open';

  return `
    <div class="incident-row" onclick="showIncidentDetail('${inc.key}')">
      <div class="incident-row-main">
        <span class="incident-key">${inc.key}</span>
        <span class="incident-summary">${escapeHtml(truncate(inc.summary, 80))}</span>
        <span class="incident-status ${statusClass}">${escapeHtml(inc.status || 'Unknown')}</span>
        <span class="incident-date">${formatDate(inc.created)}</span>
        <span class="incident-reporter" title="Reporter">
          ${inc.reporter ? `${inc.reporter.avatarUrl ? `<img src="${inc.reporter.avatarUrl}" alt="">` : ''}${escapeHtml(inc.reporter.displayName)}` : ''}
        </span>
        <span class="incident-assignee">
          ${inc.assignee ? `<img src="${inc.assignee.avatarUrl}" alt="">${escapeHtml(inc.assignee.displayName)}` : '<em>Unassigned</em>'}
        </span>
        <span class="incident-comments" title="Comments">${inc.commentCount > 0 ? `&#128172; ${inc.commentCount}` : ''}</span>
      </div>
      ${inc.description ? `<div class="incident-description">${escapeHtml(truncate(inc.description, 200))}</div>` : ''}
      ${inc.makeExecutionUrl ? `<div class="incident-make-url"><a href="${escapeHtml(inc.makeExecutionUrl)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Make Execution URL</a></div>` : ''}
    </div>
  `;
}

// ─── Interactions ─────────────────────────────────────────────
function toggleGroup(idx) {
  const body = document.getElementById(`group-${idx}`);
  const header = body.previousElementSibling;
  body.classList.toggle('open');
  header.classList.toggle('expanded');

  // Load similar resolved incidents on first expand
  const section = document.getElementById(`similar-resolved-${idx}`);
  if (body.classList.contains('open') && !section.dataset.loaded) {
    section.dataset.loaded = 'true';
    loadSimilarResolved(idx);
  }
}

async function loadSimilarResolved(groupIdx) {
  const group = groupedIncidents[groupIdx];
  const section = document.getElementById(`similar-resolved-${groupIdx}`);

  try {
    const res = await fetch(`/api/similar-resolved?summary=${encodeURIComponent(group.displayTitle)}`);
    const resolved = await res.json();

    if (resolved.length === 0) {
      section.innerHTML = '<div class="similar-resolved-empty">No similar resolved incidents found in the last 10 days.</div>';
      return;
    }

    section.innerHTML = `
      <div class="similar-resolved-header">Similar Resolved Incidents (last 10 days)</div>
      ${resolved.map(inc => `
        <div class="similar-resolved-item">
          <div class="similar-resolved-title">
            <a href="https://appsflyer.atlassian.net/browse/${inc.key}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${escapeHtml(inc.key)}</a>
            <span>${escapeHtml(truncate(inc.summary, 80))}</span>
            <span class="similar-resolved-badge">${escapeHtml(inc.resolution || 'Resolved')}</span>
            ${inc.assignee ? `<span class="similar-resolved-assignee">${escapeHtml(inc.assignee)}</span>` : ''}
            <span class="similar-resolved-date">${formatDate(inc.resolutionDate)}</span>
          </div>
          ${inc.comments.length > 0 ? `
            <div class="similar-resolved-comments">
              <div class="similar-resolved-comments-label">How it was solved:</div>
              ${inc.comments.map(c => `
                <div class="similar-resolved-comment">
                  <strong>${escapeHtml(c.author)}</strong> <span class="comment-date">${formatDate(c.created)}</span>
                  <div>${escapeHtml(truncate(c.body, 300))}</div>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      `).join('')}
    `;
  } catch {
    section.innerHTML = '<div class="similar-resolved-empty">Failed to load similar resolved incidents.</div>';
  }
}

async function showIncidentDetail(key) {
  const modal = document.getElementById('detail-modal');
  const body = document.getElementById('modal-body');
  modal.classList.remove('hidden');
  body.innerHTML = '<div class="loading"><span class="spinner"></span> Loading details...</div>';

  try {
    const [incRes, transRes] = await Promise.all([
      fetch(`/api/incident/${key}`),
      fetch(`/api/incident/${key}/transitions`),
    ]);
    const inc = await incRes.json();
    const transitions = transRes.ok ? await transRes.json() : [];

    const priorityClass = `priority-${(inc.priority || 'medium').toLowerCase()}`;

    body.innerHTML = `
      <div class="modal-detail">
        <h2>${escapeHtml(inc.key)}: ${escapeHtml(inc.summary)}</h2>
        <div class="detail-meta">
          <span class="detail-badge ${priorityClass}">${escapeHtml(inc.priority || 'Unset')}</span>
          ${inc.resolution ? `<span class="detail-badge" style="background:#d1fae5;color:#065f46">Resolution: ${escapeHtml(inc.resolution)}</span>` : ''}
          <span class="detail-badge" style="background:#f3f4f6">Created: ${formatDateTime(inc.created)}</span>
          ${inc.resolutionDate ? `<span class="detail-badge" style="background:#f3f4f6">Resolved: ${formatDateTime(inc.resolutionDate)}</span>` : ''}
        </div>

        <!-- Status Change -->
        <div class="action-row">
          <label class="action-label">Status:</label>
          <span class="detail-badge" id="current-status-badge">${escapeHtml(inc.status || 'Unknown')}</span>
          ${transitions.length > 0 ? `
            <select class="action-select" id="transition-select">
              <option value="">Move to...</option>
              ${transitions.map(t => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('')}
            </select>
            <button class="btn btn-sm btn-primary" id="transition-btn" disabled>Update Status</button>
          ` : ''}
          <span class="action-feedback" id="transition-feedback"></span>
        </div>
        <div id="transition-fields" class="transition-fields"></div>

        <!-- Assignee Change -->
        <div class="action-row">
          <label class="action-label">Assignee:</label>
          <span id="current-assignee">${escapeHtml(inc.assignee || 'Unassigned')}</span>
          <div class="assignee-picker" id="assignee-picker">
            <input type="text" class="action-search" id="assignee-search" placeholder="Search users..." autocomplete="off">
            <div class="assignee-dropdown hidden" id="assignee-dropdown"></div>
          </div>
          <button class="btn btn-sm btn-secondary" id="unassign-btn" ${!inc.assignee ? 'disabled' : ''}>Unassign</button>
          <span class="action-feedback" id="assignee-feedback"></span>
        </div>

        <p><strong>Reporter:</strong> ${escapeHtml(inc.reporter || 'Unknown')}</p>
        ${inc.parentKey ? `<p><strong>Problem:</strong> <a href="https://appsflyer.atlassian.net/browse/${inc.parentKey}" target="_blank">${inc.parentKey}</a> - ${escapeHtml(inc.parentSummary || '')}</p>` : ''}

        <div class="comments-section">
          <h3>Comments (${inc.comments?.length || 0})</h3>
          ${(inc.comments && inc.comments.length > 0) ? inc.comments.map(c => `
            <div class="comment-item">
              <div class="comment-header">
                ${c.authorAvatar ? `<img src="${c.authorAvatar}" class="avatar" style="width:20px;height:20px" alt="">` : ''}
                <span class="comment-author">${escapeHtml(c.author)}</span>
                <span class="comment-date">${formatDateTime(c.created)}</span>
              </div>
              <div class="comment-body">${escapeHtml(c.body)}</div>
            </div>
          `).join('') : '<p style="color:var(--text-secondary);padding:12px 0">No comments yet.</p>'}
        </div>
      </div>
    `;

    // Wire up transition button
    const transSelect = document.getElementById('transition-select');
    const transBtn = document.getElementById('transition-btn');
    if (transSelect && transBtn) {
      transSelect.addEventListener('change', () => {
        transBtn.disabled = !transSelect.value;
        renderTransitionFields(transitions, transSelect.value);
      });
      transBtn.addEventListener('click', () => transitionIssue(key, transSelect, transBtn, transitions));
    }

    // Wire up assignee search
    const searchInput = document.getElementById('assignee-search');
    const dropdown = document.getElementById('assignee-dropdown');
    if (searchInput && dropdown) {
      searchInput.addEventListener('input', debounce(() => searchAssignees(key, searchInput, dropdown), 300));
      searchInput.addEventListener('focus', () => {
        if (dropdown.children.length > 0) dropdown.classList.remove('hidden');
      });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#assignee-picker')) dropdown.classList.add('hidden');
      }, { once: false });
    }

    // Wire up unassign button
    const unassignBtn = document.getElementById('unassign-btn');
    if (unassignBtn) {
      unassignBtn.addEventListener('click', () => assignIssue(key, null));
    }
  } catch (err) {
    body.innerHTML = '<div class="empty-state">Failed to load incident details.</div>';
    console.error(err);
  }
}

function renderTransitionFields(transitions, transitionId) {
  const container = document.getElementById('transition-fields');
  if (!transitionId) {
    container.innerHTML = '';
    return;
  }

  const transition = transitions.find(t => t.id === transitionId);

  const fieldsHtml = (transition && transition.fields.length > 0)
    ? transition.fields.map(field => {
        const reqLabel = field.required ? ' <span class="required">*</span>' : '';
        if (field.allowedValues && field.allowedValues.length > 0) {
          return `
            <div class="transition-field">
              <label>${escapeHtml(field.name)}${reqLabel}</label>
              <select id="tfield-${field.id}" data-field-id="${field.id}" data-required="${field.required}" class="action-select">
                <option value="">Select ${escapeHtml(field.name)}...</option>
                ${field.allowedValues.map(v => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join('')}
              </select>
            </div>
          `;
        }
        return `
          <div class="transition-field">
            <label>${escapeHtml(field.name)}${reqLabel}</label>
            <input type="text" id="tfield-${field.id}" data-field-id="${field.id}" data-required="${field.required}" class="action-search" placeholder="Enter ${escapeHtml(field.name)}...">
          </div>
        `;
      }).join('')
    : '';

  const commentHtml = `
    <div class="transition-field transition-field-full">
      <label>Add Comment</label>
      <textarea id="transition-comment" class="transition-comment" placeholder="Add a comment (optional)..." rows="3"></textarea>
    </div>
  `;

  container.innerHTML = fieldsHtml + commentHtml;
}

async function transitionIssue(key, selectEl, btnEl, transitions) {
  const transitionId = selectEl.value;
  if (!transitionId) return;
  const feedback = document.getElementById('transition-feedback');

  // Collect field values
  const transition = transitions.find(t => t.id === transitionId);
  const fields = {};
  if (transition && transition.fields.length > 0) {
    for (const field of transition.fields) {
      const el = document.getElementById(`tfield-${field.id}`);
      if (field.required && (!el || !el.value)) {
        feedback.textContent = `Please fill in: ${field.name}`;
        feedback.className = 'action-feedback error';
        return;
      }
      if (el && el.value) {
        if (field.allowedValues) {
          fields[field.id] = { id: el.value };
        } else {
          fields[field.id] = el.value;
        }
      }
    }
  }
  const comment = (document.getElementById('transition-comment')?.value || '').trim();

  btnEl.disabled = true;
  btnEl.textContent = 'Updating...';
  feedback.textContent = '';

  try {
    const res = await fetch(`/api/incident/${key}/transition`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transitionId, fields, comment }),
    });
    const data = await res.json();
    if (res.ok) {
      const selectedName = selectEl.options[selectEl.selectedIndex].text;
      document.getElementById('current-status-badge').textContent = selectedName;
      feedback.textContent = 'Updated!';
      feedback.className = 'action-feedback success';
      selectEl.value = '';
      document.getElementById('transition-fields').innerHTML = '';
      setTimeout(() => showIncidentDetail(key), 1000);
    } else {
      feedback.textContent = data.error || 'Failed';
      feedback.className = 'action-feedback error';
    }
  } catch {
    feedback.textContent = 'Failed to update';
    feedback.className = 'action-feedback error';
  }
  btnEl.disabled = false;
  btnEl.textContent = 'Update Status';
}

async function searchAssignees(issueKey, inputEl, dropdownEl) {
  const query = inputEl.value.trim();
  if (query.length < 2) {
    dropdownEl.classList.add('hidden');
    return;
  }

  try {
    const res = await fetch(`/api/users/search?query=${encodeURIComponent(query)}`);
    const users = await res.json();

    if (users.length === 0) {
      dropdownEl.innerHTML = '<div class="assignee-option empty">No users found</div>';
    } else {
      dropdownEl.innerHTML = users.map(u => `
        <div class="assignee-option" data-account-id="${escapeHtml(u.accountId)}">
          ${u.avatarUrl ? `<img src="${u.avatarUrl}" alt="" class="avatar" style="width:20px;height:20px">` : ''}
          <span>${escapeHtml(u.displayName)}</span>
        </div>
      `).join('');

      dropdownEl.querySelectorAll('.assignee-option[data-account-id]').forEach(el => {
        el.addEventListener('click', () => {
          assignIssue(issueKey, el.dataset.accountId, el.querySelector('span').textContent);
          dropdownEl.classList.add('hidden');
          inputEl.value = '';
        });
      });
    }
    dropdownEl.classList.remove('hidden');
  } catch {
    dropdownEl.innerHTML = '<div class="assignee-option empty">Search failed</div>';
    dropdownEl.classList.remove('hidden');
  }
}

async function assignIssue(key, accountId, displayName) {
  const feedback = document.getElementById('assignee-feedback');
  feedback.textContent = 'Updating...';
  feedback.className = 'action-feedback';

  try {
    const res = await fetch(`/api/incident/${key}/assignee`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId }),
    });
    const data = await res.json();
    if (res.ok) {
      document.getElementById('current-assignee').textContent = displayName || 'Unassigned';
      document.getElementById('unassign-btn').disabled = !accountId;
      feedback.textContent = 'Updated!';
      feedback.className = 'action-feedback success';
    } else {
      feedback.textContent = data.error || 'Failed';
      feedback.className = 'action-feedback error';
    }
  } catch {
    feedback.textContent = 'Failed to update';
    feedback.className = 'action-feedback error';
  }
}

async function getAiAdvice(groupIdx, event) {
  event.stopPropagation();
  const adviceEl = document.getElementById(`ai-advice-${groupIdx}`);
  const btn = event.target;
  btn.disabled = true;
  btn.textContent = 'Thinking...';
  adviceEl.innerHTML = '<span class="spinner"></span> Getting AI advice...';

  const group = groupedIncidents[groupIdx];
  try {
    const res = await fetch('/api/advice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incidents: group.incidents }),
    });
    const data = await res.json();
    if (data.advice) {
      adviceEl.innerHTML = `<div class="ai-advice-text">${escapeHtml(data.advice).replace(/\n/g, '<br>')}</div>`;
    } else {
      adviceEl.innerHTML = `<div class="ai-advice-error">Failed to get advice: ${escapeHtml(data.error || 'Unknown error')}</div>`;
    }
  } catch (err) {
    adviceEl.innerHTML = '<div class="ai-advice-error">Failed to get AI advice.</div>';
  }
  btn.disabled = false;
  btn.textContent = 'Get AI Advice';
}

function closeModal() {
  document.getElementById('detail-modal').classList.add('hidden');
}

// ─── Filter Helpers ───────────────────────────────────────────
function populateFilterOptions(incidents) {
  const statusSelect = document.getElementById('filter-status');
  const prioritySelect = document.getElementById('filter-priority');

  if (!statusSelect || !prioritySelect) return;

  const statuses = [...new Set(incidents.map(i => i.status).filter(Boolean))];
  const priorities = [...new Set(incidents.map(i => i.priority).filter(Boolean))];

  // Preserve current selections
  const currentStatus = statusSelect.value;
  const currentPriority = prioritySelect.value;

  statusSelect.innerHTML = '<option value="all">All</option>' + statuses.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  prioritySelect.innerHTML = '<option value="all">All</option>' + priorities.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');

  statusSelect.value = currentStatus;
  prioritySelect.value = currentPriority;
}

function applySearchFilter() {
  const search = (document.getElementById('filter-search')?.value || '').toLowerCase();
  if (!search) {
    renderGroups(groupedIncidents);
    return;
  }
  const filtered = groupedIncidents.filter(g =>
    g.displayTitle.toLowerCase().includes(search) ||
    g.incidents.some(i => i.key.toLowerCase().includes(search))
  );
  renderGroups(filtered);
}

// ─── Utilities ────────────────────────────────────────────────
function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function formatDateTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatDateInput(date) {
  return date.toISOString().slice(0, 10);
}

function formatWeekLabel(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function truncate(str, len) {
  if (!str) return '';
  return str.length > len ? str.slice(0, len) + '...' : str;
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function debounce(fn, delay) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}
