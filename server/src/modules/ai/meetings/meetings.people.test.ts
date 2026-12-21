import { cleanNotes } from './meetings.extract';
import { matchPerson } from './meetings.people';

const people = [
  { id: 'dk', name: 'Dev Kumar' },
  { id: 'ds', name: 'Dev Shah' },
  { id: 'devi', name: 'Devika Nair' },
  { id: 'pr', name: 'Priya Menon' },
  { id: 'jo', name: 'José Díaz' },
];

describe('matching names in notes to people (AUT-108)', () => {
  it('finds one person by full name, first name, surname or the start of a name', () => {
    expect(matchPerson('Priya', people)).toMatchObject({ person: { id: 'pr' }, sure: true });
    expect(matchPerson('Dev S', people).person?.id).toBe('ds');
    expect(matchPerson('Jose Diaz', people).person?.id).toBe('jo');
    expect(matchPerson('Devi', people)).toMatchObject({ person: { id: 'devi' }, sure: false });
  });
  it('does not guess between two people, but uses who is on the project or was in the meeting', () => {
    expect(matchPerson('Dev', people)).toMatchObject({ person: null, choices: [{ id: 'dk' }, { id: 'ds' }] });
    expect(matchPerson('Dev', people, [new Set(['ds'])])).toMatchObject({ person: { id: 'ds' }, sure: false });
    expect(matchPerson('Sam', people)).toEqual({ person: null, sure: false, choices: [] });
    expect(matchPerson('', people).person).toBeNull();
  });
  it('reads transcript files', () => {
    expect(cleanNotes('WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<v Priya>Dev will check the API</v>\n')).toBe('Priya: Dev will check the API');
    expect(cleanNotes('Agenda\n2026\nA & B')).toBe('Agenda\n2026\nA & B');
  });
});
