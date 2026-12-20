import { Ajv, ErrorObject } from 'ajv';
import { existsSync } from 'fs';
import { load } from 'js-yaml';
import { dirname, join, resolve, sep } from 'path';
import configSchema from './jul-config-schema.json' with { type: 'json' };
import { readTextFile } from '../node-util.js';
import type { Platform } from './module-resolver.js';

export const configFileName = 'jul-config.yaml';

/**
 * Eine Plattform samt Ausgabe. jul baut alle Ziele einer Config.
 */
export interface TargetConfiguration {
	platform: Platform;
	/**
	 * Relativ zum Config-Ordner.
	 */
	outputFolder: string;
	/**
	 * Nur bei node. Default: false
	 */
	cli?: boolean;
}

export interface JulCompilerConfiguration {
	entryFilePath: string;
	targets: TargetConfiguration[];
	/**
	 * Default: true
	 */
	warnUnknown?: boolean;
	/**
	 * Default: false. Unter jul test immer an.
	 */
	checkAssertions?: boolean;
}

export const defaultWarnUnknown = true;

const validateConfig = new Ajv().compile(configSchema);

/**
 * Parst und validiert den Inhalt einer jul-config.yaml.
 */
export function parseConfig(configYaml: string): JulCompilerConfiguration {
	const config = load(configYaml) as JulCompilerConfiguration;
	if (!validateConfig(config)) {
		throw new Error(`Configuration file does not match schema: ${validateConfig.errors!.map(formatSchemaError).join(', ')}`);
	}
	const conflict = findOutputFolderConflict(config.targets.map(target => target.outputFolder));
	if (conflict) {
		throw new Error(`Output folders ${conflict[0]} and ${conflict[1]} of two targets must neither be the same nor contain each other. Building one target would delete the output of the other.`);
	}
	return config;
}

/**
 * Die Meldung von ajv, bei einem unbekannten Feld mit dessen Namen, den ajv nur in params nennt. Ein
 * Feld, das nur unter einer Bedingung verboten ist (cli bei browser), hat im Schema den Typ false,
 * ajv meldet dafür nur „boolean schema is false“.
 */
function formatSchemaError(error: ErrorObject): string {
	const location = error.instancePath || '/';
	switch (error.keyword) {
		case 'additionalProperties':
			return `${location} ${error.message}: ${error.params.additionalProperty}`;
		case 'false schema':
			return `${location} is not allowed here`;
		default:
			return `${location} ${error.message}`;
	}
}

/**
 * Das erste Paar von Ausgabeordnern, die gleich sind oder von denen einer den anderen enthält, so
 * geschrieben wie in der Config. Verglichen wird ohne Unterscheidung von Groß- und Kleinschreibung,
 * weil die Dateisysteme unter Windows und macOS meist nicht unterscheiden. Alle Ordner sind relativ
 * zum selben Config-Ordner, deshalb genügt resolve gegen einen beliebigen Ordner.
 */
function findOutputFolderConflict(outputFolders: string[]): [string, string] | undefined {
	const resolvedFolders = outputFolders.map(folder => resolve(folder).toLowerCase());
	for (let index = 0; index < outputFolders.length; index++) {
		for (let otherIndex = index + 1; otherIndex < outputFolders.length; otherIndex++) {
			if (containsFolder(resolvedFolders[index]!, resolvedFolders[otherIndex]!)
				|| containsFolder(resolvedFolders[otherIndex]!, resolvedFolders[index]!)) {
				return [outputFolders[index]!, outputFolders[otherIndex]!];
			}
		}
	}
	return undefined;
}

/**
 * Ob inner gleich outer ist oder darin liegt. outer endet nur als Wurzel (C:\ oder /) auf sep.
 */
function containsFolder(outer: string, inner: string): boolean {
	return inner === outer
		|| inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Die nächste jul-config.yaml im Ordner oder darüber.
 */
export function findConfigFilePath(startFolder: string): string | undefined {
	let folder = startFolder;
	while (true) {
		const configFilePath = join(folder, configFileName);
		if (existsSync(configFilePath)) {
			return configFilePath;
		}
		const parentFolder = dirname(folder);
		if (parentFolder === folder) {
			return undefined;
		}
		folder = parentFolder;
	}
}

/**
 * Die nächste jul-config.yaml über der Datei, undefined ohne Config oder bei einer ungültigen. Der
 * Language Server fragt je Checklauf und Datei, die Config wird deshalb jedes Mal neu gelesen,
 * damit eine Änderung sofort gilt.
 */
function readConfigOfFile(filePath: string): JulCompilerConfiguration | undefined {
	const configFilePath = findConfigFilePath(dirname(filePath));
	if (!configFilePath) {
		return undefined;
	}
	try {
		return parseConfig(readTextFile(configFilePath));
	}
	catch {
		return undefined;
	}
}

/**
 * Ob für die Datei unknown als Warnung gemeldet wird: nach der nächsten jul-config.yaml, ohne
 * Config oder bei einer ungültigen gilt der Standard.
 */
export function readWarnUnknown(filePath: string): boolean {
	return readConfigOfFile(filePath)?.warnUnknown ?? defaultWarnUnknown;
}

/**
 * Die Plattformen der Ziele der nächsten jul-config.yaml, je einmal. Ohne Config oder bei einer
 * ungültigen keine: Ohne Ziel wird nichts gebaut, also auch nichts aufgelöst.
 */
export function readPlatforms(filePath: string): Platform[] {
	const targets = readConfigOfFile(filePath)?.targets ?? [];
	return [...new Set(targets.map(target => target.platform))];
}
