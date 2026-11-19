// Parsing rules for the Spy Hill sheet, on made-up cells (the real workbooks
// hold personal data and never enter the repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTimes, parseInstructors, parseTechs, parseSpaces, parseResources, splitCoursePrefix,
  renderInstructors, renderTechs, groupStations, assignStations, findKnownNames, squash,
} from '../scripts/lab-import-lib.mjs';

const cell = (text, runs) => ({ text, runs: runs || null, color: null });

test('times: several blocks, afternoon implied the way the sheet writes it', () => {
  assert.deepEqual(parseTimes('8:30-9:15 / 9:45-10:30\n11:00-1:00').times,
    [{ start: '08:30', end: '09:15' }, { start: '09:45', end: '10:30' }, { start: '11:00', end: '13:00' }]);
  assert.deepEqual(parseTimes('1:30-4:30').times, [{ start: '13:30', end: '16:30' }]);
  assert.deepEqual(parseTimes('830-900').times, [{ start: '08:30', end: '09:00' }]);
  assert.deepEqual(parseTimes('Self Directed').unparsed, ['Self Directed']);
});

test('instructors: primary (secondary, …) and line-separated lists', () => {
  const a = parseInstructors(cell('Olchowy (Stover, Dias, Camargo)'));
  assert.equal(a.format, 'paren');
  assert.deepEqual(a.people.map(p => `${p.role}:${p.name}`), ['primary:Olchowy', 'secondary:Stover', 'secondary:Dias', 'secondary:Camargo']);
  const b = parseInstructors(cell('McCorkell\nRicard\nBrazeau'));
  assert.equal(b.format, 'lines');
  assert.equal(renderInstructors(b.people.map(p => ({ ...p, short: p.name })), b.format), 'McCorkell\nRicard\nBrazeau');
  assert.equal(parseInstructors(cell('--')).placeholder, '--');
});

test('tech cell: first technician leads; a green bracketed name is an intern', () => {
  const t = parseTechs(cell('Kate/Jolinda (Alex Rivera)', [
    { text: 'Kate/Jolinda', color: null }, { text: ' (Alex Rivera)', color: '00B050' }]));
  assert.deepEqual(t.people.map(p => `${p.role}:${p.name}`), ['lead_tech:Kate', 'tech:Jolinda', 'intern:Alex Rivera']);
  assert.equal(t.people[2].color, '00B050', 'the intern keeps its green');
  assert.equal(renderTechs(t.people.map(p => ({ ...p, short: p.name })), t.format), 'Kate/Jolinda (Alex Rivera)');
  const s = parseTechs(cell('Jess/Susan assist'));
  assert.equal(s.suffix, 'assist');
  assert.deepEqual(s.people.map(p => p.name), ['Jess', 'Susan']);
});

test('spaces and resources: quantities, categories and notes', () => {
  const sp = parseSpaces(cell('Anatomy Lab\n134 Wet Lab\nOpen 9-2:30'));
  assert.deepEqual(sp.items.map(i => i.name), ['Anatomy Lab', '134 Wet Lab']);
  assert.deepEqual(sp.notes, ['Open 9-2:30']);
  const r = parseResources(cell('15 Horses\nSim / Cadaver'));
  assert.deepEqual(r.items.map(i => [i.name, i.quantity, i.category]),
    [['Horses', 15, 'animal'], ['Simulators', null, 'simulator'], ['Cadaver', null, 'cadaver']]);
  assert.deepEqual(splitCoursePrefix('304 Lab - Asepsis and Suture Patterns'), { course: '304', topic: 'Asepsis and Suture Patterns' });
});

test('matching: best pair first, so Bovine gets the Bovine station, not Equine', () => {
  const row = (topic, instr) => ({ date: '2026-08-28', course: '200', type: 'LAB', topic, primary_instructor: instr, secondary_instructor: '' });
  const stations = groupStations([row('Equine Handling/ Restraint Basics', 'Alyssa Butters'), row('Bovine Handling/ Restraint Basics', 'Timothy Olchowy')]);
  const bov = { course: '200', topic: 'Bovine Hndlg/Rstrnt Basics', instructorNames: ['Olchowy'] };
  const eq = { course: '200', topic: 'Equine Hndlg/Rstrnt Basics', instructorNames: ['Butters'] };
  const m = assignStations([bov, eq], stations);
  assert.equal(m.get(bov).station.topic, 'Bovine Handling/ Restraint Basics');
  assert.equal(m.get(eq).station.topic, 'Equine Handling/ Restraint Basics');
});

test('cells kept as written still link the people they name', () => {
  const known = new Map([['toth', { name: 'Kasara Toth' }], ['olchowy', { name: 'Timothy Olchowy' }]]);
  const hits = findKnownNames('Equine: Toth, Smith / Bovine: Olchowy', known);
  assert.deepEqual(hits.map(h => h.person.name), ['Kasara Toth', 'Timothy Olchowy']);
  assert.equal(squash('Olchowy (Stover,Dias)'), squash('Olchowy (Stover, Dias)'));
});
