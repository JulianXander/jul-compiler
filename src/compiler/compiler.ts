import { appendFileSync, chmodSync, writeFileSync, globSync, readFileSync, rmSync, statSync } from 'fs';
import { registerHooks } from 'module';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path';
import { RawSourceMap } from 'source-map';
import { fileURLToPath, pathToFileURL } from 'url';
import { format } from 'util';
import webpack from 'webpack';
import { emitToJs, getOutFilePath } from './emit-file.js';
import { shakeRuntime } from '../runtime/runtime-shaking.js';
import { _getLoadFailure, _runTests, _takeCoverageCounters, TestLocation, TestResult } from '../runtime/test-runtime.js';
import { CoverageTotals, FileCoverage, getCoverageTotals, getFileCoverage } from './coverage.js';
import { ParsedDocuments } from '../checker/checker.js';
import { CompilerError, CompilerErrorSeverity, CompilerErrorType, ErrorCode, errorInfos, Positioned } from '../compiler-errors.js';
import { hasBuildBlockingError, loadFile, ProjectHost } from './project-loader.js';
import { createFileSystemHost } from './node-host.js';
import type { Platform } from './module-resolver.js';
import { parseTodoComments, TodoComment } from '../parser/comment-directives.js';
import { ParsedFile } from '../syntax-tree.js';
import { changeExtension, Extension, isTestFilePath } from '../util.js';
import { executingDirectory, tryCreateDirectory } from '../node-util.js';

const runtimeFileName = 'runtime.js';
const testRuntimeFileName = 'test-runtime.js';
// Die Runtime des Compilers. Der Testlauf importiert sie direkt, der Build kopiert sie in den Out-Ordner.
const runtimeSourcePath = join(executingDirectory, 'runtime', runtimeFileName);
const testRuntimeSourcePath = join(executingDirectory, 'runtime', testRuntimeFileName);

/**
 * Ein Ziel des Builds mit Ausgabeordner, relativ zum Arbeitsverzeichnis aufgelöst.
 */
export interface BuildTarget {
	platform: Platform;
	outputFolderPath: string;
	cli: boolean;
}

/**
 * Prüft das Projekt einmal und baut dann jedes Ziel in seinen Ausgabeordner.
 */
export async function compileProject(
	entryFilePath: string,
	targets: BuildTarget[],
	checkOnly: boolean = false,
	warnUnknown: boolean = false,
	checkAssertions: boolean = false,
	// Hinweise mit ausgeben (--hints), sonst sieht sie nur der Editor.
	hints: boolean = false,
): Promise<void> {
	const startTime = performance.now();
	const renderer = new LiveRenderer();
	renderer.start(entryFilePath);
	//#region 1. cleanup out
	// Bei checkOnly entsteht kein Output, also auch nichts aufzuräumen.
	if (!checkOnly) {
		targets.forEach(target => {
			rmSync(target.outputFolderPath, { recursive: true, force: true });
		});
	}
	//#endregion 1. cleanup out

	//#region 2. load
	// Parst und checkt alle Dateien samt Abhängigkeiten, jede Endung - derselbe Weg wie im
	// Language Server (project-loader.ts). Der Host cacht die gelesenen Texte, Fehlerausgabe und
	// Emit bekommen sie von dort, ohne erneut zu lesen.
	renderer.startStep('compiling');
	// Einzelne Dateien sind kein eigener Checklisten-Schritt (das bleibt den großen Schritten wie
	// "compiling" und "bundling" vorbehalten), sondern nur die Detailanzeige neben dem laufenden
	// Schritt.
	const host: ProjectHost = {
		...createFileSystemHost({ warnUnknown: () => warnUnknown, reportBranchingFallback: hints, platforms: getPlatforms(targets) }),
		onParsed: parsed => renderer.updateDetail(parsed.filePath),
		// Der Checker blockiert den Event-Loop, der Frame-Timer kommt währenddessen nicht dran.
		onProgress: () => renderer.tick(),
	};
	const documents: ParsedDocuments = {};
	const entry = loadFile(entryFilePath, documents, host);
	//#endregion 2. load

	//#region 3. report errors
	const projectErrors = getProjectErrors(documents, entry === 'notFound' ? [entryFilePath] : []);
	const { hasError, summary } = reportErrors(documents, projectErrors, host, renderer, [], hints);
	// Fehler im Code halten den Build nicht auf, das Ergebnis tut an der Fehlerstelle irgendetwas.
	// Projektfehler schon: Ohne Einstieg gibt es nichts zu bauen, und bei gleichen Ausgabepfaden
	// überschriebe eine Datei die andere. Ebenso Fehler mit blocksBuild (zyklischer Import).
	if (hasError
		&& (checkOnly || projectErrors.length || hasBuildBlockingError(documents))) {
		renderer.finish([`${colorize('compiling failed', ConsoleColor.lightRed)} ${summary} ${durationSuffix(startTime)}`]);
		process.exitCode = 1;
		return;
	}
	if (checkOnly) {
		renderer.finish([`${colorize('check finished successfully', ConsoleColor.green)} ${summary} ${durationSuffix(startTime)}`]);
		return;
	}
	//#endregion 3. report errors

	//#region 4. build targets
	// Pfad und Größe je Bundle, damit ein unerwartet großes Bundle (z.B. ein versehentlich
	// mitgebündelter Import) sofort auffällt.
	const bundleLines: string[] = [];
	for (const target of targets) {
		const bundlePath = await buildTarget(target, entryFilePath, documents, host, checkAssertions, renderer);
		if (!bundlePath) {
			renderer.finish([`${colorize('bundling failed', ConsoleColor.lightRed)} ${summary} ${durationSuffix(startTime)}`]);
			process.exitCode = 1;
			return;
		}
		bundleLines.push(`${relative(process.cwd(), bundlePath)}  ${colorize(formatBytes(statSync(bundlePath).size), ConsoleColor.cyan)}`);
	}
	if (hasError) {
		process.exitCode = 1;
	}
	renderer.finish([
		`${hasError
			? colorize('build finished with errors', ConsoleColor.lightRed)
			: colorize('build finished successfully', ConsoleColor.green)} ${summary} ${durationSuffix(startTime)}`,
		...bundleLines,
	]);
	//#endregion 4. build targets
}

/**
 * Jede Plattform der Ziele einmal.
 */
function getPlatforms(targets: BuildTarget[]): Platform[] {
	return [...new Set(targets.map(target => target.platform))];
}

/**
 * Emittiert alle geladenen Dateien in den Ausgabeordner des Ziels, legt die zugeschnittene Runtime
 * dazu und bündelt. Emittiert wird je Ziel, weil die emittierten Dateien den Pfad der Runtime im
 * eigenen Ausgabeordner enthalten. Liefert den Pfad des Bundles, undefined, wenn das Bündeln
 * scheitert (die Fehler sind dann ausgegeben).
 */
async function buildTarget(
	target: BuildTarget,
	entryFilePath: string,
	documents: ParsedDocuments,
	host: ProjectHost,
	checkAssertions: boolean,
	renderer: LiveRenderer,
): Promise<string | undefined> {
	const { outputFolderPath, platform, cli } = target;
	const folderLabel = relative(process.cwd(), outputFolderPath);
	//#region emit
	renderer.startStep(`emitting ${folderLabel}`);
	const runtimeImportPath = resolve(join(outputFolderPath, runtimeFileName));
	const testRuntimeImportPath = resolve(join(outputFolderPath, testRuntimeFileName));
	let outFilePath: string | undefined;
	const usedRuntimeNames = new Set<string>();
	Object.values(documents).forEach(document => {
		const isEntry = document.filePath === entryFilePath;
		const emitted = emitFile(document, getSourceCode(host, document.filePath)!, outputFolderPath, runtimeImportPath, testRuntimeImportPath, documents, checkAssertions);
		emitted.runtimeNames.forEach(name => usedRuntimeNames.add(name));
		if (isEntry) {
			outFilePath = emitted.outFilePath;
		}
	});
	renderer.finishStep('done');
	//#endregion emit

	//#region copy runtime
	// Nur was die emittierten Dateien erreichen. Damit fällt der Rest auch im Bundle weg, ohne dass
	// webpack minimieren muss: Ein Minimizer arbeitete das ganze Bundle durch, samt großer
	// JSON-Importe.
	writeFileSync(runtimeImportPath, shakeRuntime(readFileSync(runtimeSourcePath, 'utf8'), usedRuntimeNames));
	//#endregion copy runtime

	//#region bundle
	renderer.startStep(`bundling ${folderLabel}`);
	const absoluteOutFilePath = resolve(outFilePath!);
	const absoluteFolderPath = resolve(outputFolderPath);
	const { error, stats } = await runWebpack({
		entry: absoluteOutFilePath,
		optimization: {
			minimize: false
		},
		devtool: 'source-map',
		module: {
			rules: [
				{
					// Übernimmt die Maps der emittierten Dateien in die des Bundles, sonst zeigte
					// bundle.js.map nur auf die Zwischendateien in out. Der Loader liegt beim Compiler,
					// nicht im Projekt, deshalb mit absolutem Pfad.
					test: /\.js$/,
					enforce: 'pre',
					loader: fileURLToPath(import.meta.resolve('source-map-loader')),
				},
			],
		},
		output: {
			path: absoluteFolderPath,
			filename: 'bundle.js',
			// Statt webpack:///src/x.jul: im Terminal klickbar, und der Debugger findet die Datei
			// ohne sourceMapPathOverrides.
			devtoolModuleFilenameTemplate: '[absolute-resource-path]',
		},
		plugins: [
			// Über webpack statt in der emittierten Einstiegsdatei: Ein Shebang dort müsste vor dem
			// Parsen wieder heraus, und das verschöbe deren Source Map um eine Zeile. BannerPlugin
			// läuft vor dem Erzeugen der Map des Bundles.
			// --enable-source-maps, weil setSourceMapsEnabled im Bundle selbst zu spät käme: Node
			// wendet Source Maps nur auf Module an, die danach geladen werden.
			...cli
				? [new webpack.BannerPlugin({ banner: '#!/usr/bin/env -S node --enable-source-maps', raw: true, entryOnly: true })]
				: [],
			// Wie onProgress beim Checken: webpack arbeitet großteils synchron.
			new webpack.ProgressPlugin(() => renderer.tick()),
		],
		target: platform === 'node' ? 'node' : 'web',
	});
	const failed = !!error || !!stats?.hasErrors();
	renderer.finishStep(failed ? 'failed' : 'done');
	if (failed) {
		console.error(error ?? stats?.compilation.errors);
		return undefined;
	}
	const bundlePath = join(absoluteFolderPath, 'bundle.js');
	if (cli) {
		chmodSync(bundlePath, 0o755);
	}
	return bundlePath;
	//#endregion bundle
}

/**
 * Ein Lauf von webpack als Promise. error ist ein Fehler von webpack selbst (etwa eine ungültige
 * Konfiguration), Fehler im gebündelten Code stehen in stats.
 */
function runWebpack(configuration: webpack.Configuration): Promise<{ error: Error | null; stats: webpack.Stats | undefined; }> {
	return new Promise(resolvePromise => {
		const bundler = webpack(configuration);
		bundler.run((error, stats) => {
			// Laut Doku nach jedem run, damit webpack Arbeit mit niedriger Priorität abschließt.
			bundler.close(() => {
				resolvePromise({ error: error, stats: stats });
			});
		});
	});
}

/**
 * Die Fehler aller Dateien, nicht nur die der ersten fehlerhaften (wie tsc), und die Abschlusszeile
 * des Schritts "compiling". Hinweise zählen nicht mit, sie sind keine Beanstandung.
 */
/**
 * Fehler, die keiner Stelle im Code gehören, sondern dem Projekt: eine nicht gefundene Datei oder
 * zwei Quellen mit derselben Ausgabedatei. file ist die Datei, unter der der Fehler gemeldet wird.
 */
interface ProjectError {
	file: string;
	message: string;
}

function getProjectErrors(documents: ParsedDocuments, notFoundPaths: string[]): ProjectError[] {
	return [
		...notFoundPaths.map(path => ({ file: path, message: `File not found: ${path}` })),
		...findOutputPathConflicts(Object.keys(documents)).map(conflict => ({
			file: conflict.sourceFilePaths[0]!,
			message: `Output file conflict: ${formatList(conflict.sourceFilePaths)} ${conflict.sourceFilePaths.length === 2 ? 'both' : 'all'} compile to ${conflict.outFilePath}. Rename one of them.`,
		})),
	];
}

function formatList(items: string[]): string {
	return items.length <= 2
		? items.join(' and ')
		: `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * Ausgabedateien, auf die mehr als eine Quelldatei fällt (etwa util.jul und util.ts, beide werden zu
 * util.js). Ohne diese Prüfung überschriebe die zuletzt emittierte Datei still die andere. Verglichen
 * wird ohne Unterscheidung von Groß- und Kleinschreibung, weil die Dateisysteme unter Windows und
 * macOS meist nicht unterscheiden. outFilePath ist relativ zum Out-Ordner, so wie die erste Quelle
 * ihn schreibt.
 */
export function findOutputPathConflicts(
	sourceFilePaths: string[],
): { outFilePath: string; sourceFilePaths: string[]; }[] {
	const groups = new Map<string, { outFilePath: string; sourceFilePaths: string[]; }>();
	sourceFilePaths.forEach(sourceFilePath => {
		const outFilePath = getOutFilePath(sourceFilePath, '');
		const key = outFilePath.toLowerCase();
		const group = groups.get(key);
		if (group) {
			group.sourceFilePaths.push(sourceFilePath);
		}
		else {
			groups.set(key, { outFilePath: outFilePath, sourceFilePaths: [sourceFilePath] });
		}
	});
	return [...groups.values()].filter(group => group.sourceFilePaths.length > 1);
}

function reportErrors(
	documents: ParsedDocuments,
	projectErrors: ProjectError[],
	host: ProjectHost,
	renderer: LiveRenderer,
	// Codes, die der Aufrufer selbst abdeckt: weder gemeldet noch Abbruchgrund.
	ignoredCodes: ErrorCode[] = [],
	// Hinweise sind für den Editor, der sie an der Stelle zeigt. In der Ausgabe gingen die
	// Beanstandungen darin unter, deshalb nur auf Wunsch (--hints), etwa für Werkzeuge ohne Editor.
	showHints: boolean = false,
): { hasError: boolean; errorCount: number; summary: string; } {
	// checked enthält die Parse-Fehler schon (das CheckResult kopiert syntax.errors), deshalb nicht
	// beide Listen.
	let errorCount = projectErrors.length;
	let warningCount = 0;
	let hintCount = 0;
	const formattedErrors = projectErrors.map(error => error.message);
	Object.values(documents).forEach(document => {
		const errors = (document.checked?.errors ?? document.syntax.errors)
			.filter(error => (showHints || errorInfos[error.code].severity !== 'hint')
				&& !ignoredCodes.includes(error.code));
		if (!errors.length) {
			return;
		}
		// Warnungen sagen etwas über den Code, machen das Ergebnis aber nicht unbrauchbar.
		errors.forEach(error => {
			const { severity } = errorInfos[error.code];
			if (severity === 'error') {
				errorCount++;
			}
			else if (severity === 'warning') {
				warningCount++;
			}
			else {
				hintCount++;
			}
		});
		formattedErrors.push(formatErrors(document.filePath, errors, host));
	});
	const hasError = errorCount > 0;
	renderer.finishStep(hasError ? 'failed' : 'done');
	// Mehrzeiliger, detaillierter Fehlertext gehört wie Warnungen ins Scrollback oberhalb des
	// Frames (siehe log()) - nur die kurze Statuszeile (mit Dauer) steht im Frame, analog zu
	// "build/check finished successfully" im Erfolgsfall.
	if (formattedErrors.length) {
		renderer.log(formattedErrors.join('\n'));
	}
	return {
		hasError: hasError,
		errorCount: errorCount,
		summary: formatSummary(
			Object.keys(documents).length,
			Object.values(documents).reduce((sum, document) => sum + document.lineCount, 0),
			errorCount,
			warningCount,
			hintCount),
	};
}

export interface TestProjectOptions {
	/**
	 * Nur diese Testdateien, relativ zum Arbeitsverzeichnis oder absolut.
	 */
	files?: string[];
	/**
	 * Nur die Tests, deren Name genau einer davon ist.
	 */
	names?: string[];
	/**
	 * Schreibt je Ereignis eine JSON-Zeile in diese Datei (TestReportEvent), für Werkzeuge wie den
	 * Test Explorer. Die Terminalausgabe bleibt unverändert.
	 */
	reportPath?: string;
	/**
	 * Siehe CheckOptions.warnUnknown. Default: aus, die CLI reicht den Wert der Config durch.
	 */
	warnUnknown?: boolean;
	/**
	 * Zählt, wie oft jedes Funktionsliteral der .jul-Dateien des Projekts lief (ohne *.test.jul und
	 * node_modules), und meldet die Quote in der Schlusszeile und als Report-Ereignis coverage.
	 */
	coverage?: boolean;
	/**
	 * Hinweise mit ausgeben (--hints), wie beim Build.
	 */
	hints?: boolean;
}

/**
 * Checkt alle *.test.jul unterhalb von rootFolder samt ihrer Importe und führt die Tests aus.
 * Anders als compileProject entsteht keine Datei: Das erzeugte JS wird aus dem Speicher geladen,
 * über Module-Hooks im laufenden Prozess. Die Testmodule importieren dabei dieselbe Test-Runtime
 * wie der Compiler, sonst sähe _runTests hier ein leeres Register.
 */
export async function testProject(
	rootFolder: string,
	// jul test läuft unter Node, die Importe in .ts/.js werden aber für alle Ziele geprüft wie im
	// Build. Die Ausgabeordner bleiben bei der Suche nach Tests außen vor.
	targets: BuildTarget[],
	{ files, names, reportPath, warnUnknown = false, coverage = false, hints = false }: TestProjectOptions = {},
): Promise<void> {
	const startTime = performance.now();
	const renderer = new LiveRenderer();
	const writeReport = reportPath
		? createTestReport(reportPath)
		: () => { };
	const outputFolderPaths = targets.map(target => target.outputFolderPath);
	const allTestFilePaths = findTestFiles(rootFolder, outputFolderPaths);
	let testFilePaths = allTestFilePaths;
	if (files) {
		const resolvedFiles = files.map(file => resolve(file));
		const unknownFiles = resolvedFiles.filter(file =>
			!allTestFilePaths.some(testFilePath => resolve(testFilePath) === file));
		if (unknownFiles.length) {
			throw new Error(`Not a *.test.jul file below ${rootFolder}: ${unknownFiles.join(', ')}`);
		}
		testFilePaths = allTestFilePaths.filter(testFilePath => resolvedFiles.includes(resolve(testFilePath)));
	}
	renderer.start(String(testFilePaths.length), 'test files');

	//#region load
	renderer.startStep('compiling');
	const host: ProjectHost = {
		...createFileSystemHost({ warnUnknown: () => warnUnknown, reportBranchingFallback: hints, platforms: getPlatforms(targets) }),
		onParsed: parsed => renderer.updateDetail(parsed.filePath),
		onProgress: () => renderer.tick(),
	};
	const documents: ParsedDocuments = {};
	const notFoundPaths = testFilePaths.filter(filePath => loadFile(filePath, documents, host) === 'notFound');
	//#endregion load

	//#region report errors
	// Fehler im Code halten den Lauf nicht auf, nur Projektfehler und Fehler mit blocksBuild (wie im
	// Build). Ein statisch
	// fehlschlagender Test (JUL5200) bleibt ungemeldet: Der Lauf führt ihn als fehlgeschlagen, samt
	// Argumentwerten, die statische Meldung wäre daneben doppelt.
	const projectErrors = getProjectErrors(documents, notFoundPaths);
	const { hasError, errorCount, summary } = reportErrors(documents, projectErrors, host, renderer, [ErrorCode.testFails], hints);
	if (projectErrors.length
		|| hasBuildBlockingError(documents)) {
		writeReport({ type: 'compileFailed', errors: getCompileErrors(documents, projectErrors, [ErrorCode.testFails]) });
		renderer.finish([`${colorize('compiling failed', ConsoleColor.lightRed)} ${summary} ${durationSuffix(startTime)}`]);
		process.exitCode = 1;
		return;
	}
	if (!testFilePaths.length) {
		writeReport({ type: 'finished', testCount: 0, failedCount: 0, skippedCount: 0 });
		renderer.finish([`${colorize('no *.test.jul files found', ConsoleColor.lightRed)} in ${rootFolder} ${durationSuffix(startTime)}`]);
		process.exitCode = 1;
		return;
	}
	//#endregion report errors

	//#region coverage load
	// Auch die Dateien, die kein Test importiert: Sie werden emittiert, aber nie geladen, und gehen
	// mit 0 in die Quote ein. Erst nach der Fehlerausgabe, die bleibt dieselbe wie ohne Coverage.
	const isCoveredFile = (filePath: string) =>
		coverage
		&& extname(filePath) === Extension.jul
		&& !isTestFilePath(filePath)
		&& !relative(rootFolder, filePath).split(/[\\/]/).some(segment => segment === '..' || segment === 'node_modules');
	if (coverage) {
		findJulFiles(rootFolder, outputFolderPaths)
			.filter(isCoveredFile)
			.forEach(filePath => {
				loadFile(filePath, documents, host);
			});
	}
	//#endregion coverage load

	//#region emit
	// Ausgabepfade neben der Quelldatei statt im Out-Ordner: Relative Importe untereinander lösen
	// dann wie gewohnt auf, und eingebundene .js/.ts-Dateien finden ihre Pakete in node_modules.
	const sources = new Map<string, { source: string; format: 'module' | 'json'; }>();
	const coverageIdsByPath = new Map<string, number[]>();
	Object.values(documents).forEach(document => {
		const isCovered = isCoveredFile(document.filePath);
		const { outFilePath, compiled, sourceMap, coverageIds } = emitToJs(document, getSourceCode(host, document.filePath)!, '', runtimeSourcePath, testRuntimeSourcePath, documents, { checkAssertions: true, coverage: isCovered });
		if (isCovered) {
			coverageIdsByPath.set(document.filePath, coverageIds);
		}
		sources.set(pathToFileURL(resolve(outFilePath)).href, {
			// Inline, der Testlauf schreibt nichts auf die Platte.
			source: sourceMap
				? appendSourceMapUrl(compiled, getInlineSourceMapUrl(sourceMap))
				: compiled,
			format: outFilePath.endsWith(Extension.json) ? 'json' : 'module',
		});
	});
	//#endregion emit

	//#region run
	renderer.startStep('testing');
	// Was Tests und importierte Dateien ausgeben (log), gehört wie die Testergebnisse ins
	// Scrollback über dem Frame. Direkt auf stdout geschrieben, zerrisse es den Frame.
	const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
	const logAboveFrame = (...args: unknown[]) => renderer.log(format(...args));
	console.log = console.info = console.warn = console.error = logAboveFrame;
	const hooks = registerHooks({
		resolve: (specifier, context, nextResolve) => {
			// Nur was im Speicher liegt, sonst normal auflösen. Gilt auch für einen Pfad ohne ./,
			// deshalb nicht nach der Form des Specifiers gefiltert.
			const url = URL.canParse(specifier)
				? specifier
				: context.parentURL && new URL(specifier, context.parentURL).href;
			if (url && sources.has(url)) {
				return { url: url, shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
		load: (url, context, nextLoad) => {
			const emitted = sources.get(url);
			if (emitted) {
				return { ...emitted, shortCircuit: true };
			}
			return nextLoad(url, context);
		},
	});
	let testCount = 0;
	let failedCount = 0;
	let skippedCount = 0;
	let loadFailedCount = 0;
	// Vor dem ersten import: Node wendet Source Maps nur auf Module an, die danach geladen werden.
	// Stacktraces aus Tests zeigen dann auf die .jul-Stelle.
	process.setSourceMapsEnabled(true);
	try {
		for (const testFilePath of testFilePaths) {
			// Registriert die Tests beim Import, ausgeführt werden sie erst danach gemeinsam. Ein
			// Fehler beim Laden (etwa ein verletztes assume auf oberster Ebene) betrifft nur diese
			// Datei, die übrigen laufen weiter.
			try {
				await import(pathToFileURL(resolve(changeExtension(testFilePath, Extension.js))).href);
			}
			catch (error) {
				loadFailedCount++;
				const { failure, failureLocation: rawFailureLocation } = _getLoadFailure(error);
				const failureLocation = toCwdRelativeLocation(rawFailureLocation);
				renderer.log(formatLoadFailure(testFilePath, failure, failureLocation));
				writeReport({
					type: 'loadFailed',
					file: resolve(testFilePath),
					failure: failure,
					failureLocation: toAbsoluteLocation(failureLocation),
				});
			}
		}
		({ testCount, failedCount, skippedCount } = _runTests(
			rawResult => {
				const result: TestResult = {
					...rawResult,
					...rawResult.failureLocation && { failureLocation: toCwdRelativeLocation(rawResult.failureLocation) },
				};
				renderer.log(formatTestResult(result));
				writeReport(toReportResult(result));
			},
			names));
	}
	finally {
		hooks.deregister();
		Object.assign(console, originalConsole);
	}
	let coverageTotals: CoverageTotals | undefined;
	if (coverage) {
		const counters = _takeCoverageCounters();
		const fileCoverages = [...coverageIdsByPath].map(([filePath, coverageIds]) =>
			getFileCoverage(documents[filePath]!, new Set(coverageIds), counters.get(filePath)));
		coverageTotals = getCoverageTotals(fileCoverages);
		writeReport(toReportCoverage(coverageTotals, fileCoverages));
	}
	writeReport({ type: 'finished', testCount: testCount, failedCount: failedCount, skippedCount: skippedCount });
	// Ohne Treffer wäre der Lauf sonst grün, ein Tippfehler im Namen fiele nicht auf.
	if (names !== undefined && !testCount) {
		renderer.finishStep('failed');
		renderer.finish([`${colorize(`no test named ${names.join(' or ')}`, ConsoleColor.lightRed)} - ${pluralize(skippedCount, 'test')} skipped ${durationSuffix(startTime)}`]);
		process.exitCode = 1;
		return;
	}
	const hasFailure = failedCount > 0 || loadFailedCount > 0;
	renderer.finishStep(hasFailure ? 'failed' : 'done');
	renderer.finish([`${formatTestSummary({
		testCount: testCount,
		failedCount: failedCount,
		skippedCount: skippedCount,
		loadFailedCount: loadFailedCount,
		errorCount: errorCount,
		coverage: coverageTotals,
	})} ${durationSuffix(startTime)}`]);
	if (hasFailure || hasError) {
		process.exitCode = 1;
	}
	//#endregion run
}

/**
 * Die Schlusszeile von jul test ohne Dauer.
 */
export function formatTestSummary(counts: {
	testCount: number;
	failedCount: number;
	skippedCount: number;
	loadFailedCount: number;
	/**
	 * Fehler im Code (ohne Warnungen und Hinweise).
	 */
	errorCount: number;
	/**
	 * Nur mit jul test --coverage.
	 */
	coverage?: CoverageTotals;
}): string {
	const { testCount, failedCount, skippedCount, loadFailedCount, errorCount, coverage } = counts;
	const hasFailure = failedCount > 0 || loadFailedCount > 0;
	const testSummary = [
		`- ${pluralize(testCount, 'test')}`,
		...failedCount ? [`${failedCount} failed`] : [],
		...skippedCount ? [`${skippedCount} skipped`] : [],
		...loadFailedCount ? [`${pluralize(loadFailedCount, 'file')} failed to load`] : [],
		...errorCount ? [pluralize(errorCount, 'error')] : [],
		...coverage ? [formatCoverage(coverage)] : [],
	].join(', ');
	// Bei Fehlern im Code kein "passed", auch wenn alle Tests grün sind: Wer die Zeile überfliegt
	// oder nach "passed" filtert, hielte den Lauf sonst für grün.
	return hasFailure
		? `${colorize('tests failed', ConsoleColor.lightRed)} ${testSummary}`
		: errorCount
			? `${colorize('tests finished with errors', ConsoleColor.lightRed)} ${testSummary}`
			: `${colorize('tests passed', ConsoleColor.green)} ${testSummary}`;
}

/**
 * Abgerundet, damit 100 % nur dasteht, wenn wirklich alles lief.
 */
function formatCoverage({ coveredCount, functionCount }: CoverageTotals): string {
	if (!functionCount) {
		return 'coverage - (0 functions)';
	}
	return `coverage ${Math.floor(coveredCount / functionCount * 100)} % (${coveredCount}/${functionCount} functions)`;
}

/**
 * Bestandene Tests grün, fehlgeschlagene rot samt Stelle, darunter eingerückt, was stattdessen
 * herauskam.
 */
export function formatTestResult(result: TestResult): string {
	if (result.failure === undefined) {
		return colorize(`✓ ${result.name}`, ConsoleColor.green);
	}
	return `${colorize(`✗ ${result.name}${formatTestLocation(result.location)}`, ConsoleColor.lightRed)}\n    ${result.failure}${formatTestLocation(result.failureLocation)}`;
}

/**
 * Eine Testdatei, die sich nicht laden ließ, wie ein fehlgeschlagener Test.
 */
export function formatLoadFailure(testFilePath: string, failure: string, failureLocation: TestLocation | undefined): string {
	return `${colorize(`✗ ${testFilePath} failed to load`, ConsoleColor.lightRed)}\n    ${failure}${formatTestLocation(failureLocation)}`;
}

function formatTestLocation(location: TestLocation | undefined): string {
	return location
		? ` (${location.file}:${location.row}:${location.column})`
		: '';
}

//#region test report

/**
 * Eine Zeile der Report-Datei von jul test --report. Pfade sind absolut, Positionen 1-basiert.
 */
export type TestReportEvent =
	| {
		type: 'result';
		/**
		 * Die Testdatei.
		 */
		file: string | undefined;
		name: string;
		location: TestLocation | undefined;
		failure: string | undefined;
		failureLocation: TestLocation | undefined;
		durationMs: number;
	}
	| {
		type: 'compileFailed';
		errors: (TestLocation & { message: string; })[];
	}
	| {
		/**
		 * Die Testdatei ließ sich nicht laden. Tests, die sie vor dem Fehler registriert hat, laufen
		 * trotzdem und melden eigene Ergebnisse.
		 */
		type: 'loadFailed';
		file: string;
		failure: string;
		failureLocation: TestLocation | undefined;
	}
	| ({
		/**
		 * Nur mit --coverage, vor finished. Dateien ohne instrumentiertes Funktionsliteral stehen
		 * trotzdem darin, mit ihren Zeilen.
		 */
		type: 'coverage';
		files: ReportFileCoverage[];
	} & CoverageTotals)
	| {
		type: 'finished';
		testCount: number;
		failedCount: number;
		skippedCount: number;
	};

/**
 * Eine Stelle ohne Datei, 1-basiert wie TestLocation.
 */
export interface ReportPosition {
	row: number;
	column: number;
}

/**
 * FileCoverage im Format des Reports: absoluter Pfad, 1-basiert.
 */
export interface ReportFileCoverage {
	file: string;
	functions: {
		name: string | undefined;
		start: ReportPosition;
		end: ReportPosition;
		count: number;
	}[];
	branchings: {
		start: ReportPosition;
		end: ReportPosition;
		/**
		 * Indizes in functions.
		 */
		arms: number[];
	}[];
	lines: {
		row: number;
		count: number;
	}[];
}

export function toReportCoverage(totals: CoverageTotals, files: readonly FileCoverage[]): TestReportEvent {
	const toStart = (range: Positioned): ReportPosition => ({ row: range.startRowIndex + 1, column: range.startColumnIndex + 1 });
	const toEnd = (range: Positioned): ReportPosition => ({ row: range.endRowIndex + 1, column: range.endColumnIndex + 1 });
	return {
		type: 'coverage',
		...totals,
		files: files.map(file => ({
			file: resolve(file.filePath),
			functions: file.functions.map(coveredFunction => ({
				name: coveredFunction.name,
				start: toStart(coveredFunction),
				end: toEnd(coveredFunction),
				count: coveredFunction.count,
			})),
			branchings: file.branchings.map(branching => ({
				start: toStart(branching),
				end: toEnd(branching),
				arms: branching.arms,
			})),
			lines: file.lines.map(line => ({ row: line.rowIndex + 1, count: line.count })),
		})),
	};
}

/**
 * Leert die Datei und liefert eine Funktion, die je Ereignis sofort eine Zeile anhängt. Bis zu
 * einem Absturz bleibt so jedes Ergebnis erhalten.
 */
export function createTestReport(reportPath: string): (event: TestReportEvent) => void {
	writeFileSync(reportPath, '');
	return event => {
		appendFileSync(reportPath, JSON.stringify(event) + '\n');
	};
}

export function toReportResult(result: TestResult): TestReportEvent {
	const location = toAbsoluteLocation(result.location);
	return {
		type: 'result',
		file: location?.file,
		name: result.name,
		location: location,
		failure: result.failure,
		failureLocation: toAbsoluteLocation(result.failureLocation),
		durationMs: result.durationMs,
	};
}

/**
 * Eine Stelle aus dem Stack (file-URL oder absoluter Pfad) relativ zum Arbeitsverzeichnis, wie die
 * Stellen, die der Emitter einsetzt.
 */
export function toCwdRelativeLocation(location: TestLocation | undefined): TestLocation | undefined {
	if (!location) {
		return undefined;
	}
	const path = location.file.startsWith('file://')
		? fileURLToPath(location.file)
		: location.file;
	return isAbsolute(path)
		? { ...location, file: relative(process.cwd(), path) }
		: location;
}

function toAbsoluteLocation(location: TestLocation | undefined): TestLocation | undefined {
	return location && { ...location, file: resolve(location.file) };
}

/**
 * Die Fehler, die einen Testlauf verhindern, wie reportErrors sie zählt, aber strukturiert.
 */
function getCompileErrors(
	documents: ParsedDocuments,
	projectErrors: ProjectError[],
	ignoredCodes: ErrorCode[],
): (TestLocation & { message: string; })[] {
	return [
		...projectErrors.map(error => ({ file: resolve(error.file), row: 1, column: 1, message: error.message })),
		...Object.values(documents).flatMap(document =>
			(document.checked?.errors ?? document.syntax.errors)
				.filter(error => errorInfos[error.code].severity === 'error'
					&& !ignoredCodes.includes(error.code))
				.map(error => ({
					file: resolve(document.filePath),
					row: error.startRowIndex + 1,
					column: error.startColumnIndex + 1,
					message: `JUL${error.code}: ${error.message}`,
				}))),
	];
}

//#endregion test report

//#region todo

/**
 * Listet die #TODO-Kommentare aller *.jul unterhalb von rootFolder, mit denselben Ausnahmen wie
 * findTestFiles. Die Positionen stehen im Format der Fehlerausgabe, das Terminals wie das von VS Code
 * als Link erkennen.
 */
export function listTodos(rootFolder: string, outputFolderPaths: string[]): void {
	const todos = findJulFiles(rootFolder, outputFolderPaths).flatMap(filePath => {
		const rows = readFileSync(filePath, 'utf8').split('\n');
		return parseTodoComments(rows).map(todo => ({
			filePath: relative(process.cwd(), filePath),
			todo: todo,
		}));
	});
	console.log(formatTodoList(todos));
}

export function formatTodoList(todos: readonly { filePath: string; todo: TodoComment; }[]): string {
	if (!todos.length) {
		return 'no #TODO comments found';
	}
	const lines = todos.map(({ filePath, todo }) => {
		const position = colorize(`${filePath}:${todo.rowIndex + 1}:${todo.columnIndex + 1}`, ConsoleColor.cyan);
		return todo.text
			? `${position}  ${todo.text}`
			: position;
	});
	const fileCount = new Set(todos.map(({ filePath }) => filePath)).size;
	lines.push(`${todos.length} ${todos.length === 1 ? 'TODO' : 'TODOs'} in ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`);
	return lines.join('\n');
}

//#endregion todo

/**
 * Relativ zum Arbeitsverzeichnis wie rootFolder selbst, damit die Pfade zu denen passen, die der
 * Loader für Importe bildet (join(sourceFolder, importedPath)). Ausgelassen werden node_modules,
 * die Ausgabeordner aller Ziele und Ordner mit . am Anfang (.git, .vscode), dort liegen keine eigenen Quellen.
 * Ordner mit . am Anfang lässt globSync von selbst aus. Ausgelassene Ordner betritt globSync gar
 * nicht erst - bei node_modules oder .git ist das der Großteil der Laufzeit.
 */
function findTestFiles(rootFolder: string, outputFolderPaths: string[]): string[] {
	return findFiles('**/*.test.jul', rootFolder, outputFolderPaths);
}

/**
 * Alle .jul-Dateien, mit denselben Ausnahmen wie findTestFiles.
 */
function findJulFiles(rootFolder: string, outputFolderPaths: string[]): string[] {
	return findFiles('**/*.jul', rootFolder, outputFolderPaths);
}

function findFiles(pattern: string, rootFolder: string, outputFolderPaths: string[]): string[] {
	return globSync(pattern, {
		cwd: rootFolder,
		exclude: ['node_modules', ...outputFolderPaths.map(outputFolderPath => relative(rootFolder, outputFolderPath))],
	})
		.map(relativePath => join(rootFolder, relativePath))
		.sort();
}

/**
 * Schreibt die Ausgabe einer geladenen, fehlerfreien Datei und liefert deren Pfad.
 */
function emitFile(
	parsed: ParsedFile,
	sourceCode: string,
	outputFolderPath: string,
	runtimeImportPath: string,
	testRuntimeImportPath: string,
	documents: ParsedDocuments,
	checkAssertions: boolean,
): { outFilePath: string; runtimeNames: string[]; } {
	const { outFilePath, compiled, sourceMap, runtimeNames } = emitToJs(parsed, sourceCode, outputFolderPath, runtimeImportPath, testRuntimeImportPath, documents, { checkAssertions: checkAssertions });
	const outDir = dirname(outFilePath);
	tryCreateDirectory(outDir);
	let js = compiled;
	if (sourceMap) {
		const mapFileName = basename(outFilePath) + '.map';
		writeFileSync(join(outDir, mapFileName), JSON.stringify(sourceMap));
		js = appendSourceMapUrl(js, mapFileName);
	}
	writeFileSync(outFilePath, js);
	return { outFilePath: outFilePath, runtimeNames: runtimeNames };
}

function appendSourceMapUrl(js: string, url: string): string {
	return `${js}\n//# sourceMappingURL=${url}\n`;
}

function getInlineSourceMapUrl(sourceMap: RawSourceMap): string {
	return `data:application/json;base64,${Buffer.from(JSON.stringify(sourceMap)).toString('base64')}`;
}

//#region rendering

// https://askubuntu.com/questions/558280/changing-colour-of-text-and-background-of-terminal
export enum ConsoleColor {
	// red = 31,
	green = 32,
	yellow = 33,
	// blue = 34,
	// purple = 35,
	cyan = 36,
	// lightGray = 37,
	// darkGrey = 90,
	lightRed = 91,
	// lightBlue = 94,
	// lightCyan = 96,
}

/**
 * Anzeigenamen der Fehlerkategorien für die Konsolenausgabe.
 * Als Record über CompilerErrorType, damit eine neue Kategorie hier einen Compile-Fehler erzwingt.
 */
const errorTypeLabels: { [Type in CompilerErrorType]: string; } = {
	syntax: 'Syntax',
	semantic: 'Semantic',
	type: 'Type',
};

const errorSeverityLabels: { [Severity in CompilerErrorSeverity]: string; } = {
	error: 'Error',
	warning: 'Warning',
	hint: 'Hint',
};

/**
 * Farbe je Fehler-Schweregrad für die Konsolenausgabe.
 * Als Record über CompilerErrorSeverity, damit eine neue Stufe hier einen Compile-Fehler erzwingt.
 */
const errorSeverityColors: { [Severity in CompilerErrorSeverity]: ConsoleColor; } = {
	error: ConsoleColor.lightRed,
	warning: ConsoleColor.yellow,
	hint: ConsoleColor.green,
};

/**
 * Formatiert Fehler für die Konsolenausgabe.
 * Row/Column sind intern 0-basiert (Array-Indizes), für die Ausgabe 1-basiert wie in Editoren.
 * Position steht sowohl am Ende der ersten Zeile als auch in der `-->`-Zeile: bei kurzen
 * Meldungen wäre das Dopplung, aber die mehrzeiligen, verschachtelten Ketten liegen oft 5+
 * Zeilen von der `-->`-Zeile entfernt - ohne Wiederholung liesse die Kopfzeile allein keinen
 * Rückschluss auf die Stelle zu (Session 2026-09-10). Am Zeilenende statt davor, damit die
 * eigentliche Meldung zuerst lesbar ist.
 * `relatedInformation` bekommt keine eigene `-->`-Zeile - ihre Position steckt in der Lage der
 * Markierung selbst, das Label steht direkt hinter dem Marker der zugehörigen Quellzeile.
 */
export function formatErrors(
	filePath: string,
	errors: CompilerError[],
	/**
	 * Liefert den Quelltext für den Ausschnitt, auch den der Datei aus relatedInformation.
	 */
	host: ProjectHost,
): string {
	return errors.map(error => {
		const { type, severity } = errorInfos[error.code];
		const severityColor = errorSeverityColors[severity];
		const errorLabel = colorize(errorTypeLabels[type] + errorSeverityLabels[severity], severityColor);
		const errorCode = colorize(`JUL${error.code}`, severityColor);
		const position = colorize(`${filePath}:${error.startRowIndex + 1}:${error.startColumnIndex + 1}`, ConsoleColor.cyan);
		// Position steht hier zusätzlich zur `-->`-Zeile unten - bei den mehrzeiligen,
		// verschachtelten Ketten (elaborateDictionaryLiteralError-Nachfolger) liegen oft 5+
		// Zeilen dazwischen, die Kopfzeile allein liesse dann keinen Rückschluss auf die Stelle
		// zu. Redundanz ist hier bewusst in Kauf genommen (Session 2026-09-10). Steht am Ende der
		// ersten Zeile (nicht davor), damit die Meldung selbst zuerst lesbar ist.
		const [firstMessageLine, ...restMessageLines] = error.message.split('\n');
		const mainLine = [
			`${errorLabel} ${errorCode}: ${firstMessageLine} ${position}`,
			...restMessageLines,
		].join('\n');
		const related = error.relatedInformation;
		const relatedFilePath = related?.filePath ?? filePath;
		const spans: { positioned: Positioned; label: string | undefined; filePath: string; }[] = [
			{ positioned: error, label: undefined, filePath },
		];
		if (related) {
			spans.push({ positioned: related, label: related.message, filePath: relatedFilePath });
		}
		// Nach Zeile sortiert, damit relatedInformation vor oder nach der Hauptstelle erscheint,
		// je nachdem, was im Quelltext zuerst steht.
		spans.sort((a, b) => a.positioned.startRowIndex - b.positioned.startRowIndex);
		const gutterWidth = Math.max(...spans.map(span => (span.positioned.endRowIndex + 1).toString().length));
		const lines = [
			mainLine,
			` --> ${colorize(`${filePath}:${error.startRowIndex + 1}:${error.startColumnIndex + 1}`, ConsoleColor.cyan)}`,
			`${' '.repeat(gutterWidth)} |`,
		];
		for (const span of spans) {
			lines.push(...formatSpanLines(getSourceLines(host, span.filePath), span.positioned, span.label, gutterWidth));
		}
		return lines.join('\n');
	}).join('\n');
}

function getSourceCode(host: ProjectHost, filePath: string): string | undefined {
	const readResult = host.readSource(filePath);
	return readResult.type === 'code'
		? readResult.code
		: undefined;
}

/**
 * Ohne Quelltext (nicht gefunden, übersprungen) keine Zeilen, der Ausschnitt bleibt dann leer.
 */
function getSourceLines(host: ProjectHost, filePath: string): string[] {
	return getSourceCode(host, filePath)?.split('\n') ?? [];
}

/**
 * JUL-Quellcode ist tabseingerückt (CLAUDE.md), Tabs stehen aber nur am Zeilenanfang - reine
 * Zeichenbreite von 1 pro Tab reicht deshalb nicht: das Terminal expandiert jeden Tab auf mehrere
 * Spalten, die interne Spaltenposition (1 Zeichen = 1 Spalte) läuft dann dem sichtbaren Text
 * davon. `visualColumn` rechnet eine Roh-Spaltenposition in die sichtbare Spalte um, `expandTabs`
 * macht dasselbe für die dargestellte Zeile.
 */
const tabWidth = 2; // editor.tabSize der vscode-Extension (package.json)
function expandTabs(line: string): string {
	return line.replaceAll('\t', ' '.repeat(tabWidth));
}
function visualColumn(line: string, columnIndex: number): number {
	let column = 0;
	for (let i = 0; i < columnIndex; i++) {
		column += line[i] === '\t' ? tabWidth : 1;
	}
	return column;
}

/**
 * Quellcode-Zeilen mit Markierung (Rust-Stil): einzeilige Spans bekommen `^^^^^` unter der
 * exakten Spaltenbreite, das optionale Label direkt dahinter. Mehrzeilige Spans bekommen die
 * volle Klammerung mit `|`-Verbindern am linken Rand wie bei rustc.
 */
function formatSpanLines(
	sourceLines: string[],
	positioned: Positioned,
	label: string | undefined,
	gutterWidth: number,
): string[] {
	const startLine = sourceLines[positioned.startRowIndex];
	if (startLine === undefined) {
		return [];
	}
	const pad = (lineNumber: number) => lineNumber.toString().padStart(gutterWidth, ' ');
	const blankGutter = ' '.repeat(gutterWidth);
	const labelSuffix = label ? ` ${label}` : '';
	if (positioned.endRowIndex === positioned.startRowIndex) {
		const startColumn = visualColumn(startLine, positioned.startColumnIndex);
		const endColumn = visualColumn(startLine, positioned.endColumnIndex);
		const markerLength = Math.max(1, endColumn - startColumn);
		const marker = '^'.repeat(markerLength) + labelSuffix;
		return [
			`${colorize(pad(positioned.startRowIndex + 1), ConsoleColor.cyan)} | ${expandTabs(startLine)}`,
			`${blankGutter} | ${' '.repeat(startColumn)}${colorize(marker, ConsoleColor.lightRed)}`,
		];
	}
	// Mehrzeiliger Span: Start- und Endzeile bekommen je eine Markierungszeile, die
	// Zwischenzeilen nur den "| |"-Verbinder am linken Rand. Die Markierungszeilen müssen exakt
	// dieselbe Präfixbreite wie die zugehörige Inhaltszeile haben ("|   " bzw. "| | "), sonst
	// verschiebt sich das "^" um eine Spalte gegenüber dem Zeichen, das es markieren soll.
	const resultLines: string[] = [
		`${colorize(pad(positioned.startRowIndex + 1), ConsoleColor.cyan)} |   ${expandTabs(startLine)}`,
		`${blankGutter} |   ${colorize('_'.repeat(visualColumn(startLine, positioned.startColumnIndex)) + '^', ConsoleColor.lightRed)}`,
	];
	const connectorPipe = colorize('|', ConsoleColor.lightRed);
	for (let row = positioned.startRowIndex + 1; row <= positioned.endRowIndex; row++) {
		const line = sourceLines[row];
		if (line === undefined) {
			continue;
		}
		resultLines.push(`${colorize(pad(row + 1), ConsoleColor.cyan)} | ${connectorPipe} ${expandTabs(line)}`);
		if (row === positioned.endRowIndex) {
			// endColumnIndex ist exklusiv, der Caret gehört unter das letzte Zeichen des Spans.
			const lastColumn = positioned.endColumnIndex > 0
				? visualColumn(line, positioned.endColumnIndex - 1)
				: 0;
			const marker = `${'_'.repeat(lastColumn)}^${labelSuffix}`;
			resultLines.push(`${blankGutter} | ${connectorPipe} ${colorize(marker, ConsoleColor.lightRed)}`);
		}
	}
	return resultLines;
}

function formatMs(durationMs: number): string {
	return durationMs < 1000
		? `${durationMs.toFixed(0)}ms`
		: `${(durationMs / 1000).toFixed(2)}s`;
}

/**
 * Kurzfassung für die Abschlusszeile, z.B. "- 3 files, 120 lines, 2 warnings". Fehler, Warnungen
 * und Hinweise erscheinen nur, wenn es welche gibt, damit die Erfolgszeile im Normalfall kurz
 * bleibt. Hinweise werden nur mit --hints gezählt.
 */
function formatSummary(fileCount: number, lineCount: number, errorCount: number, warningCount: number, hintCount: number): string {
	const parts = [pluralize(fileCount, 'file'), pluralize(lineCount, 'line')];
	if (errorCount) {
		parts.push(pluralize(errorCount, 'error'));
	}
	if (warningCount) {
		parts.push(pluralize(warningCount, 'warning'));
	}
	if (hintCount) {
		parts.push(pluralize(hintCount, 'hint'));
	}
	return `- ${parts.join(', ')}`;
}

function pluralize(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Dezimale Einheiten (1 kB = 1000 B) wie bei esbuild und Vite.
 */
function formatBytes(byteCount: number): string {
	return byteCount < 1000
		? `${byteCount} B`
		: `${(byteCount / 1000).toFixed(1)} kB`;
}

/**
 * Dauer seit startTime, in Klammern und cyan - das Suffix, das sowohl je Checklisten-Schritt
 * (LiveRenderer.finishStep) als auch an den Abschlusszeilen in compileProject angehängt wird.
 */
function durationSuffix(startTime: number): string {
	return colorize(`(${formatMs(performance.now() - startTime)})`, ConsoleColor.cyan);
}


export function colorize(text: any, color: ConsoleColor): string {
	if (!process.stdout.isTTY) {
		return String(text);
	}
	return `\x1b[${color}m${text}\x1b[0m`;
}

const logoLines = [
	'        ▄▄▄▄    ▄▄▄▄',
	'        ████    ████',
	'        ████    ████',
	'        ████    ████',
	'████▄  ▄████▄  ▄████▄',
	'▝███████████████████████████',
	'  ▔x▀▀▀▀x  x▀▀▀▀x  x▀▀▀▀▀▀▀▀',
];
const logoWidth = Math.max(...logoLines.map(line => line.length));

/**
 * "Oberes Viertel"-Blockzeichen (U+1FB82) fehlt in vielen Terminal-Fonts, weil es erst mit
 * Unicode 13 im Legacy-Computing-Block nachgereicht wurde. Ersatz: das überall vorhandene
 * komplementäre Zeichen ▆ (unteres Dreiviertel, U+2586) mit Reverse-Video (SGR 7) umgekehrt -
 * dadurch tauschen Vorder- und Hintergrund, ohne dass die Terminal-Hintergrundfarbe bekannt sein
 * muss. `x` in logoLines ist der Platzhalter dafür.
 */
const upperQuarterBlock = '\x1b[7m▆\x1b[27m';
const spinnerCharacters = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const spinnerFrameMs = 100;

//#region Farbwelle

/**
 * Über das Logo wandert diagonal ein heller Streifen auf der Grundfarbe. Die Position eines
 * Zeichens zählt die Zeile doppelt, weil Terminalzellen etwa doppelt so hoch wie breit sind -
 * sonst wäre die Diagonale zu steil.
 */
type Rgb = readonly [number, number, number];
const waveBaseColor: Rgb = [230, 200, 0];
const waveHighlightColor: Rgb = [255, 250, 180];
/** Zellen pro Sekunde */
const waveSpeed = 35;
/**
 * Abstand zweier Streifen in Zellen: genau die diagonale Ausdehnung des Logos (siehe
 * waveIntensity), damit der nächste Streifen oben links einsetzt, wenn der vorige unten rechts
 * austritt - ohne Pause dazwischen.
 */
const wavePeriod = logoWidth + 2 * logoLines.length;
/** Standardabweichung der Glockenkurve, die den Streifen formt, in Zellen */
const waveWidth = 4;
const waveFrameMs = 40;

/**
 * 0 = Grundfarbe, 1 = Mitte des Streifens.
 */
function waveIntensity(column: number, row: number, elapsedMs: number): number {
	const position = column + 2 * row;
	const offset = position - waveSpeed * elapsedMs / 1000;
	const wrapped = ((offset % wavePeriod) + wavePeriod) % wavePeriod;
	// Abstand zur nächstgelegenen Streifenmitte, egal ob davor oder dahinter
	const distance = Math.min(wrapped, wavePeriod - wrapped);
	return Math.exp(-(distance ** 2) / (2 * waveWidth ** 2));
}

function mixColor(intensity: number): Rgb {
	return waveBaseColor.map((base, i) =>
		Math.round(base + (waveHighlightColor[i]! - base) * intensity)) as unknown as Rgb;
}

/**
 * Vordergrundfarbe passend zur Farbtiefe des Terminals: Truecolor, sonst der 6x6x6-Würfel der
 * 256er-Palette, sonst nur Gelb und helles Gelb.
 */
function foregroundCode(intensity: number, colorDepth: number): string {
	if (colorDepth < 8) {
		return intensity > 0.5 ? '\x1b[93m' : '\x1b[33m';
	}
	const [r, g, b] = mixColor(intensity);
	if (colorDepth >= 24) {
		return `\x1b[38;2;${r};${g};${b}m`;
	}
	const toCube = (value: number) => Math.round(value / 255 * 5);
	return `\x1b[38;5;${16 + 36 * toCube(r) + 6 * toCube(g) + toCube(b)}m`;
}

/**
 * elapsedMs undefined zeichnet das ruhende Logo, einheitlich in der Grundfarbe der Welle.
 */
function renderLogoLine(row: number, elapsedMs: number | undefined, colorDepth: number): string {
	const line = logoLines[row]!.padEnd(logoWidth, ' ');
	let result = '';
	for (let column = 0; column < line.length; column++) {
		const character = line[column]!;
		if (character === ' ') {
			result += ' ';
			continue;
		}
		const intensity = elapsedMs === undefined ? 0 : waveIntensity(column, row, elapsedMs);
		result += foregroundCode(intensity, colorDepth)
			+ (character === 'x' ? upperQuarterBlock : character);
	}
	return result + '\x1b[39m';
}

//#endregion Farbwelle

/**
 * Zeichnet während eines Compile-Laufs einen Frame mit dem Logo links und einer daneben
 * wachsenden Häkchen-Liste. Checklisten-Einträge sind nur die großen Schritte ("compiling",
 * "bundling"); einzelne kompilierte Dateien sind kein eigener Schritt, sondern nur ein
 * Status-Detail neben dem laufenden Schritt (siehe updateDetail) - sonst würde die Liste bei
 * vielen Dateien unübersichtlich wachsen. Nur die aktuell laufende Zeile wird per Spinner
 * überschrieben. Im nicht-interaktiven Fall (kein TTY, z.B. CI/Umleitung) degradiert das auf
 * einfache, sequentielle Zeilen ohne Logo/Cursor-Codes, weil ANSI-Cursorbewegung dort nicht
 * sinnvoll ist.
 */
export class LiveRenderer {
	private readonly isTty = !!process.stdout.isTTY;
	private entryLine = '';
	private readonly doneSteps: string[] = [];
	private currentStepLabel: string | undefined;
	private currentDetail: string | undefined;
	private currentStepStartTime = 0;
	// getColorDepth gibt es nur an echten TTY-Streams, nicht an einem nachträglich als TTY
	// markierten Stream (z.B. im Test) - dann bleibt es bei den 16 Grundfarben.
	private readonly colorDepth = this.isTty ? process.stdout.getColorDepth?.() ?? 4 : 1;
	/**
	 * Animationszeit statt Wanduhr: rückt je Frame höchstens um einen Frame-Takt vor. Bleibt ein
	 * Frame aus, weil synchrone Arbeit den Event-Loop blockiert, steht die Welle kurz still, statt
	 * danach um die ganze Pause weiterzuspringen.
	 */
	private animationMs = 0;
	private lastFrameTime = performance.now();
	private spinnerTimer: NodeJS.Timeout | undefined;
	private animationFinished = false;
	private frameHeight = 0;

	start(entry: string, kind: 'entry file' | 'test files' = 'entry file'): void {
		this.entryLine = `${kind}: ${entry}`;
		if (!this.isTty) {
			console.log(`Compiler started with ${kind} ${entry} ...`);
			return;
		}
		this.spinnerTimer = setInterval(() => {
			this.render();
		}, waveFrameMs);
		this.render();
	}

	startStep(label: string): void {
		this.currentStepLabel = label;
		this.currentDetail = undefined;
		this.currentStepStartTime = performance.now();
		if (!this.isTty) {
			console.log(`${label} ...`);
			return;
		}
		this.render();
	}

	/**
	 * Aktualisiert die Detailanzeige neben dem laufenden Schritt (z.B. die aktuell kompilierte
	 * Datei), ohne einen eigenen Checklisten-Eintrag zu erzeugen.
	 */
	updateDetail(detail: string): void {
		this.currentDetail = detail;
		if (!this.isTty) {
			console.log(`${this.currentStepLabel} ${detail} ...`);
			return;
		}
		this.render();
	}

	/**
	 * Aus laufender synchroner Arbeit heraus aufrufbar, beliebig oft: zeichnet nur, wenn seit dem
	 * letzten Frame ein Frame-Takt vergangen ist.
	 */
	tick(): void {
		if (this.isTty
			&& !this.animationFinished
			&& performance.now() - this.lastFrameTime >= waveFrameMs) {
			this.render();
		}
	}

	finishStep(status: 'done' | 'failed'): void {
		const label = this.currentStepLabel;
		const duration = durationSuffix(this.currentStepStartTime);
		this.currentStepLabel = undefined;
		this.currentDetail = undefined;
		if (!this.isTty || !label) {
			return;
		}
		const icon = status === 'done' ? colorize('✓', ConsoleColor.green) : colorize('✗', ConsoleColor.lightRed);
		this.doneSteps.push(`${icon} ${label} ${duration}`);
		this.render();
	}

	/**
	 * Für Ausgaben, die dauerhaft im Scrollback stehen bleiben sollen (z.B. Warnungen), während
	 * der Live-Frame darunter weiterläuft.
	 */
	log(text: string): void {
		// Über stdout statt console.log: testProject leitet console.log während des Testlaufs
		// hierher um.
		if (!this.isTty) {
			process.stdout.write(text + '\n');
			return;
		}
		this.erase();
		process.stdout.write(text + '\n');
		// erase() hat den alten Frame bereits gelöscht - frameHeight zurücksetzen, sonst würde
		// render() gleich erneut (mit der alten Höhe) nach oben löschen und dabei den gerade
		// gedruckten Text mit abschneiden.
		this.frameHeight = 0;
		this.render();
	}

	stop(): void {
		if (this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
			// Letzter Frame mit ruhendem Logo, sonst bliebe die Welle an einer zufälligen Stelle
			// stehen.
			this.animationFinished = true;
			this.render();
		}
	}

	/**
	 * Beendet den Live-Frame: die übergebenen Abschlusszeilen (Erfolgs-/Fehlermeldung, Dauer)
	 * werden noch in denselben Frame aufgenommen, direkt unter der Checkliste rechts neben dem
	 * Logo (bzw. darunter, sobald das Logo aufgebraucht ist) - nicht als separate Ausgabe danach.
	 */
	finish(lines: string[]): void {
		this.stop();
		if (!this.isTty) {
			for (const line of lines) {
				console.log(line);
			}
			return;
		}
		for (const line of lines) {
			this.doneSteps.push(...line.split('\n'));
		}
		this.render();
	}

	private buildLines(): string[] {
		const now = performance.now();
		// Zwei Takte statt einem, damit das übliche Nachgehen des Timers die Welle nicht bremst.
		this.animationMs += Math.min(now - this.lastFrameTime, 2 * waveFrameMs);
		this.lastFrameTime = now;
		const elapsedMs = this.animationMs;
		const checklist = [this.entryLine, ...this.doneSteps];
		if (this.currentStepLabel) {
			const spinnerIndex = Math.floor(elapsedMs / spinnerFrameMs);
			const spinnerChar = spinnerCharacters[spinnerIndex % spinnerCharacters.length];
			const detailSuffix = this.currentDetail ? ` (${this.currentDetail})` : '';
			checklist.push(`${spinnerChar} ${this.currentStepLabel}${detailSuffix} ...`);
		}
		const rowCount = Math.max(logoLines.length, checklist.length);
		const lines: string[] = [];
		for (let i = 0; i < rowCount; i++) {
			const checklistPart = checklist[i] ?? '';
			if (i < logoLines.length) {
				const logoPart = renderLogoLine(i, this.animationFinished ? undefined : elapsedMs, this.colorDepth);
				lines.push(checklistPart ? `${logoPart}  ${checklistPart}` : logoPart);
			}
			else {
				lines.push(checklistPart);
			}
		}
		return lines;
	}

	private erase(): void {
		if (this.frameHeight > 0) {
			process.stdout.write(`\x1b[${this.frameHeight}A\x1b[0J`);
		}
	}

	private render(): void {
		const lines = this.buildLines();
		const eraseSequence = this.frameHeight > 0 ? `\x1b[${this.frameHeight}A\x1b[0J` : '';
		// Synchronized Output (DEC 2026): das Terminal zeigt Löschen und Neuzeichnen als einen
		// Frame an, sonst flackert das Logo bei jedem Farbwechsel. Terminals ohne Unterstützung
		// ignorieren die Sequenz.
		process.stdout.write(`\x1b[?2026h${eraseSequence}${lines.join('\n')}\n\x1b[?2026l`);
		this.frameHeight = lines.length;
	}
}

//#endregion rendering