import { expect } from 'chai';
import { analyzeRegex, type RegexGroup, type RegexPart } from './regex-analysis.js';
import { reportAtCaller } from '../test-util.js';

const expectGroups = reportAtCaller((parts: string | readonly RegexPart[], expected: readonly RegexGroup[]) => {
	const analysis = analyzeRegex(typeof parts === 'string' ? [parts] : parts);
	expect(analysis.syntaxError).to.equal(undefined);
	expect(analysis.groups).to.deep.equal(expected);
});

const required = (name?: string): RegexGroup => ({ name: name, optional: false });
const optional = (name?: string): RegexGroup => ({ name: name, optional: true });

describe('analyzeRegex', () => {
	//#region Gruppen zählen
	it('ohne Gruppen', () => {
		expectGroups('^abc$', []);
	});
	it('unbenannte und benannte Gruppen in der Reihenfolge der öffnenden Klammer', () => {
		expectGroups('(a(?<inner>b))(c)', [required(), required('inner'), required()]);
	});
	it('nicht erfassende Gruppe zählt nicht', () => {
		expectGroups('(?:a)(b)', [required()]);
	});
	it('Klammer in einer Zeichenklasse zählt nicht', () => {
		expectGroups('[(](a)[)]', [required()]);
	});
	it('escapte Klammer zählt nicht', () => {
		expectGroups('\\((a)\\)', [required()]);
	});
	it('escapte schließende Klammer in einer Zeichenklasse', () => {
		expectGroups('[\\]()](a)', [required()]);
	});
	it('leere Zeichenklasse endet am ersten ]', () => {
		expectGroups('[](a)', [required()]);
	});
	it('positiver Lookahead zählt nicht, seine Gruppen sind Pflicht', () => {
		expectGroups('(?=(a))a', [required()]);
	});
	it('Lookbehind zählt nicht', () => {
		expectGroups('(?<=a)(b)(?<!c)', [required()]);
	});
	it('Rückverweis auf einen Namen öffnet keine Gruppe', () => {
		expectGroups('(?<word>a)\\k<word>', [required('word')]);
	});
	//#endregion Gruppen zählen

	//#region optional
	it('Gruppe mit ? ist optional', () => {
		expectGroups('(a)?', [optional()]);
	});
	it('Gruppe mit * ist optional', () => {
		expectGroups('(a)*', [optional()]);
	});
	it('Gruppe mit + ist Pflicht', () => {
		expectGroups('(a)+', [required()]);
	});
	it('Gruppe mit {0,2} ist optional', () => {
		expectGroups('(a){0,2}', [optional()]);
	});
	it('Gruppe mit {1,2} ist Pflicht', () => {
		expectGroups('(a){1,2}', [required()]);
	});
	it('Gruppe in einem Zweig von | ist optional', () => {
		expectGroups('(a)|(b)', [optional(), optional()]);
	});
	it('| in einer Gruppe macht nur deren Inhalt optional', () => {
		expectGroups('(x)(?:(a)|b)', [required(), optional()]);
	});
	it('Gruppe in einer optionalen Gruppe ist optional', () => {
		expectGroups('(?:(a)(b))?', [optional(), optional()]);
	});
	it('Gruppe in einem negativen Lookahead ist optional', () => {
		expectGroups('(?!(a))b', [optional()]);
	});
	it('optionale Gruppe aus der Ausgangslage', () => {
		expectGroups('^(?<year>[0-9]{4})-(?<month>[0-9]{2})(?:-(?<day>[0-9]{2}))?$', [
			required('year'),
			required('month'),
			optional('day'),
		]);
	});
	//#endregion optional

	//#region Interpolation
	it('Gruppen eines interpolierten Patterns an seiner Stelle', () => {
		expectGroups(['(a)', { groups: [required('inner')] }, '(b)'], [
			required(),
			required('inner'),
			required(),
		]);
	});
	it('interpoliertes Pattern mit ? macht seine Gruppen optional', () => {
		expectGroups(['a', { groups: [required('inner')] }, '?'], [optional('inner')]);
	});
	it('interpoliertes Pattern in optionaler Gruppe', () => {
		expectGroups(['(?:a|', { groups: [required('inner')] }, ')'], [optional('inner')]);
	});
	it('optionale Gruppe eines interpolierten Patterns bleibt optional', () => {
		expectGroups(['', { groups: [optional('inner')] }, ''], [optional('inner')]);
	});
	it('ohne bekannte Gruppen ist das Pattern dynamisch', () => {
		expect(analyzeRegex(['a', {}, 'b']).isDynamic).to.equal(true);
	});
	it('mit bekannten Gruppen ist das Pattern nicht dynamisch', () => {
		expect(analyzeRegex(['a', { groups: [] }, 'b']).isDynamic).to.equal(false);
	});
	it('Interpolation in einer Zeichenklasse', () => {
		expect(analyzeRegex(['[a', { groups: [] }, ']']).invalidInterpolations)
			.to.deep.equal([{ index: 0, reason: 'characterClass' }]);
	});
	it('Interpolation in einem Quantor', () => {
		expect(analyzeRegex(['a{', { groups: [] }, '}']).invalidInterpolations)
			.to.deep.equal([{ index: 0, reason: 'quantifier' }]);
	});
	it('Interpolation nach dem Komma eines Quantors', () => {
		expect(analyzeRegex(['a{2,', { groups: [] }, '}']).invalidInterpolations)
			.to.deep.equal([{ index: 0, reason: 'quantifier' }]);
	});
	it('Interpolation nach escapter geschweifter Klammer ist erlaubt', () => {
		expect(analyzeRegex(['\\{', { groups: [] }]).invalidInterpolations).to.deep.equal([]);
	});
	it('Interpolation nach \\', () => {
		expect(analyzeRegex(['a\\', { groups: [] }]).invalidInterpolations)
			.to.deep.equal([{ index: 0, reason: 'escape' }]);
	});
	it('Interpolation in einem Gruppennamen', () => {
		expect(analyzeRegex(['(?<', { groups: [] }, '>a)']).invalidInterpolations)
			.to.deep.equal([{ index: 0, reason: 'groupHead' }]);
	});
	it('Index zählt nur die Interpolationen', () => {
		expect(analyzeRegex(['a', { groups: [] }, '[', { groups: [] }, ']']).invalidInterpolations)
			.to.deep.equal([{ index: 1, reason: 'characterClass' }]);
	});
	it('Interpolation an einer Atomstelle ist erlaubt', () => {
		expect(analyzeRegex(['^(', { groups: [] }, ')+', { groups: [] }, '$']).invalidInterpolations)
			.to.deep.equal([]);
	});
	//#endregion Interpolation

	//#region Fehler
	it('doppelter Gruppenname', () => {
		expect(analyzeRegex(['(?<a>x)', { groups: [required('a')] }]).duplicateNames).to.deep.equal(['a']);
	});
	it('ungültiges Pattern meldet die Meldung von JS', () => {
		expect(analyzeRegex(['(a']).syntaxError).to.be.a('string');
	});
	it('Interpolation wird zur Prüfung als leere Gruppe eingesetzt', () => {
		expect(analyzeRegex(['a', {}, '+']).syntaxError).to.equal(undefined);
	});
	//#endregion Fehler
});
