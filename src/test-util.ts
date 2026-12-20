import { CheckResult, getTypeInfo } from './checker/check-result.js';
import type { ParsedDocuments } from './checker/checker.js';
import { errorInfos } from './compiler-errors.js';
import type { BundleEmitOptions } from './compiler/emitter.js';
import { forEachChild, ParseExpressionBase, PositionedExpression } from './syntax-tree.js';

/**
 * Ein Modul ohne Importe, wie es im Bundle unter $$m0 stünde. Ein Test führt sein JS mit der
 * Runtime als Parametern aus und liefert am Ende $$m0.
 */
export const standaloneModule: BundleEmitOptions = {
	moduleJs: '$$m0',
	getImportedModule: () => undefined,
};

/**
 * Macht aus einer Prüffunktion einen Test-Helfer, der Fehler an der Aufrufstelle meldet, wie
 * t.Helper() in Go. Scheitert eine Prüfung im Helfer, beginnt der Stack beim Aufrufer - der
 * oberste Frame im Testoutput ist dann die Zeile des Falls, nicht die expect-Zeile im Helfer.
 */
export function reportAtCaller<A extends unknown[]>(helper: (...args: A) => void): (...args: A) => void {
	const wrapped = (...args: A): void => {
		try {
			helper(...args);
		}
		catch (error) {
			if (error instanceof Error) {
				Error.captureStackTrace(error, wrapped);
			}
			throw error;
		}
	};
	return wrapped;
}

/**
 * Prüft die Herkunftsregel von Invalid: Der Typ entsteht nur, wo schon ein Fehler gemeldet ist.
 * Liefert die Positionen (datei:zeile:spalte, 1-basiert) aller Ausdrücke mit Typ Invalid, wenn in
 * keiner der geprüften Dateien ein Fehler mit Schweregrad error steht. Der Fehler darf in einer
 * anderen Datei stehen, weil ein Import den Typ in die importierende Datei trägt.
 */
export function findInvalidWithoutError(documents: ParsedDocuments): string[] {
	const files = Object.values(documents).filter(file => file.checked);
	const hasError = files.some(file => file.checked!.errors.some(error => errorInfos[error.code].severity === 'error'));
	if (hasError) {
		return [];
	}
	const positions: string[] = [];
	const visit = (checkResult: CheckResult, filePath: string, expression: PositionedExpression): undefined => {
		const typeInfo = getTypeInfo(checkResult, expression as ParseExpressionBase);
		if (typeInfo?.type.julType === 'invalid') {
			positions.push(`${filePath}:${expression.startRowIndex + 1}:${expression.startColumnIndex + 1}`);
		}
		forEachChild(expression, child => visit(checkResult, filePath, child));
		return undefined;
	};
	files.forEach(file => {
		file.checked!.expressions?.forEach(expression => visit(file.checkResult!, file.filePath, expression));
	});
	return positions;
}
