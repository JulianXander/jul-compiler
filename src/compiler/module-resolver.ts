import { basename, dirname, isAbsolute, join } from '../path-util.js';
import type { ProjectHost } from './project-loader.js';

/**
 * Löst die Importe fremder Module (.ts/.js und npm-Pakete) auf, nach den Regeln von Node, soweit
 * ein Bundler sie braucht. Liest nur über den Host, läuft also auch im Browser und ohne IO im Test.
 *
 * Nicht unterstützt: Importe über das Feld imports (#name), Selbstimporte eines Pakets über seinen
 * Namen und die veralteten Ordnerangaben in exports ("./": "./").
 */

//#region Typen

/**
 * Die Plattform eines Ziels, siehe targets in der jul-config.yaml.
 */
export type Platform = 'node' | 'browser';

/**
 * import: import und export from, auch import(). require: require() und import x = require().
 * Entscheidet über die Bedingung import bzw. require in exports.
 */
export type ImportKind = 'import' | 'require';

export type ModuleResolution =
	| {
		type: 'file';
		filePath: string;
		/**
		 * Der Name des Pakets, wenn die Datei in node_modules liegt. Für die Plattform node bleibt
		 * ein solcher Import extern.
		 */
		packageName: string | undefined;
	}
	/**
	 * Ein Modul von Node, name ohne node:. Ob das erlaubt ist, entscheidet der Aufrufer je Plattform.
	 */
	| { type: 'builtin'; name: string; }
	/**
	 * Das Feld browser eines Pakets bildet den Import auf false ab: Im Browser ist es ein leeres Modul.
	 */
	| { type: 'empty'; }
	| { type: 'notFound'; }
	/**
	 * Eine package.json auf dem Weg ist kein gültiges JSON.
	 */
	| { type: 'invalidPackage'; packageJsonPath: string; };

export type ResolverHost = Pick<ProjectHost, 'readSource' | 'fileExists'>;

export interface ModuleResolver {
	resolve(specifier: string, importerFilePath: string, platform: Platform, kind: ImportKind): ModuleResolution;
}

interface PackageJson {
	main?: unknown;
	module?: unknown;
	browser?: unknown;
	exports?: unknown;
}

/**
 * Eine gelesene package.json samt Ordner, invalid bei kaputtem JSON.
 */
type PackageInfo =
	| { type: 'package'; folder: string; packageJson: PackageJson; }
	| { type: 'invalid'; packageJsonPath: string; };

/**
 * Wird innerhalb der Auflösung geworfen und in resolve zum Ergebnis invalidPackage.
 */
class InvalidPackageError extends Error {
	constructor(readonly packageJsonPath: string) {
		super(`Invalid package.json: ${packageJsonPath}`);
	}
}

//#endregion Typen

/**
 * Die Module von Node, die ohne node: importiert werden können. Mit node: gilt jeder Name als Modul
 * von Node (node:test, node:sqlite gibt es nur so). Ein Test vergleicht die Liste mit
 * builtinModules der laufenden Node-Version.
 */
export const nodeBuiltinModules: ReadonlySet<string> = new Set([
	'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
	'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events',
	'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'inspector/promises', 'module', 'net',
	'os', 'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring',
	'readline', 'readline/promises', 'repl', 'stream', 'stream/consumers', 'stream/promises',
	'stream/web', 'string_decoder', 'sys', 'timers', 'timers/promises', 'tls', 'trace_events', 'tty',
	'url', 'util', 'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

/**
 * Endungen, die ein Import ohne Endung bekommt, in dieser Reihenfolge.
 */
const implicitExtensions = ['.ts', '.js', '.mjs', '.cjs', '.json'];

/**
 * Der Resolver merkt sich gelesene package.json-Dateien. Für einen Lauf gedacht, wie der Host der
 * CLI: Eine spätere Änderung an einer package.json sieht er nicht.
 */
export function createModuleResolver(host: ResolverHost): ModuleResolver {
	const packageCache = new Map<string, PackageInfo | undefined>();

	//#region package.json

	/**
	 * Die package.json direkt in folder, undefined, wenn es keine gibt.
	 */
	function readPackage(folder: string): PackageInfo | undefined {
		if (packageCache.has(folder)) {
			return packageCache.get(folder);
		}
		const packageJsonPath = join(folder, 'package.json');
		const info = readPackageUncached(folder, packageJsonPath);
		packageCache.set(folder, info);
		return info;
	}

	function readPackageUncached(folder: string, packageJsonPath: string): PackageInfo | undefined {
		if (!host.fileExists(packageJsonPath)) {
			return undefined;
		}
		const readResult = host.readSource(packageJsonPath);
		if (readResult.type !== 'code') {
			return undefined;
		}
		let packageJson: unknown;
		try {
			packageJson = JSON.parse(readResult.code);
		}
		catch {
			return { type: 'invalid', packageJsonPath: packageJsonPath };
		}
		if (!isObject(packageJson)) {
			return { type: 'invalid', packageJsonPath: packageJsonPath };
		}
		return { type: 'package', folder: folder, packageJson: packageJson };
	}

	/**
	 * Wie readPackage, wirft bei kaputtem JSON.
	 */
	function getPackage(folder: string): { folder: string; packageJson: PackageJson; } | undefined {
		const info = readPackage(folder);
		if (info?.type === 'invalid') {
			throw new InvalidPackageError(info.packageJsonPath);
		}
		return info;
	}

	/**
	 * Die nächste package.json im Ordner der Datei oder darüber: das Paket, zu dem die Datei gehört.
	 */
	function findOwningPackage(filePath: string): { folder: string; packageJson: PackageJson; } | undefined {
		let folder = dirname(filePath);
		while (true) {
			const found = getPackage(folder);
			if (found) {
				return found;
			}
			const parentFolder = dirname(folder);
			if (parentFolder === folder) {
				return undefined;
			}
			folder = parentFolder;
		}
	}

	//#endregion package.json

	//#region Dateien und Ordner

	/**
	 * Die Datei selbst, dann wie TypeScript .js als .ts, dann mit angehängter Endung.
	 */
	function resolveFile(path: string): string | undefined {
		if (host.fileExists(path)) {
			return path;
		}
		if (path.endsWith('.js')) {
			const tsPath = path.slice(0, -'.js'.length) + '.ts';
			if (host.fileExists(tsPath)) {
				return tsPath;
			}
		}
		return implicitExtensions
			.map(extension => path + extension)
			.find(candidate => host.fileExists(candidate));
	}

	function resolveIndex(folder: string): string | undefined {
		return resolveFile(join(folder, 'index'));
	}

	/**
	 * Ein Ordner als Modul: die Einstiegsfelder seiner package.json, sonst index.
	 */
	function resolveFolder(folder: string, platform: Platform): string | undefined {
		const packageJson = getPackage(folder)?.packageJson;
		if (packageJson) {
			for (const entry of getEntryFields(packageJson, platform)) {
				const entryPath = join(folder, entry);
				const resolved = resolveFile(entryPath) ?? resolveIndex(entryPath);
				if (resolved) {
					return resolved;
				}
			}
		}
		return resolveIndex(folder);
	}

	function resolvePath(path: string, platform: Platform): string | undefined {
		return resolveFile(path) ?? resolveFolder(path, platform);
	}

	//#endregion Dateien und Ordner

	//#region Pakete

	/**
	 * Sucht das Paket in node_modules vom Ordner des Importeurs nach oben. Das erste Paket mit
	 * package.json entscheidet, auch wenn der Unterpfad darin fehlt. Ohne package.json wird
	 * weitergesucht, wenn der Pfad darin nicht existiert (Node hielte schon am Ordner an, ob es den
	 * gibt, kann der Host nicht sagen).
	 */
	function resolvePackage(specifier: string, importerFolder: string, platform: Platform, kind: ImportKind): string | undefined {
		const parsed = parsePackageSpecifier(specifier);
		if (!parsed) {
			return undefined;
		}
		const { packageName, subpath } = parsed;
		let folder = importerFolder;
		while (true) {
			if (basename(folder) !== 'node_modules') {
				const packageFolder = join(folder, 'node_modules', packageName);
				const packageJson = getPackage(packageFolder)?.packageJson;
				if (packageJson) {
					return resolveInPackage(packageFolder, packageJson, subpath, platform, kind);
				}
				const resolved = resolvePath(join(packageFolder, subpath), platform);
				if (resolved) {
					return resolved;
				}
			}
			const parentFolder = dirname(folder);
			if (parentFolder === folder) {
				return undefined;
			}
			folder = parentFolder;
		}
	}

	/**
	 * Mit exports gilt nur, was exports freigibt, ohne angehängte Endungen. Ohne exports ist jeder
	 * Pfad im Paket erreichbar.
	 */
	function resolveInPackage(
		packageFolder: string,
		packageJson: PackageJson,
		subpath: string,
		platform: Platform,
		kind: ImportKind,
	): string | undefined {
		if (packageJson.exports !== undefined) {
			const target = resolveExports(packageJson.exports, subpath, [platform, kind, 'default']);
			if (typeof target !== 'string') {
				return undefined;
			}
			const targetPath = join(packageFolder, target);
			return host.fileExists(targetPath)
				? targetPath
				: undefined;
		}
		return subpath === '.'
			? resolveFolder(packageFolder, platform)
			: resolvePath(join(packageFolder, subpath), platform);
	}

	//#endregion Pakete

	//#region Feld browser

	/**
	 * Was das Feld browser des Pakets, zu dem der Importeur gehört, aus einem Paketnamen macht:
	 * undefined, wenn es ihn nicht nennt.
	 */
	function mapSpecifierForBrowser(specifier: string, importerFilePath: string): false | { path: string; } | { specifier: string; } | undefined {
		const owningPackage = findOwningPackage(importerFilePath);
		const browserMap = owningPackage && getBrowserMap(owningPackage.packageJson);
		if (!browserMap
			|| !Object.hasOwn(browserMap, specifier)) {
			return undefined;
		}
		const mapped = browserMap[specifier];
		if (mapped === false) {
			return false;
		}
		if (typeof mapped !== 'string') {
			return undefined;
		}
		return isPathSpecifier(mapped)
			? { path: join(owningPackage.folder, mapped) }
			: { specifier: mapped };
	}

	/**
	 * Was das Feld browser des Pakets, zu dem die aufgelöste Datei gehört, aus ihr macht. Ein
	 * Schlüssel ohne Endung trifft auch die Datei mit Endung. undefined, wenn das Ziel fehlt.
	 */
	function mapFileForBrowser(filePath: string): false | string | undefined {
		const owningPackage = findOwningPackage(filePath);
		const browserMap = owningPackage && getBrowserMap(owningPackage.packageJson);
		if (!browserMap) {
			return filePath;
		}
		for (const [key, mapped] of Object.entries(browserMap)) {
			if (!isPathSpecifier(key)) {
				continue;
			}
			const keyPath = join(owningPackage.folder, key);
			const matches = filePath === keyPath
				|| implicitExtensions.some(extension => filePath === keyPath + extension);
			if (!matches) {
				continue;
			}
			if (mapped === false) {
				return false;
			}
			if (typeof mapped === 'string') {
				return resolvePath(join(owningPackage.folder, mapped), 'browser');
			}
		}
		return filePath;
	}

	//#endregion Feld browser

	function resolveUnmapped(specifier: string, importerFilePath: string, platform: Platform, kind: ImportKind): ModuleResolution {
		if (specifier.startsWith('node:')) {
			return { type: 'builtin', name: specifier.slice('node:'.length) };
		}
		let filePath: string | undefined;
		if (isPathSpecifier(specifier)) {
			filePath = resolvePath(
				isAbsolute(specifier)
					? specifier
					: join(dirname(importerFilePath), specifier),
				platform);
		}
		else {
			if (nodeBuiltinModules.has(specifier)) {
				return { type: 'builtin', name: specifier };
			}
			filePath = resolvePackage(specifier, dirname(importerFilePath), platform, kind);
		}
		return filePath
			? { type: 'file', filePath: filePath, packageName: getPackageName(filePath) }
			: { type: 'notFound' };
	}

	function resolveWithoutCatch(specifier: string, importerFilePath: string, platform: Platform, kind: ImportKind): ModuleResolution {
		if (platform !== 'browser') {
			return resolveUnmapped(specifier, importerFilePath, platform, kind);
		}
		let resolution: ModuleResolution;
		const mappedSpecifier = isPathSpecifier(specifier)
			? undefined
			: mapSpecifierForBrowser(specifier, importerFilePath);
		if (mappedSpecifier === false) {
			return { type: 'empty' };
		}
		if (mappedSpecifier && 'path' in mappedSpecifier) {
			const filePath = resolvePath(mappedSpecifier.path, platform);
			resolution = filePath
				? { type: 'file', filePath: filePath, packageName: getPackageName(filePath) }
				: { type: 'notFound' };
		}
		else {
			resolution = resolveUnmapped(mappedSpecifier?.specifier ?? specifier, importerFilePath, platform, kind);
		}
		if (resolution.type !== 'file') {
			return resolution;
		}
		const mappedFilePath = mapFileForBrowser(resolution.filePath);
		if (mappedFilePath === false) {
			return { type: 'empty' };
		}
		return mappedFilePath
			? { type: 'file', filePath: mappedFilePath, packageName: getPackageName(mappedFilePath) }
			: { type: 'notFound' };
	}

	return {
		resolve: (specifier, importerFilePath, platform, kind) => {
			try {
				return resolveWithoutCatch(specifier, importerFilePath, platform, kind);
			}
			catch (error) {
				if (error instanceof InvalidPackageError) {
					return { type: 'invalidPackage', packageJsonPath: error.packageJsonPath };
				}
				throw error;
			}
		},
	};
}

//#region exports

/**
 * Löst einen Unterpfad (. oder ./x) über das Feld exports auf, nach PACKAGE_EXPORTS_RESOLVE von
 * Node. Liefert das Ziel relativ zum Paket (./x.js), sonst undefined.
 */
export function resolveExports(exports: unknown, subpath: string, conditions: string[]): string | undefined {
	if (!isObject(exports)
		|| !Object.keys(exports).some(key => key.startsWith('.'))) {
		// Ein String, eine Liste oder Bedingungen ohne Unterpfade gelten für . allein.
		return subpath === '.'
			? resolveTarget(exports, undefined, conditions) ?? undefined
			: undefined;
	}
	if (Object.keys(exports).some(key => !key.startsWith('.'))) {
		// Unterpfade und Bedingungen gemischt: ungültig.
		return undefined;
	}
	if (Object.hasOwn(exports, subpath)
		&& !subpath.includes('*')) {
		return resolveTarget(exports[subpath], undefined, conditions) ?? undefined;
	}
	const patternMatch = findPatternKey(Object.keys(exports), subpath);
	return patternMatch
		? resolveTarget(exports[patternMatch.key], patternMatch.match, conditions) ?? undefined
		: undefined;
}

/**
 * Der Schlüssel mit genau einem *, der subpath trifft. Bei mehreren gewinnt der längste Teil vor
 * dem *, dann der längere Schlüssel (PATTERN_KEY_COMPARE).
 */
function findPatternKey(keys: string[], subpath: string): { key: string; match: string; } | undefined {
	let best: { key: string; match: string; prefixLength: number; } | undefined;
	for (const key of keys) {
		const starIndex = key.indexOf('*');
		if (starIndex === -1
			|| key.indexOf('*', starIndex + 1) !== -1) {
			continue;
		}
		const prefix = key.slice(0, starIndex);
		const suffix = key.slice(starIndex + 1);
		if (!subpath.startsWith(prefix)
			|| !subpath.endsWith(suffix)
			|| subpath.length < key.length) {
			continue;
		}
		if (best
			&& (prefix.length < best.prefixLength
				|| (prefix.length === best.prefixLength && key.length <= best.key.length))) {
			continue;
		}
		best = {
			key: key,
			match: subpath.slice(prefix.length, subpath.length - suffix.length),
			prefixLength: prefix.length,
		};
	}
	return best;
}

/**
 * Ein Ziel in exports. null heißt ausdrücklich nicht exportiert und beendet die Suche, undefined
 * heißt keine passende Bedingung oder ungültiges Ziel, dann geht die Suche weiter.
 */
function resolveTarget(target: unknown, patternMatch: string | undefined, conditions: string[]): string | null | undefined {
	if (typeof target === 'string') {
		const replaced = patternMatch === undefined
			? target
			: target.replaceAll('*', patternMatch);
		return isValidExportTarget(replaced)
			? replaced
			: undefined;
	}
	if (target === null) {
		return null;
	}
	if (Array.isArray(target)) {
		for (const element of target) {
			const resolved = resolveTarget(element, patternMatch, conditions);
			if (resolved !== undefined) {
				return resolved;
			}
		}
		return undefined;
	}
	if (isObject(target)) {
		for (const [condition, conditionalTarget] of Object.entries(target)) {
			if (condition !== 'default'
				&& !conditions.includes(condition)) {
				continue;
			}
			const resolved = resolveTarget(conditionalTarget, patternMatch, conditions);
			if (resolved !== undefined) {
				return resolved;
			}
		}
	}
	return undefined;
}

/**
 * Wie Node: Das Ziel beginnt mit ./ und führt weder mit .. aus dem Paket noch in node_modules.
 */
function isValidExportTarget(target: string): boolean {
	if (!target.startsWith('./')) {
		return false;
	}
	return target
		.slice(2)
		.split(/[\\/]/)
		.every(segment => segment !== '..' && segment !== '.' && segment !== 'node_modules');
}

//#endregion exports

//#region Hilfen

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object'
		&& value !== null
		&& !Array.isArray(value);
}

/**
 * Ein Pfad (./x, ../x, /x, C:\x) im Unterschied zu einem Paketnamen.
 */
function isPathSpecifier(specifier: string): boolean {
	return specifier === '.'
		|| specifier === '..'
		|| specifier.startsWith('./')
		|| specifier.startsWith('../')
		|| isAbsolute(specifier);
}

/**
 * Paketname und Unterpfad (. oder ./x): lodash/fp → lodash und ./fp, @scope/name/x → @scope/name
 * und ./x. undefined bei einem ungültigen Namen.
 */
export function parsePackageSpecifier(specifier: string): { packageName: string; subpath: string; } | undefined {
	const segments = specifier.split('/');
	const nameLength = specifier.startsWith('@') ? 2 : 1;
	if (segments.length < nameLength
		|| segments.slice(0, nameLength).some(segment => segment === '' || segment === '.' || segment === '..')) {
		return undefined;
	}
	const rest = segments.slice(nameLength);
	return {
		packageName: segments.slice(0, nameLength).join('/'),
		subpath: rest.length
			? './' + rest.join('/')
			: '.',
	};
}

/**
 * Der Name des Pakets aus dem Pfad: was nach dem letzten node_modules steht, bei @scope zwei
 * Segmente.
 */
function getPackageName(filePath: string): string | undefined {
	const segments = filePath.split(/[\\/]/);
	const index = segments.lastIndexOf('node_modules');
	if (index === -1) {
		return undefined;
	}
	const first = segments[index + 1];
	if (!first) {
		return undefined;
	}
	return first.startsWith('@')
		? `${first}/${segments[index + 2]}`
		: first;
}

/**
 * Die Einstiegsfelder in dieser Reihenfolge. Für node nur main: Node selbst wertet module nicht aus,
 * und was der Resolver findet, muss das sein, was Node lädt. Für browser wie die Bundler zuerst
 * browser (nur als String, als Objekt bildet es Pfade ab), dann module.
 */
function getEntryFields(packageJson: PackageJson, platform: Platform): string[] {
	const fields = platform === 'browser'
		? [packageJson.browser, packageJson.module, packageJson.main]
		: [packageJson.main];
	return fields.filter((entry): entry is string => typeof entry === 'string');
}

function getBrowserMap(packageJson: PackageJson): Record<string, unknown> | undefined {
	return isObject(packageJson.browser)
		? packageJson.browser
		: undefined;
}

//#endregion Hilfen
