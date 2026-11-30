/**
 * Analyse eines Regex-Patterns ohne Flags: Gruppen in der Reihenfolge ihrer öffnenden Klammern, ob
 * eine Gruppe sicher am Match beteiligt ist, und ob interpolierte Teilmuster an erlaubten Stellen
 * stehen. Die Gültigkeit prüft `new RegExp`, der Scan setzt sie nicht voraus, liefert auf einem
 * ungültigen Pattern aber kein verlässliches Ergebnis.
 *
 * Importiert nichts aus dem Checker, damit Checker, Emitter und Language Server es nutzen.
 */

import type { RegexGroup } from '../syntax-tree.js';

export type { RegexGroup };

/**
 * Ein interpoliertes Teilmuster. groups undefined: Gruppen unbekannt (allgemeiner Regex).
 */
export interface RegexInterpolation {
	readonly groups?: readonly RegexGroup[];
}

export type RegexPart = string | RegexInterpolation;

export type InvalidInterpolationReason =
	| 'escape'
	| 'characterClass'
	| 'quantifier'
	| 'groupHead';

export interface InvalidInterpolation {
	/**
	 * Index der Interpolation unter allen Interpolationen des Patterns, ab 0.
	 */
	readonly index: number;
	readonly reason: InvalidInterpolationReason;
}

export interface RegexAnalysis {
	/**
	 * In der Reihenfolge der öffnenden Klammern, die Gruppen interpolierter Teilmuster an deren Stelle.
	 */
	readonly groups: readonly RegexGroup[];
	/**
	 * Mindestens ein interpoliertes Teilmuster hat unbekannte Gruppen.
	 */
	readonly isDynamic: boolean;
	readonly invalidInterpolations: readonly InvalidInterpolation[];
	/**
	 * Jeder Name, der mehr als einmal vorkommt, einmal.
	 */
	readonly duplicateNames: readonly string[];
	/**
	 * Meldung von `new RegExp` für das Gerüst, mit `(?:)` an jeder Interpolationsstelle.
	 */
	readonly syntaxError?: string;
}

//#region Baum

interface GroupNode {
	readonly type: 'group';
	readonly capturing: boolean;
	readonly name?: string;
	/**
	 * Negativer Lookaround oder unbekanntes Konstrukt: Was darin liegt, ist nie sicher beteiligt.
	 */
	readonly optionalContent: boolean;
	readonly level: Level;
	quantifiedOptional: boolean;
}

interface InterpolationNode {
	readonly type: 'interpolation';
	readonly groups?: readonly RegexGroup[];
	quantifiedOptional: boolean;
}

interface Level {
	readonly items: (GroupNode | InterpolationNode)[];
	hasAlternation: boolean;
}

//#endregion Baum

/**
 * Ein Quantor, der auch null Wiederholungen erlaubt: `?`, `*`, `{0}`, `{0,n}`, `{0,}`.
 */
const optionalQuantifierRegex = /\?|\*|\{0(?:,[0-9]*)?\}/y;
/**
 * Ein angefangener Quantor vor einer Interpolationsstelle: `{`, `{2,`.
 */
const quantifierStartRegex = /(?<!\\)\{[0-9]*,?[0-9]*$/;
const groupHeadRegex = /\(\?(?::|=|!|<=|<!|<([^>]*)>)?/y;
const escapeSequenceRegex = /\\(?:k<[^>]*>|c[a-zA-Z]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[1-9][0-9]*|[^])?/y;

export function analyzeRegex(parts: readonly RegexPart[]): RegexAnalysis {
	// Gerüst mit einem Platzhalterzeichen je Interpolation, die Stellen gemerkt
	let skeleton = '';
	let validationSource = '';
	const interpolationAt = new Map<number, number>();
	const interpolations: RegexInterpolation[] = [];
	parts.forEach(part => {
		if (typeof part === 'string') {
			skeleton += part;
			validationSource += part;
			return;
		}
		interpolationAt.set(skeleton.length, interpolations.length);
		interpolations.push(part);
		skeleton += 'x';
		validationSource += '(?:)';
	});

	const invalidInterpolations: InvalidInterpolation[] = [];
	const reportRange = (start: number, end: number, reason: InvalidInterpolationReason) => {
		for (let position = start; position < end; position++) {
			const index = interpolationAt.get(position);
			if (index !== undefined) {
				invalidInterpolations.push({ index: index, reason: reason });
			}
		}
	};

	const root: Level = { items: [], hasAlternation: false };
	const stack: { node: GroupNode; outer: Level; }[] = [];
	let level = root;
	let position = 0;
	/**
	 * Markiert das zuletzt geschlossene Atom (Gruppe oder Interpolation) als optional, wenn ein Quantor
	 * mit null Wiederholungen folgt.
	 */
	const checkQuantifier = (atom: GroupNode | InterpolationNode) => {
		optionalQuantifierRegex.lastIndex = position;
		if (optionalQuantifierRegex.test(skeleton)) {
			atom.quantifiedOptional = true;
		}
	};
	while (position < skeleton.length) {
		const interpolationIndex = interpolationAt.get(position);
		if (interpolationIndex !== undefined) {
			if (quantifierStartRegex.test(skeleton.slice(0, position))) {
				invalidInterpolations.push({ index: interpolationIndex, reason: 'quantifier' });
			}
			const node: InterpolationNode = {
				type: 'interpolation',
				groups: interpolations[interpolationIndex]!.groups,
				quantifiedOptional: false,
			};
			level.items.push(node);
			position++;
			checkQuantifier(node);
			continue;
		}
		const character = skeleton[position]!;
		switch (character) {
			case '\\': {
				escapeSequenceRegex.lastIndex = position;
				const length = escapeSequenceRegex.exec(skeleton)![0].length;
				reportRange(position + 1, position + length, 'escape');
				position += length;
				continue;
			}
			case '[': {
				const end = characterClassEnd(skeleton, position);
				reportRange(position + 1, end, 'characterClass');
				position = end;
				continue;
			}
			case '(': {
				let capturing = true;
				let name: string | undefined;
				let optionalContent = false;
				let headLength = 1;
				if (skeleton[position + 1] === '?') {
					groupHeadRegex.lastIndex = position;
					const head = groupHeadRegex.exec(skeleton)!;
					headLength = head[0].length;
					name = head[1];
					capturing = name !== undefined;
					const kind = head[0].slice(2);
					// (?x ohne bekannte Fortsetzung, z.B. Modifikatoren: Inhalt nicht sicher
					optionalContent = kind === '!' || kind === '<!' || kind === '';
				}
				reportRange(position + 1, position + headLength, 'groupHead');
				const node: GroupNode = {
					type: 'group',
					capturing: capturing,
					name: name,
					optionalContent: optionalContent,
					level: { items: [], hasAlternation: false },
					quantifiedOptional: false,
				};
				level.items.push(node);
				stack.push({ node: node, outer: level });
				level = node.level;
				position += headLength;
				continue;
			}
			case ')': {
				position++;
				const closed = stack.pop();
				if (closed) {
					level = closed.outer;
					checkQuantifier(closed.node);
				}
				continue;
			}
			case '|':
				level.hasAlternation = true;
				position++;
				continue;
			default:
				position++;
				continue;
		}
	}

	const groups: RegexGroup[] = [];
	const collect = (current: Level, inheritedOptional: boolean) => {
		current.items.forEach(item => {
			const optional = inheritedOptional || current.hasAlternation || item.quantifiedOptional;
			if (item.type === 'interpolation') {
				item.groups?.forEach(group => {
					groups.push({ name: group.name, optional: optional || group.optional });
				});
				return;
			}
			if (item.capturing) {
				groups.push({ name: item.name, optional: optional });
			}
			collect(item.level, optional || item.optionalContent);
		});
	};
	collect(root, false);

	const seenNames = new Set<string>();
	const duplicateNames = new Set<string>();
	groups.forEach(group => {
		if (group.name === undefined) {
			return;
		}
		if (seenNames.has(group.name)) {
			duplicateNames.add(group.name);
		}
		seenNames.add(group.name);
	});

	return {
		groups: groups,
		isDynamic: interpolations.some(interpolation => !interpolation.groups),
		invalidInterpolations: invalidInterpolations,
		duplicateNames: [...duplicateNames],
		syntaxError: getRegexSyntaxError(validationSource),
	};
}

/**
 * Position hinter dem `]`, das die Zeichenklasse ab start schließt. `[]` und `[^]` sind in JS
 * vollständige Klassen.
 */
function characterClassEnd(source: string, start: number): number {
	let position = start + 1;
	while (position < source.length) {
		const character = source[position]!;
		if (character === '\\') {
			position += 2;
			continue;
		}
		position++;
		if (character === ']') {
			return position;
		}
	}
	return position;
}

function getRegexSyntaxError(source: string): string | undefined {
	try {
		new RegExp(source);
		return undefined;
	}
	catch (error) {
		return (error as Error).message;
	}
}
