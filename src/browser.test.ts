import { expect } from 'chai';
import { compile, CompileOptions } from './browser.js';
import { ErrorCode } from './compiler-errors.js';

/**
 * Runtime und Test-Runtime im Kleinen, wie runtime.bundle.js und test-runtime.bundle.js ohne export.
 */
const options: CompileOptions = { runtime: { js: 'function log(value) { return value; }', filePath: 'runtime.js' } };
const testRuntime = {
	js: 'const test = () => {};\nfunction _runTests() {}\nfunction _catchLoadFailure() {}\nfunction _getLoadFailure() {}\nfunction _takeCoverageCounters() {}',
	filePath: 'test-runtime.js',
};

describe('compile', () => {
	it('liefert JS auch bei einem Typfehler', async () => {
		const output = await compile({ 'main.jul': 'x: Text = 1\nlog(x)' }, options);
		expect(output.errors['main.jul']!.map(error => error.code)).to.deep.equal([ErrorCode.definitionTypeMismatch]);
		expect(output.bundle!.js).to.contain('const x = 1;');
	});
	it('liefert JS auch bei einem Syntaxfehler', async () => {
		const output = await compile({ 'main.jul': 'y = add(1\nlog(2)' }, options);
		expect(output.errors['main.jul']!.map(error => error.code)).to.deep.equal([ErrorCode.closingBracketMissing]);
		expect(output.bundle!.js).to.contain('log(2)');
	});
	// Ohne Zyklen ist die Reihenfolge der Module eindeutig. Ein Zyklus hält den Build deshalb auf,
	// statt JS zu erzeugen, dessen Verhalten offen ist.
	it('liefert kein JS bei einem zyklischen Import', async () => {
		const output = await compile({
			'main.jul': '(a) = import(§./b.jul§)\nc = 1\nd = a',
			'b.jul': '(c) = import(§./main.jul§)\na = c',
		}, options);
		expect(output.errors['main.jul']!.map(error => error.code)).to.deep.equal([ErrorCode.importCycle]);
		expect(output.errors['b.jul']!.map(error => error.code)).to.deep.equal([ErrorCode.importCycle]);
		expect(output.bundle).to.equal(undefined);
	});
	it('Programm: alle Dateien in ihrer Reihenfolge, ohne Testdateien', async () => {
		const output = await compile({
			'b.jul': 'log(§b§)',
			'a.jul': 'log(§a§)',
			'a.test.jul': 'test(§a§ () => [])',
		}, options);
		const js = output.bundle!.js;
		expect(js.indexOf('log(`b`)')).to.be.lessThan(js.indexOf('log(`a`)'));
		expect(js).not.to.contain('test(');
	});
	it('Testlauf: die Testdateien als Einstiege', async () => {
		const output = await compile({
			'a.jul': 'log(§a§)',
			'a.test.jul': 'test(§a§ () => [])',
		}, { ...options, testRuntime: testRuntime });
		const js = output.bundle!.js;
		expect(js).not.to.contain('log(`a`)');
		expect(js).to.contain('export const $$loadFailures = [["a.test.jul", $$failures[0]]];');
	});
	it('Fehler beim Bündeln stehen bei ihrer Datei', async () => {
		const output = await compile({
			'main.jul': 'x = import(§./util.ts§)',
			'util.ts': 'await 1;\nexport {};',
		}, options);
		expect(output.errors['util.ts']!.map(error => error.code)).to.deep.equal([ErrorCode.topLevelAwaitInBundle]);
		expect(output.bundle).to.equal(undefined);
	});
});
