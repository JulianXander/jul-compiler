import type typescript from 'typescript';
import { Mapping, RawSourceMap, SourceMapConsumer, SourceMapGenerator } from 'source-map';
import { ParsedDocuments } from '../checker/checker.js';
import { CompilerError, ErrorCode } from '../compiler-errors.js';
import { getForeignImports, getPositionFromTsNode } from '../parser/typescript-parser.js';
import { basename, dirname, extname, join, relative } from '../path-util.js';
import { shakeRuntime } from '../runtime/runtime-shaking.js';
import type { _getLoadFailure, _runTests, _takeCoverageCounters, LoadFailure } from '../runtime/test-runtime.js';
import { getTypeScript } from '../typescript-module.js';
import { emitToJs, isForeignModule } from './emit-file.js';
import { SourceMapping } from './emitter.js';
import { createModuleResolver, ModuleResolver, Platform, ResolverHost } from './module-resolver.js';
import { changeExtension, Extension } from '../util.js';

/**
 * Bündelt geladene, fehlerfreie Dateien samt allem, was sie importieren, in ein Skript bzw.
 * ES-Modul. Ohne Dateisystem: Gelesen wird über den Host, das Ergebnis schreibt der Aufrufer.
 *
 * Aufbau des Bundles:
 * - node: externe Importe (npm-Pakete, Node-Module) als import am Anfang, das Bundle ist ein
 *   ES-Modul. browser: alles in einer Funktion mit 'use strict', die sofort läuft. Im Testmodus
 *   immer ein ES-Modul.
 * - die Runtime, auf Wunsch zugeschnitten auf die Namen, die die JUL-Module verwenden. Im Testmodus
 *   dahinter die Test-Runtime.
 * - fremde Module (.ts, .js, bei browser auch npm-Pakete) je als Modulfunktion, nach CommonJS
 *   übersetzt. $$require(id) ruft sie beim ersten Zugriff auf und merkt sich ihre Exporte.
 * - JUL-Module (.jul, .json, .yaml) in Importreihenfolge, jedes in einem eigenen Block, der seinen
 *   Wert in var $$m<id> ablegt (siehe EmitOptions.bundle).
 * - Testmodus: die Exporte für den Lauf (TestBundleExports).
 *
 * Die Reihenfolge ist die Nachordnung der Tiefensuche ab den Einstiegen, in ihrer Reihenfolge: Jedes
 * Modul steht nach allem, was es importiert. Ein fremdes Modul läuft, wenn ein Block es anfordert, ein
 * fremder Einstieg an seiner Stelle. Ein fremdes Modul, das ein JSON-Modul importiert, läuft also
 * erst nach dessen Block.
 */

export interface RuntimeSource {
	/**
	 * runtime.bundle.js bzw. test-runtime.bundle.js des Compilers: ohne export und import
	 * (removeModuleSyntax), ungeschnitten.
	 */
	js: string;
	/**
	 * Der Pfad von runtime.js bzw. test-runtime.js, auf den sich die Map bezieht.
	 */
	filePath: string;
	/**
	 * Die Map von runtime.js auf runtime.ts. Ohne sie zeigt die Map des Bundles nicht in die Runtime.
	 */
	sourceMap?: RawSourceMap;
}

export interface BundleOptions {
	/**
	 * Die Dateien, die laufen, in dieser Reihenfolge, jede mit allem, was sie importiert. Was schon
	 * gelaufen ist, läuft nicht noch einmal.
	 */
	entryFilePaths: string[];
	documents: ParsedDocuments;
	host: ResolverHost;
	platform: Platform;
	/**
	 * Mit Shebang in der ersten Zeile, nur für node.
	 */
	cli: boolean;
	checkAssertions: boolean;
	runtime: RuntimeSource;
	/**
	 * Runtime und Test-Runtime auf die Namen zuschneiden, die die Module verwenden (shakeRuntime).
	 * Braucht TypeScript, das der Playground nur für .ts-Dateien lädt.
	 */
	shakeRuntime: boolean;
	/**
	 * Testmodus, ohne ihn ein Programm.
	 */
	test?: TestBundleOptions;
	/**
	 * Der Pfad, unter den der Aufrufer das Bundle schreibt, für file in der Map.
	 */
	bundleFilePath: string;
}

/**
 * Der Testmodus: Die Einstiege sind Testdateien, das Bundle ist ein ES-Modul mit den Exporten in
 * TestBundleExports. Ein Fehler beim Laden trifft nur die Einstiege, die das gescheiterte Modul
 * importieren, wie bei einzeln geladenen ES-Modulen: Jeder Block läuft in try, ein Modul, dessen
 * Abhängigkeit gescheitert ist, läuft nicht und übernimmt ihren Fehler.
 */
export interface TestBundleOptions {
	runtime: RuntimeSource;
	/**
	 * Die JUL-Module, die mit Zählern für die Coverage emittiert werden. Eines, das kein Einstieg
	 * erreicht, emittiert der Bundler nur für seine Ids und lässt es aus dem Bundle: Es läuft nie,
	 * seine Literale zählen mit 0.
	 */
	coveredFilePaths: string[];
}

/**
 * Was ein Bundle im Testmodus exportiert. Die Funktionen sind die der Test-Runtime im Bundle, bei
 * der sich die Tests beim Laden registriert haben.
 */
export interface TestBundleExports {
	_runTests: typeof _runTests;
	_getLoadFailure: typeof _getLoadFailure;
	_takeCoverageCounters: typeof _takeCoverageCounters;
	/**
	 * Je Einstieg der Fehler beim Laden, undefined, wenn er geladen wurde.
	 */
	$$loadFailures: [filePath: string, failure: LoadFailure | undefined][];
}

const testBundleExportNames = ['_runTests', '_getLoadFailure', '_takeCoverageCounters'];
/**
 * Was das Bundle im Testmodus außer den Exporten aus der Test-Runtime selbst aufruft.
 */
const testBundleRuntimeNames = [...testBundleExportNames, '_catchLoadFailure'];

export type BundleResult =
	| {
		type: 'bundle';
		js: string;
		sourceMap: RawSourceMap;
		/**
		 * Im Testmodus je Modul aus coveredFilePaths, in deren Reihenfolge, die Ids der gezählten
		 * Literale (siehe EmitOptions.coverage).
		 */
		coverageIds: Map<string, number[]>;
	}
	| { type: 'errors'; errors: BundleError[]; };

/**
 * Ein Fehler, den erst das Bündeln findet: in einem npm-Paket (das der Loader nicht lädt) oder
 * etwas, das sich in einer Modulfunktion nicht abbilden lässt. Imports aus lokalem Code, die sich
 * nicht auflösen lassen, meldet schon der Loader, mit denselben Codes.
 */
export interface BundleError extends CompilerError {
	filePath: string;
}

/**
 * Worauf ein Import aus fremdem Code zeigt.
 */
type ImportTarget =
	| { type: 'module'; filePath: string; }
	/**
	 * node: npm-Paket oder Node-Modul, Node lädt es selbst.
	 */
	| { type: 'external'; specifier: string; }
	/**
	 * Im Feld browser auf false gesetzt.
	 */
	| { type: 'empty'; };

type BundledModule =
	| { type: 'jul'; filePath: string; }
	| {
		type: 'foreign';
		filePath: string;
		js: string;
		sourceMap?: RawSourceMap;
		sourceCode: string;
		imports: Map<string, ImportTarget>;
	};

export const shebang = '#!/usr/bin/env -S node --enable-source-maps';

export function bundle(options: BundleOptions): BundleResult {
	const { entryFilePaths, documents, host, platform, test } = options;
	//#region Module sammeln
	const resolver = createModuleResolver(host);
	const modules: BundledModule[] = [];
	const errors: BundleError[] = [];
	const visited = new Set<string>();
	const inProgress = new Set<string>();
	const visit = (filePath: string): void => {
		if (visited.has(filePath)) {
			// Unter fremden Modulen sind Zyklen erlaubt, sie lösen sich über $$require auf.
			if (inProgress.has(filePath) && !isForeignFile(filePath, documents)) {
				throw new Error(`Cyclic import in bundle: ${filePath}`);
			}
			return;
		}
		visited.add(filePath);
		inProgress.add(filePath);
		const document = documents[filePath];
		if (document && !isForeignModule(document.extension)) {
			document.dependencies?.forEach(dependency => {
				if (documents[dependency.fullPath]) {
					visit(dependency.fullPath);
				}
			});
			modules.push({ type: 'jul', filePath: filePath });
		}
		else {
			const foreign = transpileForeignModule(filePath, readCode(host, filePath), errors);
			const imports = new Map<string, ImportTarget>();
			foreign.foreignImports.forEach(({ specifier, kind, source }) => {
				if (imports.has(specifier)) {
					return;
				}
				const target = resolveImport(specifier, kind, filePath, platform, resolver, documents, (code, message) => {
					errors.push({ filePath: filePath, code: code, message: message, ...source });
				});
				if (!target) {
					return;
				}
				imports.set(specifier, target);
				if (target.type === 'module') {
					visit(target.filePath);
				}
			});
			modules.push({ type: 'foreign', filePath: filePath, js: foreign.js, sourceMap: foreign.sourceMap, sourceCode: foreign.sourceCode, imports: imports });
		}
		inProgress.delete(filePath);
	};
	entryFilePaths.forEach(visit);
	if (errors.length) {
		return { type: 'errors', errors: errors };
	}
	//#endregion Module sammeln

	const moduleIds = new Map(modules.map((module, index) => [module.filePath, index]));
	const getModuleJs = (filePath: string): string | undefined => {
		const id = moduleIds.get(filePath);
		if (id === undefined) {
			return undefined;
		}
		return isForeignFile(filePath, documents)
			? `$$require(${id})`
			: `$$m${id}`;
	};
	const externals = new Map<string, number>();
	modules.forEach(module => {
		module.type === 'foreign' && module.imports.forEach(target => {
			if (target.type === 'external' && !externals.has(target.specifier)) {
				externals.set(target.specifier, externals.size);
			}
		});
	});

	//#region JUL-Module emittieren
	const usedRuntimeNames = new Set<string>();
	const usedTestRuntimeNames = new Set<string>(test ? testBundleRuntimeNames : []);
	const coveredFilePaths = new Set(test?.coveredFilePaths);
	const coverageIdsByPath = new Map<string, number[]>();
	const julModules = new Map<string, { js: string; mappings?: SourceMapping[]; sourceCode: string; }>();
	modules.forEach(module => {
		if (module.type !== 'jul') {
			return;
		}
		const document = documents[module.filePath]!;
		const sourceCode = readCode(host, module.filePath);
		const isCovered = coveredFilePaths.has(module.filePath);
		const emitted = emitToJs(document, sourceCode, '', '', '', documents, {
			checkAssertions: options.checkAssertions,
			coverage: isCovered,
			bundle: {
				moduleJs: getModuleJs(module.filePath)!,
				getModuleJs: getModuleJs,
			},
		});
		emitted.runtimeNames.forEach(name => usedRuntimeNames.add(name));
		if (emitted.testRuntimeNames.length && !test) {
			throw new Error(`Test runtime used outside of test mode: ${module.filePath}`);
		}
		emitted.testRuntimeNames.forEach(name => usedTestRuntimeNames.add(name));
		if (isCovered) {
			coverageIdsByPath.set(module.filePath, emitted.coverageIds);
		}
		julModules.set(module.filePath, { js: emitted.compiled, mappings: emitted.mappings, sourceCode: sourceCode });
	});
	// Bindungen hinter allen Modulen des Bundles, damit sie keiner gleicht. Das JS wird verworfen.
	let unbundledCount = 0;
	coveredFilePaths.forEach(filePath => {
		if (moduleIds.has(filePath)) {
			return;
		}
		const emitted = emitToJs(documents[filePath]!, readCode(host, filePath), '', '', '', documents, {
			checkAssertions: options.checkAssertions,
			coverage: true,
			bundle: {
				moduleJs: `$$m${modules.length + unbundledCount++}`,
				getModuleJs: getModuleJs,
			},
		});
		coverageIdsByPath.set(filePath, emitted.coverageIds);
	});
	const coverageIds = new Map([...coveredFilePaths].map(filePath => [filePath, coverageIdsByPath.get(filePath)!]));
	//#endregion JUL-Module emittieren

	//#region zusammensetzen
	const output = createOutput(options.bundleFilePath);
	if (options.cli) {
		output.append(shebang);
	}
	const isScript = platform === 'browser' && !test;
	if (isScript) {
		output.append('(() => {\n\'use strict\';');
	}
	externals.forEach((id, specifier) => {
		output.append(`import * as $$n${id} from ${JSON.stringify(specifier)};\nconst $$e${id} = $$interop($$n${id});`);
	});
	const { runtimeJs, testRuntimeJs } = prepareRuntimes(options, usedRuntimeNames, usedTestRuntimeNames);
	output.appendWithSourceMap(runtimeJs, options.runtime.sourceMap, options.runtime.filePath);
	if (test) {
		output.appendWithSourceMap(testRuntimeJs!, test.runtime.sourceMap, test.runtime.filePath);
	}
	const hasForeignModules = modules.some(module => module.type === 'foreign');
	if (hasForeignModules) {
		output.append(moduleSystemJs);
	}
	if (externals.size) {
		output.append(interopJs);
	}
	modules.forEach((module, id) => {
		if (module.type !== 'foreign') {
			return;
		}
		output.append(`$$moduleFunctions[${id}] = [function (module, exports, require) {`);
		output.appendWithSourceMap(module.js, module.sourceMap, module.filePath, module.sourceCode);
		const importsJs = [...module.imports].map(([specifier, target]) =>
			`\t${JSON.stringify(specifier)}: () => ${getImportTargetJs(target, getModuleJs, externals)},\n`);
		output.append(`}, {\n${importsJs.join('')}}];`);
	});
	if (test) {
		output.append('const $$failures = [];');
	}
	const entries = new Set(entryFilePaths);
	modules.forEach((module, id) => {
		if (module.type === 'foreign') {
			if (!entries.has(module.filePath)) {
				return;
			}
			output.append(test
				? `try {\n\t$$require(${id});\n} catch (error) {\n\t$$failures[${id}] = _catchLoadFailure(error);\n}`
				: `$$require(${id});`);
			return;
		}
		const { js, mappings, sourceCode } = julModules.get(module.filePath)!;
		if (!test) {
			output.append('{');
			output.appendWithMappings(js, mappings ?? [], module.filePath, sourceCode);
			output.append('}');
			return;
		}
		// Fremde Abhängigkeiten fordert der Block selbst an, ihr Fehler kommt dort über $$require.
		const dependencyIds = (documents[module.filePath]!.dependencies ?? [])
			.filter(dependency => !isForeignFile(dependency.fullPath, documents))
			.map(dependency => moduleIds.get(dependency.fullPath))
			.filter(dependencyId => dependencyId !== undefined);
		if (dependencyIds.length) {
			output.append(`$$failures[${id}] = ${dependencyIds.map(dependencyId => `$$failures[${dependencyId}]`).join(' ?? ')};`);
		}
		output.append(`if (!$$failures[${id}]) try {`);
		output.appendWithMappings(js, mappings ?? [], module.filePath, sourceCode);
		output.append(`} catch (error) {\n\t$$failures[${id}] = _catchLoadFailure(error);\n}`);
	});
	if (test) {
		const failuresJs = entryFilePaths.map(filePath => `[${JSON.stringify(filePath)}, $$failures[${moduleIds.get(filePath)!}]]`);
		output.append(`export { ${testBundleExportNames.join(', ')} };\nexport const $$loadFailures = [${failuresJs.join(', ')}];`);
	}
	if (isScript) {
		output.append('})();');
	}
	//#endregion zusammensetzen
	return { type: 'bundle', js: output.js(), sourceMap: output.sourceMap(), coverageIds: coverageIds };
}

//#region Code des Bundles

/**
 * Runtime und Test-Runtime, auf Wunsch zugeschnitten. In einem Durchgang über beide, damit in der
 * Runtime bleibt, was die Test-Runtime braucht. shakeRuntime erhält die Zeilen, das Ergebnis lässt
 * sich deshalb an der Zeile wieder trennen.
 */
function prepareRuntimes(
	options: BundleOptions,
	usedRuntimeNames: Set<string>,
	usedTestRuntimeNames: Set<string>,
): { runtimeJs: string; testRuntimeJs?: string; } {
	const runtimeJs = options.runtime.js;
	const testRuntimeJs = options.test?.runtime.js;
	if (!options.shakeRuntime) {
		return { runtimeJs: runtimeJs, testRuntimeJs: testRuntimeJs };
	}
	const combinedJs = testRuntimeJs === undefined
		? runtimeJs
		: `${runtimeJs}\n${testRuntimeJs}`;
	const shakenLines = shakeRuntime(combinedJs, [...usedRuntimeNames, ...usedTestRuntimeNames]).split('\n');
	const runtimeLineCount = runtimeJs.split('\n').length;
	return {
		runtimeJs: shakenLines.slice(0, runtimeLineCount).join('\n'),
		testRuntimeJs: testRuntimeJs === undefined
			? undefined
			: shakenLines.slice(runtimeLineCount).join('\n'),
	};
}

/**
 * Die Modulfunktionen und ihr Aufruf. Eine Modulfunktion bekommt wie in Node module, exports und
 * require, require kennt nur die Pfade, die das Modul importiert (zweites Element). Ein Modul, das
 * beim Laden wirft, wirft bei jedem weiteren Zugriff denselben Fehler, wie ein ES-Modul: Im
 * Testmodus läuft danach weiter, wer es nicht importiert.
 */
const moduleSystemJs = `const $$moduleFunctions = [];
const $$modules = [];
function $$require(id) {
	let module = $$modules[id];
	if (!module) {
		module = $$modules[id] = { exports: {} };
		const [moduleFunction, imports] = $$moduleFunctions[id];
		try {
			moduleFunction.call(module.exports, module, module.exports, specifier => {
				if (!Object.hasOwn(imports, specifier)) {
					throw new Error(\`Cannot find module '\${specifier}'\`);
				}
				return imports[specifier]();
			});
		}
		catch (error) {
			module.failure = { error: error };
			throw error;
		}
	}
	if (module.failure) {
		throw module.failure.error;
	}
	return module.exports;
}`;

/**
 * Ein externes Modul kommt als Namensraum eines ES-Moduls. Die Modulfunktionen sind nach CommonJS
 * mit esModuleInterop übersetzt: __esModule sagt ihnen, dass default der default-Export ist und
 * nicht das ganze Modul.
 */
const interopJs = `function $$interop(namespace) {
	return Object.defineProperty({ ...namespace }, '__esModule', { value: true });
}`;

function getImportTargetJs(
	target: ImportTarget,
	getModuleJs: (filePath: string) => string | undefined,
	externals: Map<string, number>,
): string {
	switch (target.type) {
		case 'module':
			// Ein JUL-Modul (.json, .yaml) über seine Bindung: Ohne __esModule nimmt der
			// übersetzte Code den Wert als default-Export.
			return getModuleJs(target.filePath)!;
		case 'external':
			return `$$e${externals.get(target.specifier)!}`;
		case 'empty':
			return '({})';
		default: {
			const assertNever: never = target;
			throw new Error(`Unexpected import target: ${JSON.stringify(assertNever)}`);
		}
	}
}

//#endregion Code des Bundles

//#region fremde Module

function isForeignFile(filePath: string, documents: ParsedDocuments): boolean {
	const document = documents[filePath];
	// Eine Datei außerhalb der geladenen ist ein npm-Paket.
	return !document || isForeignModule(document.extension);
}

function readCode(host: ResolverHost, filePath: string): string {
	const result = host.readSource(filePath);
	if (result.type !== 'code') {
		throw new Error(`Could not read ${filePath} for the bundle: ${result.type}`);
	}
	return result.code;
}

/**
 * Endungen, die in einem npm-Paket vorkommen und sich bündeln lassen. Lokal gelten die Endungen des
 * Loaders, der .mjs und .cjs ablehnt.
 */
const packageExtensions = new Set<string>([Extension.js, Extension.ts, Extension.json, '.mjs', '.cjs']);

/**
 * Übersetzt ein fremdes Modul nach CommonJS und liefert seine Importe. Top-level await und
 * import.meta lassen sich in einer Modulfunktion nicht abbilden.
 */
function transpileForeignModule(
	filePath: string,
	sourceCode: string,
	errors: BundleError[],
): { js: string; sourceMap?: RawSourceMap; sourceCode: string; foreignImports: ReturnType<typeof getForeignImports>['foreignImports']; } {
	const extension = extname(filePath);
	if (extension === Extension.json) {
		// JSON ist ein gültiger JS-Ausdruck.
		return { js: `module.exports = ${sourceCode};`, sourceCode: sourceCode, foreignImports: [] };
	}
	const ts = getTypeScript();
	let foreignImports: ReturnType<typeof getForeignImports>['foreignImports'] = [];
	const output = ts.transpileModule(sourceCode, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ESNext,
			esModuleInterop: true,
			sourceMap: true,
			// Nur eine Datei mit import oder export ist ein ES-Modul: Ein CommonJS-Modul bekäme
			// sonst __esModule und verlöre seinen default-Import.
			moduleDetection: ts.ModuleDetectionKind.Legacy,
		},
		// Die Endung bestimmt die Sprache (.ts mit Typen) und das Modulformat: .mjs ließe
		// TypeScript als ES-Modul stehen.
		fileName: extension === Extension.ts
			? basename(filePath)
			: changeExtension(basename(filePath), Extension.js),
		transformers: {
			// Vor dem Übersetzen, auf dem Baum der Quelle: ein Parse für beides.
			before: [() => sourceFile => {
				const collected = getForeignImports(sourceFile);
				foreignImports = collected.foreignImports;
				collected.errors.forEach(error => {
					errors.push({ filePath: filePath, ...error });
				});
				findUnbundleableSyntax(ts, sourceFile).forEach(({ code, message, node }) => {
					errors.push({ filePath: filePath, code: code, message: message, ...getPositionFromTsNode(node, sourceFile) });
				});
				return sourceFile;
			}],
		},
	});
	return {
		// transpileModule hängt selbst ein sourceMappingURL an, auf eine Datei, die es nicht schreibt.
		js: output.outputText.replace(/\n\/\/# sourceMappingURL=.*\s*$/, ''),
		sourceMap: JSON.parse(output.sourceMapText!),
		sourceCode: sourceCode,
		foreignImports: foreignImports,
	};
}

function findUnbundleableSyntax(ts: typeof typescript, sourceFile: typescript.SourceFile): { code: ErrorCode; message: string; node: typescript.Node; }[] {
	const found: { code: ErrorCode; message: string; node: typescript.Node; }[] = [];
	const visit = (node: typescript.Node, topLevel: boolean): void => {
		if (topLevel
			&& (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier))) {
			found.push({ code: ErrorCode.topLevelAwaitInBundle, message: 'Top-level await is not supported in bundled .ts/.js modules', node: node });
		}
		if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
			found.push({ code: ErrorCode.importMetaInBundle, message: 'import.meta is not supported in bundled .ts/.js modules', node: node });
		}
		const childTopLevel = topLevel && !ts.isFunctionLike(node) && !ts.isClassStaticBlockDeclaration(node);
		ts.forEachChild(node, child => visit(child, childTopLevel));
	};
	ts.forEachChild(sourceFile, child => visit(child, true));
	return found;
}

/**
 * Wohin ein Import aus fremdem Code zeigt, je Plattform. undefined bei einem Fehler, den report
 * meldet.
 */
function resolveImport(
	specifier: string,
	kind: 'import' | 'require',
	importer: string,
	platform: Platform,
	resolver: ModuleResolver,
	documents: ParsedDocuments,
	report: (code: ErrorCode, message: string) => void,
): ImportTarget | undefined {
	const resolution = resolver.resolve(specifier, importer, platform, kind);
	switch (resolution.type) {
		case 'notFound':
			report(ErrorCode.moduleNotFound, `Module not found: ${specifier}`);
			return undefined;
		case 'invalidPackage':
			report(ErrorCode.invalidPackageJson, `Invalid package.json: ${resolution.packageJsonPath}`);
			return undefined;
		case 'empty':
			return { type: 'empty' };
		case 'builtin':
			if (platform === 'browser') {
				report(ErrorCode.nodeModuleInBrowser, `Node module ${resolution.name} is not available for platform browser`);
				return undefined;
			}
			return { type: 'external', specifier: specifier };
		case 'file': {
			if (platform === 'node' && resolution.packageName) {
				return { type: 'external', specifier: specifier };
			}
			const extension = extname(resolution.filePath);
			if (extension === Extension.jul) {
				report(ErrorCode.julImportFromForeignCode, `A .ts or .js file cannot import a .jul file: ${specifier}`);
				return undefined;
			}
			if (!documents[resolution.filePath]
				&& !packageExtensions.has(extension)) {
				report(ErrorCode.invalidImportExtension, `Unexpected extension for import: ${extension}`);
				return undefined;
			}
			// Lokale Dateien hat der Loader geladen, ein npm-Paket liest der Bundler selbst.
			return { type: 'module', filePath: resolution.filePath };
		}
		default: {
			const assertNever: never = resolution;
			throw new Error(`Unexpected resolution: ${JSON.stringify(assertNever)}`);
		}
	}
}

//#endregion fremde Module

//#region Ausgabe

/**
 * Der Text des Bundles und seine Map in einem Durchgang: Jedes Stück beginnt in einer neuen Zeile,
 * seine Zuordnungen werden um diese Zeile verschoben. Spalten bleiben, weil kein Stück eingerückt
 * wird.
 */
function createOutput(bundleFilePath: string) {
	const parts: string[] = [];
	let lineCount = 0;
	const generator = new SourceMapGenerator({ file: basename(bundleFilePath) });
	// Wie jede Map: Quellen relativ zu ihrem Ordner, mit /. Node und der Browser lösen sie dagegen auf.
	const bundleFolderPath = dirname(bundleFilePath);
	const toSource = (filePath: string): string => relative(bundleFolderPath, filePath).replaceAll('\\', '/');
	const append = (text: string): number => {
		const startLine = lineCount;
		parts.push(text);
		lineCount += text.split('\n').length;
		return startLine;
	};
	return {
		/**
		 * Code des Bundlers ohne Quelle. Er beginnt mit einer Zuordnung ohne Quelle, sonst erbte er
		 * die letzte Zuordnung davor: Node und getSourceLocationFromStack nehmen die nächste davor,
		 * auch aus einer früheren Zeile.
		 */
		append: (text: string): void => {
			// Eine Zuordnung nur mit generated erlaubt source-map, die Typen von 0.6 verlangen source.
			generator.addMapping({ generated: { line: append(text) + 1, column: 0 } } as Mapping);
		},
		/**
		 * Die Zuordnungen des Emitters, 0-basiert.
		 */
		appendWithMappings: (text: string, mappings: SourceMapping[], sourceFilePath: string, sourceCode: string): void => {
			const startLine = append(text);
			if (!mappings.length) {
				return;
			}
			const source = toSource(sourceFilePath);
			generator.setSourceContent(source, sourceCode);
			mappings.forEach(mapping => {
				generator.addMapping({
					source: source,
					generated: { line: startLine + mapping.generatedLine + 1, column: mapping.generatedColumn },
					original: { line: mapping.sourceLine + 1, column: mapping.sourceColumn },
				});
			});
		},
		/**
		 * Eine Map eines Stücks, etwa von transpileModule. Ihre Quellen sind relativ zum Stück,
		 * sourceCode ist der Inhalt, falls die Map nur eine Quelle hat und ihn nicht mitträgt.
		 */
		appendWithSourceMap: (text: string, sourceMap: RawSourceMap | undefined, filePath: string, sourceCode?: string): void => {
			const startLine = append(text);
			if (!sourceMap) {
				return;
			}
			const consumer = new SourceMapConsumer(sourceMap);
			// Eine Map von transpileModule nennt nur den Dateinamen, die Quelle ist filePath selbst.
			const getSource = (source: string): string => toSource(sourceCode !== undefined
				? filePath
				: join(dirname(filePath), source));
			if (sourceCode !== undefined) {
				generator.setSourceContent(toSource(filePath), sourceCode);
			}
			consumer.eachMapping(mapping => {
				if (!mapping.source) {
					return;
				}
				generator.addMapping({
					source: getSource(mapping.source),
					generated: { line: startLine + mapping.generatedLine, column: mapping.generatedColumn },
					original: { line: mapping.originalLine, column: mapping.originalColumn },
					name: mapping.name ?? undefined,
				});
			});
		},
		js: (): string => parts.join('\n') + '\n',
		// toJSON fehlt in den Typen von source-map 0.6, toString ist dessen JSON.stringify.
		sourceMap: (): RawSourceMap => JSON.parse(generator.toString()),
	};
}

//#endregion Ausgabe
