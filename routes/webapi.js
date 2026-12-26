// The web app's own backend — deliberately separate from routes/api.js (the mobile
// app's): own auth, own tables (web_*), own everything except lib/claude.js, which is
// the one intentionally shared piece (pure system-prompt + tool-loop logic, no state).
// Small helpers below (hashKey, generateKey, asyncRoute, the rate limiter, the
// DATABASE_URL guard) are duplicated from routes/api.js rather than imported — a bug
// in one file's auth/routing can never take down the other's.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { pool } = require('../db');
const { loadBriefing, safeIso } = require('../lib/briefing');
const { logDecision, decisionsContext, updateDecision, dismissProposal } = require('../lib/decisions');
const { recordAction, recordClientAction, listActions, actionsContext } = require('../lib/actions');
const { runReview, resolveStatusForCounterpart, REVIEW_MODEL } = require('../lib/review');
const { turnSettings } = require('../lib/voice');
const { MESSAGE_BODY_LIMIT } = require('../lib/limits');
const { recordUsage, checkDailyCap, usageSummary } = require('../lib/usage');
const REVIEW_TABLES = { threads: 'web_threads', held: 'web_held_items', verification: 'web_verification_items', decisions: 'web_decisions', actions: 'web_actions', turns: 'web_turns', reviews: 'web_reviews' };
const ACTION_TABLES = { actions: 'web_actions', artifacts: 'web_artifacts', threads: 'web_threads' };
const DECISION_TABLES = { decisions: 'web_decisions', threads: 'web_threads' };
const { streamCounterpartReply, fileIdsFromServerBlock, fetchGeneratedFile, deleteGeneratedFile } = require('../lib/claude');

const router = express.Router();

const MAX_GENERATED_FILE_BYTES = 15 * 1024 * 1024;

// Appended for the web app only — the mobile app has no place to show a generated file yet,
// so it must not be told to make one.
const FILE_OUTPUT_CONTEXT = `\n\nREAL FILES: When the person asks for an actual file — a Word document (.docx), PDF, spreadsheet, or presentation — build it with your code execution tool (python-docx, openpyxl, python-pptx, and reportlab/pypdf are available) and save it in the working directory under a clear filename. Every file you save appears in their Documents as a downloadable file, so say in your reply what you made. Use surface_artifact instead for drafts and plans they will read or edit inside the app.`;

async function persistGeneratedFiles(threadId, fileIds, send) {
  for (const fileId of fileIds) {
    try {
      const f = await fetchGeneratedFile(fileId, MAX_GENERATED_FILE_BYTES);
      const art = await pool.query(
        `INSERT INTO web_artifacts (thread_id, title, kind, fidelity, content_json, source)
         VALUES ($1,$2,'file','full',$3,'model') RETURNING id`,
        [threadId, f.filename, JSON.stringify({ filename: f.filename, mime_type: f.mimeType, size_bytes: f.data.length })]
      );
      await pool.query(
        `INSERT INTO web_files (artifact_id, filename, mime_type, size_bytes, data) VALUES ($1,$2,$3,$4,$5)`,
        [art.rows[0].id, f.filename, f.mimeType, f.data.length, f.data]
      );
      send({ type: 'file', artifact_id: art.rows[0].id, filename: f.filename });
      deleteGeneratedFile(fileId);
    } catch (err) {
      console.error('[webapi] could not save generated file', fileId, err.message);
    }
  }
}
const MODEL = 'claude-sonnet-4-6';
// Plain text-in/text-out background jobs (standing-summary compaction, quick summary) run on a
// cheaper model; the conversation itself stays on MODEL. Quality-checked: kept 18/18 planted facts.
// Calls must send thinking disabled (Haiku 5.5 thinks by default and the tokens count against max_tokens).
const SIDE_MODEL = 'claude-haiku-5-5';
// standard/deep raised substantially (2026-09-22, real bug): a single turn's budget covers
// BOTH the model's conversational prose AND a full-fidelity document's entire content in the
// same response — a request needing real context-gathering (e.g. a live exchange-rate lookup)
// plus a full document reliably burned through the old 1800-token 'standard' ceiling before the
// document even started. 'standard' is also the frontend's default depth, so this was the
// common case, not an edge case. 'brief' is untouched — it's an explicit "keep it short" choice.
// First bump (1800/3600 -> 4000/8000) was insufficient on its own for a genuinely demanding
// multi-section document (real transcript: FIVE consecutive complete failures on the same
// roadmap request); raised further alongside a prompt-level fix (lib/claude.js) that stops the
// model from re-searching the same fact and re-writing fresh preamble on every retry.
const DEPTH_TOKENS = { brief: 800, standard: 6000, deep: 12000 };

function hashKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function generateKey() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no ambiguous chars
  const bytes = crypto.randomBytes(16);
  let raw = '';
  for (let i = 0; i < bytes.length; i++) raw += alphabet[bytes[i] % alphabet.length];
  return raw.match(/.{1,4}/g).join('-');
}

// Preserves today's friendly "ESSENCE-A1B2C3"-style issued-key naming (operator.html's
// genSeatKey()/partner.html's genKey()) instead of switching to the generic dash-grouped
// format above, which would be a small but visible regression for existing operators.
function randomSuffix(len) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
function seatTagFrom(issuerPlaintext) {
  return (issuerPlaintext.split('-')[0] || 'SEAT').toUpperCase().slice(0, 10);
}
function generateSeatKey(issuerPlaintext) {
  return `${seatTagFrom(issuerPlaintext)}-${randomSuffix(6)}`;
}
function cohortTagFrom(name) {
  return (name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)) || 'COHORT';
}
function generateCohortKey(issuerPlaintext, cohortName) {
  const orgTag = (issuerPlaintext.split('-')[0] || 'PTNR').toUpperCase().slice(0, 6);
  return `${orgTag}-${cohortTagFrom(cohortName)}-${randomSuffix(4)}`;
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

const apiLimiter = rateLimit({
  windowMs: (Number(process.env.RATE_LIMIT_WINDOW_MIN) || 15) * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX) || 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many requests — please wait a few minutes and try again.' } },
});
router.use(apiLimiter);

router.use((req, res, next) => {
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'web app database not configured yet' });
  }
  next();
});

// ── Migration + seeding, exported for server.js to call at boot, independent of the ──
// ── mobile app's migrate() — a failure here must never block mobile's boot or vice versa.
async function migrateWeb() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_web_init.sql'), 'utf8');
  await pool.query(sql);
  console.log('[db] web migration applied');
}

// ── Auth ──────────────────────────────────────────────────────────────────────
router.post('/auth/verify', asyncRoute(async (req, res) => {
  const { key } = req.body || {};
  if (!key) return res.status(400).json({ ok: false });
  const result = await pool.query(
    `SELECT id, valid_from, valid_until, revoked_at FROM web_access_keys WHERE key_hash = $1`,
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

router.use(asyncRoute(async (req, res, next) => {
  const key = req.headers['x-counterpart-key'];
  if (!key) return res.status(401).json({ error: 'missing key' });
  const result = await pool.query(
    `SELECT id, valid_from, valid_until, revoked_at FROM web_access_keys WHERE key_hash = $1`,
    [hashKey(key)]
  );
  const row = result.rows[0];
  const now = new Date();
  const valid = row && !row.revoked_at
    && new Date(row.valid_from) <= now
    && (!row.valid_until || new Date(row.valid_until) > now);
  if (!valid) return res.status(401).json({ error: 'invalid or expired key' });
  req.accessKeyId = row.id;
  req.accessKeyPlaintext = key;
  next();
}));

// ── Thread state assembly ────────────────────────────────────────────────────
async function loadThreadState(threadId) {
  const [thread, turns, held, verif, artifacts, decisions] = await Promise.all([
    pool.query(`SELECT * FROM web_threads WHERE id = $1`, [threadId]),
    pool.query(`SELECT * FROM web_turns WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM web_held_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM web_verification_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM web_artifacts WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT * FROM web_decisions WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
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
    `SELECT id FROM web_threads WHERE id = $1 AND access_key_id = $2`,
    [threadId, accessKeyId]
  );
  return !!result.rows[0];
}

// Standing context that reaches the model as instruction-level context, not
// conversation content: the org context from whichever key ISSUED this one (if any),
// plus this specific situation's own context box.
async function buildExtraContext(accessKeyId, threadContext) {
  const result = await pool.query(
    `SELECT issuer.org_context AS org_context
     FROM web_access_keys me
     LEFT JOIN web_access_keys issuer ON issuer.id = me.issuer_key_id
     WHERE me.id = $1`,
    [accessKeyId]
  );
  const orgContext = result.rows[0]?.org_context || '';
  let extra = '';
  if (orgContext) extra += `\n\nSTANDING CONTEXT FROM THE ORGANISATION (applies to everyone on this team):\n${orgContext}`;
  if (threadContext) extra += `\n\nSTANDING CONTEXT FROM THE PERSON (applies to this whole situation):\n${threadContext}`;
  return extra;
}

// Live ground truth for what's actually held/unconfirmed right now — queried fresh on
// every turn, independent of conversation history or the compacted summary. Without this,
// the model's sense of the problem's state depends entirely on what it said in past turns
// (now sometimes lossy-compressed), which risks drifting from what the person actually
// sees on the Steps/Verification panes, and risks near-duplicate held items when the model
// paraphrases something it already holds instead of matching the exact stored text.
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
    pool.query(`SELECT text, glyph, due_at, blocked_on FROM web_held_items WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT claim_text, status, confirm_via, due_at FROM web_verification_items WHERE thread_id = $1 AND status != 'confirmed' ORDER BY id ASC`, [threadId]),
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
// Every request rebuilds message history from web_turns, so a situation left running
// long would otherwise resend its ENTIRE history every time — the longest, most
// important problems would be the first to break. Rather than adopting Anthropic's
// native compaction (which expects the caller to persist and replay opaque content
// blocks across an ongoing in-memory conversation — a poor fit here, since each request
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
      `UPDATE web_threads SET compacted_summary = $1, compacted_through_id = $2 WHERE id = $3`,
      [summary, toFold[toFold.length - 1].id, threadId]
    );
    return { summary, recentTurns };
  } catch (err) {
    console.error('[webapi] compaction error, proceeding uncompacted:', err);
    return { summary: existingSummary, recentTurns: uncovered };
  }
}

// ── Threads (situations) ─────────────────────────────────────────────────────
router.get('/threads/active', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id FROM web_threads WHERE access_key_id = $1 AND status = 'live' ORDER BY updated_at DESC LIMIT 1`,
    [req.accessKeyId]
  );
  if (!result.rows[0]) return res.json({ thread: null, turns: [], held: [], verification: [], artifacts: [] });
  res.json(await loadThreadState(result.rows[0].id));
}));

router.get('/threads', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT t.id, t.title, t.pinned, t.status, t.created_at, t.updated_at,
            (SELECT content FROM web_turns WHERE thread_id = t.id ORDER BY id ASC LIMIT 1) AS preview
     FROM web_threads t WHERE t.access_key_id = $1 ORDER BY t.pinned DESC, t.updated_at DESC`,
    [req.accessKeyId]
  );
  res.json({ threads: result.rows });
}));

router.post('/threads', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `INSERT INTO web_threads (access_key_id) VALUES ($1) RETURNING *`,
    [req.accessKeyId]
  );
  res.json({ thread: result.rows[0] });
}));

router.get('/threads/:id', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  res.json(await loadThreadState(threadId));
}));

router.patch('/threads/:id', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { title, pinned, context } = req.body || {};
  const fields = [], values = [];
  let i = 1;
  if (title !== undefined) { fields.push(`title = $${i++}`); values.push(title); }
  if (pinned !== undefined) { fields.push(`pinned = $${i++}`); values.push(!!pinned); }
  if (context !== undefined) { fields.push(`context = $${i++}`); values.push(context); }
  if (!fields.length) return res.status(400).json({ error: 'nothing to update' });
  values.push(threadId);
  const result = await pool.query(
    `UPDATE web_threads SET ${fields.join(', ')}, updated_at = now() WHERE id = $${i} RETURNING *`,
    values
  );
  res.json({ thread: result.rows[0] });
}));

router.post('/threads/:id/reopen', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  await pool.query(`UPDATE web_threads SET status = 'live', updated_at = now() WHERE id = $1`, [threadId]);
  await pool.query(
    `UPDATE web_held_items SET glyph = 'live', meta = 'reopened — held again', updated_at = now() WHERE thread_id = $1`,
    [threadId]
  );
  res.json(await loadThreadState(threadId));
}));

router.post('/threads/:id/close', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { path: closePath } = req.body || {};
  const statusMap = { solved: 'done', rest: 'rest', short: 'unresolved' };
  const status = statusMap[closePath];
  if (!status) return res.status(400).json({ error: 'invalid path' });
  await pool.query(`UPDATE web_threads SET status = $1, updated_at = now() WHERE id = $2`, [status, threadId]);
  await pool.query(`UPDATE web_held_items SET glyph = $1, updated_at = now() WHERE thread_id = $2`, [status, threadId]);
  res.json(await loadThreadState(threadId));
}));

router.delete('/threads/:id', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  await pool.query(`DELETE FROM web_threads WHERE id = $1`, [threadId]);
  res.json({ ok: true });
}));

// ── The live conversation (SSE) ──────────────────────────────────────────────
router.post('/threads/:id/messages', express.json({ limit: MESSAGE_BODY_LIMIT }), asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });

  const { text, depth, lang, attachments, attachment_label } = req.body || {};
  if (!text && !(attachments && attachments.length)) {
    return res.status(400).json({ error: 'empty message' });
  }

  // A ceiling on what one key can spend in a day, so a leaked or runaway key cannot run up a bill.
  const gate = await checkDailyCap(pool, req.accessKeyId);
  if (!gate.ok) {
    return res.status(429).json({ error: "You have reached today's limit for this key. It resets at midnight UTC.", reason: 'daily_cap' });
  }

  await pool.query(
    `INSERT INTO web_turns (thread_id, role, content, attachment_label) VALUES ($1, 'person', $2, $3)`,
    [threadId, text || '', attachment_label || null]
  );

  const [priorTurns, threadRow] = await Promise.all([
    pool.query(`SELECT id, role, content, attachment_label FROM web_turns WHERE thread_id = $1 ORDER BY id ASC`, [threadId]),
    pool.query(`SELECT context, compacted_summary, compacted_through_id FROM web_threads WHERE id = $1`, [threadId]),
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
  if (attachments && attachments.length) {
    const blocks = attachments.map(a => {
      if (a.type === 'image') {
        return { type: 'image', source: { type: 'base64', media_type: a.media_type, data: a.data_base64 } };
      }
      return { type: 'document', source: { type: 'base64', media_type: a.media_type, data: a.data_base64 } };
    });
    if (text) blocks.push({ type: 'text', text });
    messages[messages.length - 1] = { role: 'user', content: blocks };
  }

  let extraSystemContext = todayContextLine() + FILE_OUTPUT_CONTEXT;
  extraSystemContext += await buildExtraContext(req.accessKeyId, threadRow.rows[0]?.context || '');
  extraSystemContext += await buildGroundTruthContext(threadId);
  if (summary) {
    extraSystemContext += `\n\nSTANDING SUMMARY OF THIS SITUATION SO FAR (everything before the recent messages has been condensed into this — treat it as established, not something to re-derive or ask about again):\n${summary}`;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const generatedFileIds = new Set();

  try {
    const turn = turnSettings(depth, { model: MODEL, depthTokens: DEPTH_TOKENS, lang });
    const { fullText, toolCalls, usage } = await streamCounterpartReply({
      model: turn.model,
      maxTokens: turn.maxTokens,
      messages,
      extraSystemContext: extraSystemContext + turn.context,
      onText: (delta) => send({ type: 'text', delta }),
      onTool: (call) => send({ type: 'tool', name: call.name, input: call.input }),
      onServerToolEvent: (block) => fileIdsFromServerBlock(block).forEach(id => generatedFileIds.add(id)),
    });

    await pool.query(
      `INSERT INTO web_turns (thread_id, role, content) VALUES ($1, 'counterpart', $2)`,
      [threadId, fullText]
    );
    await recordUsage(pool, req.accessKeyId, { mode: turn.spoken ? 'spoken' : 'typed', model: turn.model, usage });

    const proposedDecisions = [];
    for (const call of toolCalls) {
      if (call.name === 'surface_artifact') {
        await pool.query(
          `INSERT INTO web_artifacts (thread_id, title, kind, fidelity, content_json, source) VALUES ($1,$2,$3,$4,$5,'model')`,
          [threadId, call.input.title, call.input.kind, call.input.fidelity, JSON.stringify(call.input)]
        );
      } else if (call.name === 'flag_verification') {
        await pool.query(
          `INSERT INTO web_verification_items (thread_id, claim_text, confirm_via, due_at) VALUES ($1, $2, $3, $4)`,
          [threadId, call.input.claim_text, call.input.confirm_via || null, safeIso(call.input.due_at)]
        );
      } else if (call.name === 'resolve_verification') {
        await pool.query(
          `UPDATE web_verification_items SET status = $1, updated_at = now() WHERE thread_id = $2 AND claim_text = $3`,
          [await resolveStatusForCounterpart(pool, 'web_verification_items', threadId, call.input.claim_text, call.input.status), threadId, call.input.claim_text]
        );
      } else if (call.name === 'update_held_thread') {
        const existing = await pool.query(
          `SELECT id FROM web_held_items WHERE thread_id = $1 AND text = $2 AND source = 'model'`,
          [threadId, call.input.text]
        );
        if (existing.rows[0]) {
          await pool.query(
            `UPDATE web_held_items SET glyph = $1, meta = $2, due_at = $3, blocked_on = $4, updated_at = now() WHERE id = $5`,
            [call.input.glyph, call.input.meta || null, safeIso(call.input.due_at), call.input.blocked_on || null, existing.rows[0].id]
          );
        } else {
          await pool.query(
            `INSERT INTO web_held_items (thread_id, text, glyph, meta, due_at, blocked_on, source) VALUES ($1,$2,$3,$4,$5,$6,'model')`,
            [threadId, call.input.text, call.input.glyph, call.input.meta || null, safeIso(call.input.due_at), call.input.blocked_on || null]
          );
        }
      } else if (call.name === 'log_decision') {
        const d = await logDecision(pool, DECISION_TABLES, threadId, call.input);
        if (d) proposedDecisions.push(d);
      } else if (call.name === 'prepare_email_draft' || call.name === 'prepare_calendar_event') {
        await pool.query(
          `INSERT INTO web_artifacts (thread_id, title, kind, fidelity, content_json, source) VALUES ($1,$2,$3,'full',$4,'model')`,
          [threadId, call.input.subject || call.input.title, call.name, JSON.stringify(call.input)]
        );
      }
    }

    await persistGeneratedFiles(threadId, [...generatedFileIds], send);
    for (const d of proposedDecisions) send({ type: 'decision', decision: d });

    await pool.query(`UPDATE web_threads SET updated_at = now() WHERE id = $1`, [threadId]);

    send({ type: 'done' });
    res.end();
  } catch (err) {
    console.error('[webapi] stream error:', err);
    send({ type: 'error', message: err.message });
    res.end();
  }
}));

// ── Quick summary (lightweight, non-tool, non-persisted utility — not a full ──
// ── counterpart turn, so it deliberately doesn't go through streamCounterpartReply).
router.post('/threads/:id/summarise', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const turns = await pool.query(`SELECT role, content FROM web_turns WHERE thread_id = $1 ORDER BY id ASC`, [threadId]);
  if (!turns.rows.length) return res.json({ summary: 'Nothing to summarise yet.' });
  const convo = turns.rows.map(t => `${t.role}: ${t.content}`).join('\n');
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: SIDE_MODEL,
        thinking: { type: 'disabled' }, // Haiku 5.5 thinks by default; this is a plain text job and thinking eats max_tokens
        max_tokens: 400,
        system: 'You summarise conversations in plain language.',
        messages: [{ role: 'user', content: `In three to five sentences, summarise this: what the person is dealing with, what has been decided or drafted, and what the next action is. Be concrete and plain.\n\n${convo}` }],
      }),
    });
    const d = await r.json();
    const summary = d.content?.filter(b => b.type === 'text').map(b => b.text).join('') || 'Could not generate summary.';
    res.json({ summary });
  } catch (err) {
    console.error('[webapi] summarise error:', err);
    res.status(502).json({ error: 'could not generate summary' });
  }
}));

// "Move this forward": a bounded, person-triggered review pass. Researches open claims, keeps
// steps current, and reports what it handled and what needs the person. Cannot send anything.
router.post('/threads/:id/review', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  // A review is the dearest single thing a key can ask for, so it counts toward the daily limit too.
  const gate = await checkDailyCap(pool, req.accessKeyId);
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

// What this key has used (counts and an estimated cost, never content).
router.get('/usage', asyncRoute(async (req, res) => {
  res.json(await usageSummary(pool, req.accessKeyId));
}));

// Where things stand in one situation: overdue, due soon, waiting on someone, not yet confirmed.
router.get('/threads/:id/briefing', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  res.json(await loadBriefing(pool, { threads: 'web_threads', held: 'web_held_items', verification: 'web_verification_items', decisions: 'web_decisions', reviews: 'web_reviews' }, threadId));
}));

// ── Verification holds ───────────────────────────────────────────────────────
router.post('/verification/:id', asyncRoute(async (req, res) => {
  const { status } = req.body || {};
  const allowed = ['person_confirming', 'counterpart_checking', 'proceeding_unconfirmed', 'confirmed'];
  if (!allowed.includes(status)) return res.status(400).json({ error: 'invalid status' });
  const result = await pool.query(
    `UPDATE web_verification_items vi SET status = $1, updated_at = now()
     FROM web_threads t WHERE vi.thread_id = t.id AND vi.id = $2 AND t.access_key_id = $3
     RETURNING vi.*`,
    [status, +req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ item: result.rows[0] });
}));

// ── Person-authored documents ────────────────────────────────────────────────
router.post('/threads/:id/artifacts', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { title, body_markdown } = req.body || {};
  if (!body_markdown) return res.status(400).json({ error: 'missing body' });
  const result = await pool.query(
    `INSERT INTO web_artifacts (thread_id, title, kind, fidelity, content_json, source)
     VALUES ($1,$2,'document','full',$3,'person') RETURNING *`,
    [threadId, title || 'Untitled document', JSON.stringify({ body_markdown })]
  );
  res.json({ artifact: result.rows[0] });
}));

router.get('/files/:artifactId', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT f.filename, f.mime_type, f.data FROM web_files f
     JOIN web_artifacts a ON a.id = f.artifact_id
     JOIN web_threads t ON t.id = a.thread_id
     WHERE a.id = $1 AND t.access_key_id = $2`,
    [+req.params.artifactId, req.accessKeyId]
  );
  const f = result.rows[0];
  if (!f) return res.status(404).json({ error: 'not found' });
  const safeName = f.filename.replace(/[^\w.\- ]+/g, '_');
  res.setHeader('Content-Type', f.mime_type);
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Content-Length', f.data.length);
  res.end(f.data);
}));

router.patch('/artifacts/:id', asyncRoute(async (req, res) => {
  const { title, body_markdown } = req.body || {};
  const existing = await pool.query(
    `SELECT a.* FROM web_artifacts a JOIN web_threads t ON t.id = a.thread_id
     WHERE a.id = $1 AND t.access_key_id = $2 AND a.source = 'person'`,
    [+req.params.id, req.accessKeyId]
  );
  if (!existing.rows[0]) return res.status(404).json({ error: 'not found' });
  const content = { ...existing.rows[0].content_json, ...(body_markdown !== undefined ? { body_markdown } : {}) };
  const result = await pool.query(
    `UPDATE web_artifacts SET title = COALESCE($1, title), content_json = $2, updated_at = now() WHERE id = $3 RETURNING *`,
    [title, JSON.stringify(content), +req.params.id]
  );
  res.json({ artifact: result.rows[0] });
}));

router.delete('/artifacts/:id', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `DELETE FROM web_artifacts a USING web_threads t
     WHERE a.id = $1 AND t.id = a.thread_id AND t.access_key_id = $2 AND a.source = 'person'
     RETURNING a.id`,
    [+req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

// ── Person-authored steps ────────────────────────────────────────────────────
router.post('/threads/:id/held', asyncRoute(async (req, res) => {
  const threadId = +req.params.id;
  if (!(await assertOwnedThread(threadId, req.accessKeyId))) return res.status(404).json({ error: 'not found' });
  const { text } = req.body || {};
  if (!text) return res.status(400).json({ error: 'missing text' });
  const result = await pool.query(
    `INSERT INTO web_held_items (thread_id, text, glyph, source) VALUES ($1,$2,'live','person') RETURNING *`,
    [threadId, text]
  );
  res.json({ item: result.rows[0] });
}));

router.patch('/held/:id', asyncRoute(async (req, res) => {
  const { glyph } = req.body || {};
  const result = await pool.query(
    `UPDATE web_held_items h SET glyph = COALESCE($1, glyph), updated_at = now()
     FROM web_threads t WHERE h.thread_id = t.id AND h.id = $2 AND t.access_key_id = $3 AND h.source = 'person'
     RETURNING h.*`,
    [glyph, +req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ item: result.rows[0] });
}));

router.delete('/held/:id', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `DELETE FROM web_held_items h USING web_threads t
     WHERE h.id = $1 AND t.id = h.thread_id AND t.access_key_id = $2 AND h.source = 'person'
     RETURNING h.id`,
    [+req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

// ── Key issuance (self-service — authenticated by the caller's own valid key) ──
router.post('/keys', asyncRoute(async (req, res) => {
  const { label, valid_days } = req.body || {};
  if (!label) return res.status(400).json({ error: 'missing label' });
  const validUntil = valid_days ? new Date(Date.now() + valid_days * 86400000) : null;
  let key, attempts = 0;
  let inserted = null;
  while (!inserted && attempts < 5) {
    key = generateSeatKey(req.accessKeyPlaintext);
    try {
      const result = await pool.query(
        `INSERT INTO web_access_keys (key_hash, issuer_key_id, label, valid_until) VALUES ($1,$2,$3,$4) RETURNING *`,
        [hashKey(key), req.accessKeyId, label, validUntil]
      );
      inserted = result.rows[0];
    } catch (e) {
      if (e.code !== '23505') throw e; // unique_violation on key_hash — retry with a new key
      attempts++;
    }
  }
  if (!inserted) return res.status(500).json({ error: 'could not generate a unique key, try again' });
  res.json({ key, id: inserted.id, valid_until: inserted.valid_until });
}));

router.post('/keys/cohort', asyncRoute(async (req, res) => {
  const { cohort, count, valid_days, lang, voice_first } = req.body || {};
  if (!cohort) return res.status(400).json({ error: 'missing cohort name' });
  const n = Math.max(1, Math.min(500, parseInt(count, 10) || 1));
  const validUntil = valid_days ? new Date(Date.now() + valid_days * 86400000) : null;
  const issued = [];
  for (let i = 0; i < n; i++) {
    let inserted = null, attempts = 0, key;
    while (!inserted && attempts < 5) {
      key = generateCohortKey(req.accessKeyPlaintext, cohort);
      try {
        const result = await pool.query(
          `INSERT INTO web_access_keys (key_hash, issuer_key_id, label, cohort, lang, voice_first, valid_until)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [hashKey(key), req.accessKeyId, `${cohort} #${i + 1}`, cohort, lang || null, !!voice_first, validUntil]
        );
        inserted = result.rows[0];
      } catch (e) {
        if (e.code !== '23505') throw e;
        attempts++;
      }
    }
    if (inserted) issued.push(key);
  }
  res.json({ keys: issued });
}));

router.get('/keys', asyncRoute(async (req, res) => {
  const { cohort } = req.query;
  const params = [req.accessKeyId];
  let sql = `SELECT id, label, cohort, lang, voice_first, valid_from, valid_until, revoked_at, created_at
             FROM web_access_keys WHERE issuer_key_id = $1`;
  if (cohort) { params.push(cohort); sql += ` AND cohort = $2`; }
  sql += ` ORDER BY created_at DESC`;
  const result = await pool.query(sql, params);
  res.json({ keys: result.rows });
}));

router.patch('/keys/:id', asyncRoute(async (req, res) => {
  const { revoked, valid_until } = req.body || {};
  const fields = [], values = [];
  let i = 1;
  if (revoked !== undefined) { fields.push(`revoked_at = ${revoked ? 'now()' : 'NULL'}`); }
  if (valid_until !== undefined) { fields.push(`valid_until = $${i++}`); values.push(valid_until); }
  if (!fields.length) return res.status(400).json({ error: 'nothing to update' });
  values.push(+req.params.id, req.accessKeyId);
  const result = await pool.query(
    `UPDATE web_access_keys SET ${fields.join(', ')} WHERE id = $${i++} AND issuer_key_id = $${i} RETURNING id, label, revoked_at, valid_until`,
    values
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ key: result.rows[0] });
}));

router.delete('/keys/:id', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `DELETE FROM web_access_keys WHERE id = $1 AND issuer_key_id = $2 RETURNING id`,
    [+req.params.id, req.accessKeyId]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

router.delete('/keys/cohort/:name', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `DELETE FROM web_access_keys WHERE issuer_key_id = $1 AND cohort = $2 RETURNING id`,
    [req.accessKeyId, req.params.name]
  );
  res.json({ ok: true, deleted: result.rows.length });
}));

// ── Org settings (self-as-org — the caller's own key row) ───────────────────
router.get('/org', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT org_name, org_context, org_rate FROM web_access_keys WHERE id = $1`,
    [req.accessKeyId]
  );
  res.json(result.rows[0] || { org_name: null, org_context: null, org_rate: null });
}));

router.patch('/org', asyncRoute(async (req, res) => {
  const { name, context, rate } = req.body || {};
  const fields = [], values = [];
  let i = 1;
  if (name !== undefined) { fields.push(`org_name = $${i++}`); values.push(name); }
  if (context !== undefined) { fields.push(`org_context = $${i++}`); values.push(context); }
  if (rate !== undefined) { fields.push(`org_rate = $${i++}`); values.push(rate); }
  if (!fields.length) return res.status(400).json({ error: 'nothing to update' });
  values.push(req.accessKeyId);
  const result = await pool.query(
    `UPDATE web_access_keys SET ${fields.join(', ')} WHERE id = $${i} RETURNING org_name, org_context, org_rate`,
    values
  );
  res.json(result.rows[0]);
}));

module.exports = router;
module.exports.migrateWeb = migrateWeb;
