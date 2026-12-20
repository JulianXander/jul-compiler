import { expect } from 'chai';
import { join, resolve } from 'path';
import { SourceMapConsumer, SourceMapGenerator } from 'source-map';
import { ParsedDocuments } from '../checker/checker.js';
import { ErrorCode } from '../compiler-errors.js';
import { reportAtCaller } from '../test-util.js';
import { bundle, BundleError, BundleOptions, BundleResult, shebang, TestBundleExports } from './bundler.js';
import { Platform } from './module-resolver.js';
import { createInMemoryHost, hasBuildBlockingError, loadFile } from './project-loader.js';

// Ein ausgedachter Ordner - die Dateien gibt es nur im Speicher.
const root = resolve('/bundler-test');
function path(fileName: string): string {
	return join(root, fileName);
}

/**
 * Eine Runtime im Kleinen, wie runtime.bundle.js ohne export. Der Bundler schneidet sie zu wie die
 * echte.
 */
const runtimeJs = 'function log(value) { return value; }\nfunction unused() {}';
const runtimeFilePath = path('compiler/runtime/runtime.js');

/**
 * Eine Test-Runtime im Kleinen: test registriert nur den Namen, _runTests liefert die Namen.
 */
const testRuntimeJs = [
	'const registered = [];',
	'const test = (name) => { registered.push(name); };',
	'function _runTests() { return registered; }',
	'function _getLoadFailure(error) { return error.message; }',
	'function _takeCoverageCounters() { return new Map(); }',
	'function _coverageCounters() { return []; }',
	'function unusedTest() {}',
].join('\n');
const testOptions: BundleOptions['test'] = {
	runtime: { js: testRuntimeJs, filePath: path('compiler/runtime/test-runtime.js') },
	isCovered: () => false,
};

/**
 * Lädt die Einstiege (Standard main.jul) wie die CLI und bündelt sie. Dateien sind relativ zu root,
 * ein Objekt wird als JSON geschrieben (package.json).
 */
function bundleFiles(
	files: { [fileName: string]: string | object; },
	platform: Platform,
	{ entry = 'main.jul', entries = [entry], ...options }: BundleTestOptions = {},
): BundleResult {
	const host = createInMemoryHost(Object.fromEntries(Object.entries(files).map(([fileName, content]) => [
		path(fileName),
		typeof content === 'string' ? content : JSON.stringify(content),
	])), { platforms: [platform] });
	const documents: ParsedDocuments = {};
	entries.forEach(entryFileName => {
		loadFile(path(entryFileName), documents, host);
	});
	if (hasBuildBlockingError(documents)) {
		const messages = Object.values(documents).flatMap(document => (document.checked?.errors ?? document.syntax.errors).map(error => error.message));
		throw new Error(`Fehler beim Laden: ${messages.join(', ')}`);
	}
	return bundle({
		entryFilePaths: entries.map(path),
		documents: documents,
		host: host,
		platform: platform,
		cli: false,
		checkAssertions: false,
		runtime: { js: runtimeJs, filePath: runtimeFilePath },
		shakeRuntime: true,
		bundleFilePath: path('out/bundle.js'),
		...options,
	});
}

type BundleTestOptions = { entry?: string; entries?: string[]; } & Partial<BundleOptions>;

function bundleJs(files: { [fileName: string]: string | object; }, platform: Platform, options?: BundleTestOptions): string {
	const result = bundleFiles(files, platform, options);
	if (result.type !== 'bundle') {
		throw new Error(`Bundle failed: ${JSON.stringify(result.errors)}`);
	}
	return result.js;
}

/**
 * Führt ein Bundle für node ohne externe Importe aus und liefert den Wert des Einstiegs: Er steht
 * als letztes JUL-Modul im Bundle.
 */
function runNodeBundle(js: string): unknown {
	const moduleIds = [...js.matchAll(/^var (\$\$m\d+) =/gm)].map(match => match[1]);
	return new Function(`${js}\nreturn ${moduleIds.at(-1)};`)();
}

/**
 * Führt ein Bundle aus, dessen fremder Code result aufruft, und liefert die Werte.
 */
function runWithResult(js: string): unknown[] {
	const results: unknown[] = [];
	new Function('result', js)((value: unknown) => results.push(value));
	return results;
}

/**
 * Bündelt die Einstiege im Testmodus für node, lädt das Bundle als ES-Modul und liefert die Namen
 * der registrierten Tests (_runTests der kleinen Test-Runtime) und die Fehler beim Laden.
 */
async function importTestBundle(files: { [fileName: string]: string; }, entries: string[]): Promise<{ testNames: string[]; loadFailures: TestBundleExports['$$loadFailures']; }> {
	const js = bundleJs(files, 'node', { entries: entries, test: testOptions, checkAssertions: true });
	const module: TestBundleExports = await import(`data:text/javascript,${encodeURIComponent(js)}`);
	return { testNames: (module._runTests as unknown as () => string[])(), loadFailures: module.$$loadFailures };
}

const expectBundleErrors = reportAtCaller((
	files: { [fileName: string]: string | object; },
	platform: Platform,
	expected: Pick<BundleError, 'filePath' | 'code' | 'message'>[],
	options?: BundleTestOptions,
) => {
	const result = bundleFiles(files, platform, options);
	expect(result.type).to.equal('errors');
	const errors = result.type === 'errors' ? result.errors : [];
	expect(errors.map(({ filePath, code, message }) => ({ filePath, code, message }))).to.deep.equal(expected);
});

function originalPosition(result: BundleResult, searchText: string): { source: string | null; line: number | null; column: number | null; } {
	if (result.type !== 'bundle') {
		throw new Error('Bundle failed');
	}
	const lines = result.js.split('\n');
	const lineIndex = lines.findIndex(line => line.includes(searchText));
	expect(lineIndex, searchText).to.be.at.least(0);
	const consumer = new SourceMapConsumer(result.sourceMap);
	const { source, line, column } = consumer.originalPositionFor({ line: lineIndex + 1, column: lines[lineIndex]!.indexOf(searchText) });
	return { source, line, column };
}

describe('Bundler', () => {
	describe('JUL-Module', () => {
		it('Modul im Block, Definitionen in der Bindung', () => {
			const js = bundleJs({ 'main.jul': 'a = 1' }, 'node');
			expect(js).to.include('{\nconst a = 1;\nvar $$m0 = { a };\n}');
			expect(runNodeBundle(js)).to.deep.equal({ a: 1 });
		});
		it('importiertes Modul steht vor dem Importeur', () => {
			const js = bundleJs({
				'main.jul': '(b) = import(§./b.jul§)\na = b',
				'b.jul': 'b = §b§',
			}, 'node');
			expect(js.indexOf('const b = `b`;')).to.be.lessThan(js.indexOf('const b = $$m0.b;'));
			expect(runNodeBundle(js)).to.deep.equal({ a: 'b' });
		});
		it('gemeinsam importiertes Modul steht einmal im Bundle', () => {
			const js = bundleJs({
				'main.jul': '(b) = import(§./b.jul§)\n(c) = import(§./c.jul§)\na = [b c]',
				'b.jul': '(d) = import(§./d.jul§)\nb = d',
				'c.jul': '(d) = import(§./d.jul§)\nc = d',
				'd.jul': 'd = §d§',
			}, 'node');
			expect(js.match(/^var \$\$m\d+ =/gm)).to.have.length(4);
			expect(runNodeBundle(js)).to.deep.equal({ a: ['d', 'd'] });
		});
		it('gleiche Namen in zwei Modulen', () => {
			const js = bundleJs({
				'main.jul': '(y = x) = import(§./b.jul§)\nb = y\nx = 2',
				'b.jul': 'x = 1',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ b: 1, x: 2 });
		});
		it('JSON-Import', () => {
			const js = bundleJs({
				'main.jul': 'a = import(§./data.json§)',
				'data.json': '{"name": "x"}',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: { name: 'x' } });
		});
		it('YAML-Import', () => {
			const js = bundleJs({
				'main.jul': 'a = import(§./data.yaml§)',
				'data.yaml': 'name: x',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: { name: 'x' } });
		});
	});
	describe('Runtime', () => {
		it('zugeschnitten vor den Modulen', () => {
			const js = bundleJs({ 'main.jul': 'a = log(1)' }, 'node');
			expect(js).not.to.include('unused');
			expect(js.indexOf('function log')).to.be.lessThan(js.indexOf('const a = log(1);'));
			expect(runNodeBundle(js)).to.deep.equal({ a: 1 });
		});
		it('ohne shakeRuntime ungeschnitten', () => {
			const js = bundleJs({ 'main.jul': 'a = log(1)' }, 'node', { shakeRuntime: false });
			expect(js).to.include('function unused() {}');
			expect(runNodeBundle(js)).to.deep.equal({ a: 1 });
		});
	});
	describe('Mehrere Einstiege', () => {
		it('laufen in ihrer Reihenfolge', () => {
			const js = bundleJs({
				'a.ts': 'result(\'a\');\nexport {};',
				'b.ts': 'result(\'b\');\nexport {};',
			}, 'browser', { entries: ['b.ts', 'a.ts'] });
			expect(runWithResult(js)).to.deep.equal(['b', 'a']);
		});
		it('fremder Einstieg läuft an seiner Stelle zwischen den Blöcken', () => {
			const js = bundleJs({
				'first.ts': 'result(\'first\');\nexport {};',
				'main.jul': '(x) = import(§./second.ts§)\na = x',
				'second.ts': 'result(\'second\');\nexport const x = 1;',
			}, 'browser', { entries: ['first.ts', 'main.jul'] });
			expect(runWithResult(js)).to.deep.equal(['first', 'second']);
		});
		it('gemeinsames Modul steht einmal im Bundle', () => {
			const js = bundleJs({
				'a.jul': '(c) = import(§./c.jul§)\na = c',
				'b.jul': '(c) = import(§./c.jul§)\nb = c',
				'c.jul': 'c = 1',
			}, 'node', { entries: ['a.jul', 'b.jul'] });
			expect(js.match(/^var \$\$m\d+ =/gm)).to.have.length(3);
		});
	});
	describe('Testmodus', () => {
		it('registriert die Tests aller Einstiege', async () => {
			const { testNames, loadFailures } = await importTestBundle({
				'a.test.jul': 'test(§a§ () => [])',
				'b.test.jul': 'test(§b§ () => [])',
			}, ['a.test.jul', 'b.test.jul']);
			expect(testNames).to.deep.equal(['a', 'b']);
			expect(loadFailures).to.deep.equal([[path('a.test.jul'), undefined], [path('b.test.jul'), undefined]]);
		});
		it('Ladefehler trifft nur die Einstiege, die das Modul importieren', async () => {
			const { testNames, loadFailures } = await importTestBundle({
				'a.test.jul': '(x) = import(§./util.jul§)\ntest(§a§ () => x)',
				'b.test.jul': 'test(§b§ () => [])',
				'util.jul': '(x) = import(§./broken.ts§)',
				'broken.ts': 'throw new Error(\'kaputt\');\nexport const x = 1;',
			}, ['a.test.jul', 'b.test.jul']);
			expect(testNames).to.deep.equal(['b']);
			expect(loadFailures.map(([filePath, failure]) => [filePath, (failure?.error as Error | undefined)?.message]))
				.to.deep.equal([[path('a.test.jul'), 'kaputt'], [path('b.test.jul'), undefined]]);
		});
		it('gescheitertes fremdes Modul wirft bei jedem Zugriff', async () => {
			const { testNames, loadFailures } = await importTestBundle({
				'a.test.jul': '(x) = import(§./broken.ts§)\ntest(§a§ () => x)',
				'b.test.jul': '(x) = import(§./broken.ts§)\ntest(§b§ () => x)',
				'broken.ts': 'throw new Error(\'kaputt\');\nexport const x = 1;',
			}, ['a.test.jul', 'b.test.jul']);
			expect(loadFailures.map(([, failure]) => (failure?.error as Error | undefined)?.message)).to.deep.equal(['kaputt', 'kaputt']);
		});
		it('Test-Runtime zugeschnitten, die Exporte für den Lauf bleiben', () => {
			const js = bundleJs({ 'a.test.jul': 'test(§a§ () => [])' }, 'node', { entry: 'a.test.jul', test: testOptions });
			expect(js).not.to.include('unusedTest');
			expect(js).to.include('function _takeCoverageCounters()');
			expect(js.indexOf('function log')).to.be.lessThan(js.indexOf('const registered'));
		});
		it('browser: ein ES-Modul', () => {
			const js = bundleJs({ 'a.test.jul': 'test(§a§ () => [])' }, 'browser', { entry: 'a.test.jul', test: testOptions });
			expect(js).not.to.include('\'use strict\'');
			expect(js).to.include('export const $$loadFailures');
		});
		it('Coverage nur für die gezählten Module', () => {
			const result = bundleFiles({
				'a.test.jul': '(f) = import(§./util.jul§)\ntest(§a§ () => f())',
				'util.jul': 'f = () => 1',
			}, 'node', { entry: 'a.test.jul', test: { ...testOptions, isCovered: filePath => filePath.endsWith('util.jul') } });
			expect(result.type === 'bundle' && [...result.coverageIds.keys()]).to.deep.equal([path('util.jul')]);
		});
		it('Test-Runtime außerhalb des Testmodus ist ein Fehler', () => {
			expect(() => bundleFiles({ 'a.test.jul': 'test(§a§ () => [])' }, 'node', { entry: 'a.test.jul' })).to.throw('Test runtime used outside of test mode');
		});
	});
	describe('Form je Plattform', () => {
		it('browser: Funktion mit use strict, die sofort läuft', () => {
			const js = bundleJs({
				'main.jul': 'a = import(§./run.ts§)',
				'run.ts': 'declare const result: (value: unknown) => void;\nresult(\'läuft\');\nexport default 1;',
			}, 'browser');
			expect(js.startsWith('(() => {\n\'use strict\';\n')).to.equal(true);
			expect(js.endsWith('})();\n')).to.equal(true);
			expect(runWithResult(js)).to.deep.equal(['läuft']);
		});
		it('node: ES-Modul ohne umgebende Funktion', () => {
			const js = bundleJs({ 'main.jul': 'a = 1' }, 'node');
			expect(js).not.to.include('(() => {');
			expect(js.endsWith('}\n')).to.equal(true);
		});
		it('cli: Shebang in der ersten Zeile, die Map beginnt eine Zeile tiefer', () => {
			const result = bundleFiles({ 'main.jul': 'a = 1' }, 'node', { cli: true });
			expect(result.type === 'bundle' && result.js.split('\n')[0]).to.equal(shebang);
			expect(originalPosition(result, 'const a')).to.deep.equal({ source: path('main.jul'), line: 1, column: 0 });
		});
	});
	describe('fremde Module', () => {
		it('default-Export', () => {
			const js = bundleJs({
				'main.jul': 'a = import(§./util.ts§)',
				'util.ts': 'export default \'text\';',
			}, 'node');
			expect(js).to.include('const a = $$require(0).default;');
			expect(runNodeBundle(js)).to.deep.equal({ a: 'text' });
		});
		it('benannte Exporte', () => {
			const js = bundleJs({
				'main.jul': '(greeting) = import(§./util.ts§)\na = greeting',
				'util.ts': 'export const greeting: string = \'hi\';',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: 'hi' });
		});
		it('Typargumente', () => {
			const js = bundleJs({
				'main.jul': '(size) = import(§./util.ts§)\na = size',
				'util.ts': 'const names = new Map<string, number>([[\'a\', 1]]);\nexport const size: string = \'\' + names.size;',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: '1' });
		});
		it('lokale JS-Datei', () => {
			const js = bundleJs({
				'main.jul': '(greeting) = import(§./util.js§)\na = greeting',
				'util.js': 'export const greeting = \'hi\';',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: 'hi' });
		});
		it('TS importiert TS', () => {
			const js = bundleJs({
				'main.jul': '(greeting) = import(§./util.ts§)\na = greeting',
				'util.ts': 'import { name } from \'./name.js\';\nexport const greeting: string = \'hi \' + name;',
				'name.ts': 'export const name = \'du\';',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: 'hi du' });
		});
		it('TS importiert JSON', () => {
			const js = bundleJs({
				'main.jul': '(name) = import(§./util.ts§)\na = name',
				'util.ts': 'import data from \'./data.json\';\nexport const name: string = data.name;',
				'data.json': '{"name": "x"}',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: 'x' });
		});
		it('Zyklus unter fremden Modulen', () => {
			const js = bundleJs({
				'main.jul': '(even) = import(§./even.ts§)\na = even()',
				'even.ts': 'import { odd } from \'./odd.js\';\nexport function even(n = 2): boolean { return n === 0 || odd(n - 1); }',
				'odd.ts': 'import { even } from \'./even.js\';\nexport function odd(n: number): boolean { return n !== 0 && even(n - 1); }',
			}, 'node');
			expect(runNodeBundle(js)).to.deep.equal({ a: true });
		});
		it('fremder Einstieg wird ausgeführt', () => {
			const js = bundleJs({
				'main.ts': 'declare const result: (value: unknown) => void;\nresult(\'main\');',
			}, 'browser', { entry: 'main.ts' });
			expect(runWithResult(js)).to.deep.equal(['main']);
		});
		it('await in einer Funktion', () => {
			const js = bundleJs({
				'main.ts': 'export async function f() { await 1; }',
			}, 'node', { entry: 'main.ts' });
			expect(js).to.include('await 1');
		});
		it('top-level await ist ein Fehler', () => {
			expectBundleErrors({ 'main.ts': 'await 1;\nexport {};' }, 'node', [
				{ filePath: path('main.ts'), code: ErrorCode.topLevelAwaitInBundle, message: 'Top-level await is not supported in bundled .ts/.js modules' },
			], { entry: 'main.ts' });
		});
		it('import.meta ist ein Fehler', () => {
			expectBundleErrors({ 'main.ts': 'export const url = import.meta.url;' }, 'node', [
				{ filePath: path('main.ts'), code: ErrorCode.importMetaInBundle, message: 'import.meta is not supported in bundled .ts/.js modules' },
			], { entry: 'main.ts' });
		});
	});
	describe('npm-Pakete für node', () => {
		it('Paket bleibt extern', () => {
			const js = bundleJs({
				'main.jul': '(value) = import(§./util.ts§)\na = value',
				'util.ts': 'import { value } from \'pkg\';\nexport { value };',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'export const value = 1;',
			}, 'node');
			expect(js.startsWith('import * as $$n0 from "pkg";\nconst $$e0 = $$interop($$n0);\n')).to.equal(true);
			expect(js).to.include('"pkg": () => $$e0,');
			expect(js).not.to.include('export const value');
		});
		it('Node-Modul bleibt extern', () => {
			const js = bundleJs({
				'main.ts': 'import fs from \'node:fs\';\nexport const read = fs.readFileSync;',
			}, 'node', { entry: 'main.ts' });
			expect(js).to.include('import * as $$n0 from "node:fs";');
		});
		it('externes Modul wird einmal importiert', () => {
			const js = bundleJs({
				'main.ts': 'import { a } from \'./a.js\';\nimport fs from \'fs\';\nexport const b = [a, fs];',
				'a.ts': 'import fs from \'fs\';\nexport const a = fs;',
			}, 'node', { entry: 'main.ts' });
			expect(js.match(/^import \* as/gm)).to.have.length(1);
		});
		it('default-Import eines externen Moduls ist dessen default-Export', () => {
			// Wie Node: Der Namensraum eines CommonJS-Pakets hat module.exports als default.
			const js = bundleJs({
				'main.ts': 'import pkg from \'pkg\';\ndeclare const result: (value: unknown) => void;\nresult(pkg);',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': '',
			}, 'node', { entry: 'main.ts' });
			const withoutImport = js.replace('import * as $$n0 from "pkg";', () => 'const $$n0 = { default: \'cjs\', named: 1 };');
			expect(runWithResult(withoutImport)).to.deep.equal(['cjs']);
		});
	});
	describe('npm-Pakete für browser', () => {
		it('ES-Modul wird gebündelt', () => {
			const js = bundleJs({
				'main.ts': 'import { value } from \'pkg\';\ndeclare const result: (value: unknown) => void;\nresult(value);',
				'node_modules/pkg/package.json': { module: 'index.mjs' },
				'node_modules/pkg/index.mjs': 'export const value = \'esm\';',
			}, 'browser', { entry: 'main.ts' });
			expect(runWithResult(js)).to.deep.equal(['esm']);
		});
		it('CommonJS: default-Import ist module.exports', () => {
			const js = bundleJs({
				'main.ts': 'import f from \'pkg\';\ndeclare const result: (value: unknown) => void;\nresult(f());',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'module.exports = function () { return \'cjs\'; };',
			}, 'browser', { entry: 'main.ts' });
			expect(runWithResult(js)).to.deep.equal(['cjs']);
		});
		it('Paket importiert JSON und Unterpfade', () => {
			const js = bundleJs({
				'main.ts': 'import { value } from \'pkg\';\ndeclare const result: (value: unknown) => void;\nresult(value);',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'const data = require(\'./data.json\');\nconst { suffix } = require(\'./lib/suffix\');\nexports.value = data.name + suffix;',
				'node_modules/pkg/data.json': '{"name": "x"}',
				'node_modules/pkg/lib/suffix.js': 'exports.suffix = \'!\';',
			}, 'browser', { entry: 'main.ts' });
			expect(runWithResult(js)).to.deep.equal(['x!']);
		});
		it('Feld browser mit false ergibt ein leeres Modul', () => {
			const js = bundleJs({
				'main.ts': 'import * as server from \'pkg/server\';\ndeclare const result: (value: unknown) => void;\nresult(Object.keys(server));',
				'node_modules/pkg/package.json': { browser: { './server.js': false } },
				'node_modules/pkg/server.js': 'exports.secret = 1;',
			}, 'browser', { entry: 'main.ts' });
			expect(runWithResult(js)).to.deep.equal([['default']]);
		});
		it('Node-Modul in einem Paket ist ein Fehler', () => {
			expectBundleErrors({
				'main.ts': 'import \'pkg\';',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'require(\'fs\');',
			}, 'browser', [
				{ filePath: path('node_modules/pkg/index.js'), code: ErrorCode.nodeModuleInBrowser, message: 'Node module fs is not available for platform browser' },
			], { entry: 'main.ts' });
		});
		it('nicht gefundener Import in einem Paket ist ein Fehler', () => {
			expectBundleErrors({
				'main.ts': 'import \'pkg\';',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'require(\'./fehlt\');',
			}, 'browser', [
				{ filePath: path('node_modules/pkg/index.js'), code: ErrorCode.moduleNotFound, message: 'Module not found: ./fehlt' },
			], { entry: 'main.ts' });
		});
		it('berechneter Pfad in einem Paket ist ein Fehler', () => {
			expectBundleErrors({
				'main.ts': 'import \'pkg\';',
				'node_modules/pkg/package.json': { main: 'index.js' },
				'node_modules/pkg/index.js': 'const name = \'x\';\nrequire(name);',
			}, 'browser', [
				{ filePath: path('node_modules/pkg/index.js'), code: ErrorCode.dynamicImportNotAllowed, message: 'dynamic import not allowed' },
			], { entry: 'main.ts' });
		});
		it('unbekannte Endung in einem Paket ist ein Fehler', () => {
			expectBundleErrors({
				'main.ts': 'import \'pkg/style.css\';',
				'node_modules/pkg/package.json': {},
				'node_modules/pkg/style.css': '',
			}, 'browser', [
				{ filePath: path('main.ts'), code: ErrorCode.invalidImportExtension, message: 'Unexpected extension for import: .css' },
			], { entry: 'main.ts' });
		});
	});
	describe('Source Map', () => {
		it('JUL-Modul zeigt in seine Quelle', () => {
			const result = bundleFiles({
				'main.jul': '(b) = import(§./b.jul§)\n\na = b',
				'b.jul': 'b = 1',
			}, 'node');
			expect(originalPosition(result, 'const a')).to.deep.equal({ source: path('main.jul'), line: 3, column: 0 });
			expect(originalPosition(result, 'const b = 1')).to.deep.equal({ source: path('b.jul'), line: 1, column: 0 });
		});
		it('TS-Modul zeigt in seine Quelle', () => {
			const result = bundleFiles({
				'main.jul': '(greeting) = import(§./util.ts§)\na = greeting',
				'util.ts': 'const x: number = 1;\n\nexport const greeting: string = \'hi\';',
			}, 'node');
			expect(originalPosition(result, 'exports.greeting = \'hi\'')).to.deep.include({ source: path('util.ts'), line: 3 });
		});
		it('Quelltexte stehen in der Map', () => {
			const result = bundleFiles({ 'main.jul': 'a = 1' }, 'node');
			expect(result.type === 'bundle' && result.sourceMap.sourcesContent).to.deep.equal(['a = 1']);
		});
		it('Runtime zeigt über ihre Map in runtime.ts', () => {
			const generator = new SourceMapGenerator({ file: 'runtime.js' });
			generator.addMapping({ source: '../../src/runtime/runtime.ts', generated: { line: 1, column: 0 }, original: { line: 10, column: 0 } });
			const result = bundleFiles({ 'main.jul': 'a = log(1)' }, 'node', {
				runtime: { js: runtimeJs, filePath: runtimeFilePath, sourceMap: JSON.parse(generator.toString()) },
			});
			expect(originalPosition(result, 'function log')).to.deep.equal({ source: path('src/runtime/runtime.ts'), line: 10, column: 0 });
		});
	});
});
