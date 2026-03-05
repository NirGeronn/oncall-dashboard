const express = require('express');
const session = require('express-session');
const axios = require('axios');
const path = require('path');
const OpenAI = require('openai');

// Load .env if present
try {
  const fs = require('fs');
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const idx = trimmed.indexOf('=');
        if (idx > 0) {
          const key = trimmed.slice(0, idx).trim();
          const val = trimmed.slice(idx + 1).trim();
          process.env[key] = val;
        }
      }
    }
  }
} catch (e) { /* ignore */ }

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.ATLASSIAN_CLIENT_ID;
const CLIENT_SECRET = process.env.ATLASSIAN_CLIENT_SECRET;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const CALLBACK_URL = `${BASE_URL}/auth/callback`;
const JIRA_SITE = 'appsflyer.atlassian.net';
const PAGERDUTY_API_KEY = process.env.PAGERDUTY_API_KEY;
const PAGERDUTY_SCHEDULE_ID = process.env.PAGERDUTY_SCHEDULE_ID;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

// Trust Cloud Run's proxy so secure cookies and sessions work
app.set('trust proxy', 1);

app.use(session({
  secret: process.env.SESSION_SECRET || 'oncall-dashboard-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 8 * 60 * 60 * 1000, // 8 hours
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  },
}));

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Simple in-memory cache for Jira responses (5-minute TTL)
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function getCached(key) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.time < CACHE_TTL) return entry.data;
  cache.delete(key);
  return null;
}

function setCache(key, data) {
  cache.set(key, { data, time: Date.now() });
}

// Auth middleware
function requireAuth(req, res, next) {
  if (!req.session.accessToken) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  next();
}

// Helper to make Jira API requests
async function jiraRequest(accessToken, cloudId, endpoint, params = {}) {
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${endpoint}`;
  const response = await axios.get(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    params,
  });
  return response.data;
}

// Helper to make Jira write requests (PUT/POST)
async function jiraWriteRequest(accessToken, cloudId, endpoint, method, data) {
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${endpoint}`;
  const response = await axios({
    method,
    url,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    data,
  });
  return response.data;
}

// ─── OAuth Routes ────────────────────────────────────────────────

app.get('/auth/login', (req, res) => {
  const scopes = 'read:jira-work read:jira-user write:jira-work offline_access';
  const authUrl = `https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=${CLIENT_ID}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(CALLBACK_URL)}&response_type=code&prompt=consent`;
  res.redirect(authUrl);
});

app.get('/auth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Missing authorization code');

  try {
    // Exchange code for tokens
    const tokenRes = await axios.post('https://auth.atlassian.com/oauth/token', {
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      redirect_uri: CALLBACK_URL,
    });

    req.session.accessToken = tokenRes.data.access_token;
    req.session.refreshToken = tokenRes.data.refresh_token;

    // Get accessible resources (cloud ID)
    const resourcesRes = await axios.get('https://api.atlassian.com/oauth/token/accessible-resources', {
      headers: { Authorization: `Bearer ${req.session.accessToken}` },
    });

    const site = resourcesRes.data.find(r => r.url.includes(JIRA_SITE));
    if (site) {
      req.session.cloudId = site.id;
    } else if (resourcesRes.data.length > 0) {
      req.session.cloudId = resourcesRes.data[0].id;
    }

    res.redirect('/');
  } catch (err) {
    console.error('OAuth callback error:', err.response?.data || err.message);
    res.status(500).send('Authentication failed. Check server logs.');
  }
});

app.get('/auth/me', requireAuth, async (req, res) => {
  try {
    const user = await jiraRequest(req.session.accessToken, req.session.cloudId, '/myself');
    res.json({
      displayName: user.displayName,
      avatarUrl: user.avatarUrls?.['48x48'],
      emailAddress: user.emailAddress,
    });
  } catch (err) {
    console.error('Failed to get user:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to get user info' });
  }
});

app.get('/auth/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// ─── PagerDuty Routes ────────────────────────────────────────────

app.get('/api/oncall', async (req, res) => {
  try {
    const cacheKey = 'pagerduty:oncall';
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const now = new Date().toISOString();
    const response = await axios.get(`https://api.pagerduty.com/oncalls`, {
      headers: {
        Authorization: `Token token=${PAGERDUTY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      params: {
        'schedule_ids[]': PAGERDUTY_SCHEDULE_ID,
        since: now,
        until: now,
      },
    });

    const oncalls = (response.data.oncalls || []).map(oc => ({
      user: oc.user?.summary || 'Unknown',
      schedule: oc.schedule?.summary || 'Unknown',
      start: oc.start,
      end: oc.end,
      escalationLevel: oc.escalation_level,
    }));

    setCache(cacheKey, oncalls);
    res.json(oncalls);
  } catch (err) {
    console.error('PagerDuty error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch on-call data' });
  }
});

// ─── Similar Resolved Incidents Route ────────────────────────────

app.get('/api/similar-resolved', requireAuth, async (req, res) => {
  try {
    const { summary } = req.query;
    if (!summary) return res.status(400).json({ error: 'Missing summary parameter' });

    // Extract key words from summary (remove special chars, short words, emojis)
    const keywords = summary
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 3)
      .slice(0, 5)
      .join(' ');

    if (!keywords) return res.json([]);

    const cacheKey = `similar:${keywords}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const tenDaysAgo = new Date();
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);
    const dateStr = tenDaysAgo.toISOString().slice(0, 10);

    const jql = `project = BASD AND issuetype in ("[IS] Problem", "[IS] Incident") AND status in (Closed, Done, Resolved) AND resolved >= "${dateStr}" AND text ~ "${keywords.replace(/"/g, '\\"')}" ORDER BY resolved DESC`;

    const data = await jiraRequest(req.session.accessToken, req.session.cloudId, '/search/jql', {
      jql,
      fields: 'summary,status,resolution,resolutiondate,comment,assignee',
      maxResults: 5,
    });

    const results = (data.issues || []).map(issue => ({
      key: issue.key,
      summary: issue.fields.summary,
      resolution: issue.fields.resolution?.name,
      resolutionDate: issue.fields.resolutiondate,
      assignee: issue.fields.assignee?.displayName,
      comments: (issue.fields.comment?.comments || [])
        .slice(-3)
        .map(c => ({
          author: c.author?.displayName,
          created: c.created,
          body: extractTextFromADF(c.body),
        })),
    }));

    setCache(cacheKey, results);
    res.json(results);
  } catch (err) {
    console.error('Similar resolved error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch similar resolved incidents' });
  }
});

// ─── AI Advice Route ─────────────────────────────────────────────

app.post('/api/advice', requireAuth, async (req, res) => {
  if (!openai) return res.status(500).json({ error: 'OpenAI API key not configured' });

  try {
    const { incidents } = req.body;
    if (!incidents || incidents.length === 0) return res.status(400).json({ error: 'No incidents provided' });

    const incidentSummary = incidents.map(inc =>
      `- ${inc.key}: "${inc.summary}" (Status: ${inc.status}, Priority: ${inc.priority || 'Unset'})${inc.description ? `\n  Description: ${inc.description}` : ''}`
    ).join('\n');

    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'You are an expert on-call engineer helping solve Make.com (Integromat) scenario incidents. You work at AppsFlyer in the BizApps team. Provide concise, actionable advice for resolving incidents. Focus on practical steps the on-call engineer should take. Keep your response short and structured with bullet points.'
        },
        {
          role: 'user',
          content: `These are open incidents from Jira (project BASD). Please provide advice on how to investigate and resolve them:\n\n${incidentSummary}`
        }
      ],
      max_tokens: 500,
    });

    res.json({ advice: completion.choices[0].message.content });
  } catch (err) {
    console.error('OpenAI error:', err.message);
    res.status(500).json({ error: 'Failed to get AI advice' });
  }
});

// ─── API Routes ──────────────────────────────────────────────────

app.get('/api/incidents', requireAuth, async (req, res) => {
  try {
    const { status, priority, dateFrom, dateTo, maxResults = 200 } = req.query;

    let jql = 'project = BASD AND (Sprint not in futureSprints() AND Sprint not in openSprints() OR Sprint is EMPTY) AND "IS Assigned Team" in ("Biz App - Apps (Integrations 1st level)", "Biz App - Apps (SA)") AND issuetype in ("[IS] Problem", "[IS] Incident") AND (issueLinkType not in ("is caused by") OR issueLinkType is EMPTY) AND status in (Open, "Pending Review", "Awaiting External Source", "Awaiting internal team", "In Progress", Test, "EE Required", "Ready For Development", Reopened, "In Discovery", "Awaiting Fix", "On Hold") AND (parent in (BA-12, BA-9) OR parent is EMPTY) ORDER BY created DESC';

    const cacheKey = `incidents:${jql}:${maxResults}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const fields = 'summary,status,priority,created,updated,resolutiondate,resolution,assignee,reporter,comment,parent,labels,description,customfield_10001,customfield_11994';

    // Paginate to get all results up to maxResults
    let allIssues = [];
    const pageSize = 100;
    let nextPageToken = null;

    while (allIssues.length < maxResults) {
      const params = {
        jql,
        fields,
        maxResults: Math.min(pageSize, maxResults - allIssues.length),
      };
      if (nextPageToken) params.nextPageToken = nextPageToken;

      const data = await jiraRequest(req.session.accessToken, req.session.cloudId, '/search/jql', params);

      allIssues = allIssues.concat(data.issues || []);
      nextPageToken = data.nextPageToken;
      if (!nextPageToken) break;
    }

    const result = {
      total: allIssues.length,
      issues: allIssues.map(issue => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        statusCategory: issue.fields.status?.statusCategory?.key,
        priority: issue.fields.priority?.name,
        created: issue.fields.created,
        updated: issue.fields.updated,
        resolutionDate: issue.fields.resolutiondate,
        resolution: issue.fields.resolution?.name,
        assignee: issue.fields.assignee ? {
          displayName: issue.fields.assignee.displayName,
          avatarUrl: issue.fields.assignee.avatarUrls?.['24x24'],
        } : null,
        reporter: issue.fields.reporter ? {
          displayName: issue.fields.reporter.displayName,
          avatarUrl: issue.fields.reporter.avatarUrls?.['24x24'],
        } : null,
        parentKey: issue.fields.parent?.key,
        parentSummary: issue.fields.parent?.fields?.summary,
        description: extractTextFromADF(issue.fields.description) || '',
        makeExecutionUrl: issue.fields.customfield_11994 || null,
        labels: issue.fields.labels || [],
        commentCount: issue.fields.comment?.total || 0,
      })),
    };

    setCache(cacheKey, result);
    res.json(result);
  } catch (err) {
    console.error('Failed to fetch incidents:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch incidents' });
  }
});

app.get('/api/incident/:key', requireAuth, async (req, res) => {
  try {
    const cacheKey = `incident:${req.params.key}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const data = await jiraRequest(req.session.accessToken, req.session.cloudId, `/issue/${req.params.key}`, {
      fields: 'summary,status,priority,created,updated,resolutiondate,resolution,assignee,reporter,comment,description,parent,labels',
    });

    const result = {
      key: data.key,
      summary: data.fields.summary,
      status: data.fields.status?.name,
      priority: data.fields.priority?.name,
      created: data.fields.created,
      updated: data.fields.updated,
      resolutionDate: data.fields.resolutiondate,
      resolution: data.fields.resolution?.name,
      assignee: data.fields.assignee?.displayName,
      reporter: data.fields.reporter?.displayName,
      parentKey: data.fields.parent?.key,
      parentSummary: data.fields.parent?.fields?.summary,
      labels: data.fields.labels || [],
      comments: (data.fields.comment?.comments || []).map(c => ({
        author: c.author?.displayName,
        authorAvatar: c.author?.avatarUrls?.['24x24'],
        created: c.created,
        body: extractTextFromADF(c.body),
      })),
    };

    setCache(cacheKey, result);
    res.json(result);
  } catch (err) {
    console.error('Failed to fetch incident:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch incident details' });
  }
});

// ─── Assignee & Status Routes ────────────────────────────────────

// Search assignable users for a project
app.get('/api/users/search', requireAuth, async (req, res) => {
  try {
    const { query = '' } = req.query;
    const cacheKey = `users:${query}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const data = await jiraRequest(req.session.accessToken, req.session.cloudId, '/user/assignable/search', {
      project: 'BASD',
      query,
      maxResults: 20,
    });

    const users = (data || []).map(u => ({
      accountId: u.accountId,
      displayName: u.displayName,
      avatarUrl: u.avatarUrls?.['24x24'],
    }));

    setCache(cacheKey, users);
    res.json(users);
  } catch (err) {
    console.error('User search error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to search users' });
  }
});

// Get available status transitions for an issue (with required fields)
app.get('/api/incident/:key/transitions', requireAuth, async (req, res) => {
  try {
    const data = await jiraRequest(req.session.accessToken, req.session.cloudId, `/issue/${req.params.key}/transitions`, {
      expand: 'transitions.fields',
    });
    const transitions = (data.transitions || []).map(t => {
      const fields = [];
      if (t.fields) {
        for (const [fieldId, fieldDef] of Object.entries(t.fields)) {
          const field = {
            id: fieldId,
            name: fieldDef.name,
            required: !!fieldDef.required,
            type: fieldDef.schema?.type || 'string',
          };
          // Include allowed values for fields like resolution
          if (fieldDef.allowedValues) {
            field.allowedValues = fieldDef.allowedValues.map(v => ({
              id: v.id,
              name: v.name || v.value || v.label,
            }));
          }
          fields.push(field);
        }
      }
      return {
        id: t.id,
        name: t.name,
        statusCategory: t.to?.statusCategory?.key,
        fields,
      };
    });
    res.json(transitions);
  } catch (err) {
    console.error('Transitions error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch transitions' });
  }
});

// Update assignee
app.put('/api/incident/:key/assignee', requireAuth, async (req, res) => {
  try {
    const { accountId } = req.body;
    await jiraWriteRequest(req.session.accessToken, req.session.cloudId, `/issue/${req.params.key}/assignee`, 'PUT', {
      accountId: accountId || null, // null = unassign
    });
    // Invalidate caches for this incident
    cache.delete(`incident:${req.params.key}`);
    for (const key of cache.keys()) {
      if (key.startsWith('incidents:')) cache.delete(key);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Assign error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.errorMessages?.[0] || 'Failed to update assignee' });
  }
});

// Transition issue status
app.post('/api/incident/:key/transition', requireAuth, async (req, res) => {
  try {
    const { transitionId, fields, comment } = req.body;
    if (!transitionId) return res.status(400).json({ error: 'Missing transitionId' });

    const payload = { transition: { id: transitionId } };
    if (fields && Object.keys(fields).length > 0) {
      payload.fields = fields;
    }
    if (comment && comment.trim()) {
      payload.update = {
        comment: [{
          add: {
            body: {
              type: 'doc',
              version: 1,
              content: [{
                type: 'paragraph',
                content: [{ type: 'text', text: comment.trim() }],
              }],
            },
          },
        }],
      };
    }

    await jiraWriteRequest(req.session.accessToken, req.session.cloudId, `/issue/${req.params.key}/transitions`, 'POST', payload);
    // Invalidate caches
    cache.delete(`incident:${req.params.key}`);
    for (const key of cache.keys()) {
      if (key.startsWith('incidents:')) cache.delete(key);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Transition error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.errorMessages?.[0] || 'Failed to transition issue' });
  }
});

// Extract plain text from Atlassian Document Format (ADF)
function extractTextFromADF(adf) {
  if (!adf) return '';
  if (typeof adf === 'string') return adf;

  let text = '';
  if (adf.text) text += adf.text;
  if (adf.content) {
    for (const node of adf.content) {
      text += extractTextFromADF(node);
      if (node.type === 'paragraph' || node.type === 'heading') text += '\n';
    }
  }
  return text.trim();
}


app.listen(PORT, () => {
  console.log(`\n  On-Call Dashboard running at http://localhost:${PORT}\n`);
  if (!CLIENT_ID || CLIENT_ID === 'your_client_id_here') {
    console.log('  WARNING: Atlassian OAuth credentials not configured.');
    console.log('  Copy .env.example to .env and fill in your credentials.\n');
  }
});
