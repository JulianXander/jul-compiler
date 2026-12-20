import { RawSourceMap, SourceMapConsumer } from 'source-map';
import type { TestLocation } from '../runtime/test-runtime.js';
import { Extension } from '../util.js';

/**
 * Eine Zuordnung der Map eines Bundles, alles 0-basiert. Ohne original beendet sie die vorige
 * Zuordnung: Code des Bundlers, der keine Quelle hat.
 */
export interface SourceMapEntry {
	generatedLine: number;
	generatedColumn: number;
	original: {
		source: string;
		line: number;
		column: number;
	} | undefined;
}

/**
 * Die Zuordnungen einer Map, nach Position im erzeugten JS sortiert. Einmal je Bundle, nicht je
 * Fehler.
 */
export function getSourceMapEntries(sourceMap: RawSourceMap): SourceMapEntry[] {
	const entries: SourceMapEntry[] = [];
	new SourceMapConsumer(sourceMap).eachMapping(mapping => {
		entries.push({
			generatedLine: mapping.generatedLine - 1,
			generatedColumn: mapping.generatedColumn,
			// Ein Segment ohne Quelle meldet source-map 0.6 mit originalLine null (und source '.').
			original: mapping.originalLine === null
				? undefined
				: { source: mapping.source, line: mapping.originalLine - 1, column: mapping.originalColumn },
		});
	});
	return entries;
}

/**
 * Die erste Stelle im Stack, die in eine .jul-Datei zeigt, umgerechnet auf den Quelltext.
 * Browser wenden Source Maps nicht auf error.stack an, dort stehen die URLs der geladenen Bundles
 * mit Zeile und Spalte im erzeugten JS. Frames, deren Zuordnung in die Runtime, in fremden Code
 * oder in Code des Bundlers zeigt, Frames in unbekannten URLs und Stellen vor der ersten Zuordnung
 * werden übergangen.
 * Versteht die Formate von V8 (`at f (url:3:5)`) und Firefox/Safari (`f@url:3:5`).
 *
 * @param getEntries URL eines Bundles → die Zuordnungen seiner Map (getSourceMapEntries)
 */
export function getSourceLocationFromStack(
	stack: string,
	getEntries: (url: string) => SourceMapEntry[] | undefined,
): TestLocation | undefined {
	for (const frame of stack.split('\n')) {
		const match = /([^\s()@]+):(\d+):(\d+)/.exec(frame);
		if (!match) {
			continue;
		}
		const [, url, row, column] = match;
		const entries = getEntries(url!);
		if (!entries) {
			continue;
		}
		// Im Stack 1-basiert, in den Zuordnungen 0-basiert.
		const original = findEntry(entries, Number(row) - 1, Number(column) - 1)?.original;
		if (original?.source.endsWith(Extension.jul)) {
			return {
				file: original.source,
				row: original.line + 1,
				column: original.column + 1,
			};
		}
	}
	return undefined;
}

/**
 * Die letzte Zuordnung an oder vor der Stelle im erzeugten JS, auch auf einer früheren Zeile: Der
 * Emitter ordnet nicht jede Zeile zu.
 */
function findEntry(entries: SourceMapEntry[], line: number, column: number): SourceMapEntry | undefined {
	let found: SourceMapEntry | undefined;
	for (const entry of entries) {
		if (entry.generatedLine > line
			|| (entry.generatedLine === line && entry.generatedColumn > column)) {
			break;
		}
		found = entry;
	}
	return found;
}
