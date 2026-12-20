import { expect } from 'chai';
import { builtinModules } from 'module';
import { join, resolve } from 'path';
import { createModuleResolver, ModuleResolution, nodeBuiltinModules, Platform } from './module-resolver.js';
import { ImportKind } from '../syntax-tree.js';
import { createInMemoryHost } from './project-loader.js';
import { reportAtCaller } from '../test-util.js';

// Ein ausgedachter Ordner - die Dateien gibt es nur im Speicher.
const root = resolve('/module-resolver-test');
function path(fileName: string): string {
	return join(root, fileName);
}

function file(fileName: string, packageName?: string): ModuleResolution {
	return { type: 'file', filePath: path(fileName), packageName: packageName };
}

const notFound: ModuleResolution = { type: 'notFound' };

/**
 * Löst specifier aus importer (Standard src/main.ts) auf. Dateien ohne Inhalt sind leer, nur
 * package.json braucht JSON.
 */
const expectResolve = reportAtCaller((
	files: { [fileName: string]: string | object; },
	specifier: string,
	expected: ModuleResolution,
	{ importer = 'src/main.ts', platform = 'node', kind = 'import' }: { importer?: string; platform?: Platform; kind?: ImportKind; } = {},
) => {
	const host = createInMemoryHost(Object.fromEntries(
		Object.entries({ [importer]: '', ...files }).map(([fileName, content]) => [
			path(fileName),
			typeof content === 'string' ? content : JSON.stringify(content),
		])));
	const resolver = createModuleResolver(host);
	expect(resolver.resolve(specifier, path(importer), platform, kind)).to.deep.equal(expected);
});

describe('Module-Resolver', () => {
	describe('Pfade', () => {
		it('mit Endung', () => {
			expectResolve({ 'src/util.js': '' }, './util.js', file('src/util.js'));
		});
		it('ohne Endung, .ts vor .js', () => {
			expectResolve({ 'src/util.js': '', 'src/util.ts': '' }, './util', file('src/util.ts'));
		});
		it('ohne Endung, .json', () => {
			expectResolve({ 'src/data.json': '' }, './data', file('src/data.json'));
		});
		it('.js findet die .ts-Datei', () => {
			expectResolve({ 'src/util.ts': '' }, './util.js', file('src/util.ts'));
		});
		it('.js bevorzugt die vorhandene .js-Datei', () => {
			expectResolve({ 'src/util.js': '', 'src/util.ts': '' }, './util.js', file('src/util.js'));
		});
		it('Ordner mit index', () => {
			expectResolve({ 'src/lib/index.ts': '' }, './lib', file('src/lib/index.ts'));
		});
		it('Ordner mit package.json und main', () => {
			expectResolve({ 'src/lib/package.json': { main: 'entry.js' }, 'src/lib/entry.js': '' }, './lib', file('src/lib/entry.js'));
		});
		it('übergeordneter Ordner', () => {
			expectResolve({ 'shared/util.ts': '' }, '../shared/util.js', file('shared/util.ts'));
		});
		it('absoluter Pfad', () => {
			expectResolve({ 'shared/util.ts': '' }, path('shared/util.ts'), file('shared/util.ts'));
		});
		it('nicht gefunden', () => {
			expectResolve({}, './missing.js', notFound);
		});
	});

	describe('Pakete ohne exports', () => {
		it('main', () => {
			expectResolve({ 'node_modules/a/package.json': { main: 'lib/a.js' }, 'node_modules/a/lib/a.js': '' }, 'a', file('node_modules/a/lib/a.js', 'a'));
		});
		it('main ohne Endung', () => {
			expectResolve({ 'node_modules/a/package.json': { main: 'lib/a' }, 'node_modules/a/lib/a.js': '' }, 'a', file('node_modules/a/lib/a.js', 'a'));
		});
		it('main auf einen Ordner', () => {
			expectResolve({ 'node_modules/a/package.json': { main: 'lib' }, 'node_modules/a/lib/index.js': '' }, 'a', file('node_modules/a/lib/index.js', 'a'));
		});
		it('ohne main index.js', () => {
			expectResolve({ 'node_modules/a/package.json': {}, 'node_modules/a/index.js': '' }, 'a', file('node_modules/a/index.js', 'a'));
		});
		it('browser: module vor main', () => {
			expectResolve({ 'node_modules/a/package.json': { main: 'a.cjs', module: 'a.mjs' }, 'node_modules/a/a.cjs': '', 'node_modules/a/a.mjs': '' }, 'a', file('node_modules/a/a.mjs', 'a'), { platform: 'browser' });
		});
		it('node: module zählt nicht, wie in Node', () => {
			expectResolve({ 'node_modules/a/package.json': { main: 'a.cjs', module: 'a.mjs' }, 'node_modules/a/a.cjs': '', 'node_modules/a/a.mjs': '' }, 'a', file('node_modules/a/a.cjs', 'a'));
		});
		it('Unterpfad', () => {
			expectResolve({ 'node_modules/a/package.json': {}, 'node_modules/a/fp/map.js': '' }, 'a/fp/map', file('node_modules/a/fp/map.js', 'a'));
		});
		it('Paket ohne package.json', () => {
			expectResolve({ 'node_modules/a/index.js': '' }, 'a', file('node_modules/a/index.js', 'a'));
		});
		it('Suche nach oben', () => {
			expectResolve({ 'node_modules/a/package.json': {}, 'node_modules/a/index.js': '' }, 'a', file('node_modules/a/index.js', 'a'), { importer: 'src/deep/folder/main.ts' });
		});
		it('das nächste Paket gewinnt', () => {
			expectResolve({
				'node_modules/a/package.json': {},
				'node_modules/a/index.js': '',
				'src/node_modules/a/package.json': {},
				'src/node_modules/a/index.js': '',
			}, 'a', file('src/node_modules/a/index.js', 'a'));
		});
		it('das nächste Paket gewinnt, auch wenn der Unterpfad darin fehlt', () => {
			expectResolve({
				'node_modules/a/package.json': {},
				'node_modules/a/extra.js': '',
				'src/node_modules/a/package.json': {},
			}, 'a/extra', notFound);
		});
		it('aus einem Paket heraus in dessen eigene Abhängigkeit', () => {
			expectResolve({
				'node_modules/b/package.json': {},
				'node_modules/b/index.js': '',
				'node_modules/a/node_modules/b/package.json': {},
				'node_modules/a/node_modules/b/index.js': '',
			}, 'b', file('node_modules/a/node_modules/b/index.js', 'b'), { importer: 'node_modules/a/index.js' });
		});
		it('Paket mit Scope', () => {
			expectResolve({ 'node_modules/@s/a/package.json': {}, 'node_modules/@s/a/x.js': '' }, '@s/a/x', file('node_modules/@s/a/x.js', '@s/a'));
		});
		it('nicht installiert', () => {
			expectResolve({}, 'a', notFound);
		});
		it('ungültiger Name', () => {
			expectResolve({}, '@s', notFound);
		});
		it('kaputte package.json', () => {
			expectResolve({ 'node_modules/a/package.json': '{' }, 'a', { type: 'invalidPackage', packageJsonPath: path('node_modules/a/package.json') });
		});
	});

	describe('exports', () => {
		it('String', () => {
			expectResolve({ 'node_modules/a/package.json': { exports: './dist/a.js', main: 'old.js' }, 'node_modules/a/dist/a.js': '', 'node_modules/a/old.js': '' }, 'a', file('node_modules/a/dist/a.js', 'a'));
		});
		it('nur freigegebene Unterpfade', () => {
			expectResolve({ 'node_modules/a/package.json': { exports: './a.js' }, 'node_modules/a/a.js': '', 'node_modules/a/internal.js': '' }, 'a/internal.js', notFound);
		});
		it('ohne angehängte Endung', () => {
			expectResolve({ 'node_modules/a/package.json': { exports: { './x': './x' } }, 'node_modules/a/x.js': '' }, 'a/x', notFound);
		});
		it('Ziel fehlt', () => {
			expectResolve({ 'node_modules/a/package.json': { exports: './missing.js' } }, 'a', notFound);
		});
		it('Bedingung import', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { require: './a.cjs', import: './a.mjs' } },
				'node_modules/a/a.cjs': '',
				'node_modules/a/a.mjs': '',
			}, 'a', file('node_modules/a/a.mjs', 'a'));
		});
		it('Bedingung require', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { import: './a.mjs', require: './a.cjs' } },
				'node_modules/a/a.cjs': '',
				'node_modules/a/a.mjs': '',
			}, 'a', file('node_modules/a/a.cjs', 'a'), { kind: 'require' });
		});
		it('Bedingung node', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { browser: './browser.js', node: './node.js', default: './default.js' } },
				'node_modules/a/browser.js': '',
				'node_modules/a/node.js': '',
				'node_modules/a/default.js': '',
			}, 'a', file('node_modules/a/node.js', 'a'));
		});
		it('Bedingung browser', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { node: './node.js', browser: './browser.js', default: './default.js' } },
				'node_modules/a/browser.js': '',
				'node_modules/a/node.js': '',
				'node_modules/a/default.js': '',
			}, 'a', file('node_modules/a/browser.js', 'a'), { platform: 'browser' });
		});
		it('die Reihenfolge in exports entscheidet, nicht die der Bedingungen', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { default: './default.js', node: './node.js' } },
				'node_modules/a/default.js': '',
				'node_modules/a/node.js': '',
			}, 'a', file('node_modules/a/default.js', 'a'));
		});
		it('unbekannte Bedingung wird übergangen', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { deno: './deno.js', default: './default.js' } },
				'node_modules/a/deno.js': '',
				'node_modules/a/default.js': '',
			}, 'a', file('node_modules/a/default.js', 'a'));
		});
		it('verschachtelte Bedingungen', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { node: { import: './node.mjs', require: './node.cjs' }, default: './default.js' } },
				'node_modules/a/node.mjs': '',
				'node_modules/a/node.cjs': '',
				'node_modules/a/default.js': '',
			}, 'a', file('node_modules/a/node.cjs', 'a'), { kind: 'require' });
		});
		it('Unterpfade', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { '.': './index.js', './fp': './dist/fp.js' } },
				'node_modules/a/index.js': '',
				'node_modules/a/dist/fp.js': '',
			}, 'a/fp', file('node_modules/a/dist/fp.js', 'a'));
		});
		it('Muster', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { './features/*.js': './dist/features/*.js' } },
				'node_modules/a/dist/features/x/y.js': '',
			}, 'a/features/x/y.js', file('node_modules/a/dist/features/x/y.js', 'a'));
		});
		it('Muster mit dem längsten Anfang gewinnt', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { './*': './dist/*.js', './internal/*': './private/*.js' } },
				'node_modules/a/dist/internal/x.js': '',
				'node_modules/a/private/x.js': '',
			}, 'a/internal/x', file('node_modules/a/private/x.js', 'a'));
		});
		it('null schließt aus', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { './*': './*.js', './internal/*': null } },
				'node_modules/a/internal/x.js': '',
			}, 'a/internal/x', notFound);
		});
		it('Liste: das erste gültige Ziel', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: ['invalid.js', './a.js'] },
				'node_modules/a/a.js': '',
			}, 'a', file('node_modules/a/a.js', 'a'));
		});
		it('Ziel außerhalb des Pakets ist ungültig', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: './../b/index.js' },
				'node_modules/b/index.js': '',
			}, 'a', notFound);
		});
		it('Unterpfade und Bedingungen gemischt sind ungültig', () => {
			expectResolve({
				'node_modules/a/package.json': { exports: { '.': './a.js', default: './a.js' } },
				'node_modules/a/a.js': '',
			}, 'a', notFound);
		});
	});

	describe('Module von Node', () => {
		it('mit node:', () => {
			expectResolve({}, 'node:fs', { type: 'builtin', name: 'fs' });
		});
		it('ohne node:', () => {
			expectResolve({}, 'fs', { type: 'builtin', name: 'fs' });
		});
		it('Unterpfad', () => {
			expectResolve({}, 'fs/promises', { type: 'builtin', name: 'fs/promises' });
		});
		it('nur mit node:', () => {
			expectResolve({}, 'node:test', { type: 'builtin', name: 'test' });
		});
		it('vor einem gleichnamigen Paket', () => {
			expectResolve({ 'node_modules/events/package.json': {}, 'node_modules/events/index.js': '' }, 'events', { type: 'builtin', name: 'events' });
		});
		it('auch für browser, entscheiden muss der Aufrufer', () => {
			expectResolve({}, 'fs', { type: 'builtin', name: 'fs' }, { platform: 'browser' });
		});
		it('die Liste deckt builtinModules von Node ab', () => {
			// Module, die es nur mit node: gibt, stehen dort mit node:, die deckt die Regel für node: ab.
			const missing = builtinModules.filter(name =>
				!name.startsWith('_')
				&& !name.startsWith('node:')
				&& !nodeBuiltinModules.has(name));
			expect(missing).to.deep.equal([]);
		});
	});

	describe('Feld browser', () => {
		it('String als Einstieg', () => {
			expectResolve({
				'node_modules/a/package.json': { main: 'node.js', browser: 'browser.js' },
				'node_modules/a/node.js': '',
				'node_modules/a/browser.js': '',
			}, 'a', file('node_modules/a/browser.js', 'a'), { platform: 'browser' });
		});
		it('gilt nicht für node', () => {
			expectResolve({
				'node_modules/a/package.json': { main: 'node.js', browser: 'browser.js' },
				'node_modules/a/node.js': '',
				'node_modules/a/browser.js': '',
			}, 'a', file('node_modules/a/node.js', 'a'));
		});
		it('ersetzt eine Datei', () => {
			expectResolve({
				'node_modules/a/package.json': { main: 'lib/node.js', browser: { './lib/node.js': './lib/browser.js' } },
				'node_modules/a/lib/node.js': '',
				'node_modules/a/lib/browser.js': '',
			}, 'a', file('node_modules/a/lib/browser.js', 'a'), { platform: 'browser' });
		});
		it('Schlüssel ohne Endung', () => {
			expectResolve({
				'node_modules/a/package.json': { main: 'lib/node.js', browser: { './lib/node': './lib/browser' } },
				'node_modules/a/lib/node.js': '',
				'node_modules/a/lib/browser.js': '',
			}, 'a', file('node_modules/a/lib/browser.js', 'a'), { platform: 'browser' });
		});
		it('Datei auf false ist leer', () => {
			expectResolve({
				'node_modules/a/package.json': { browser: { './server.js': false } },
				'node_modules/a/server.js': '',
			}, 'a/server', { type: 'empty' }, { platform: 'browser' });
		});
		it('Ziel fehlt', () => {
			expectResolve({
				'node_modules/a/package.json': { main: 'node.js', browser: { './node.js': './missing.js' } },
				'node_modules/a/node.js': '',
			}, 'a', notFound, { platform: 'browser' });
		});
		it('Modul von Node auf false im Paket des Importeurs', () => {
			expectResolve({
				'node_modules/a/package.json': { browser: { fs: false } },
				'node_modules/a/index.js': '',
			}, 'fs', { type: 'empty' }, { platform: 'browser', importer: 'node_modules/a/index.js' });
		});
		it('Paket auf ein anderes Paket', () => {
			expectResolve({
				'node_modules/a/package.json': { browser: { 'node-fetch': 'whatwg-fetch' } },
				'node_modules/a/index.js': '',
				'node_modules/whatwg-fetch/package.json': {},
				'node_modules/whatwg-fetch/index.js': '',
			}, 'node-fetch', file('node_modules/whatwg-fetch/index.js', 'whatwg-fetch'), { platform: 'browser', importer: 'node_modules/a/index.js' });
		});
		it('Paket auf eine Datei im Paket des Importeurs', () => {
			expectResolve({
				'node_modules/a/package.json': { browser: { crypto: './shim/crypto.js' } },
				'node_modules/a/index.js': '',
				'node_modules/a/shim/crypto.js': '',
			}, 'crypto', file('node_modules/a/shim/crypto.js', 'a'), { platform: 'browser', importer: 'node_modules/a/index.js' });
		});
		it('package.json des Projekts gilt für eigene Dateien', () => {
			expectResolve({
				'package.json': { browser: { './src/storage.ts': './src/storage-browser.ts' } },
				'src/storage.ts': '',
				'src/storage-browser.ts': '',
			}, './storage.js', file('src/storage-browser.ts'), { platform: 'browser' });
		});
	});
});
