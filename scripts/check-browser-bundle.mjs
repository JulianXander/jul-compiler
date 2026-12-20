/**
 * Prüft, dass der Compiler und der erzeugte Code im Browser laufen (src/browser.ts, Playground der
 * Homepage). Läuft nach dem Build auf out/browser.js und out/runtime.
 *
 * 1. webpack bündelt out/browser.js für target 'web'. Webpack 5 hat keine Polyfills für
 *    Node-Module, ein Import von path, fs, url & Co. bricht ab (Pfade über path-util.ts).
 * 2. Das Bündel läuft in einem leeren VM-Kontext ohne process, Buffer und require, prüft und
 *    übersetzt ein kleines Projekt aus drei Dateien. Das findet Zugriffe auf Node-Globals, die beim
 *    Bündeln nicht auffallen.
 * 3. Die Bundles, die der Compiler dabei erzeugt (Programm und Testlauf), laufen in einem leeren
 *    Kontext, der Testlauf samt _runTests. Er ist ein ES-Modul, deshalb vm.SourceTextModule
 *    (--experimental-vm-modules).
 *
 * TypeScript bleibt extern: Der Einstieg lädt es nur für .ts/.js nach, die Probe braucht es nicht.
 */
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createContext, runInContext, SourceTextModule } from 'vm';
import webpack from 'webpack';

const compilerDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeDirectory = join(compilerDirectory, 'out', 'runtime');
const workDirectory = mkdtempSync(join(tmpdir(), 'jul-browser-check-'));

const probeFiles = {
	'main.jul': '(double) = import(§./lib/math.jul§)\nlog(double(21))\n',
	'lib/math.jul': 'double = (x: Integer) => x.multiply(2)\n',
	'lib/math.test.jul': '(double) = import(§./math.jul§)\n\ntest(§verdoppelt§ () => assert(§2 verdoppelt§ equal(double(2) 4)))\n',
};

try {
	const compilerBundle = await bundle(join(compilerDirectory, 'out', 'browser.js'), 'compiler');
	if (compilerBundle === undefined) {
		console.error('Browser-Bündel des Compilers fehlgeschlagen (Node-Modul im Compiler?)');
	}
	else {
		await runProbe(compilerBundle);
	}
}
finally {
	rmSync(workDirectory, { recursive: true, force: true });
}

/**
 * @returns der gebündelte Code, undefined bei Fehlern (schon ausgegeben)
 */
async function bundle(entry, name) {
	const outputDirectory = join(workDirectory, 'bundle-' + name);
	const stats = await new Promise((resolve, reject) => {
		webpack({
			mode: 'production',
			target: ['web', 'es2020'],
			entry: entry,
			output: {
				path: outputDirectory,
				filename: 'bundle.js',
				library: { type: 'var', name: 'bundled' },
			},
			externalsType: 'import',
			externals: { typescript: 'typescript' },
			performance: { hints: false },
		}, (error, stats) => error ? reject(error) : resolve(stats));
	});
	if (stats.hasErrors()) {
		stats.toJson({ all: false, errors: true }).errors.forEach(error => {
			console.error(`  ${error.moduleName ?? ''}  ${error.message.split('\n')[0]}`);
		});
		process.exitCode = 1;
		return undefined;
	}
	return readFileSync(join(outputDirectory, 'bundle.js'), 'utf8');
}

/**
 * Ein Kontext nur mit dem, was auch ein Browser hat; console.log landet in logged.
 */
function createBrowserLikeContext(logged) {
	return createContext({
		console: {
			...console,
			log: (...args) => logged.push(args.map(String).join(' ')),
		},
		performance: performance,
		URL: URL,
		TextEncoder: TextEncoder,
		TextDecoder: TextDecoder,
		setTimeout: setTimeout,
		clearTimeout: clearTimeout,
		queueMicrotask: queueMicrotask,
		structuredClone: structuredClone,
	});
}

async function runProbe(compilerCode) {
	const compilerContext = createBrowserLikeContext([]);
	runInContext(compilerCode, compilerContext);
	const compiler = compilerContext.bundled;
	compiler.initCompiler(readFileSync(join(runtimeDirectory, 'core-lib.jul'), 'utf8'));
	const runtime = readRuntime('runtime');
	const program = await compileProbe(compiler, { runtime: runtime });
	const testRun = await compileProbe(compiler, { runtime: runtime, testRuntime: readRuntime('test-runtime'), checkAssertions: true });
	if (!program || !testRun) {
		return;
	}
	const logged = [];
	runInContext(program.js, createBrowserLikeContext(logged));
	if (logged.join('\n') !== '42') {
		fail('Probe gibt nicht 42 aus, sondern:', logged.join('\n'));
		return;
	}
	const testModule = new SourceTextModule(testRun.js, { context: createBrowserLikeContext([]) });
	await testModule.link(() => {
		throw new Error('Der Testlauf im Browser importiert nichts.');
	});
	await testModule.evaluate();
	const testResults = [];
	testModule.namespace._runTests(result => testResults.push(result));
	if (testResults.length !== 1 || testResults[0].failure !== undefined) {
		fail('Test der Probe nicht bestanden:', JSON.stringify(testResults, undefined, 2));
		return;
	}

	const sizeKb = (Buffer.byteLength(compilerCode) / 1024).toFixed(0);
	console.log(`Browser-Bündel ok, Compiler ${sizeKb} kB minifiziert ohne TypeScript, Probe übersetzt und ausgeführt (Ausgabe 42, 1 Test bestanden)`);
}

function readRuntime(name) {
	return { js: readFileSync(join(runtimeDirectory, `${name}.bundle.js`), 'utf8'), filePath: `${name}.js` };
}

/**
 * @returns das Bundle, undefined bei Fehlern (schon ausgegeben)
 */
async function compileProbe(compiler, options) {
	const output = await compiler.compile(probeFiles, options);
	if (!output.bundle || Object.values(output.errors).some(errors => errors.some(error => compiler.errorInfos[error.code].severity === 'error'))) {
		fail('Probe im Browser-Bündel fehlgeschlagen:', JSON.stringify(output.errors, undefined, 2));
		return undefined;
	}
	return output.bundle;
}

function fail(...messages) {
	messages.forEach(message => console.error(message));
	process.exitCode = 1;
}
