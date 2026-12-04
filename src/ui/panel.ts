// Side panel. Runs the scan, plan, upload, fill sequence and shows the field report.
import { buildPlan, profileGaps } from '../engine/plan';
import { CATALOG_BY_KEY } from '../engine/catalog';
import { PLACEHOLDER_OPTION, savedChoices } from '../engine/options';
import { normalize } from '../engine/text';
import { canDraft, DRAFT_SYSTEM, needsReview, parseReview, questionId, REVIEW_SCHEMA, REVIEW_SYSTEM, reviewPrompt, usableOptions, type ReviewAnswer, type ReviewQuestion } from '../engine/review';
import { askClaude } from '../shared/claude';
import { activeModel, providerName } from '../shared/providers';
import { activeProfileInfo, getClaudeSettings, getProfile, listAnswers, listProfiles, listResumes, putAnswer, recordApplication, saveProfile, setActiveProfile } from '../shared/db';
import { createLogger, errorData, newRunId, stripUrl } from '../shared/log';
import type { ClaudeSettings, ContentRequest, FillItem, FillResult, PlanRow, ProfileInfo, ScannedField, StoredResume } from '../shared/types';
import { isNewer, latestVersion } from '../shared/version';
import { byId, h } from './dom';
import { completeProfileMonths } from './months';

let runId = '';
const log = createLogger('panel', () => runId);

let rows: PlanRow[] = [];
let fields: ScannedField[] = [];
let tabId = 0;
let frames: number[] = [];
let resumes: StoredResume[] = [];
let profiles: ProfileInfo[] = [];
let profileInfo: ProfileInfo | undefined;
let notice: { text: string; error: boolean } | null = null;
let watchToken = 0;
let busy = 0;
let drafting: PlanRow | null = null;
let ai = 'Claude';
let aiOn = false;

const FILLABLE = new Set(['ready', 'low', 'confirm']);
// Forms that parse an upload on their server can rewrite themselves long after the page looks idle.
const WATCH_AFTER_UPLOAD_MS = 45000;
const WATCH_MS = 8000;
const MAX_RESTORES = 3;

self.addEventListener('unhandledrejection', (event) => log.error('unhandled', errorData(event.reason)));

function setNotice(text: string, error = false): void {
  notice = text ? { text, error } : null;
  const status = byId('status');
  status.replaceChildren();
  if (notice) status.append(h('div', { class: `note${error ? ' error' : ''}`, role: 'status' }, text));
}

async function targetTab(): Promise<number> {
  const override = new URLSearchParams(location.search).get('tabId');
  if (override) return Number(override);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab.');
  return tab.id;
}

async function send<T>(frameId: number, request: ContentRequest): Promise<T | undefined> {
  try {
    const response = await chrome.tabs.sendMessage(tabId, request, { frameId });
    if (!response?.ok) {
      log.error('frame.requestFailed', { frameId, type: request.type, error: response?.error });
      return undefined;
    }
    return response.result as T;
  } catch (error) {
    log.warn('frame.unreachable', { frameId, type: request.type, ...errorData(error) });
    return undefined;
  }
}

function selectedResume(): StoredResume | undefined {
  const id = byId<HTMLSelectElement>('resume').value;
  return resumes.find((resume) => resume.id === id);
}

async function scanFrames(): Promise<void> {
  const injected = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  frames = [...new Set(injected.map((result) => result.frameId))];
  const perFrame = await Promise.all(frames.map((frameId) => send<ScannedField[]>(frameId, { type: 'scan', runId, frameId })));
  fields = perFrame.flatMap((list) => list ?? []);
  rows = buildPlan(fields, { profile: await getProfile(), bank: await listAnswers(), resumeName: selectedResume()?.name });
  markPostedUpload();
  log.info('scan.done', { frames: frames.length, fields: fields.length, statuses: countBy(rows.map((row) => row.status)) });
  logRows();
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

// One entry per field, complete enough to write a new matching rule from.
function logRows(): void {
  for (const row of rows) {
    const field = fields.find((candidate) => candidate.fieldId === row.fieldId && candidate.frameId === row.frameId)!;
    const event = row.key ? 'field.matched' : row.status === 'blocked' ? 'field.blocked' : 'field.unmatched';
    log[row.key || row.status === 'blocked' ? 'debug' : 'warn'](event, {
      fieldId: row.fieldId, frameId: row.frameId, frameUrl: field.frameUrl, kind: field.kind, tag: field.tag, role: field.role,
      domPath: field.domPath, required: field.required, hasValue: field.hasValue, signals: field.signals, optionLabels: field.options.slice(0, 60),
      key: row.key, index: row.index, score: row.score, status: row.status, reason: row.reason, candidates: row.candidates, value: row.value,
    });
  }
}

function updateButtons(): void {
  // A rescan during a draft would renumber the fields, and the reply could land in the wrong one.
  if (drafting || busy) return;
  byId<HTMLButtonElement>('scan').disabled = false;
  byId<HTMLSelectElement>('profile').disabled = false;
  byId<HTMLButtonElement>('fill').disabled = !rows.some((row) => FILLABLE.has(row.status) && !row.result);
  byId<HTMLButtonElement>('undo').disabled = !rows.some((row) => row.result?.ok);
  byId<HTMLButtonElement>('review').disabled = !reviewTargets().length;
  byId<HTMLButtonElement>('learn').disabled = !editTargets().length;
}

const fieldFor = (row: PlanRow) => fields.find((field) => field.fieldId === row.fieldId && field.frameId === row.frameId);
const reviewTargets = () => rows.filter((row) => needsReview(row, fieldFor(row)));

function guard(task: () => Promise<void>) {
  return async () => {
    const buttons = ['scan', 'fill', 'undo', 'review', 'learn', 'profile'].map((id) => byId<HTMLButtonElement>(id));
    buttons.forEach((button) => (button.disabled = true));
    busy++;
    render();
    try {
      setNotice('');
      await task();
    } catch (error) {
      log.error('action.failed', errorData(error));
      const message = (error as Error).message ?? String(error);
      setNotice(/cannot access|chrome:|extensions gallery/i.test(message) ? 'Chrome does not allow extensions on this page.' : message, true);
    } finally {
      busy--;
      updateButtons();
      render();
    }
  };
}

async function scan(): Promise<void> {
  watchToken++;
  runId = newRunId();
  tabId = await targetTab();
  const tab = await chrome.tabs.get(tabId);
  log.info('scan.start', { pageUrl: stripUrl(tab.url ?? ''), version: chrome.runtime.getManifest().version });
  edits = [];
  await loadProfiles();
  await loadResumes();
  // Forms such as Workday require a month, and a profile made from a years-only resume has none.
  const monthsFrom = await completeProfileMonths(profileInfo?.id);
  if (monthsFrom.length) setNotice(`Your profile had only years for some dates. Rote added the months from ${monthsFrom.join(' and ')}.`);
  await scanFrames();
  if (!fields.length) setNotice('No form fields found. If this is a multi-step form, open the step with fields and scan again.');
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

// Pages that reloaded after taking the resume, by tab and frame address, with the resume sent.
// The site keeps the file on its server, and the new page may show it in a way the scan can't read.
const postedUploads = new Map<string, string>();
const uploadKey = (row: PlanRow) => `${tabId}|${fieldFor(row)?.frameUrl ?? ''}`;
// The upload from the latest Fill, for a reload that comes only after the fill is done.
let lastUpload: { frameId: number; key: string; id: string } | null = null;
let uploadReloaded = false;

function markPostedUpload(): void {
  const row = rows.find((candidate) => candidate.key === 'resumeUpload' && (candidate.status === 'ready' || candidate.status === 'low'));
  const resume = selectedResume();
  if (!row || !resume || postedUploads.get(uploadKey(row)) !== resume.id) return;
  Object.assign(row, { status: 'existing', reason: 'Sent earlier. The site kept it and reloaded the page.' });
}

async function upload(): Promise<FillResult | undefined> {
  const row = rows.find((candidate) => candidate.key === 'resumeUpload' && (candidate.status === 'ready' || candidate.status === 'low'));
  const resume = selectedResume();
  if (!row || !resume) {
    log.info('upload.skipped', { hasRow: Boolean(row), hasResume: Boolean(resume) });
    return undefined;
  }
  // A second upload would make a parsing form rewrite itself all over again.
  if ((await send<string>(row.frameId, { type: 'uploaded', runId })) === resume.id) {
    log.info('upload.alreadySent', { fieldId: row.fieldId });
    return { fieldId: row.fieldId, ok: true, detail: 'already attached earlier on this page' };
  }
  const request: ContentRequest = {
    type: 'upload', runId, fieldId: row.fieldId, mark: row.status === 'ready' ? 'ok' : 'low',
    file: { id: resume.id, name: resume.name, type: resume.type, base64: toBase64(resume.bytes) },
  };
  const result = await send<FillResult>(row.frameId, request);
  if (!result) return undefined;
  if (result.ok) lastUpload = { frameId: row.frameId, key: uploadKey(row), id: resume.id };
  // Many forms parse the file and rewrite themselves, so the page has to settle and be read again.
  const settled = await Promise.all(frames.map((frameId) => send<{ leaving?: boolean }>(frameId, { type: 'settle', runId })));
  log.info('upload.settled', { ok: result.ok, detail: result.detail, settled });
  // The frame that reloads is often not the top page (iCIMS keeps its form in an iframe). A frame that
  // stopped answering may have been swapped for a new one, which fires no beforeunload.
  const leaving = frames.filter((_, index) => settled[index]?.leaving);
  const silent = frames.filter((frameId, index) => !settled[index] && !leaving.includes(frameId));
  if (!silent.includes(row.frameId) && !leaving.includes(row.frameId)) silent.push(row.frameId);
  const states = await pageStates(silent);
  leaving.push(...silent.filter((_, index) => states[index] !== 'old'));
  if (leaving.length) {
    if (leaving.includes(row.frameId) || leaving.includes(0)) postedUploads.set(uploadKey(row), resume.id);
    setNotice('The page is reloading with your resume. Rote fills it once it loads.');
    render();
    const loaded = await waitForNewPage(leaving);
    log.info('upload.pageReloaded', { frames: leaving, loaded });
    uploadReloaded = true;
    setNotice('');
    return { ...result, detail: 'attached; the page reloaded with its own reading of the resume' };
  }
  return result;
}

// Tells whether a scanned frame still holds the same document. Frame ids survive navigation, so
// 'new' means another document has finished loading in that frame. 'gone' means the frame was removed.
type PageState = 'old' | 'new' | 'loading' | 'gone';

async function pageStates(frameIds: number[]): Promise<PageState[]> {
  try {
    const found = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => ((globalThis as { __resumeAutofillLoaded?: boolean }).__resumeAutofillLoaded ? 'old' : document.readyState === 'complete' ? 'new' : 'loading'),
    });
    const byFrame = new Map(found.map((result) => [result.frameId, result.result as PageState]));
    return frameIds.map((frameId) => byFrame.get(frameId) ?? 'gone');
  } catch {
    return frameIds.map(() => 'loading');
  }
}

// A server-side resume parse can take a while, so this waits well past a normal page load.
async function waitForNewPage(frameIds: number[], maxMs = 60000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const states = await pageStates(frameIds);
    // A removed frame may have a replacement that is still loading, and the tab counts every frame.
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (states.every((state) => state === 'new' || state === 'gone') && tab?.status !== 'loading') return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

// Some sites remove the form and insert the new one a moment later, with nothing loading in between.
// Scans again until a field the old page had is back, or gives up after maxMs.
async function rescanUntilBack(keep: (row: PlanRow) => boolean, isCurrent: () => boolean, maxMs = 20000): Promise<void> {
  const wanted = new Set(rows.filter((row) => row.key && row.kind !== 'file').map((row) => row.key));
  const deadline = Date.now() + maxMs;
  for (;;) {
    await rescanKeeping(keep);
    if (!wanted.size || rows.some((row) => wanted.has(row.key)) || Date.now() > deadline || !isCurrent()) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  log.info('rescan.untilBack', { wanted: wanted.size, found: rows.filter((row) => wanted.has(row.key)).length });
}

// A frame went away under the fill, usually a form posting the resume late. Fills the new page instead.
async function refillNewPage(token: number, frameIds: number[]): Promise<boolean> {
  if (!(await waitForNewPage(frameIds)) || token !== watchToken) return false;
  if (lastUpload && (frameIds.includes(lastUpload.frameId) || frameIds.includes(0))) postedUploads.set(lastUpload.key, lastUpload.id);
  await rescanUntilBack((row) => Boolean(row.claude), () => token === watchToken);
  if (token !== watchToken) return false;
  const results = await fillRows(rows.filter((row) => FILLABLE.has(row.status) && row.kind !== 'file' && !row.result?.ok));
  log.info('watch.refilledNewPage', { attempted: results.length, succeeded: results.filter((result) => result.ok).length });
  setNotice('The page reloaded after Fill and dropped what was filled. Rote filled the new page.');
  updateButtons();
  render();
  return true;
}

async function fillRows(targets: PlanRow[]): Promise<FillResult[]> {
  const results: FillResult[] = [];
  for (const frameId of frames) {
    const items: FillItem[] = targets
      .filter((row) => row.frameId === frameId)
      .map((row) => ({ fieldId: row.fieldId, key: row.key, kind: row.kind, value: row.value, overwrite: false, mark: row.status === 'ready' ? 'ok' : row.status === 'confirm' ? 'confirm' : 'low', place: row.place }));
    if (!items.length) continue;
    const frameResults = await send<FillResult[]>(frameId, { type: 'fill', runId, items });
    for (const result of frameResults ?? []) {
      const row = rows.find((candidate) => candidate.frameId === frameId && candidate.fieldId === result.fieldId);
      if (row) row.result = result;
      results.push(result);
    }
  }
  return results;
}

const rowIdentity = (row: PlanRow) => `${row.frameId}|${row.key}|${row.index}|${row.label}`;

// Field numbers change on a rescan, so rows are matched by what they are.
// The old rows are read after the scan so that an Undo during it still counts.
async function rescanKeeping(keep: (row: PlanRow) => boolean): Promise<void> {
  const old = rows;
  await scanFrames();
  const kept = new Map(old.filter(keep).map((row) => [rowIdentity(row), row]));
  for (const row of rows) {
    const before = kept.get(rowIdentity(row));
    if (before) Object.assign(row, { status: before.status, value: before.value, reason: before.reason, result: before.result, confirmed: before.confirmed, claude: before.claude });
  }
}

async function restoreLost(lost: PlanRow[], token: number): Promise<void> {
  const lostIds = new Set(lost.map(rowIdentity));
  await Promise.all(frames.map((frameId) => send(frameId, { type: 'settle', runId })));
  if (token !== watchToken) return;
  await rescanKeeping((row) => Boolean(row.result || row.claude));
  if (token !== watchToken) return;
  const blank = rows.filter((row) => lostIds.has(rowIdentity(row)) && row.result?.ok && row.value);
  const results = await fillRows(blank.filter((row) => row.kind !== 'file'));
  log.info('watch.restored', { keys: blank.map((row) => row.key), succeeded: results.filter((result) => result.ok).length });
}

// Puts back values the page wipes after Fill, which happens when a slow resume parse finishes.
async function watchFilled(duration: number): Promise<void> {
  const token = ++watchToken;
  const deadline = Date.now() + duration;
  let restores = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (token !== watchToken) return;
    const filled = rows.filter((row) => row.result?.ok && row.kind !== 'file');
    const replies = await Promise.all(frames.map(async (frameId) => {
      const fields = filled.filter((row) => row.frameId === frameId).map((row) => ({ fieldId: row.fieldId, chosen: row.result!.chosen }));
      return fields.length ? { frameId, lost: await send<string[]>(frameId, { type: 'check', runId, fields }) } : null;
    }));
    if (token !== watchToken) return;
    const answered = replies.filter((reply) => reply?.lost);
    const silent = replies.filter((reply) => reply && !reply.lost).map((reply) => reply!.frameId);
    if (silent.length) {
      const states = await pageStates(silent);
      const changed = silent.filter((_, index) => states[index] !== 'old');
      if (changed.length && ++restores <= MAX_RESTORES && (await refillNewPage(token, changed))) continue;
    }
    if (!answered.length) return;
    const lost = filled.filter((row) => answered.some((reply) => reply!.frameId === row.frameId && reply!.lost!.includes(row.fieldId)));
    if (!lost.length) continue;
    log.warn('watch.lost', { keys: lost.map((row) => row.key), restores });
    if (++restores > MAX_RESTORES) {
      setNotice(`The page keeps clearing ${lost.length} filled field(s). Check them before you submit.`, true);
      render();
      return;
    }
    await restoreLost(lost, token);
    if (token !== watchToken) return;
    setNotice(`The page cleared ${lost.length} field(s) after Fill. They were filled again.`);
    updateButtons();
    render();
  }
}

const MAX_ADDED_ROWS = 10;
const GROUPS = [
  { group: 'work' as const, prefix: 'work.', noun: ['work block', 'work blocks'] },
  { group: 'education' as const, prefix: 'edu.', noun: ['education block', 'education blocks'] },
];

// Forms like Greenhouse show one work block until "Add another" is clicked, so the rest of the profile had nowhere to go.
async function addMissingRows(): Promise<string[]> {
  const profile = await getProfile();
  const summary: string[] = [];
  for (const { group, prefix, noun } of GROUPS) {
    const wanted = group === 'work' ? profile.work.length : profile.education.length;
    let count = 0;
    for (let attempt = 0; attempt < MAX_ADDED_ROWS; attempt++) {
      const groupRows = rows.filter((row) => row.key.startsWith(prefix));
      if (!groupRows.length) break;
      const last = groupRows.reduce((best, row) => (row.index > best.index ? row : best));
      if (last.index + 1 >= wanted) break;
      const reply = await send<{ clicked: boolean; label: string }>(last.frameId, { type: 'addRow', runId, fieldId: last.fieldId, group });
      if (!reply?.clicked) {
        log.info('rows.noAddButton', { group, shown: last.index + 1, wanted });
        break;
      }
      await rescanKeeping((row) => Boolean(row.result || row.claude));
      const grown = rows.filter((row) => row.key.startsWith(prefix)).reduce((max, row) => Math.max(max, row.index), -1);
      if (grown <= last.index) {
        log.warn('rows.notGrown', { group, label: reply.label });
        break;
      }
      count++;
      await fillRows(rows.filter((row) => row.key.startsWith(prefix) && row.index > last.index && FILLABLE.has(row.status) && !row.result?.ok));
    }
    if (count) {
      log.info('rows.added', { group, count, wanted });
      summary.push(`${count} ${noun[count === 1 ? 0 : 1]}`);
    }
  }
  return summary;
}

async function fill(): Promise<void> {
  watchToken++;
  log.info('fill.start', { planned: countBy(rows.map((row) => row.status)) });
  lastUpload = null;
  uploadReloaded = false;
  const uploadResult = await upload();
  const uploadRowKey = uploadResult && 'resumeUpload';
  if (uploadResult && uploadReloaded) await rescanUntilBack((row) => Boolean(row.claude), () => true);
  else if (uploadResult) await rescanKeeping((row) => Boolean(row.claude));

  const results = await fillRows(rows.filter((row) => FILLABLE.has(row.status) && row.kind !== 'file' && !row.result?.ok));
  if (uploadRowKey) {
    const row = rows.find((candidate) => candidate.key === uploadRowKey);
    if (row) row.result = uploadResult;
  }
  const added = await addMissingRows();
  if (added.length) setNotice(`Rote added ${added.join(' and ')} so every entry in your profile has a place. Undo clears them but leaves the blocks on the page.`);
  const failed = rows.filter((row) => row.result && !row.result.ok);
  log.info('fill.done', {
    attempted: results.length,
    succeeded: results.filter((result) => result.ok).length,
    failed: failed.map((row) => ({ key: row.key, kind: row.kind, detail: row.result!.detail })),
    uploaded: uploadResult?.ok ?? false,
    statuses: countBy(rows.map((row) => row.status)),
  });
  if (rows.some((row) => row.result?.ok)) await logApplication();
  void watchFilled(uploadResult?.ok ? WATCH_AFTER_UPLOAD_MS : WATCH_MS).catch((error) => log.error('watch.failed', errorData(error)));
}

// Kept in this browser only, for the Applications page.
async function logApplication(): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = stripUrl(tab.url ?? '');
    let host = '';
    try { host = new URL(url).host; } catch { /* Not a web page, so there is nothing to list. */ }
    if (!host) return;
    const app = await recordApplication({ url, host, title: (tab.title ?? '').trim() || host, resume: selectedResume()?.name ?? '', profile: profileInfo?.name ?? '' });
    log.info('application.logged', { fills: app.fills, isNew: app.fills === 1 });
    if (!notice && app.fills === 1) setNotice('Added to your applications. Open Applications above to track it.');
  } catch (error) {
    log.error('application.logFailed', errorData(error));
  }
}

async function undo(): Promise<void> {
  watchToken++;
  const outcomes = await Promise.all(frames.map((frameId) => send<{ undone: number; notUndone: string[] }>(frameId, { type: 'undo', runId })));
  const notUndone = outcomes.flatMap((outcome) => outcome?.notUndone ?? []);
  log.info('undo.done', { undone: outcomes.reduce((sum, outcome) => sum + (outcome?.undone ?? 0), 0), notUndone });
  for (const row of rows) {
    // The rescan after an upload saw the file as already there, and Undo has just removed it.
    if (row.key === 'resumeUpload' && row.status === 'existing' && row.result?.ok) Object.assign(row, { status: 'ready', reason: '' });
    delete row.result;
    if (row.claude) {
      Object.assign(row, row.claude.before);
      delete row.claude;
    }
  }
  if (notUndone.length) setNotice(`${notUndone.length} custom control(s) can't be undone automatically. Reset them on the page.`);
}

// Sites often fill themselves from a resume or account after the scan, so the scan's view can be out of date.
async function dropAnswered(targets: PlanRow[]): Promise<number> {
  const current = await Promise.all(targets.map((row) => send<string>(row.frameId, { type: 'read', runId, fieldId: row.fieldId })));
  const answered = targets.filter((_, index) => !PLACEHOLDER_OPTION.test(current[index] ?? ''));
  for (const row of answered) {
    fieldFor(row)!.hasValue = true;
    delete row.result;
    row.status = 'existing';
    row.value = '';
    row.reason = 'The page already has a value.';
  }
  log.info('claude.review.fresh', { checked: targets.length, alreadyAnswered: answered.length });
  return answered.length;
}

const takesMany = (row: PlanRow) => row.kind === 'checkbox' || Boolean(fieldFor(row)?.multiple);

function questionFor(row: PlanRow): ReviewQuestion {
  return { id: questionId(row), label: row.label, kind: row.kind, required: row.required, options: usableOptions(fieldFor(row)), multiple: takesMany(row) };
}

function recordAnswer(row: PlanRow, answer: ReviewAnswer | undefined, options: string[], drafted = false): void {
  const before = row.claude?.before ?? { status: row.status, value: row.value, reason: row.reason };
  if (!answer) {
    row.claude = { state: 'unanswered', confidence: 'low', basis: '', edit: '', options, before, drafted };
    row.reason = drafted ? `${ai} could not draft a reply from your profile.` : `${ai} found no answer for this in your profile.`;
    return;
  }
  row.claude = { state: 'asking', confidence: answer.confidence, basis: answer.basis, edit: answer.answer, options, before, drafted };
  row.status = 'confirm';
  row.value = answer.answer;
  row.reason = '';
}

// The panel names whichever provider is selected, so the user can see where the profile goes.
async function refreshProvider(settings?: ClaudeSettings): Promise<ClaudeSettings> {
  const current = settings ?? await getClaudeSettings();
  ai = providerName(current);
  // With no AI tool connected, the AI buttons stay out of the way and one line says how to add one.
  aiOn = current.mode !== 'off';
  byId('ai-setup').hidden = aiOn;
  const button = byId<HTMLButtonElement>('review');
  button.hidden = !aiOn;
  button.textContent = `Review missed with ${ai}`;
  button.title = `Sends your whole profile to ${ai}, with the questions this tool could not answer`;
  return current;
}

// Runs for one question at a time because each click is a separate model call.
async function draft(row: PlanRow): Promise<void> {
  const settings = await refreshProvider();
  if (settings.mode === 'off') {
    setNotice('Turn on an AI connection under Profile and logs first.', true);
    return;
  }
  watchToken++;
  if (await dropAnswered([row])) {
    setNotice(`This field already has an answer on the page, so nothing went to ${ai}.`);
    return;
  }
  const question = questionFor(row);
  drafting = row;
  render();
  setNotice(`Asking ${ai} to draft a reply.`);
  log.info('claude.draft.start', { mode: settings.mode, provider: ai, model: activeModel(settings), label: row.label, kind: row.kind });
  try {
    const started = performance.now();
    const [profile, bank, tab] = await Promise.all([getProfile(), listAnswers(), chrome.tabs.get(tabId)]);
    const prompt = reviewPrompt(profile, bank, [question], new Date().toISOString().slice(0, 10), tab.title);
    const reply = await askClaude(settings, { system: DRAFT_SYSTEM, prompt, schema: REVIEW_SCHEMA });
    if (!rows.includes(row)) return;
    const [answer] = parseReview(reply, [question]);
    recordAnswer(row, answer, question.options, true);
    if (answer) await fillRows([row]);
    log.info('claude.draft.done', { label: row.label, drafted: Boolean(answer), applied: row.result?.ok ?? false, ms: Math.round(performance.now() - started) });
    setNotice(answer ? `${ai} drafted a reply and put it on the page. Check it below.` : `${ai} could not draft a reply from your profile.`);
  } finally {
    drafting = null;
  }
  void watchFilled(WATCH_MS).catch((error) => log.error('watch.failed', errorData(error)));
}

// Answers go onto the page right away and stay in the review group until the user decides.
async function review(): Promise<void> {
  const settings = await refreshProvider();
  if (settings.mode === 'off') {
    setNotice('Turn on an AI connection under Profile and logs first.', true);
    return;
  }
  watchToken++;
  const dropped = await dropAnswered(reviewTargets());
  const targets = reviewTargets();
  if (!targets.length) {
    setNotice(`The page already answered ${dropped} of those field(s), so there is nothing to send to ${ai}.`);
    return;
  }
  const questions = targets.map(questionFor);
  setNotice(`Asking ${ai} about ${questions.length} field(s).`);
  log.info('claude.review.start', { mode: settings.mode, provider: ai, model: activeModel(settings),questions: questions.length, labels: questions.map((question) => question.label) });

  const [profile, bank] = await Promise.all([getProfile(), listAnswers()]);
  const started = performance.now();
  const reply = await askClaude(settings, { system: REVIEW_SYSTEM, prompt: reviewPrompt(profile, bank, questions, new Date().toISOString().slice(0, 10)), schema: REVIEW_SCHEMA });
  if (targets.some((row) => !rows.includes(row))) {
    setNotice(`The page changed while ${ai} was answering, so nothing was applied. Scan and try again.`, true);
    return;
  }
  const answers = new Map(parseReview(reply, questions).map((answer) => [answer.id, answer]));

  const answered = targets.filter((row) => answers.has(questionId(row)));
  for (const row of targets) {
    recordAnswer(row, answers.get(questionId(row)), questions.find((question) => question.id === questionId(row))!.options);
  }
  const results = await fillRows(answered);
  log.info('claude.review.done', {
    questions: questions.length,
    answered: answered.length,
    applied: results.filter((result) => result.ok).length,
    failed: answered.filter((row) => row.result && !row.result.ok).map((row) => ({ label: row.label, kind: row.kind, detail: row.result!.detail })),
    ms: Math.round(performance.now() - started),
  });
  setNotice(answered.length
    ? `${ai} answered ${answered.length} of ${questions.length} field(s). Check each answer below.`
    : `${ai} found no answers in your profile for those ${questions.length} field(s).`);
  void watchFilled(WATCH_MS).catch((error) => log.error('watch.failed', errorData(error)));
}

async function resolveReview(row: PlanRow, save: boolean): Promise<void> {
  const claude = row.claude!;
  const answer = claude.edit.trim();
  if (!answer) {
    setNotice('Type an answer first.');
    return;
  }
  const changed = answer !== row.value;
  if (changed || !row.result?.ok) {
    row.value = answer;
    await fillSingle(row, 'ok');
  }
  if (save) {
    const normalized = normalize(row.label);
    await putAnswer({ id: normalized, question: row.label, normalized, answer, updatedAt: Date.now() });
  }
  log.info('claude.review.resolved', { label: row.label, saved: save, changed, answer, onPage: row.result?.ok ?? false });
  claude.state = 'done';
  row.status = 'ready';
  row.confirmed = true;
  row.reason = save ? 'Saved to your answer bank.' : 'Used for this application only.';
  if (!row.result?.ok) setNotice(`${save ? 'Saved, but this' : 'This'} answer could not go on the page. Enter it there yourself.`, true);
}

function renderReviewRow(row: PlanRow) {
  const claude = row.claude!;
  const edit = (event: Event) => {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    claude.edit = target instanceof HTMLSelectElement && target.multiple ? Array.from(target.selectedOptions, (option) => option.value).join(', ') : target.value;
  };
  const name = `Answer for ${row.label}`;
  let control: HTMLElement;
  if (claude.options.length) {
    const many = takesMany(row);
    const select = h('select', { 'aria-label': name, multiple: many, change: edit }, ...claude.options.map((option) => h('option', { value: option }, option)));
    if (many) {
      const on = savedChoices(claude.edit, claude.options);
      Array.from(select.options).forEach((option, index) => { option.selected = on.includes(index); });
    } else {
      select.value = claude.edit;
    }
    control = select;
  } else if (row.kind === 'textarea' || claude.edit.length > 60) {
    control = h('textarea', { 'aria-label': name, rows: '4', value: claude.edit, input: edit });
  } else {
    control = h('input', { 'aria-label': name, value: claude.edit, input: edit });
  }
  const failed = row.result && !row.result.ok;
  return h('div', { class: 'row', 'data-review': row.label },
    h('div', { class: 'row-head' },
      h('span', { class: 'row-label' }, row.required ? `${row.label} (required)` : row.label),
      h('span', { class: `tag ${failed ? 'bad' : 'warn'}` }, failed ? 'Not on page' : `${claude.confidence} confidence`)),
    h('div', { class: 'row-reason' }, claude.basis),
    failed ? h('div', { class: 'row-reason' }, `Could not fill: ${row.result!.detail}`) : null,
    h('div', {}, 'Is this correct? Change it here if not.'),
    control,
    h('div', { class: 'row-buttons' },
      h('button', { class: 'small primary', click: guard(() => resolveReview(row, true)) }, 'Save answer'),
      h('button', { class: 'small', click: guard(() => resolveReview(row, false)) }, 'Use without saving'),
      h('button', { class: 'small', click: guard(async () => { await send(row.frameId, { type: 'show', runId, fieldId: row.fieldId }); }) }, 'Show')));
}

async function fillSingle(row: PlanRow, mark: FillItem['mark']): Promise<void> {
  const item: FillItem = { fieldId: row.fieldId, key: row.key, kind: row.kind, value: row.value, overwrite: true, mark, place: row.place };
  const results = await send<FillResult[]>(row.frameId, { type: 'fill', runId, items: [item] });
  if (results?.[0]) row.result = results[0];
  log.info('row.fillSingle', { key: row.key, status: row.status, ok: results?.[0]?.ok });
}

async function saveAnswer(row: PlanRow): Promise<void> {
  const answer = await send<string>(row.frameId, { type: 'read', runId, fieldId: row.fieldId });
  if (!answer?.trim()) {
    setNotice('Type your answer into the field on the page first, then click Save.');
    return;
  }
  const normalized = normalize(row.label);
  await putAnswer({ id: normalized, question: row.label, normalized, answer, updatedAt: Date.now() });
  log.info('bank.saved', { label: row.label, answer });
  row.status = 'existing';
  row.value = answer;
  row.reason = 'Saved to your answer bank.';
}

interface Edit {
  row: PlanRow;
  before: string;
  value: string;
  target: 'profile' | 'bank';
}
let edits: Edit[] = [];

const TEXT_KINDS = new Set(['text', 'textarea', 'contenteditable']);
const NEEDS_YOU = new Set(['missing', 'no-option', 'unmatched', 'suggested']);

// Fields the user may have typed into: ones Rote filled, ones it failed on, and ones it left for them.
// Work and education rows repeat with the same labels, so a saved answer could not tell them apart.
function editTargets(): PlanRow[] {
  return rows.filter((row) => {
    if (row.kind === 'file' || row.status === 'blocked' || row.claude) return false;
    if (row.key && CATALOG_BY_KEY.get(row.key)?.repeat) return false;
    if (row.kind === 'checkbox' && (fieldFor(row)?.options.length ?? 0) < 2) return false;
    return row.result ? true : NEEDS_YOU.has(row.status);
  });
}

// Plain profile fields learn the typed text. Anything with choices learns the page's own wording
// in the answer bank, since another site's list would not have it.
function editTarget(row: PlanRow): Edit['target'] {
  const entry = row.key ? CATALOG_BY_KEY.get(row.key) : undefined;
  return entry && !entry.choices && entry.source !== 'file' && entry.key !== 'skills' && TEXT_KINDS.has(row.kind) && !row.fromBank ? 'profile' : 'bank';
}

// Sites reformat phone numbers and dates as they are typed, which is not an edit.
const sameText = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

async function findEdits(): Promise<void> {
  watchToken++;
  const targets = editTargets();
  const current = await Promise.all(targets.map((row) => send<string>(row.frameId, { type: 'read', runId, fieldId: row.fieldId })));
  edits = [];
  let tooShort = 0;
  targets.forEach((row, index) => {
    const value = (current[index] ?? '').trim();
    if (!value || PLACEHOLDER_OPTION.test(value)) return;
    const before = row.result?.ok ? row.result.chosen ?? row.value : '';
    if (before && (sameText(before, value) || sameText(row.value, value))) return;
    const target = editTarget(row);
    // The answer bank ignores very short questions, so saving one would do nothing.
    if (target === 'bank' && normalize(row.label).length < 8) {
      tooShort++;
      return;
    }
    edits.push({ row, before, value, target });
  });
  log.info('edits.found', { checked: targets.length, edited: edits.length, tooShort, targets: countBy(edits.map((edit) => edit.target)) });
  setNotice(edits.length
    ? `Found ${edits.length} field(s) you changed or filled in. Pick the ones to keep below.`
    : 'Rote found no changes it can learn. Change a field on the page, then click Save my edits.');
}

async function keepEdit(edit: Edit): Promise<void> {
  const { row, value } = edit;
  if (edit.target === 'profile') {
    const profile = await getProfile();
    profile.fields[row.key] = value;
    await saveProfile(profile);
  } else {
    const normalized = normalize(row.label);
    await putAnswer({ id: normalized, question: row.label, normalized, answer: value, updatedAt: Date.now() });
  }
  row.value = value;
  if (row.result?.ok) row.result.chosen = value;
  else Object.assign(row, { status: 'existing' });
  row.reason = edit.target === 'profile' ? `Saved to your profile as ${CATALOG_BY_KEY.get(row.key)!.label}.` : 'Saved to your answer bank.';
  edits = edits.filter((other) => other !== edit);
  log.info('edits.kept', { target: edit.target, key: row.key, kind: row.kind });
}

function renderEdit(edit: Edit) {
  const { row } = edit;
  const where = edit.target === 'profile' ? 'Save to profile' : 'Save to answer bank';
  return h('div', { class: 'row', 'data-edit': row.label },
    h('div', { class: 'row-head' },
      h('span', { class: 'row-label' }, row.label),
      h('span', { class: 'tag' }, edit.target === 'profile' ? 'Profile' : 'Answer bank')),
    edit.before ? h('div', { class: 'muted' }, `Rote filled: ${edit.before}`) : null,
    h('div', { class: 'row-value' }, `You entered: ${edit.value}`),
    h('div', { class: 'row-reason' }, edit.target === 'profile'
      ? `Rote fills ${CATALOG_BY_KEY.get(row.key)!.label} with this on every site.`
      : 'Rote fills this question with your answer when it sees the same wording again.'),
    h('div', { class: 'row-buttons' },
      h('button', { class: 'small primary', click: guard(() => keepEdit(edit)) }, where),
      h('button', { class: 'small', click: () => { edits = edits.filter((other) => other !== edit); render(); } }, 'Skip')));
}

function statusTag(row: PlanRow): { text: string; tone: string } {
  if (row.result) return row.result.ok ? { text: 'Filled', tone: 'good' } : { text: 'Failed', tone: 'bad' };
  const map: Record<string, [string, string]> = {
    ready: ['Ready', 'good'], low: ['Check', 'warn'], confirm: ['Confirm', 'warn'], existing: ['Has value', ''], missing: ['No data', 'bad'],
    'no-option': ['No choice fits', 'bad'], suggested: ['Saved answer', 'warn'], unmatched: ['Unrecognized', ''], blocked: ['Never filled', 'bad'],
  };
  const [text, tone] = map[row.status];
  return { text, tone };
}

function renderRow(row: PlanRow, rerender: () => void) {
  const tag = statusTag(row);
  const run = (action: () => Promise<void>) => guard(action);
  const buttons = h('div', { class: 'row-buttons' },
    h('button', { class: 'small', click: run(async () => { await send(row.frameId, { type: 'show', runId, fieldId: row.fieldId }); }) }, 'Show'));

  if (aiOn && canDraft(row, fieldFor(row))) {
    buttons.prepend(h('button', { class: 'small primary', disabled: Boolean(drafting) || busy > 0, click: run(() => draft(row)) }, row === drafting ? 'Drafting...' : `Draft reply with ${ai}`));
  }
  if (row.status === 'existing' && row.value && row.key && !row.result && row.kind !== 'file') {
    buttons.append(h('button', { class: 'small', click: run(() => fillSingle(row, 'low')) }, 'Replace with mine'));
  }
  // A saved answer that fills on its own can still be applied by itself, over what the page holds.
  if ((row.status === 'suggested' || (row.fromBank && row.status !== 'existing')) && !row.result) {
    buttons.append(h('button', { class: 'small', click: run(() => fillSingle(row, 'low')) }, 'Use saved answer'));
  }
  if ((row.status === 'unmatched' || row.status === 'suggested' || (row.fromBank && !row.key)) && row.kind !== 'file') {
    buttons.append(h('button', { class: 'small', click: run(() => saveAnswer(row)) }, 'Save my answer'));
  }
  if (row.status === 'confirm' && row.result?.ok) {
    buttons.append(h('label', { class: 'confirm-line' },
      h('input', { type: 'checkbox', checked: row.confirmed, change: (event: Event) => { row.confirmed = (event.target as HTMLInputElement).checked; rerender(); } }),
      'Correct for this application'));
  }

  const entry = row.key ? CATALOG_BY_KEY.get(row.key) : undefined;
  const shownValue = row.result?.chosen ?? row.value;
  const detail = row.result && !row.result.ok ? `Could not fill: ${row.result.detail}` : row.result?.detail.includes('check') ? row.result.detail : row.reason;
  return h('div', { class: 'row' },
    h('div', { class: 'row-head' },
      h('span', { class: 'row-label' }, row.required ? `${row.label} (required)` : row.label),
      h('span', { class: `tag ${tag.tone}` }, tag.text)),
    entry && entry.label !== row.label ? h('div', { class: 'muted' }, `Treated as ${entry.label}${row.index ? ` #${row.index + 1}` : ''}, score ${row.score.toFixed(2)}`) : null,
    shownValue && row.status !== 'blocked' ? h('div', { class: 'row-value' }, shownValue) : null,
    detail ? h('div', { class: 'row-reason' }, detail) : null,
    buttons);
}

function render(): void {
  const report = byId('report');
  report.replaceChildren();
  if (!rows.length) return;

  const asking = (row: PlanRow) => row.claude?.state === 'asking';
  const needsYou = (row: PlanRow) => !asking(row) && ((row.result && !row.result.ok) || ['missing', 'no-option', 'blocked', 'unmatched', 'suggested'].includes(row.status));
  const pending = rows.filter(asking);
  const groups: [string, PlanRow[]][] = [
    ['Needs you', rows.filter(needsYou).sort((a, b) => Number(b.required) - Number(a.required))],
    ['Confirm these answers', rows.filter((row) => !needsYou(row) && !asking(row) && row.status === 'confirm')],
    ['Check these matches', rows.filter((row) => !needsYou(row) && row.status === 'low')],
    [rows.some((row) => row.result) ? 'Filled' : 'Ready to fill', rows.filter((row) => !needsYou(row) && row.status === 'ready')],
    ['Left alone', rows.filter((row) => !needsYou(row) && row.status === 'existing')],
  ];

  const filled = rows.filter((row) => row.result?.ok).length;
  const unconfirmed = rows.filter((row) => row.status === 'confirm' && !asking(row) && row.result?.ok && !row.confirmed).length;
  const required = rows.filter((row) => row.required && needsYou(row)).length;
  report.append(h('p', { class: 'summary' },
    `${rows.length} fields found${filled ? `, ${filled} filled` : ''}. ${required} required field(s) need you.${unconfirmed ? ` ${unconfirmed} answer(s) still need confirming.` : ''}${pending.length ? ` ${pending.length} ${ai} answer(s) to check.` : ''}`));

  if (edits.length) {
    report.append(h('section', { class: 'card', 'data-group': 'Your edits' },
      h('div', { class: 'actions spread' },
        h('h2', {}, `Your edits (${edits.length})`),
        h('button', { class: 'small', click: guard(async () => { for (const edit of [...edits]) await keepEdit(edit); }) }, 'Save all')),
      ...edits.map(renderEdit)));
  }

  if (pending.length) {
    report.append(h('section', { class: 'card', 'data-group': 'Claude' },
      h('h2', {}, `${ai}'s answers, check these (${pending.length})`),
      ...pending.map(renderReviewRow)));
  }

  for (const [title, members] of groups) {
    if (!members.length) continue;
    report.append(h('section', { class: 'card', 'data-group': title },
      h('h2', {}, `${title} (${members.length})`),
      ...members.map((row) => renderRow(row, render))));
  }
}

// Resumes can be added on the options page while this panel stays open.
async function loadResumes(prefer?: string): Promise<void> {
  const select = byId<HTMLSelectElement>('resume');
  resumes = await listResumes();
  // Read after the wait, or a resume picked during it gets switched back.
  const current = prefer ?? select.value;
  select.replaceChildren(...resumes.map((resume) => h('option', { value: resume.id }, resume.name)));
  const preferred = resumes.find((resume) => resume.id === current) ?? resumes.find((resume) => resume.id === profileInfo?.resumeId) ?? resumes.find((resume) => resume.isDefault);
  if (preferred) select.value = preferred.id;
  if (!resumes.length) select.append(h('option', { value: '' }, 'No resume added yet'));
}

// The picker shows only once there is a second profile. The choice is shared with the options page.
async function loadProfiles(): Promise<boolean> {
  const before = profileInfo?.id;
  [profiles, profileInfo] = await Promise.all([listProfiles(), activeProfileInfo()]);
  const select = byId<HTMLSelectElement>('profile');
  select.replaceChildren(...profiles.map((info) => h('option', { value: info.id }, info.name)));
  select.value = profileInfo.id;
  byId('profile-row').hidden = profiles.length < 2;
  return before !== undefined && before !== profileInfo.id;
}

// The scanned values came from the old profile, so the report is cleared until the next scan.
async function switchProfile(): Promise<void> {
  if (busy) return;
  watchToken++;
  rows = [];
  edits = [];
  // An empty choice falls through to the default resume when this profile names none.
  await loadResumes(profileInfo?.resumeId ?? '');
  const profile = await getProfile();
  setNotice(profile.updatedAt ? `Using ${profileInfo!.name}. Scan the page to fill with it.` : `${profileInfo!.name} has no saved details yet. Open Profile and logs to add them.`);
  render();
  updateButtons();
}

async function showVersion(): Promise<void> {
  const current = chrome.runtime.getManifest().version;
  byId('version').textContent = `v${current}`;
  const latest = await latestVersion();
  const outdated = latest !== undefined && isNewer(latest, current);
  byId('outdated').hidden = !outdated;
  byId('version').title = outdated ? `Version ${latest} is out. Click for how to update.` : 'How to update Rote';
}

async function init(): Promise<void> {
  void showVersion().catch((error) => log.error('version.check', errorData(error)));
  await loadProfiles();
  await loadResumes();

  const profile = await getProfile();
  if (!profile.updatedAt) setNotice('No profile yet. Open Profile and logs to add your resume.');
  else log.debug('profile.gaps', { gaps: profileGaps(profile).map((gap) => gap.key) });

  byId('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  // Reuses an open Applications tab, the way Chrome reuses the options page.
  byId('applications').addEventListener('click', async () => {
    const url = chrome.runtime.getURL('applications.html');
    const [open] = await chrome.tabs.query({ url });
    if (open?.id === undefined) await chrome.tabs.create({ url });
    else {
      await chrome.tabs.update(open.id, { active: true });
      await chrome.windows.update(open.windowId, { focused: true });
    }
  });
  byId('bug').addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('options.html#bug') }));
  byId('ai-setup-link').addEventListener('click', (event) => {
    event.preventDefault();
    void chrome.tabs.create({ url: chrome.runtime.getURL('options.html#ai') });
  });
  byId('scan').addEventListener('click', guard(scan));
  byId('fill').addEventListener('click', guard(fill));
  byId('undo').addEventListener('click', guard(undo));
  byId('review').addEventListener('click', guard(review));
  byId('learn').addEventListener('click', guard(findEdits));
  byId('profile').addEventListener('change', async () => {
    await setActiveProfile(byId<HTMLSelectElement>('profile').value);
    await loadProfiles();
    log.info('profile.switched', { profiles: profiles.length });
    await switchProfile();
  });
  // The provider and the profile can change on the options page while the panel stays open.
  const showProvider = () => refreshProvider()
    .then(async () => { if (await loadProfiles()) await switchProfile(); })
    .then(render)
    .catch((error) => log.error('provider.refresh', errorData(error)));
  window.addEventListener('focus', showProvider);
  document.addEventListener('visibilitychange', showProvider);
  await refreshProvider();
  chrome.tabs.onActivated.addListener(() => {
    if (new URLSearchParams(location.search).has('tabId')) return;
    rows = [];
    edits = [];
    render();
    byId<HTMLButtonElement>('learn').disabled = true;
    byId<HTMLButtonElement>('review').disabled = true;
    byId<HTMLButtonElement>('fill').disabled = true;
    byId<HTMLButtonElement>('undo').disabled = true;
  });
}

void init();
