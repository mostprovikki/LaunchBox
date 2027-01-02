// Notes about heavy work, left by an agent (claude-scheduler-a4v.5.2): the real tools and the real
// API. `ps` and herdr are made up: an agent in a tab "Film" with ffmpeg below it, one in "Spare".
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentWorld } from './mcp-world.js';

const TREE = { 100: [1, '-zsh'], 110: [100, 'claude'], 130: [110, 'ffmpeg'], 200: [1, '-zsh'], 210: [200, 'agy'], 300: [1, '-zsh'] };
const PANES = { w1: { shell: 100, label: 'Film', agent: 'claude' }, w2: { shell: 200, label: 'Spare', agent: 'antigravity' } };
const world = async (t) => {
  const w = await agentWorld(t, { tree: TREE, panes: PANES });
  await w.pass(); await w.pass({ 130: 40 }); // ffmpeg: 4 of 10 cores
  return w;
};
const noteOf = (w, name) => w.mac.snapshot().sessions.find((s) => s.name === name).note;

test('mac_note leaves the note on the caller\'s session', async (t) => {
  const w = await world(t);
  const { text, refused } = await w.use(110, 'mac_note', { what: 'cut the film', minutes: 30 });
  assert.equal(refused, false, text);
  assert.match(text, /^Noted for "Film" until \d\d:\d\d: cut the film\. Call mac_note_done when it ends\.$/);
  assert.equal(noteOf(w, 'Film').text, 'cut the film');
  assert.equal(Date.parse(noteOf(w, 'Film').until), w.at + 30 * 60_000);
  assert.equal(noteOf(w, 'Spare'), null);
});

test('mac_note_done takes away the note of the caller, and of nobody else', async (t) => {
  const w = await world(t);
  await w.use(110, 'mac_note', { what: 'cut the film', minutes: 30 });
  assert.equal((await w.use(210, 'mac_note_done')).text, '"Spare" had no note.');
  assert.equal(noteOf(w, 'Film').text, 'cut the film');
  assert.equal((await w.use(110, 'mac_note_done')).text, 'The note of "Film" is gone.');
  assert.equal(noteOf(w, 'Film'), null);
});

test('mac_note refuses what LaunchBox refuses, in its words', async (t) => {
  const w = await world(t);
  assert.match((await w.use(110, 'mac_note', { what: ' ', minutes: 5 })).text, /text must say what the work is/);
  assert.match((await w.use(110, 'mac_note', { what: 'x'.repeat(121), minutes: 5 })).text, /120 characters or less/);
  assert.match((await w.use(110, 'mac_note', { what: 'x', minutes: 241 })).text, /from 1 to 240/);
  assert.match((await w.use(300, 'mac_note', { what: 'x', minutes: 5 })).text, /does not run inside a session/);
  assert.equal(noteOf(w, 'Film'), null);
});

test('mac_status says if the Mac is busy, who uses it, and why', async (t) => {
  const w = await world(t);
  assert.match((await w.use(210, 'mac_status')).text, /^The Mac is calm: 40% of its CPU is in use\.\n 40%  Film \(mostly ffmpeg\)$/);
  await w.use(110, 'mac_note', { what: 'cut the film', minutes: 30 });
  for (let i = 0; i < 7; i++) await w.pass({ 130: 90 });
  assert.match((await w.use(210, 'mac_status')).text, /^The Mac is BUSY: 90% of its CPU is in use\.\n 90%  Film \(mostly ffmpeg\): "cut the film" until \d\d:\d\d$/);
  await w.use(110, 'mac_note_done');
  assert.match((await w.use(210, 'mac_status')).text, / 90%  Film \(mostly ffmpeg\): heavy, and it left no note$/);
});

test('before the first numbers mac_status says to come back', async (t) => {
  const w = await agentWorld(t, { tree: TREE, panes: PANES });
  assert.match((await w.use(210, 'mac_status')).text, /just started to measure/);
});
