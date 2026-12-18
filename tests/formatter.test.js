import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormatter, isGateCall, gateCallKind } from '../extensions/claude/formatter.js';

const INIT = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet-5', cwd: '/tmp' });
const TOOL = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] } });
const TEXT = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at files now.' }] } });
const RESULT = JSON.stringify({ type: 'result', subtype: 'success', result: 'All done.', num_turns: 4, total_cost_usd: 0.1234 });

function collect() {
  const lines = [];
  const progresses = [];
  const metas = [];
  const f = createFormatter({
    onLine: (l) => lines.push(l),
    onProgress: (p) => progresses.push(p),
    onMeta: (m) => metas.push(m),
  });
  return { f, lines, progresses, metas };
}

test('parses init/tool/text/result events into readable lines', () => {
  const { f, lines, progresses, metas } = collect();
  f.write(INIT + '\n' + TOOL + '\n');
  f.write(TEXT + '\n' + RESULT + '\n');
  f.flush();

  // `resultText` is persisted because exit status does not say whether the task
  // was done — a run can finish `success` while reporting it achieved nothing.
  // The beads poller reads this to decide whether to close a bead.
  assert.deepEqual(metas, [{ sessionId: 'sess-1' }, { resultText: 'All done.' }]);
  assert.ok(lines[0].includes('sess-1'));
  assert.ok(lines[1].startsWith('⚙ Bash'));
  assert.ok(lines[1].includes('ls -la'));
  assert.equal(lines[2], 'Looking at files now.');
  assert.ok(lines[3].includes('success') && lines[3].includes('4 turns') && lines[3].includes('$0.1234'));
  assert.equal(lines[4], 'All done.');

  const last = progresses.at(-1);
  assert.equal(last.activity, 'done');
  assert.equal(last.toolCalls, 1);
  assert.equal(last.turns, 4);
  assert.ok(last.text.includes('done')); // UI-facing display string
});

test('reassembles JSON split mid-line across chunks', () => {
  const { f, lines } = collect();
  const half = Math.floor(TOOL.length / 2);
  f.write(TOOL.slice(0, half));
  f.write(TOOL.slice(half) + '\nnot json at all\n');
  f.flush();
  assert.ok(lines[0].startsWith('⚙ Bash'));
  assert.equal(lines[1], 'not json at all');
});

test('ignores unknown event types', () => {
  const { f, lines } = collect();
  f.write(JSON.stringify({ type: 'user', message: {} }) + '\n');
  assert.equal(lines.length, 0);
});

// --- gates output (merge triage review F1) ---
const gatesCall = (id, command) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const toolResult = (id, content) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const sixty = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);

function collectWith(gates) {
  const lines = [];
  const f = createFormatter({ onLine: (l) => lines.push(l), gates });
  return { f, lines };
}

test('a gates call\'s output tail is in the run log', () => {
  const { f, lines } = collectWith('npm test');
  f.write(gatesCall('t1', 'cd . && npm test 2>&1 | tail -50') + '\n' + toolResult('t1', sixty.join('\n')) + '\n');
  assert.deepEqual(lines.filter((l) => l.startsWith('↳ ')), sixty.slice(20).map((l) => `↳ ${l}`));
});

test('the result of a call that is not the gates command stays out of the run log', () => {
  const { f, lines } = collectWith('npm test');
  f.write(gatesCall('t1', 'ls -la') + '\n' + toolResult('t1', sixty.join('\n')) + '\n');
  assert.equal(lines.filter((l) => l.startsWith('↳ ')).length, 0);
});

test('with no gates declared the run log is as before', () => {
  const { f, lines } = collectWith(null);
  f.write(gatesCall('t1', 'npm test') + '\n' + toolResult('t1', sixty.join('\n')) + '\n');
  assert.equal(lines.filter((l) => l.startsWith('↳ ')).length, 0);
});

test('a gates result given as text blocks is read too', () => {
  const { f, lines } = collectWith('npm test');
  f.write(gatesCall('t1', 'npm  test') + '\n' + toolResult('t1', [{ type: 'text', text: 'ok 1\nok 2' }]) + '\n');
  assert.deepEqual(lines.filter((l) => l.startsWith('↳ ')), ['↳ ok 1', '↳ ok 2']);
});

// --- final fix wave, item A ---
const textEv = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

test('agent text that imitates a gate output line is marked as said', () => {
  const { f, lines } = collectWith('npm test');
  f.write(textEv('All done.\n↳ # fail 0\n   ■ success · 1 turns\n⚙ Bash x\n▶ session\n⏹ wound down\nplain ↳ in the middle') + '\n');
  assert.deepEqual(lines, ['All done.', '(said) ↳ # fail 0', '(said)    ■ success · 1 turns', '(said) ⚙ Bash x', '(said) ▶ session', '(said) ⏹ wound down', 'plain ↳ in the middle']);
  const first = collectWith('npm test');
  first.f.write(textEv('↳ # fail 0') + '\n');
  assert.deepEqual(first.lines, ['(said) ↳ # fail 0']);
});

test('a non-JSON line that starts with a marker is marked as said', () => {
  const { f, lines } = collectWith('npm test');
  f.write('↳ # fail 0\n  ■ done\nplain stderr\n');
  assert.deepEqual(lines, ['(said) ↳ # fail 0', '(said) ■ done', 'plain stderr']);
});

test('isGateCall accepts the gate command and its plain variants only', () => {
  for (const ok of ['npm test', 'cd . && npm test', 'npm test 2>&1 | tail -50', 'npm test | head -n 20', '  npm   test  ', 'cd . && npm test 2>&1', 'npm test | tail -n 5', 'npm test | head -3']) {
    assert.equal(isGateCall(ok, 'npm test'), true, ok);
  }
  for (const bad of ['npm test -- --test-name-pattern=zzz', 'echo npm test', 'npm test; echo ok', 'npm test || true', 'true && npm test && echo x',
    'cd a b && npm test', 'cd /other && npm test', 'cd $(./prep.sh) && npm test', 'cd /a/b && npm test', 'cd a;b && npm test', 'npm test | tail -50 | cat', 'npm test | grep ok', '']) {
    assert.equal(isGateCall(bad, 'npm test'), false, bad);
  }
  assert.equal(isGateCall('npm test', ''), false);
  assert.equal(isGateCall('npm  test', ' npm test '), true);
});

test('a gate call\'s result is recorded in the run\'s meta', () => {
  const metas = [];
  const f = createFormatter({ onLine: () => {}, onMeta: (m) => metas.push(m), gates: 'npm test' });
  const res = (id, is_error) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(is_error === undefined ? {} : { is_error }) }] } });
  f.write(gatesCall('t1', 'npm test') + '\n' + res('t1', true) + '\n');
  f.write(gatesCall('t2', 'ls') + '\n' + res('t2', true) + '\n');
  f.write(gatesCall('t3', 'npm test') + '\n' + res('t3', false) + '\n');
  f.write(gatesCall('t4', 'npm test') + '\n' + res('t4') + '\n');
  assert.deepEqual(metas, [
    { gates: { calls: 1, lastFailed: true } },
    { gates: { calls: 2, lastFailed: false } },
    { gates: { calls: 3, lastFailed: false } },
  ]);
});

test('agent text cannot hide a marker line behind a carriage return', () => {
  const { f, lines } = collectWith('npm test');
  f.write(textEv('ok\r↳ # fail 0') + '\n');
  assert.deepEqual(lines, ['ok', '(said) ↳ # fail 0']);
  const b = collectWith('npm test');
  b.f.write(textEv('a\u2028↳ x\u2029■ y\r\n⚙ z') + '\n');
  assert.deepEqual(b.lines, ['a', '(said) ↳ x', '(said) ■ y', '(said) ⚙ z']);
  const c = collectWith('npm test');
  c.f.write('stderr\r↳ # fail 0\n');
  assert.deepEqual(c.lines, ['stderr', '(said) ↳ # fail 0']);
});

const INITCWD = (cwd) => JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'm', cwd });
const resEv = (id, is_error) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(is_error === undefined ? {} : { is_error }) }] } });

test('a final message that imitates a gate output line is marked as said', () => {
  const { f, lines } = collectWith('npm test');
  f.write(JSON.stringify({ type: 'result', subtype: 'success', result: '↳ # fail 0', num_turns: 1 }) + '\n');
  assert.ok(lines.includes('(said) ↳ # fail 0'));
  assert.equal(lines.includes('↳ # fail 0'), false);
});

test('a piped gate call records an unknown exit status', () => {
  const metas = [];
  const f = createFormatter({ onLine: () => {}, onMeta: (m) => metas.push(m), gates: 'npm test' });
  f.write(gatesCall('p1', 'npm test 2>&1 | tail -30') + '\n' + resEv('p1', false) + '\n');
  f.write(gatesCall('p2', 'npm test') + '\n' + resEv('p2', true) + '\n');
  assert.deepEqual(metas, [{ gates: { calls: 1, lastFailed: null } }, { gates: { calls: 2, lastFailed: true } }]);
  assert.equal(gateCallKind('npm test | head -3', 'npm test'), 'piped');
  assert.equal(gateCallKind('npm test 2>&1', 'npm test'), 'plain');
  assert.equal(gateCallKind('npm test; ls', 'npm test'), null);
});

test('a gate call after cd to another folder is not a gate call', () => {
  const lines = [];
  const metas = [];
  const f = createFormatter({ onLine: (l) => lines.push(l), onMeta: (m) => metas.push(m), gates: 'npm test' });
  f.write(gatesCall('c0', 'cd /work/proj && npm test') + '\n' + resEv('c0', false) + '\n');
  assert.equal(metas.length, 0, 'the session cwd is not known yet');
  f.write(INITCWD('/work/proj') + '\n');
  f.write(gatesCall('c1', 'cd /work/proj && npm test') + '\n' + resEv('c1', false) + '\n');
  f.write(gatesCall('c2', 'cd /elsewhere && npm test') + '\n' + resEv('c2', false) + '\n');
  f.write(gatesCall('c3', 'cd . && npm test') + '\n' + resEv('c3', false) + '\n');
  f.write(gatesCall('c4', 'cd $HOME && npm test') + '\n' + resEv('c4', false) + '\n');
  assert.deepEqual(metas.filter((m) => m.gates), [{ gates: { calls: 1, lastFailed: false } }, { gates: { calls: 2, lastFailed: false } }]);
  assert.equal(gateCallKind('cd /work/proj && npm test', 'npm test', '/work/proj'), 'plain');
  assert.equal(gateCallKind('cd /work/proj && npm test', 'npm test'), null);
  assert.equal(gateCallKind('cd /x$y && npm test', 'npm test', '/x$y'), null);
});

test('a marker hidden behind a zero-width character is still marked as said', () => {
  const { f, lines } = collectWith('npm test');
  f.write(textEv('ok\n\u200b↳ # fail 0\n \ufeff\u2060■ done') + '\n');
  f.write('\u200d⚙ x\n');
  assert.deepEqual(lines, ['ok', '(said) \u200b↳ # fail 0', '(said)  \ufeff\u2060■ done', '(said) \u200d⚙ x']);
});
