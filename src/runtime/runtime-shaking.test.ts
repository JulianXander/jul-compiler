import { expect } from 'chai';
import { removeModuleSyntax, shakeRuntime } from './runtime-shaking.js';
import { reportAtCaller } from '../test-util.js';

/**
 * Vergleicht zeilenweise ohne Leerzeilen am Rand. Dass die Zeilennummern gleich bleiben, prüft ein
 * eigener Fall.
 */
const expectShake = reportAtCaller((runtimeJs: string, usedNames: string[], expected: string) => {
	const shaken = shakeRuntime(runtimeJs, usedNames);
	const nonEmptyLines = shaken.split('\n').filter(line => line.trim());
	expect(nonEmptyLines).to.deep.equal(expected.split('\n').filter(line => line.trim()));
});

describe('shakeRuntime', () => {
	it('entfernt eine unbenutzte Definition', () => {
		expectShake('export const a = 1;\nexport const b = 2;', ['a'], 'export const a = 1;');
	});
	it('behält, was eine benutzte Definition referenziert', () => {
		expectShake(
			'const helper = 1;\nexport const a = () => helper;\nexport const b = 2;',
			['a'],
			'const helper = 1;\nexport const a = () => helper;');
	});
	it('folgt Referenzen transitiv', () => {
		expectShake(
			'const c = 1;\nconst b = () => c;\nexport const a = () => b();\nconst d = 4;',
			['a'],
			'const c = 1;\nconst b = () => c;\nexport const a = () => b();');
	});
	it('function-Deklaration, die vor ihrer Definition referenziert wird', () => {
		expectShake(
			'export const a = () => helper();\nfunction helper() { return 1; }\nfunction unused() {}',
			['a'],
			'export const a = () => helper();\nfunction helper() { return 1; }');
	});
	it('Klasse', () => {
		expectShake(
			'class Stream {}\nexport const a = () => new Stream();\nclass Unused {}',
			['a'],
			'class Stream {}\nexport const a = () => new Stream();');
	});
	it('Feldzugriff hält die gleichnamige Definition nicht', () => {
		expectShake(
			'export const map = 1;\nexport const a = (values) => values.map(x => x);',
			['a'],
			'export const a = (values) => values.map(x => x);');
	});
	it('Schlüssel im Objektliteral hält die gleichnamige Definition nicht', () => {
		expectShake(
			'const type = 1;\nexport const a = { type: 2 };',
			['a'],
			'export const a = { type: 2 };');
	});
	it('Kurzschreibweise im Objektliteral ist eine Referenz', () => {
		expectShake(
			'const type = 1;\nexport const a = { type };',
			['a'],
			'const type = 1;\nexport const a = { type };');
	});
	it('berechneter Schlüssel ist eine Referenz', () => {
		expectShake(
			'const symbol = Symbol.for("x");\nexport const a = { [symbol]: 1 };',
			['a'],
			'const symbol = Symbol.for("x");\nexport const a = { [symbol]: 1 };');
	});
	it('umbenannter Export hält die ursprüngliche Definition', () => {
		expectShake(
			'function typeToString() {}\nexport { typeToString as _typeToString };',
			['_typeToString'],
			'function typeToString() {}\nexport { typeToString as _typeToString };');
	});
	it('unbenutzter umbenannter Export entfällt samt Definition', () => {
		expectShake(
			'function typeToString() {}\nexport { typeToString as _typeToString };\nexport const a = 1;',
			['a'],
			'export const a = 1;');
	});
	it('ohne benutzte Namen bleibt nichts', () => {
		expectShake('export const a = 1;\nfunction b() {}', [], '');
	});
	it('Zeilennummern bleiben gleich', () => {
		const runtimeJs = 'export const a = {\n\tb: 1,\n};\nexport const c = 2;';
		const shaken = shakeRuntime(runtimeJs, ['c']);
		expect(shaken.split('\n')).to.have.length(runtimeJs.split('\n').length);
		expect(shaken.split('\n')[3]).to.equal('export const c = 2;');
	});
	it('Kommentare zwischen den Definitionen bleiben stehen', () => {
		expectShake('// Kommentar\nexport const a = 1;', [], '// Kommentar');
	});
});

const expectWithoutExports = reportAtCaller((runtimeJs: string, expected: string) => {
	expect(removeModuleSyntax(runtimeJs)).to.equal(expected);
});

// Im Bundle steht die Runtime auf oberster Ebene eines Skripts oder vor den Modulen.
describe('removeModuleSyntax', () => {
	it('export vor einer Deklaration wird zu Leerzeichen', () => {
		expectWithoutExports('export const a = 1;\nexport function b() {}', '       const a = 1;\n       function b() {}');
	});
	it('Klasse', () => {
		expectWithoutExports('export class A {}', '       class A {}');
	});
	it('umbenannter Export wird zur Bindung', () => {
		expectWithoutExports('class Stream {}\nexport { Stream as _Stream };', 'class Stream {}\nconst _Stream = Stream;');
	});
	it('Export ohne Umbenennung entfällt', () => {
		expectWithoutExports('const a = 1;\nexport { a };', 'const a = 1;\n');
	});
	it('mehrzeilige Exportliste behält ihre Zeilen', () => {
		expectWithoutExports('const a = 1;\nexport {\n\ta as _a,\n};\nconst b = 2;', 'const a = 1;\nconst _a = a;\n\n\nconst b = 2;');
	});
	it('Deklarationen ohne export bleiben', () => {
		expectWithoutExports('const a = 1;', 'const a = 1;');
	});
	// Die Test-Runtime steht im Bundle hinter der Runtime und sieht deren Namen direkt.
	it('Import der Runtime entfällt', () => {
		expectWithoutExports('import { a, b } from \'./runtime.js\';\nconst c = a;', '\nconst c = a;');
	});
	it('mehrzeiliger Import behält seine Zeilen', () => {
		expectWithoutExports('import {\n\ta,\n} from \'./runtime.js\';\nconst c = a;', '\n\n\nconst c = a;');
	});
	it('anderer Import ist ein Fehler', () => {
		expect(() => removeModuleSyntax('import { a } from \'./other.js\';')).to.throw('Unexpected import');
	});
});
