import { initCoreLib, ParsedDocuments } from './checker/checker.js';
import { ReferenceIndex } from './checker/reference-index.js';
import type { RawSourceMap } from 'source-map';
import { CompilerError } from './compiler-errors.js';
import { bundle, RuntimeSource } from './compiler/bundler.js';
import { createInMemoryHost, hasBuildBlockingError, loadFile, ProjectHost } from './compiler/project-loader.js';
import { isTypeScriptLoaded, setTypeScript } from './typescript-module.js';
import { Extension, isTestFilePath } from './util.js';

export { ReferenceIndex } from './checker/reference-index.js';
export { errorInfos } from './compiler-errors.js';
export type { CompilerError } from './compiler-errors.js';
export type { RuntimeSource, TestBundleExports } from './compiler/bundler.js';
export { isTestFilePath } from './util.js';

/**
 * Einstieg für den Compiler im Browser (Playground der Homepage). Ohne Dateisystem: Die Dateien
 * kommen als Text, das Ergebnis geht als Text zurück. Unter Node gilt stattdessen node-host.ts.
 */

/**
 * Dateipfad → Quelltext, mit / als Trenner (main.jul, lib/math.jul). Die Schlüssel mit join bilden,
 * wie getPathFromImport die Importpfade auflöst, sonst findet ein Import seine Datei nicht.
 */
export type SourceFiles = { [filePath: string]: string; };

export interface CheckOutput {
	documents: ParsedDocuments;
	/** Alle Meldungen je Datei, jeder Schweregrad. */
	errors: { [filePath: string]: CompilerError[]; };
}

export interface CompileOutput extends CheckOutput {
	/**
	 * Das Bundle (compiler/bundler.ts), auch bei Fehlern im Code. Was das JS an einer fehlerhaften
	 * Stelle tut, ist offen. undefined, wenn ein Fehler den Build aufhält (ErrorInfo.blocksBuild)
	 * oder das Bündeln scheitert, dessen Fehler stehen dann in errors.
	 */
	bundle?: {
		js: string;
		/**
		 * Für die Stelle einer Exception (getSourceLocationFromStack in compiler/stack-location.ts).
		 */
		sourceMap: RawSourceMap;
	};
}

export interface CheckOptions {
	/**
	 * Wird beim Prüfen mit den Referenzen aller Dateien befüllt, für Find-All-References und
	 * Rename im Language Server (jul-language-server/src/browser.ts). Je Aufruf ein neuer.
	 */
	referenceIndex?: ReferenceIndex;
}

export interface CompileOptions extends CheckOptions {
	/**
	 * runtime.bundle.js des Compilers samt Map von runtime.js. Ungeschnitten ins Bundle: Zuschneiden
	 * bräuchte TypeScript, das nur für .ts und .js geladen wird.
	 */
	runtime: RuntimeSource;
	/**
	 * Ohne: das Programm, alle Dateien außer den *.test.jul in ihrer Reihenfolge als Einstiege. Mit:
	 * ein Testlauf über alle *.test.jul (TestBundleExports), mit dieser Test-Runtime
	 * (test-runtime.bundle.js).
	 */
	testRuntime?: RuntimeSource;
	checkAssertions?: boolean;
}

/**
 * Einmal vor allem anderen aufrufen.
 * @param coreLibCode Inhalt von core-lib.jul (out/runtime/core-lib.jul)
 */
export function initCompiler(coreLibCode: string): void {
	initCoreLib(coreLibCode);
}

/**
 * Parst und prüft alle Dateien samt ihren Importen untereinander.
 */
export async function check(files: SourceFiles, options: CheckOptions = {}): Promise<CheckOutput> {
	await loadTypeScriptIfNeeded(files);
	const documents = loadAll(files, createHost(files, options));
	return {
		documents: documents,
		errors: getErrors(documents),
	};
}

/**
 * Prüft alle Dateien und bündelt sie für browser, auch wenn sie Fehler haben. Nur ein Fehler, der
 * den Build aufhält, verhindert das.
 */
export async function compile(files: SourceFiles, options: CompileOptions): Promise<CompileOutput> {
	await loadTypeScriptIfNeeded(files);
	const host = createHost(files, options);
	const documents = loadAll(files, host);
	const errors = getErrors(documents);
	if (hasBuildBlockingError(documents)) {
		return { documents: documents, errors: errors };
	}
	const filePaths = Object.keys(files);
	const { testRuntime } = options;
	const result = bundle({
		entryFilePaths: testRuntime
			? filePaths.filter(isTestFilePath)
			: filePaths.filter(filePath => !isTestFilePath(filePath)),
		documents: documents,
		host: host,
		platform: 'browser',
		cli: false,
		checkAssertions: options.checkAssertions ?? false,
		runtime: options.runtime,
		shakeRuntime: false,
		...testRuntime && { test: { runtime: testRuntime, isCovered: () => false } },
		bundleFilePath: 'bundle.js',
	});
	if (result.type === 'errors') {
		result.errors.forEach(({ filePath, ...error }) => {
			(errors[filePath] ??= []).push(error);
		});
		return { documents: documents, errors: errors };
	}
	return { documents: documents, errors: errors, bundle: { js: result.js, sourceMap: result.sourceMap } };
}

function createHost(files: SourceFiles, options: CheckOptions): ProjectHost {
	return createInMemoryHost(files, { referenceIndex: options.referenceIndex, platforms: ['browser'] });
}

function loadAll(files: SourceFiles, host: ProjectHost): ParsedDocuments {
	const documents: ParsedDocuments = {};
	Object.keys(files).forEach(filePath => {
		if (!documents[filePath]) {
			loadFile(filePath, documents, host);
		}
	});
	return documents;
}

function getErrors(documents: ParsedDocuments): { [filePath: string]: CompilerError[]; } {
	const errors: { [filePath: string]: CompilerError[]; } = {};
	Object.values(documents).forEach(document => {
		errors[document.filePath] = document.checked?.errors ?? document.syntax.errors;
	});
	return errors;
}

/**
 * TypeScript ist groß (mehrere MB) und wird nur für .ts und .js gebraucht, die der Parser über
 * TypeScript liest. Deshalb erst hier nachgeladen; der Bundler legt es in einen eigenen Chunk.
 */
async function loadTypeScriptIfNeeded(files: SourceFiles): Promise<void> {
	if (isTypeScriptLoaded()) {
		return;
	}
	const needsTypeScript = Object.keys(files).some(filePath =>
		filePath.endsWith(Extension.ts) || filePath.endsWith(Extension.js));
	if (!needsTypeScript) {
		return;
	}
	const module = await import('typescript');
	setTypeScript(module.default);
}
