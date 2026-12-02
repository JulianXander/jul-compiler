import { Positioned } from '../compiler-errors.js';
import { forEachChild, ParsedFile, ParseExpression, ParseFunctionLiteral, PositionedExpression } from '../syntax-tree.js';

// Auswertung von jul test --coverage: aus den Zählern, die der Emitter je Funktionsliteral setzt
// (EmitOptions.coverage), die Abdeckung je Datei. Ohne IO, die Zähler liefert der Aufrufer.

//#region Typen

/**
 * Ein instrumentiertes Funktionsliteral, auch ein Arm eines Branchings. Positionen 0-basiert.
 */
export interface FunctionCoverage extends Positioned {
	/**
	 * Der Name der Definition, deren Wert das Literal ist, sonst undefined.
	 */
	name: string | undefined;
	/**
	 * Wie oft das Literal aufgerufen wurde.
	 */
	count: number;
}

/**
 * Ein Branching mit mindestens einem instrumentierten Arm.
 */
export interface BranchingCoverage extends Positioned {
	/**
	 * Die Arme als Indizes in FileCoverage.functions, in der Reihenfolge der Branches. Arme, die der
	 * Emitter weglässt (JUL5152), fehlen.
	 */
	arms: number[];
}

export interface LineCoverage {
	rowIndex: number;
	count: number;
}

export interface FileCoverage {
	filePath: string;
	functions: FunctionCoverage[];
	branchings: BranchingCoverage[];
	/**
	 * Nur Zeilen mit Code, aufsteigend.
	 */
	lines: LineCoverage[];
}

//#endregion Typen

/**
 * Die Abdeckung einer Datei. `instrumentedIds` sind die Knoten-Ids der Funktionsliterale, die der
 * Emitter mit einem Zähler versehen hat, `counters` die Zähler nach dem Lauf, indiziert über die
 * Knoten-Id. Ohne `counters` wurde das Modul nie geladen, dann ist alles 0.
 *
 * Eine Zeile zählt wie das innerste instrumentierte Funktionsliteral, in dessen Rumpf sie liegt,
 * auf oberster Ebene wie das Laden der Datei. Die erste Zeile eines Literals gehört noch zur
 * umgebenden Anweisung (`f = (x) =>` ist die Definition), außer bei einem Arm: Der steht in einer
 * eigenen Zeile und zählt dort selbst. Die Zeilen eines nicht instrumentierten Literals (ein Arm,
 * den der Emitter weglässt) sind kein Code.
 */
export function getFileCoverage(
	parsed: ParsedFile,
	instrumentedIds: ReadonlySet<number>,
	counters: ArrayLike<number> | undefined,
): FileCoverage {
	const expressions = (parsed.checked ?? parsed.syntax).expressions ?? [];
	const isInstrumented = (literal: ParseFunctionLiteral) =>
		literal.id !== undefined
		&& instrumentedIds.has(literal.id);
	const getCount = (literal: ParseFunctionLiteral) =>
		literal.id === undefined
			? 0
			: counters?.[literal.id] ?? 0;

	//#region Funktionen und Branchings
	const functions: FunctionCoverage[] = [];
	const branchings: BranchingCoverage[] = [];
	const branchingsByNode = new Map<PositionedExpression, BranchingCoverage>();
	const collectFunctions = (expression: PositionedExpression): undefined => {
		if (expression.type === 'functionLiteral'
			&& isInstrumented(expression)) {
			const parent = expression.parent;
			const functionIndex = functions.length;
			functions.push({
				...getRange(expression),
				name: parent?.type === 'definition' && parent.value === expression
					? parent.name.name
					: undefined,
				count: getCount(expression),
			});
			if (parent?.type === 'branching') {
				let branching = branchingsByNode.get(parent);
				if (!branching) {
					branching = { ...getRange(parent), arms: [] };
					branchingsByNode.set(parent, branching);
					branchings.push(branching);
				}
				branching.arms.push(functionIndex);
			}
		}
		forEachChild(expression, collectFunctions);
		return undefined;
	};
	expressions.forEach(collectFunctions);
	//#endregion Funktionen und Branchings

	//#region Zeilen
	const lineCounts = new Map<number, number>();
	const setRows = (firstRow: number, lastRow: number, count: number) => {
		for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex++) {
			lineCounts.set(rowIndex, count);
		}
	};
	const visitStatement = (statement: ParseExpression, count: number, firstRow: number) => {
		setRows(Math.max(statement.startRowIndex, firstRow), statement.endRowIndex, count);
		visitNestedLiterals(statement);
	};
	// Das Äußere zuerst, das Innere überschreibt danach seine Zeilen. Die Rumpfzeilen eines Literals
	// fallen erst ganz weg, dann setzen seine Anweisungen ihre Zeilen: Kommentar- und Leerzeilen im
	// Rumpf sind so kein Code.
	const visitNestedLiterals = (expression: PositionedExpression): undefined => {
		forEachChild(expression, child => {
			if (child.type !== 'functionLiteral') {
				return visitNestedLiterals(child);
			}
			const firstRow = expression.type === 'branching'
				? child.startRowIndex
				: child.startRowIndex + 1;
			for (let rowIndex = firstRow; rowIndex <= child.endRowIndex; rowIndex++) {
				lineCounts.delete(rowIndex);
			}
			if (isInstrumented(child)) {
				const count = getCount(child);
				if (firstRow === child.startRowIndex) {
					lineCounts.set(firstRow, count);
				}
				child.body.forEach(statement => {
					visitStatement(statement, count, firstRow);
				});
			}
			return undefined;
		});
		return undefined;
	};
	const loadCount = counters ? 1 : 0;
	expressions.forEach(expression => {
		visitStatement(expression, loadCount, 0);
	});
	const lines = [...lineCounts]
		.map(([rowIndex, count]) => ({ rowIndex: rowIndex, count: count }))
		.sort((a, b) => a.rowIndex - b.rowIndex);
	//#endregion Zeilen

	return {
		filePath: parsed.filePath,
		functions: functions,
		branchings: branchings,
		lines: lines,
	};
}

export interface CoverageTotals {
	/**
	 * Funktionsliterale, die mindestens einmal liefen.
	 */
	coveredCount: number;
	/**
	 * Alle instrumentierten Funktionsliterale.
	 */
	functionCount: number;
}

/**
 * Gelaufene und alle instrumentierten Funktionsliterale über alle Dateien.
 */
export function getCoverageTotals(files: readonly FileCoverage[]): CoverageTotals {
	let coveredCount = 0;
	let functionCount = 0;
	files.forEach(file => {
		file.functions.forEach(coveredFunction => {
			functionCount++;
			if (coveredFunction.count) {
				coveredCount++;
			}
		});
	});
	return { coveredCount: coveredCount, functionCount: functionCount };
}

function getRange(expression: Positioned): Positioned {
	return {
		startRowIndex: expression.startRowIndex,
		startColumnIndex: expression.startColumnIndex,
		endRowIndex: expression.endRowIndex,
		endColumnIndex: expression.endColumnIndex,
	};
}
