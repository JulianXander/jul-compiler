import { CheckOptions, checkTypes, isCoreLibInitialized, ParsedDocuments } from '../checker/checker.js';
import { clearTypeCaches } from '../checker/type-algebra.js';
import { CompilerError, ErrorCode, errorInfos } from '../compiler-errors.js';
import { parseCode } from '../parser/parser.js';
import { dirname, extname, relative } from '../path-util.js';
import { ImportedDependency, ParsedFile } from '../syntax-tree.js';
import { Extension, isValidExtension } from '../util.js';
import { createModuleResolver, ModuleResolver, Platform } from './module-resolver.js';

/**
 * Der einzige Weg von einer Datei zum geprüften Baum samt Abhängigkeiten - für CLI, Language
 * Server, Bench und Tests. Parser und Checker greifen selbst nicht aufs Dateisystem zu, gelesen
 * wird nur über den ProjectHost. Die core-lib bekommt der Checker vorher über initCoreLib, unter
 * Node aus node-host.ts, im Browser aus browser.ts.
 */

/**
 * Schutz vor Riesendateien (z.B. generierter Code oder große JSON-Daten): Eine größere Quelle
 * liefert beim Importeur Any statt ihres Typs. Eine Grenze für CLI und Language Server, sonst
 * kennt der eine den Typ und der andere nicht, und ein `assume` wäre nur in einem von beiden
 * überflüssig. Der Language Server lädt Dateien darüber gar nicht erst, die CLI lädt sie für den
 * Emit. Die Grenze muss über echten Quelldateien liegen: Any erzeugt beim Importeur Folgewarnungen
 * (typeNotProven).
 */
export const maxTypedFileSize = 1000000;

export type SourceReadResult =
	| { type: 'code'; code: string; }
	| { type: 'notFound'; }
	/**
	 * Vorhanden, aber absichtlich nicht geladen (Language Server: zu groß). Kein Fehler, der
	 * Import liefert Any.
	 */
	| { type: 'skipped'; };

/**
 * Die CheckOptions werden bei jedem checkTypes-Lauf mitgegeben.
 */
export interface ProjectHost extends CheckOptions {
	readSource(filePath: string): SourceReadResult;
	/**
	 * Ob unter filePath eine Datei liegt (kein Ordner), ohne sie zu lesen. Für das Auflösen von
	 * Importen in fremdem Code, das viele Kandidaten durchprobiert (module-resolver.ts).
	 */
	fileExists(filePath: string): boolean;
	/**
	 * Die Plattformen der Ziele, für die die Datei gebaut wird. Für jede davon werden die Importe
	 * in .ts/.js aufgelöst. Leer, wenn es kein Ziel gibt (Language Server ohne jul-config.yaml):
	 * Dann wird nichts aufgelöst und nichts mitgeladen.
	 */
	platforms(filePath: string): readonly Platform[];
	/**
	 * Fehlt sie, gilt maxTypedFileSize. Nur für Tests, damit sie keine Megabyte-Quellen brauchen.
	 */
	maxTypedFileSize?: number;
	/**
	 * Nach dem Parsen, vor dem Laden der Abhängigkeiten. previous ist der ersetzte Stand, falls
	 * die Datei schon in documents stand - der Language Server pflegt damit seinen
	 * Abhängigkeitsgraphen.
	 */
	onParsed?(parsed: ParsedFile, previous: ParsedFile | undefined): void;
}

/**
 * Parst filePath, lädt die Abhängigkeiten rekursiv und checkt danach die Datei - jede Endung,
 * nicht nur .jul, sonst käme beim Importeur nur Any an.
 * Mit code wird dieser Text statt readSource geparst, auch wenn die Datei schon in documents
 * steht (Language Server: geänderter Editor-Inhalt). Ohne code wird eine vorhandene Datei nicht
 * neu gelesen, nur nachgecheckt, falls sie noch ungecheckt ist.
 */
export function loadFile(
	filePath: string,
	documents: ParsedDocuments,
	host: ProjectHost,
	code: string,
): ParsedFile;
export function loadFile(
	filePath: string,
	documents: ParsedDocuments,
	host: ProjectHost,
	code?: string,
): ParsedFile | 'notFound' | 'skipped';
export function loadFile(
	filePath: string,
	documents: ParsedDocuments,
	host: ProjectHost,
	code?: string,
): ParsedFile | 'notFound' | 'skipped' {
	assertCoreLibInitialized();
	clearTypeCaches();
	return loadFileRecursive(filePath, documents, host, createModuleResolver(host), code, new Set());
}

function loadFileRecursive(
	filePath: string,
	documents: ParsedDocuments,
	host: ProjectHost,
	/**
	 * Einer je loadFile bzw. recheckFile: Er merkt sich gelesene package.json-Dateien.
	 */
	resolver: ModuleResolver,
	code: string | undefined,
	/**
	 * Dateien, deren Abhängigkeiten gerade geladen werden. Ein Zyklus trifft hier auf eine
	 * Datei, die noch nicht fertig ist - sie wird weder erneut betreten noch vorzeitig gecheckt,
	 * der Import im Zyklus liefert Any.
	 */
	loading: Set<string>,
): ParsedFile | 'notFound' | 'skipped' {
	const previous = documents[filePath];
	if (previous
		&& code === undefined) {
		if (!previous.checked
			&& !loading.has(filePath)) {
			checkTypes(previous, documents, host);
		}
		return previous;
	}
	let sourceCode = code;
	if (sourceCode === undefined) {
		const readResult = host.readSource(filePath);
		if (readResult.type !== 'code') {
			return readResult.type;
		}
		sourceCode = readResult.code;
	}
	const untyped = sourceCode.length > (host.maxTypedFileSize ?? maxTypedFileSize);
	const parsed = parseCode(sourceCode, filePath, untyped);
	if (untyped) {
		parsed.untyped = true;
	}
	// Vor onParsed, damit der Language Server die Abhängigkeiten fremder Dateien mitbekommt.
	if (parsed.foreignImports) {
		resolveForeignImports(parsed, host, resolver);
	}
	documents[filePath] = parsed;
	host.onParsed?.(parsed, previous);
	loadDependencies(parsed, documents, host, resolver, loading);
	checkTypes(parsed, documents, host);
	return parsed;
}

/**
 * Prüft eine geladene Datei erneut, ohne sie neu zu parsen: Eine Datei, die sie importiert, hat sich
 * geändert (Language Server). Der Checker schreibt nichts in den Baum, ein neuer Lauf gibt ein neues
 * CheckResult. Die Abhängigkeiten werden wie beim Laden aufgelöst, eine inzwischen gelöschte meldet
 * fileNotFound, eine fehlende wird geladen, falls es sie jetzt gibt.
 */
export function recheckFile(file: ParsedFile, documents: ParsedDocuments, host: ProjectHost): void {
	assertCoreLibInitialized();
	// Wie loadFile, siehe clearTypeCaches.
	clearTypeCaches();
	loadDependencies(file, documents, host, createModuleResolver(host), new Set());
	checkTypes(file, documents, host);
}

/**
 * Löst die Importe einer .ts/.js-Datei für jede Plattform auf und setzt dependencies und
 * foreignImportErrors. Einmal je Parse, nicht bei jedem Recheck: Ein Import, der sich nicht
 * auflösen lässt, hat keinen Pfad, unter dem der Language Server von einer neuen Datei erführe.
 */
function resolveForeignImports(file: ParsedFile, host: ProjectHost, resolver: ModuleResolver): void {
	const platforms = host.platforms(file.filePath);
	const dependencies: ImportedDependency[] = [];
	const errors: CompilerError[] = [];
	file.foreignImports!.forEach(({ specifier, kind, source }) => {
		const notFoundPlatforms: Platform[] = [];
		// Je Import jede Meldung einmal, auch wenn mehrere Plattformen sie ergeben.
		const messages = new Map<string, ErrorCode>();
		platforms.forEach(platform => {
			const resolution = resolver.resolve(specifier, file.filePath, platform, kind);
			switch (resolution.type) {
				case 'notFound':
					notFoundPlatforms.push(platform);
					return;
				case 'empty':
					return;
				case 'builtin':
					if (platform === 'browser') {
						messages.set(`Node module ${resolution.name} is not available for platform browser`, ErrorCode.nodeModuleInBrowser);
					}
					return;
				case 'invalidPackage':
					messages.set(`Invalid package.json: ${resolution.packageJsonPath}`, ErrorCode.invalidPackageJson);
					return;
				case 'file': {
					// npm-Pakete werden nicht geparst und nicht geprüft, das wäre zu teuer.
					if (resolution.packageName) {
						return;
					}
					const extension = extname(resolution.filePath);
					if (extension === Extension.jul) {
						messages.set(`A .ts or .js file cannot import a .jul file: ${specifier}`, ErrorCode.julImportFromForeignCode);
						return;
					}
					if (!isValidExtension(extension)) {
						messages.set(`Unexpected extension for import: ${extension}`, ErrorCode.invalidImportExtension);
						return;
					}
					if (!dependencies.some(dependency => dependency.fullPath === resolution.filePath)) {
						dependencies.push({ fullPath: resolution.filePath, source: source });
					}
					return;
				}
				default: {
					const assertNever: never = resolution;
					throw new Error(`Unexpected resolution: ${JSON.stringify(assertNever)}`);
				}
			}
		});
		if (notFoundPlatforms.length) {
			messages.set(notFoundPlatforms.length === platforms.length
				? `Module not found: ${specifier}`
				: `Module not found for platform ${notFoundPlatforms.join(', ')}: ${specifier}`, ErrorCode.moduleNotFound);
		}
		messages.forEach((code, message) => {
			errors.push({ code: code, message: message, ...source });
		});
	});
	file.dependencies = dependencies;
	file.foreignImportErrors = errors;
}

/**
 * Lädt die Abhängigkeiten der Datei, soweit nicht schon in documents, und setzt ihre loadErrors.
 */
function loadDependencies(
	file: ParsedFile,
	documents: ParsedDocuments,
	host: ProjectHost,
	resolver: ModuleResolver,
	loading: Set<string>,
): void {
	const loadErrors: CompilerError[] = [...file.foreignImportErrors ?? []];
	loading.add(file.filePath);
	file.dependencies?.forEach(dependency => {
		const loaded = loadFileRecursive(dependency.fullPath, documents, host, resolver, undefined, loading);
		if (loaded === 'notFound') {
			loadErrors.push({
				code: ErrorCode.fileNotFound,
				message: `File not found: ${dependency.fullPath}`,
				...dependency.source,
			});
			return;
		}
		// Nur JUL-Importe: Fremde Module dürfen sich zyklisch importieren wie in Node, und eine .jul
		// erreichen sie nicht (julImportFromForeignCode).
		if (file.extension !== Extension.jul) {
			return;
		}
		const cycle = findImportPath(dependency.fullPath, file.filePath, documents);
		if (cycle) {
			const folder = dirname(file.filePath);
			const shownPaths = [file.filePath, ...cycle].map(filePath => relative(folder, filePath).replaceAll('\\', '/'));
			loadErrors.push({
				code: ErrorCode.importCycle,
				message: `Import cycle: ${shownPaths.join(' -> ')}`,
				...dependency.source,
			});
		}
	});
	loading.delete(file.filePath);
	file.loadErrors = loadErrors;
}

/**
 * Ob eine der geladenen Dateien einen Fehler hat, der den Build aufhält (ErrorInfo.blocksBuild).
 * Dieselbe Abfrage für CLI und Playground.
 */
export function hasBuildBlockingError(documents: ParsedDocuments): boolean {
	return Object.values(documents).some(document =>
		(document.checked?.errors ?? document.syntax.errors).some(error => errorInfos[error.code].blocksBuild));
}

/**
 * Der kürzeste Weg über die Importe von from nach to, beide eingeschlossen, oder undefined. Gesucht
 * wird auf den dependencies aller geladenen Dateien, nicht auf dem Ladeweg: Der Language Server hält
 * Dateien im Cache, ein Zyklus über eine schon geladene Datei läuft nicht durch loadFileRecursive.
 * Die Suche geht in die Breite, damit die Meldung den kürzesten Zyklus nennt, und in der Reihenfolge
 * der Importe, damit sie bei gleichem Code gleich bleibt.
 */
function findImportPath(from: string, to: string, documents: ParsedDocuments): string[] | undefined {
	/** Je erreichter Datei die Datei, über die sie zuerst erreicht wurde. */
	const reachedFrom = new Map<string, string | undefined>([[from, undefined]]);
	const queue = [from];
	for (let index = 0; index < queue.length; index++) {
		const current = queue[index]!;
		if (current === to) {
			const path: string[] = [];
			for (let step: string | undefined = current; step !== undefined; step = reachedFrom.get(step)) {
				path.unshift(step);
			}
			return path;
		}
		documents[current]?.dependencies?.forEach(dependency => {
			if (!reachedFrom.has(dependency.fullPath)) {
				reachedFrom.set(dependency.fullPath, current);
				queue.push(dependency.fullPath);
			}
		});
	}
	return undefined;
}

//#region Hosts

/**
 * Für Tests: Dateien im Speicher. Die Schlüssel mit join bilden, wie getPathFromImport die
 * Importpfade auflöst - sonst passen sie unter Windows nicht zusammen.
 */
/**
 * Ohne platforms gibt es kein Ziel: Importe in .ts/.js werden nicht aufgelöst.
 */
export function createInMemoryHost(
	files: { [filePath: string]: string; },
	{ platforms, ...checkOptions }: CheckOptions & { platforms?: readonly Platform[]; } = {},
): ProjectHost {
	return {
		readSource: filePath => {
			const code = files[filePath];
			return code === undefined
				? { type: 'notFound' }
				: { type: 'code', code: code };
		},
		fileExists: filePath => Object.hasOwn(files, filePath),
		platforms: () => platforms ?? [],
		...checkOptions,
	};
}

//#endregion Hosts

function assertCoreLibInitialized(): void {
	if (!isCoreLibInitialized()) {
		throw new Error('core-lib is not initialized. Node: import compiler/node-host.js, browser: call initCompiler.');
	}
}
