const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { pool } = require('../db');
const { loadBriefing, safeIso } = require('../lib/briefing');
const { logDecision, decisionsContext, updateDecision, dismissProposal } = require('../lib/decisions');
const { recordAction, recordClientAction, listActions, actionsContext } = require('../lib/actions');
const { runReview, resolveStatusForCounterpart, REVIEW_MODEL } = require('../lib/review');
const { makeUsage } = require('../lib/usage');
const { recordUsage, checkDailyCap, usageSummary } = makeUsage('key_usage');
// The phone app's own daily spend limit. Off (0) by default: only its owner uses it. Set
// PHONE_DAILY_COST_CAP_USD in Railway to turn a limit on; usage is counted either way.
const PHONE_DAILY_CAP_USD = Number(process.env.PHONE_DAILY_COST_CAP_USD ?? 0);
const REVIEW_TABLES = { threads: 'threads', held: 'held_items', verification: 'verification_items', decisions: 'decisions', actions: 'actions', turns: 'turns', reviews: 'reviews' };
const ACTION_TABLES = { actions: 'actions', artifacts: 'artifacts', threads: 'threads' };
const DECISION_TABLES = { decisions: 'decisions', threads: 'threads' };
const { streamCounterpartReply } = require('../lib/claude');
const { turnSettings } = require('../lib/voice');
const { MESSAGE_BODY_LIMIT } = require('../lib/limits');
const PHONE_MAPS_NOTE = '\n\nIf the person will need to go to a particular place, you may include one link to it in the form https://www.google.com/maps/search/?api=1&query=NAME+AND+TOWN (the phone opens it in Maps). Use only a place name you were given or have confirmed; never invent an address.';
const { sendRealEmail, isMailerConfigured } = require('../lib/mailer');

const router = express.Router();
const MODEL = 'claude-sonnet-4-6';
// Plain text-in/text-out background jobs (standing-summary compaction, quick summary) run on a
// cheaper model; the conversation itself stays on MODEL. Quality-checked: kept 18/18 planted facts.
// Calls must send thinking disabled (Haiku 5.5 thinks by default and the tokens count against max_tokens).
const SIDE_MODEL = 'claude-haiku-5-5';

function hashKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function generateKey() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no ambiguous chars
  const bytes = crypto.randomBytes(16);
  let raw = '';
  for (let i = 0; i < bytes.length; i++) raw += alphabet[bytes[i] % alphabet.length];
  return raw.match(/.{1,4}/g).join('-'); // e.g. WXTF-93KQ-PLM2-7ZRN
}

// Wrap every async route/middleware so a thrown/rejected error becomes next(err) —
// a JSON 500 from the error handler in server.js — instead of an unhandled rejection
// that crashes the whole process (which would also take down /counterpart and /).
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// Same defense-in-depth as the existing /counterpart route, tuned for the mobile app's
// own per-key auth (real DB validation, not a shared secret) rather than CLIENT_SECRET.
const apiLimiter = rateLimit({
  windowMs: (Number(process.env.RATE_LIMIT_WINDOW_MIN) || 15) * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX) || 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many requests — please wait a few minutes and try again.' } },
});
router.use(apiLimiter);

// Without a configured database, every route below would throw on its first pool.query
// (pg defaults to localhost:5432). Fail soft with a clear 503 instead of letting that happen.
router.use((req, res, next) => {
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'mobile app database not configured yet' });
  }
  next();
});

// ── Admin: issue keys ───────────────────────────────────────────────────────
router.post('/admin/keys', asyncRoute(async (req, res) => {
  if (!process.env.ADMIN_SECRET || req.headers['x-admin-secret'] !== process.env.ADMIN_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const { valid_days } = req.body || {};
  const key = generateKey();
  const validUntil = valid_days ? new Date(Date.now() + valid_days * 86400000) : null;
  const result = await pool.query(
    `INSERT INTO access_keys (key_hash, valid_until) VALUES ($1, $2) RETURNING id, valid_until`,
    [hashKey(key), validUntil]
  );
  res.json({ key, id: result.rows[0].id, valid_until: result.rows[0].valid_until });
}));

// ── Door: verify a key ───────────────────────────────────────────────────────
router.post('/auth/verify', asyncRoute(async (req, res) => {
  const { key } = req.body || {};
  if (!key) return res.status(400).json({ ok: false });
  const result = await pool.query(
    `SELECT id, valid_from, valid_until, revoked_at FROM access_keys WHERE key_hash = $1`,
    [hashKey(key)]
  );
  const row = result.rows[0];
  const now = new Date();
  const valid = row && !row.revoked_at
    && new Date(row.valid_from) <= now
    && (!row.valid_until || new Date(row.valid_until) > now);
  if (!valid) return res.status(401).json({ ok: false });
  res.json({ ok: true });
}));

// ── Auth middleware for everything below ─────────────────────────────────────
router.use(asyncRoute(async (req, res, next) => {
  const key = req.headers['x-counterpart-key'];
  if (!key) return res.status(401).json({ error: 'missing key' });
  const result = await pool.query(
    `SELECT id, valid_from, valid_until, revoked_at FROM access_keys WHERE key_hash = $1`,
    [hashKey(key)]
  );
  const row = result.rows[0];
  const now = new Date();
  const valid = row && !row.revoked_at
    && new Date(row.valid_from) <= now
    && (!row.valid_until || new Date(row.valid_until) > now);
  if (!valid) return res.status(401).json({ error: 'invalid or expired key' });
  req.accessKeyId = row.id;
  next();
}));

// ── Thread state assembly ────────────────────────────────────────────────────
async function loadThreadState(threadId) {
  const [thread, turns, held, verif, artifacts, decisions] = await Promise.all([
    pool.query(`SELECT * FROM threads WHERE id = $1`, [threadId]),
    pool.query(`SELECT * FROM turns WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM held_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM verification_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM artifacts WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM decisions WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
  ]);
  return {
    thread: thread.rows[0] || null,
    turns: turns.rows,
    held: held.rows,
    verification: verif.rows,
    artifacts: artifacts.rows,
    decisions: decisions.rows,
  };
}

async function assertOwnedThread(threadId, accessKeyId) {
  const result = await pool.query(
    `SELECT id FROM threads WHERE id = $1 AND access_key_id = $2`,
    [threadId, accessKeyId]
  );
  return !!result.rows[0];
}

// ── Resume: the most recent open thread (Continuity) ────────────────────────
router.get('/threads/active', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id FROM threads WHERE access_key_id = $1 AND status = 'live' ORDER BY updated_at DESC LIMIT 1`,
    [req.accessKeyId]
  );
  if (!result.rows[0]) return res.json({ thread: null, turns: [], held: [], verification: [], artifacts: [] });
  res.json(await loadThreadState(result.rows[0].id));
}));

// ── All threads (for browsing/switching between situations) ─────────────────
router.get('/threads', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT t.id, t.status, t.created_at, t.updated_at,
            (SELECT content FROM turns WHERE thread_id = t.id ORDER BY id ASC LIMIT 1) AS preview
     FROM threads t WHERE t.access_key_id = $1 ORDER BY t.updated_at DESC`,
    [req.accessKeyId]
  );
  res.json({ threads: result.rows });
}));

// ── Start a new problem thread ───────────────────────────────────────────────
router.post('/threads', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `INSERT INTO threads (access_key_id) VALUES ($1) RETURNING *`,
    [req.accessKeyId]
  );
  res.json({ thread: result.rows[0] });
}));

// ── Reopen / resume a specific thread whole ──────────────────────────────────
router.get('/threads/:id', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  res.json(await loadThreadState(threadId));
}));

router.post('/threads/:id/reopen', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  await pool.query(`UPDATE threads SET status = 'live', updated_at = now() WHERE id = $1`, [threadId]);
  await pool.query(
    `UPDATE held_items SET glyph = 'live', meta = 'reopened — held again', updated_at = now() WHERE thread_id = $1`,
    [threadId]
  );
  res.json(await loadThreadState(threadId));
}));

// ── The three-path close ─────────────────────────────────────────────────────
router.post('/threads/:id/close', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { path } = req.body || {}; // 'solved' | 'rest' | 'short'
  const statusMap = { solved: 'done', rest: 'rest', short: 'unresolved' };
  const status = statusMap[path];
  if (!status) return res.status(400).json({ error: 'invalid path' });
  await pool.query(`UPDATE threads SET status = $1, updated_at = now() WHERE id = $2`, [status, threadId]);
  await pool.query(`UPDATE held_items SET glyph = $1, updated_at = now() WHERE thread_id = $2`, [status, threadId]);
  res.json(await loadThreadState(threadId));
}));

// ── Verification holds (the 3 taps on a chip) ────────────────────────────────
router.post('/verification/:id', asyncRoute(async (req, res) => {
  const { status } = req.body || {};
  const allowed = ['person_confirming', 'counterpart_checking', 'proceeding_unconfirmed', 'confirmed'];
  if (!allowed.includes(status)) return res.status(400).json({ error: 'invalid status' });
  const result = await pool.query(
    `UPDATE verification_items vi SET status = $1, updated_at = now()
     FROM threads t WHERE vi.thread_id = t.id AND vi.id = $2 AND t.access_key_id = $3
     RETURNING vi.*`,
    [status, +req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ item: result.rows[0] });
}));

// ── Send a prepared email draft for real (always person-triggered — the model only ──
// ── ever calls prepare_email_draft; it never decides on its own to send anything) ───
router.post('/artifacts/:id/send-email', asyncRoute(async (req, res) => {
  if (!isMailerConfigured()) {
    return res.status(503).json({ error: 'email sending is not configured on this server' });
  }
  const artifactId = +req.params.id;
  const result = await pool.query(
    `SELECT a.* FROM artifacts a
     JOIN threads t ON t.id = a.thread_id
     WHERE a.id = $1 AND t.access_key_id = $2`,
    [artifactId, req.accessKeyId]
  );
  const artifact = result.rows[0];
  if (!artifact) return res.status(404).json({ error: 'not found' });
  if (artifact.kind !== 'prepare_email_draft') {
    return res.status(400).json({ error: 'this artifact is not an email draft' });
  }
  if (artifact.sent_at) {
    return res.status(409).json({ error: 'already sent', sent_at: artifact.sent_at });
  }

  const { to, subject, body } = artifact.content_json || {};
  const subjectLabel = subject ? ` — “${String(subject).slice(0, 80)}”` : '';
  let sent;
  try {
    sent = await sendRealEmail({ to, subject, body });
  } catch (err) {
    console.error('[api] send-email error:', err);
    await recordAction(pool, ACTION_TABLES, artifact.thread_id, {
      artifact_id: artifactId, action_type: 'email_send_failed',
      description: `Tried to send an email to ${to || 'a recipient'}${subjectLabel}, and it did not go`,
      outcome: 'failed', confirmation_mode: 'person_confirmed', parameters: { to: to || null, subject: subject || null },
    });
    return res.status(502).json({ error: err.message || 'failed to send' });
  }

  const updated = await pool.query(
    `UPDATE artifacts SET sent_at = now() WHERE id = $1 RETURNING sent_at`,
    [artifactId]
  );
  await recordAction(pool, ACTION_TABLES, artifact.thread_id, {
    artifact_id: artifactId, action_type: 'email_sent',
    description: `Sent an email to ${to}${subjectLabel}`,
    outcome: 'sent', confirmation_mode: 'person_confirmed',
    confirmation_ref: sent && sent.messageId, parameters: { to, subject: subject || null },
  });
  res.json({ ok: true, sent_at: updated.rows[0].sent_at });
}));

// ── Push token registration ──────────────────────────────────────────────────
router.post('/push/register', asyncRoute(async (req, res) => {
  const { expo_push_token } = req.body || {};
  if (!expo_push_token) return res.status(400).json({ error: 'missing token' });
  await pool.query(
    `INSERT INTO push_tokens (access_key_id, expo_push_token) VALUES ($1, $2)
     ON CONFLICT (access_key_id, expo_push_token) DO NOTHING`,
    [req.accessKeyId, expo_push_token]
  );
  res.json({ ok: true });
}));

// "Move this forward": a bounded, person-triggered review pass. Researches open claims, keeps
// steps current, and reports what it handled and what needs the person. Cannot send anything.
router.post('/threads/:id/review', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  // A review is the dearest single thing a key can ask for, so it counts toward the daily limit too.
  const gate = await checkDailyCap(pool, req.accessKeyId, PHONE_DAILY_CAP_USD);
  if (!gate.ok) return res.status(429).json({ error: "You have reached today's limit for this key. It resets at midnight UTC.", reason: 'daily_cap' });
  try {
    const r = await runReview({ pool, tables: REVIEW_TABLES, threadId });
    if (r.error) return res.status(r.status || 500).json({ error: r.error });
    if (r.usage) await recordUsage(pool, req.accessKeyId, { mode: 'typed', model: REVIEW_MODEL, usage: { input: r.usage.input, output: r.usage.output, searches: r.usage.searches } });
    res.json({ report: r.report, changes: r.changes, skipped: !!r.skipped, unchanged: !!r.unchanged });
  } catch (err) {
    console.error('[review] failed:', err.message);
    res.status(502).json({ error: 'The review could not finish. Anything it had already recorded is kept; try again in a moment.' });
  }
}));

// What this key has used (counts and an estimated cost, never content).
router.get('/usage', asyncRoute(async (req, res) => {
  res.json(await usageSummary(pool, req.accessKeyId, PHONE_DAILY_CAP_USD));
}));

// A device reports something the person did with an artifact (opened it in their mail app,
// added it to their calendar, shared it). The description is built from the stored artifact.
router.post('/threads/:id/actions', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { action_type, artifact_id } = req.body || {};
  const r = await recordClientAction(pool, ACTION_TABLES, threadId, req.accessKeyId, { action_type, artifact_id: +artifact_id });
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.json({ action: r.row });
}));

// The audit trail for a situation — queried, never pushed wholesale.
router.get('/threads/:id/actions', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  res.json({ actions: await listActions(pool, ACTION_TABLES, threadId) });
}));

// Confirm / edit / reverse a decision (the person's judgment; the counterpart can only propose).
router.patch('/decisions/:id', asyncRoute(async (req, res) => {
  const { status, decision, rationale } = req.body || {};
  const r = await updateDecision(pool, DECISION_TABLES, +req.params.id, req.accessKeyId, { status, decision, rationale });
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.json({ decision: r.row });
}));

// "That wasn't a decision" — removes a proposal that was never confirmed.
router.delete('/decisions/:id', asyncRoute(async (req, res) => {
  const ok = await dismissProposal(pool, DECISION_TABLES, +req.params.id, req.accessKeyId);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

// Where things stand in one situation: overdue, due soon, waiting on someone, not yet confirmed.
router.get('/threads/:id/briefing', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  res.json(await loadBriefing(pool, { threads: 'threads', held: 'held_items', verification: 'verification_items', decisions: 'decisions', reviews: 'reviews' }, threadId));
}));

// Called on sign-out so a phone stops receiving nudges for a key it no longer holds.
router.delete('/push/register', asyncRoute(async (req, res) => {
  const { expo_push_token } = req.body || {};
  if (!expo_push_token) return res.status(400).json({ error: 'missing token' });
  await pool.query(
    `DELETE FROM push_tokens WHERE access_key_id = $1 AND expo_push_token = $2`,
    [req.accessKeyId, expo_push_token]
  );
  res.json({ ok: true });
}));

// Person-triggered erasure of everything held for them: every situation and, through
// ON DELETE CASCADE, its turns, steps, claims, documents, decisions, actions log and reviews.
// The key itself stays valid (an erase must never lock the person out), and so does this
// device's push registration, which is not situation content.
router.delete('/me', asyncRoute(async (req, res) => {
  await pool.query(`DELETE FROM threads WHERE access_key_id = $1`, [req.accessKeyId]);
  res.json({ ok: true });
}));

// Live ground truth for what's actually held/unconfirmed right now — queried fresh on
// every turn, independent of conversation history or the compacted summary. Without this,
// the model's sense of the problem's state depends entirely on what it said in past turns
// (now sometimes lossy-compressed), which risks drifting from what the person actually
// sees in the app, and risks near-duplicate held items when the model paraphrases
// something it already holds instead of matching the exact stored text.
// due_at is inert without the model knowing what "today" actually is — it has no reliable
// built-in sense of the current date, so without this it can't tell overdue from imminent
// from comfortably future. Hand-formatted (no Intl dependency) to avoid any ICU-availability
// risk on the deployed runtime.
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function todayContextLine() {
  const now = new Date();
  const iso = now.toISOString().slice(0, 10);
  const human = `${WEEKDAYS[now.getUTCDay()]}, ${MONTHS[now.getUTCMonth()]} ${now.getUTCDate()}, ${now.getUTCFullYear()}`;
  return `\n\nTODAY'S DATE: ${iso} UTC (${human}). Use this to judge whether a due_at is overdue, imminent, or comfortably in the future.`;
}

async function buildGroundTruthContext(threadId) {
  const [held, verif] = await Promise.all([
    pool.query(`SELECT text, glyph, due_at, blocked_on FROM held_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT claim_text, status, confirm_via, due_at FROM verification_items WHERE thread_id = $1 AND status != 'confirmed' ORDER BY id ASC`, [threadId]),
  ]);
  let block = '';
  if (held.rows.length) {
    block += `\n\nCURRENT HELD STATE FOR THIS SITUATION (ground truth right now — to update one of these via update_held_thread, use its exact text below so it updates in place instead of creating a near-duplicate):\n`;
    block += held.rows.map(h => {
      const bits = [`[${h.glyph}] ${h.text}`];
      if (h.due_at) bits.push(`${new Date(h.due_at).getTime() < Date.now() && h.glyph !== 'done' ? 'OVERDUE, was due' : 'due'} ${new Date(h.due_at).toISOString().slice(0, 10)}`);
      if (h.blocked_on) bits.push(`blocked on: ${h.blocked_on}`);
      return `- ${bits.join(' — ')}`;
    }).join('\n');
  }
  if (verif.rows.length) {
    block += `\n\nCURRENT VERIFICATION REGISTER (claims still not confirmed; match exact claim_text via resolve_verification once you learn the real answer):\n`;
    block += verif.rows.map(v => {
      const bits = [`[${v.status}] ${v.claim_text}`];
      if (v.confirm_via) bits.push(`confirm via: ${v.confirm_via}`);
      if (v.due_at) bits.push(`${new Date(v.due_at).getTime() < Date.now() ? 'OVERDUE, was due' : 'due'} ${new Date(v.due_at).toISOString().slice(0, 10)}`);
      return `- ${bits.join(' — ')}`;
    }).join('\n');
  }
  block += await decisionsContext(pool, DECISION_TABLES, threadId);
  block += await actionsContext(pool, ACTION_TABLES, threadId);
  return block;
}

// ── Context compaction ────────────────────────────────────────────────────────
// Every request rebuilds message history from turns, so a situation left running long
// would otherwise resend its ENTIRE history every time — the longest, most important
// problems would be the first to break. Rather than adopting Anthropic's native
// compaction (which expects the caller to persist and replay opaque content blocks
// across an ongoing in-memory conversation — a poor fit here, since each request
// rebuilds messages fresh from Postgres), this folds older turns into a plain-text
// standing summary (inspectable, DB-friendly) once the uncovered tail grows past
// COMPACT_THRESHOLD_CHARS, and only ever resends the last KEEP_RECENT_TURNS raw.
const COMPACT_THRESHOLD_CHARS = 60000;
const KEEP_RECENT_TURNS = 10;

async function maybeCompact(threadId, allTurns, existingSummary, coveredThroughId) {
  const uncovered = allTurns.filter(t => t.id > coveredThroughId);
  const totalChars = uncovered.reduce((n, t) => n + t.content.length, 0);
  if (totalChars <= COMPACT_THRESHOLD_CHARS || uncovered.length <= KEEP_RECENT_TURNS) {
    return { summary: existingSummary, recentTurns: uncovered };
  }
  const toFold = uncovered.slice(0, -KEEP_RECENT_TURNS);
  const recentTurns = uncovered.slice(-KEEP_RECENT_TURNS);
  const convo = toFold.map(t => `${t.role}: ${t.content}`).join('\n');
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: SIDE_MODEL,
        thinking: { type: 'disabled' }, // Haiku 5.5 thinks by default; this is a plain text job and thinking eats max_tokens
        max_tokens: 1200,
        system: 'You maintain a standing summary of an ongoing situation for a counterpart AI to use as context on every future turn. Preserve concrete facts — names, dates, deadlines, decisions made, what has been tried, what is still open — in plain prose. No headers, no commentary about the summarising itself.',
        messages: [{
          role: 'user',
          content: `Existing standing summary (empty if none yet):\n${existingSummary || '(none yet)'}\n\nAdditional turns that happened since, to fold in:\n${convo}\n\nWrite the complete updated standing summary, folding the new turns into the existing one. Keep everything still relevant; you may drop detail that has since been resolved or superseded.`,
        }],
      }),
    });
    const d = await r.json();
    const summary = d.content?.filter(b => b.type === 'text').map(b => b.text).join('') || existingSummary;
    await pool.query(
      `UPDATE threads SET compacted_summary = $1, compacted_through_id = $2 WHERE id = $3`,
      [summary, toFold[toFold.length - 1].id, threadId]
    );
    return { summary, recentTurns };
  } catch (err) {
    console.error('[api] compaction error, proceeding uncompacted:', err);
    return { summary: existingSummary, recentTurns: uncovered };
  }
}

// ── The live conversation (SSE) ──────────────────────────────────────────────
router.post('/threads/:id/messages', express.json({ limit: MESSAGE_BODY_LIMIT }), asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });

  const { text, attachments, attachment_label, depth, lang } = req.body || {};
  if (!text && !(attachments && attachments.length)) {
    return res.status(400).json({ error: 'empty message' });
  }

  // A ceiling on what one key can spend in a day, so a leaked or runaway key cannot run up a bill.
  const gate = await checkDailyCap(pool, req.accessKeyId, PHONE_DAILY_CAP_USD);
  if (!gate.ok) {
    return res.status(429).json({ error: "You have reached today's limit for this key. It resets at midnight UTC.", reason: 'daily_cap' });
  }

  // Persist the person's turn.
  await pool.query(
    `INSERT INTO turns (thread_id, role, content, attachment_label) VALUES ($1, 'person', $2, $3)`,
    [threadId, text || '', attachment_label || null]
  );

  // Build the full message history for Claude. Past turns replay as plain text;
  // only the NEW message carries real attachment content blocks (keeps token cost bounded
  // and matches the spec: the model engages with what's brought now, not a re-upload every turn).
  const [priorTurns, threadRow] = await Promise.all([
    pool.query(`SELECT id, role, content, attachment_label FROM turns WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT compacted_summary, compacted_through_id FROM threads WHERE id = $1`, [threadId]),
  ]);

  const { summary, recentTurns } = await maybeCompact(
    threadId, priorTurns.rows, threadRow.rows[0]?.compacted_summary || '', threadRow.rows[0]?.compacted_through_id || 0
  );

  const messages = [];
  for (const t of recentTurns) {
    const role = t.role === 'person' ? 'user' : 'assistant';
    const label = t.attachment_label ? `[${t.attachment_label}] ` : '';
    messages.push({ role, content: `${label}${t.content}` });
  }
  // Replace the content of the last (just-inserted) user message with real content blocks if there are attachments.
  if (attachments && attachments.length) {
    const blocks = attachments.map(a => {
      if (a.type === 'image') {
        return { type: 'image', source: { type: 'base64', media_type: a.media_type, data: a.data_base64 } };
      }
      // The model takes PDFs as base64, but plain text (and CSV) only as text.
      if (String(a.media_type).startsWith('text/')) {
        const data = Buffer.from(a.data_base64, 'base64').toString('utf8');
        return { type: 'document', source: { type: 'text', media_type: 'text/plain', data } };
      }
      return { type: 'document', source: { type: 'base64', media_type: a.media_type, data: a.data_base64 } };
    });
    if (text) blocks.push({ type: 'text', text });
    messages[messages.length - 1] = { role: 'user', content: blocks };
  }

  let extraSystemContext = todayContextLine();
  extraSystemContext += await buildGroundTruthContext(threadId);
  if (summary) {
    extraSystemContext += `\n\nSTANDING SUMMARY OF THIS SITUATION SO FAR (everything before the recent messages has been condensed into this — treat it as established, not something to re-derive or ask about again):\n${summary}`;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  try {
    // The phone's voice mode sends depth "spoken": a short reply meant to be read aloud, on the
    // cheaper voice model. Anything else is a typed turn, exactly as before.
    const spoken = depth === 'spoken' ? turnSettings('spoken', { model: MODEL, depthTokens: {}, lang }) : null;
    const model = spoken ? spoken.model : MODEL;
    if (!spoken) extraSystemContext += PHONE_MAPS_NOTE;
    const { fullText, toolCalls, usage } = await streamCounterpartReply({
      model,
      maxTokens: spoken ? spoken.maxTokens : undefined,
      messages,
      extraSystemContext: extraSystemContext + (spoken ? spoken.context : ''),
      onText: (delta) => send({ type: 'text', delta }),
      onTool: (call) => send({ type: 'tool', name: call.name, input: call.input }),
    });

    await pool.query(
      `INSERT INTO turns (thread_id, role, content) VALUES ($1, 'counterpart', $2)`,
      [threadId, fullText]
    );
    await recordUsage(pool, req.accessKeyId, { mode: spoken ? 'spoken' : 'typed', model, usage });

    const proposedDecisions = [];
    for (const call of toolCalls) {
      if (call.name === 'surface_artifact') {
        await pool.query(
          `INSERT INTO artifacts (thread_id, title, kind, fidelity, content_json) VALUES ($1,$2,$3,$4,$5)`,
          [threadId, call.input.title, call.input.kind, call.input.fidelity, JSON.stringify(call.input)]
        );
      } else if (call.name === 'flag_verification') {
        await pool.query(
          `INSERT INTO verification_items (thread_id, claim_text, confirm_via, due_at) VALUES ($1, $2, $3, $4)`,
          [threadId, call.input.claim_text, call.input.confirm_via || null, safeIso(call.input.due_at)]
        );
      } else if (call.name === 'resolve_verification') {
        await pool.query(
          `UPDATE verification_items SET status = $1, updated_at = now() WHERE thread_id = $2 AND claim_text = $3`,
          [await resolveStatusForCounterpart(pool, 'verification_items', threadId, call.input.claim_text, call.input.status), threadId, call.input.claim_text]
        );
      } else if (call.name === 'update_held_thread') {
        const existing = await pool.query(
          `SELECT id FROM held_items WHERE thread_id = $1 AND text = $2`,
          [threadId, call.input.text]
        );
        if (existing.rows[0]) {
          await pool.query(
            `UPDATE held_items SET glyph = $1, meta = $2, due_at = $3, blocked_on = $4, updated_at = now() WHERE id = $5`,
            [call.input.glyph, call.input.meta || null, safeIso(call.input.due_at), call.input.blocked_on || null, existing.rows[0].id]
          );
        } else {
          await pool.query(
            `INSERT INTO held_items (thread_id, text, glyph, meta, due_at, blocked_on) VALUES ($1,$2,$3,$4,$5,$6)`,
            [threadId, call.input.text, call.input.glyph, call.input.meta || null, safeIso(call.input.due_at), call.input.blocked_on || null]
          );
        }
      } else if (call.name === 'log_decision') {
        const d = await logDecision(pool, DECISION_TABLES, threadId, call.input);
        if (d) proposedDecisions.push(d);
      } else if (call.name === 'prepare_email_draft' || call.name === 'prepare_calendar_event') {
        await pool.query(
          `INSERT INTO artifacts (thread_id, title, kind, fidelity, content_json) VALUES ($1,$2,$3,'full',$4)`,
          [threadId, call.input.subject || call.input.title, call.name, JSON.stringify(call.input)]
        );
      }
    }

    for (const d of proposedDecisions) send({ type: 'decision', decision: d });
    await pool.query(`UPDATE threads SET updated_at = now() WHERE id = $1`, [threadId]);

    send({ type: 'done' });
    res.end();
  } catch (err) {
    console.error('[api] stream error:', err);
    send({ type: 'error', message: err.message });
    res.end();
  }
}));

module.exports = router;
