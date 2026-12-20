import { load } from 'js-yaml';
import { join } from '../path-util.js';
import { getFileCheckResult } from '../checker/check-result.js';
import { ParsedDocuments } from '../checker/checker.js';
import { ParsedFile } from '../syntax-tree.js';
import { Extension } from '../util.js';
import { BundleEmitOptions, EmitOptions, jsonValueToJs, SourceMapping, syntaxTreeToJsWithMappings } from './emitter.js';

/**
 * Der Emit eines einzelnen geladenen JUL-Moduls für das Bundle, ohne Dateisystem (bundler.ts).
 */

/**
 * Wie das Modul im Bundle steht, aus Sicht des Bundlers, der Module über ihren vollen Pfad kennt.
 * Siehe BundleEmitOptions.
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
 * Der Block eines JUL-Moduls (.jul, .json, .yaml) im Bundle. Fremde Module (.ts, .js) übersetzt der
 * Bundler selbst in eine Modulfunktion.
 * mappings nur für .jul, unkodiert, für die Map des Bundles.
 */
export function emitToJs(
	parsed: ParsedFile,
	sourceCode: string,
	documents: ParsedDocuments,
	bundle: BundleFileOptions,
	options: EmitOptions = {},
): { compiled: string; mappings?: SourceMapping[]; runtimeNames: string[]; testRuntimeNames: string[]; coverageIds: number[]; } {
	const sourceFilePath = parsed.filePath;
	const extension = parsed.extension;
	switch (extension) {
		case Extension.js:
		case Extension.ts:
			throw new Error(`emitToJs is only for JUL modules, not for ${sourceFilePath}`);
		case Extension.json:
		case Extension.jul: {
			if (parsed.untyped
				&& extension === Extension.json) {
				// Kein Syntaxbaum, das JS entsteht direkt aus dem geparsten Wert.
				return dataModule(jsonValueToJs(parsed.jsonValue, bundle.moduleJs));
			}
			// checkResult trägt die typeInfo, die der Emitter für billigere Laufzeittests braucht. Ohne
			// Check ein leeres Ergebnis: dann ohne Typen.
			const expressions = (parsed.checked ?? parsed.syntax).expressions ?? [];
			const emitted = syntaxTreeToJsWithMappings(
				getFileCheckResult(parsed),
				expressions,
				getBundleEmitOptions(bundle, parsed, documents),
				sourceFilePath,
				options,
			);
			return {
				compiled: emitted.js,
				mappings: extension === Extension.jul
					? emitted.mappings
					: undefined,
				runtimeNames: emitted.runtimeNames,
				testRuntimeNames: emitted.testRuntimeNames,
				coverageIds: emitted.coverageIds,
			};
		}
		case Extension.yaml:
			// TODO compile
			return dataModule(`var ${bundle.moduleJs} = ${JSON.stringify(load(sourceCode))};`);
		default: {
			const assertNever: never = extension;
			throw new Error(`Unexpected extension for emitToJs: ${assertNever}`);
		}
	}
}

/**
 * Ein Modul aus Daten: ohne Runtime und ohne Zuordnungen.
 */
function dataModule(js: string): ReturnType<typeof emitToJs> {
	return { compiled: js, runtimeNames: [], testRuntimeNames: [], coverageIds: [] };
}

function getBundleEmitOptions(bundleOptions: BundleFileOptions, parsed: ParsedFile, documents: ParsedDocuments): BundleEmitOptions {
	return {
		moduleJs: bundleOptions.moduleJs,
		// Der Loader hat jede importierte Datei vor dem Emit geladen, unter demselben Pfad. Fehlt
		// eine, hat er sie nicht gefunden und JUL3120 gemeldet.
		getImportedModule: importedPath => {
			const filePath = join(parsed.sourceFolder, importedPath);
			const document = documents[filePath];
			const js = document && bundleOptions.getModuleJs(filePath);
			return js
				? { js: js, foreign: isForeignModule(document.extension), hasDefaultExport: !!document.hasDefaultExport }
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
