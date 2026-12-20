import { load } from 'js-yaml';
import { basename, dirname, extname, join, relative } from '../path-util.js';
import { RawSourceMap, SourceMapGenerator } from 'source-map';
import { getFileCheckResult } from '../checker/check-result.js';
import { ParsedDocuments } from '../checker/checker.js';
import { ParsedFile } from '../syntax-tree.js';
import { getTypeScript } from '../typescript-module.js';
import { changeExtension, Extension } from '../util.js';
import { BundleEmitOptions, EmitOptions, jsonValueToJs, SourceMapping, syntaxTreeToJsWithMappings } from './emitter.js';

/**
 * Der Emit einer einzelnen geladenen Datei, ohne Dateisystem: für die CLI (compiler.ts) und den
 * Browser (browser.ts).
 */

/**
 * Die Map einer emittierten .jul-Datei. sources ist relativ zur Ausgabedatei, sourcesContent trägt
 * den Quelltext mit, damit die Map auch dann stimmt, wenn der Pfad aus Sicht des Debuggers nicht
 * auflöst.
 */
export function createSourceMap(
	mappings: SourceMapping[],
	sourceFilePath: string,
	outFilePath: string,
	sourceCode: string,
): RawSourceMap {
	const source = getSourceMapSource(sourceFilePath, outFilePath);
	const generator = new SourceMapGenerator({ file: basename(outFilePath) });
	generator.setSourceContent(source, sourceCode);
	mappings.forEach(mapping => {
		generator.addMapping({
			source: source,
			generated: { line: mapping.generatedLine + 1, column: mapping.generatedColumn },
			original: { line: mapping.sourceLine + 1, column: mapping.sourceColumn },
		});
	});
	// toJSON fehlt in den Typen von source-map 0.6, toString ist dessen JSON.stringify.
	return JSON.parse(generator.toString());
}

function getSourceMapSource(sourceFilePath: string, outFilePath: string): string {
	return relative(dirname(outFilePath), sourceFilePath).replaceAll('\\', '/');
}

/**
 * Der Bundle-Modus aus Sicht des Bundlers, der Module über ihren vollen Pfad kennt. Siehe
 * EmitOptions.bundle.
 */
export interface BundleFileOptions {
	moduleJs: string;
	/**
	 * Wie das Modul unter filePath im Bundle erreichbar ist: $$m3 für ein JUL-Modul, $$require(3)
	 * für ein fremdes. Ob es fremd ist, weiß emitToJs aus der Endung. Zum Präfix $$ siehe
	 * BundleEmitOptions.moduleJs.
	 */
	getModuleJs: (filePath: string) => string | undefined;
}

/**
 * Die Ausgabe einer geladenen, fehlerfreien Datei und wohin sie gehört, ohne zu schreiben.
 * sourceMap nur für .jul (nicht im Bundle-Modus) und .ts, das angehängte sourceMappingURL ist Sache des Aufrufers.
 * mappings nur für .jul: dieselben Zuordnungen wie in der sourceMap, aber unkodiert, für die Map
 * des Bundles (bundler.ts).
 */
export function emitToJs(
	parsed: ParsedFile,
	sourceCode: string,
	outputFolderPath: string,
	runtimeImportPath: string,
	testRuntimeImportPath: string,
	documents: ParsedDocuments,
	options: Omit<EmitOptions, 'hasDefaultExport' | 'bundle'> & { bundle?: BundleFileOptions; } = {},
): { outFilePath: string; compiled: string; sourceMap?: RawSourceMap; mappings?: SourceMapping[]; runtimeNames: string[]; testRuntimeNames: string[]; coverageIds: number[]; } {
	const sourceFilePath = parsed.filePath;
	let compiled: string;
	// Nur .jul und .json importieren die Runtime.
	let runtimeNames: string[] = [];
	let testRuntimeNames: string[] = [];
	// Nur mit EmitOptions.coverage, siehe syntaxTreeToJsWithMappings.
	let coverageIds: number[] = [];
	const outFilePath = getOutFilePath(sourceFilePath, outputFolderPath);
	let sourceMap: RawSourceMap | undefined;
	let mappings: SourceMapping[] | undefined;
	const extension = parsed.extension;
	switch (extension) {
		case Extension.js: {
			assertNotBundled(options.bundle, sourceFilePath);
			// copy js file to output folder
			compiled = sourceCode;
			break;
		}
		case Extension.json:
		// parse json and write to js in output folder
		case Extension.jul: {
			if (parsed.untyped
				&& extension === Extension.json) {
				// Kein Syntaxbaum, das JS entsteht direkt aus dem geparsten Wert.
				compiled = jsonValueToJs(parsed.jsonValue, options.bundle?.moduleJs);
				break;
			}
			// checkResult trägt die typeInfo, die der Emitter für billigere Laufzeittests braucht. Ohne
			// Check ein leeres Ergebnis: dann ohne Typen.
			const expressions = (parsed.checked ?? parsed.syntax).expressions ?? [];
			const emitted = syntaxTreeToJsWithMappings(getFileCheckResult(parsed), expressions, runtimeImportPath, sourceFilePath, testRuntimeImportPath, {
				...options,
				bundle: options.bundle && getBundleEmitOptions(options.bundle, parsed, documents),
				// Der Loader hat jede importierte Datei vor dem Emit geladen, unter demselben Pfad. Fehlt
				// eine, hat er sie nicht gefunden und JUL3120 gemeldet.
				hasDefaultExport: importedPath =>
					documents[join(parsed.sourceFolder, importedPath)]?.hasDefaultExport,
			});
			compiled = emitted.js;
			runtimeNames = emitted.runtimeNames;
			testRuntimeNames = emitted.testRuntimeNames;
			coverageIds = emitted.coverageIds;
			if (extension === Extension.jul) {
				mappings = emitted.mappings;
				// Im Bundle setzt der Bundler die Map aus den mappings aller Module zusammen.
				if (!options.bundle) {
					sourceMap = createSourceMap(emitted.mappings, sourceFilePath, outFilePath, sourceCode);
				}
			}
			break;
		}
		case Extension.ts: {
			assertNotBundled(options.bundle, sourceFilePath);
			const { ModuleKind, transpileModule } = getTypeScript();
			const js = transpileModule(sourceCode, {
				compilerOptions: {
					module: ModuleKind.ESNext,
					sourceMap: true,
				},
				fileName: basename(sourceFilePath),
			});
			// transpileModule hängt selbst ein sourceMappingURL an, auf eine Datei, die es nicht
			// schreibt.
			compiled = js.outputText.replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
			const tsSourceMap: RawSourceMap = JSON.parse(js.sourceMapText!);
			sourceMap = {
				...tsSourceMap,
				file: basename(outFilePath),
				sources: [getSourceMapSource(sourceFilePath, outFilePath)],
				sourcesContent: [sourceCode],
			};
			break;
		}
		case Extension.yaml: {
			// parse yaml and write to json in output folder
			// TODO compile
			const parsedYaml = load(sourceCode);
			const json = JSON.stringify(parsedYaml);
			// Außerhalb des Bundles eine .json-Datei, die der Importeur mit type json lädt.
			compiled = options.bundle
				? `var ${options.bundle.moduleJs} = ${json};`
				: json;
			break;
		}
		default: {
			const assertNever: never = extension;
			throw new Error(`Unexpected extension for emitToJs: ${assertNever}`);
		}
	}
	return { outFilePath: outFilePath, compiled: compiled, sourceMap: sourceMap, mappings: mappings, runtimeNames: runtimeNames, testRuntimeNames: testRuntimeNames, coverageIds: coverageIds };
}

/**
 * Pfad der Ausgabedatei zu einer Quelldatei: .js wird kopiert, .yaml wird zu .yaml.json, alles
 * andere zu .js. Gegenstück zum Umschreiben der Importpfade im Emitter (getPathFromImport).
 */
export function getOutFilePath(sourceFilePath: string, outputFolderPath: string): string {
	const extension = extname(sourceFilePath);
	switch (extension) {
		case Extension.js:
			return join(outputFolderPath, sourceFilePath);
		case Extension.yaml:
			return join(outputFolderPath, sourceFilePath + Extension.json);
		default:
			return join(outputFolderPath, changeExtension(sourceFilePath, Extension.js));
	}
}

function getBundleEmitOptions(bundleOptions: BundleFileOptions, parsed: ParsedFile, documents: ParsedDocuments): BundleEmitOptions {
	return {
		moduleJs: bundleOptions.moduleJs,
		getImportedModule: importedPath => {
			const filePath = join(parsed.sourceFolder, importedPath);
			const document = documents[filePath];
			const js = document && bundleOptions.getModuleJs(filePath);
			return js
				? { js: js, foreign: isForeignModule(document.extension) }
				: undefined;
		},
	};
}

/**
 * .ts und .js: Im Bundle in einer Modulfunktion statt in einem Block.
 */
export function isForeignModule(extension: Extension): boolean {
	return extension === Extension.ts
		|| extension === Extension.js;
}

/**
 * Fremde Module stehen im Bundle in einer Modulfunktion, die übersetzt der Bundler, nicht der Emitter.
 */
function assertNotBundled(bundleOptions: BundleFileOptions | undefined, sourceFilePath: string): void {
	if (bundleOptions) {
		throw new Error(`Bundle mode is only for JUL modules, not for ${sourceFilePath}`);
	}
}
