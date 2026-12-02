import { CheckResult, getTypeInfo } from './check-result.js';
import {
	CompileTimeDictionaryLiteralType,
	CompileTimeType,
	ParseBranching,
	ParseFunctionLiteral,
	ParseValueExpression,
	getOwnField,
} from '../syntax-tree.js';
import { isFunctionType, isParametersType, isSubtypeOf, resolveAlias, resolvePlaceholders } from './type-algebra.js';

/**
 * Welcher Test zur Laufzeit reicht, um die branches eines branchings auseinanderzuhalten.
 * Der Emitter vertraut dabei dem statischen Typ des gebranchten Werts: geprüft wird nicht, ob der
 * Wert seinen Typ erfüllt, sondern nur, welcher der laut Typ möglichen Fälle vorliegt.
 * Der Emitter baut daraus die Tests, der Checker meldet je branching, warum es bei _branch bleibt
 * (Hinweis branchingFallback, nur im Editor sichtbar).
 * Siehe docs/typed-emission.md.
 */

//#region Typen

/**
 * Laufzeitarten, wie getTypeError in runtime.ts sie unterscheidet. object umfasst alles, was
 * sich nicht billig abgrenzen lässt: Dictionary, Fraction, Stream, Typwerte.
 */
export type JsKind =
	| 'undefined'
	| 'boolean'
	| 'bigint'
	| 'number'
	| 'string'
	| 'function'
	| 'array'
	| 'date'
	| 'blob'
	| 'error'
	| 'regex'
	| 'object'
	;

export type BranchTest =
	/** Der Branch fängt alles, was an dieser Stelle noch möglich ist. */
	| { kind: 'always'; }
	/** Der Branch fängt nichts mehr von dem, was noch möglich ist, und wird nicht emittiert. */
	| { kind: 'never'; }
	/** Der Wert gehört zu einer der Laufzeitarten (negated: zu keiner). */
	| { kind: 'jsKind'; kinds: JsKind[]; negated: boolean; }
	| { kind: 'literal'; value: LiteralValue; }
	/** Der Wert ist gleich einem der Werte (undefined steht für Empty). */
	| { kind: 'literals'; values: Array<LiteralValue | undefined>; }
	/** Ein Feld mit Literaltyp unterscheidet die Glieder: Es ist gleich einem der Werte. */
	| { kind: 'field'; name: string; values: LiteralValue[]; }
	/**
	 * Der Wert liegt jenseits einer Literal-Grenze. guarded: Nicht jedes Glied hat die Laufzeitart der
	 * Grenze, vor dem Vergleich wird sie geprüft.
	 */
	| { kind: 'bound'; relation: 'greater' | 'less'; value: LiteralValue; jsKinds: Array<'bigint' | 'number'>; guarded: boolean; }
	/** Kopf Not(X): der Test für X, verneint */
	| { kind: 'not'; test: BranchTest; }
	;

export type LiteralValue = bigint | string | boolean | number;

const maxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);

export interface BranchDispatch {
	/** Ein Test je emittiertem branch. Nach einem always folgt keiner mehr. */
	tests: BranchTest[];
	/** false: nach dem letzten Test bleiben Werte übrig, die keinen branch treffen */
	exhaustive: boolean;
}

/**
 * Warum ein branching bei _branch bleibt. Der Checker meldet es als Hinweis (branchingFallback).
 * - arguments: nicht genau ein Argument ohne Spread
 * - argumentType: Ein Glied des Argumenttyps (uncheckable) hat keine bekannte Laufzeitart (Any, ein Typwert).
 * - branchHead: Der branch ist kein Funktionsliteral mit einem Typ als Kopf, oder sein Kopf ist ein
 *   Prädikat, das die Laufzeit aufrufen muss.
 * - branchTest: Kein billiger Test trennt den Kopf von den übrigen Gliedern.
 * - unknown: Der Argumenttyp fehlt (dann gibt es schon einen Fehler).
 */
export type BranchFallback =
	| { reason: 'arguments'; }
	/** whole: uncheckable ist der ganze Argumenttyp, nicht nur ein Teil davon */
	| { reason: 'argumentType'; uncheckable: CompileTimeType; whole: boolean; }
	| { reason: 'branchHead'; branchIndex: number; }
	| { reason: 'branchTest'; branchIndex: number; head: CompileTimeType; remaining: CompileTimeType[]; }
	| { reason: 'unknown'; }
	;

/** Was ein branch vom Argument verlangt */
type BranchRequirement =
	| { kind: 'catchAll'; }
	| { kind: 'type'; type: CompileTimeType; }
	;

//#endregion Typen

/**
 * undefined: die Typen geben keinen billigeren Test her als den vollen Check, oder das branching
 * liegt außerhalb dessen, was hier behandelt wird. Der Emitter bleibt dann bei _branch.
 */
export function getBranchDispatch(checkResult: CheckResult, branching: ParseBranching): BranchDispatch | undefined {
	const result = getBranchDispatchOrFallback(checkResult, branching);
	return 'reason' in result
		? undefined
		: result;
}

/** Wie getBranchDispatch, sagt aber statt undefined, warum es bei _branch bleibt. */
export function getBranchDispatchOrFallback(checkResult: CheckResult, branching: ParseBranching): BranchDispatch | BranchFallback {
	const argument = getSingleArgument(branching);
	if (!argument) {
		return { reason: 'arguments' };
	}
	const argumentType = getTypeInfo(checkResult, argument) && resolvePlaceholders(getTypeInfo(checkResult, argument)!.type);
	if (!argumentType) {
		return { reason: 'unknown' };
	}
	let remaining = getMembers(argumentType);
	if (!remaining) {
		const uncheckable = findUndispatchableType(argumentType);
		return uncheckable
			? { reason: 'argumentType', uncheckable: uncheckable, whole: uncheckable === resolveAlias(argumentType) }
			: { reason: 'unknown' };
	}
	const tests: BranchTest[] = [];
	for (const [branchIndex, branch] of branching.branches.entries()) {
		if (!remaining.length) {
			// Alles ist schon abgefangen, der Rest ist unerreichbar.
			return { tests: tests, exhaustive: true };
		}
		const requirement = getBranchRequirement(checkResult, branch);
		if (!requirement) {
			return { reason: 'branchHead', branchIndex: branchIndex };
		}
		if (requirement.kind === 'catchAll') {
			tests.push({ kind: 'always' });
			return { tests: tests, exhaustive: true };
		}
		const step = getBranchStep(remaining, requirement.type);
		if (!step) {
			return { reason: 'branchTest', branchIndex: branchIndex, head: requirement.type, remaining: remaining };
		}
		if (!step.remaining.length) {
			// Der branch fängt jeden noch möglichen Wert, auch wenn sein Test das allein nicht
			// sagt (letztes Literal einer Literal-Union): dann braucht es keinen Test mehr.
			tests.push({ kind: 'always' });
			return { tests: tests, exhaustive: true };
		}
		tests.push(step.test);
		if (step.test.kind === 'always') {
			return { tests: tests, exhaustive: true };
		}
		remaining = step.remaining;
	}
	return {
		tests: tests,
		exhaustive: !remaining.length,
	};
}

/**
 * Welcher Test zur Laufzeit reicht, um assume(value Target) zu prüfen, wenn value den statischen
 * Typ valueType hat. Dieselbe Frage wie für einen branch [Target] => …: Vertraut wird dem
 * statischen Typ, geprüft wird nur, welcher der laut Typ möglichen Fälle vorliegt.
 * always: Der statische Typ passt schon, es braucht keine Prüfung.
 * undefined: Die Typen geben keinen billigeren Test her als den vollen Check.
 */
export function getAssumeTest(valueType: CompileTimeType, targetType: CompileTimeType): BranchTest | undefined {
	const members = getMembers(resolvePlaceholders(valueType));
	if (!members) {
		return undefined;
	}
	const requirement = getRequirementForType(resolveAlias(resolvePlaceholders(targetType)));
	if (!requirement) {
		return undefined;
	}
	if (requirement.kind === 'catchAll') {
		return { kind: 'always' };
	}
	const step = getBranchStep(members, requirement.type);
	if (!step) {
		return undefined;
	}
	// Wie in getBranchDispatch: Fängt der Test jeden noch möglichen Wert, braucht es keinen.
	return step.remaining.length
		? step.test
		: { kind: 'always' };
}

/** Nur ?(x): ein geschriebenes Argument, kein Spread. */
function getSingleArgument(branching: ParseBranching): ParseValueExpression | undefined {
	const args = branching.args;
	if (args?.type !== 'list'
		|| args.values.length !== 1) {
		return undefined;
	}
	const value = args.values[0]!;
	return value.type === 'spread'
		? undefined
		: value;
}

/**
 * Nur Funktionsliterale mit Typ-Kopf über genau ein Element ([T] =>, Any =>) oder mit höchstens
 * einem Parameter ohne rest. Ein Funktionswert in Typ-Position ist ein Prädikat, das die Laufzeit
 * aufrufen muss - dafür gibt es keinen billigeren Test.
 */
function getBranchRequirement(checkResult: CheckResult, branch: ParseValueExpression): BranchRequirement | undefined {
	if (branch.type !== 'functionLiteral'
		|| !getTypeInfo(checkResult, branch)) {
		return undefined;
	}
	const functionType = resolveAlias(getTypeInfo(checkResult, branch)!.type);
	if (!isFunctionType(functionType)
		|| !hasExactHead(checkResult, branch)) {
		return undefined;
	}
	const paramsType = resolveAlias(functionType.ParamsType);
	if (isParametersType(paramsType)) {
		if (paramsType.rest
			|| paramsType.singleNames.length > 1) {
			return undefined;
		}
		const parameterType = paramsType.singleNames[0]?.type;
		return getRequirementForType(parameterType && resolveAlias(parameterType));
	}
	if (paramsType.julType === 'any') {
		return { kind: 'catchAll' };
	}
	if (paramsType.julType !== 'tuple'
		|| paramsType.ElementTypes.length !== 1) {
		return undefined;
	}
	return getRequirementForType(resolveAlias(paramsType.ElementTypes[0]!));
}

/**
 * Ob der Parametertyp des branch genau die Werte beschreibt, die der Kopf fängt. Ein Wert im Kopf
 * heißt "gleich diesem Wert". Bei einem berechneten Wert ([values.length().add(1)]) ist der
 * Parametertyp aber nur der statische Typ des Werts (GreaterInteger(1)), eine Obermenge. Ein Test
 * daraus würde zu viel fangen (Jul-Fund 96 in yugioh), und der Checker darf ihn nicht vom Rest
 * abziehen (branch-coverage.ts, BranchHead.exact). Exakt sind nur Typen (TypeOf) und Literale,
 * auch zusammengesetzt als Tupel oder Record.
 */
export function hasExactHead(checkResult: CheckResult, branch: ParseFunctionLiteral): boolean {
	const params = branch.params;
	if (params.type === 'parameters') {
		const fields = params.rest
			? [...params.singleFields, params.rest]
			: params.singleFields;
		// Ohne Typ-Angabe fängt ein Parameter alles.
		return fields.every(field => !field.typeGuard
			|| isExactHeadType(getTypeInfo(checkResult, field.typeGuard)?.type));
	}
	return isExactHeadType(getTypeInfo(checkResult, params)?.type);
}

function isExactHeadType(type: CompileTimeType | undefined): boolean {
	if (!type) {
		return false;
	}
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'typeOf':
		case 'booleanLiteral':
		case 'integerLiteral':
		case 'floatLiteral':
		case 'textLiteral':
		case 'empty':
			return true;
		// Ein Funktionswert im Kopf ist ein Prädikat: Die Abdeckung zieht ihn über seine Identität ab
		// (branch-coverage.ts), der Dispatch lehnt ihn ohnehin ab (getRequirementForType).
		case 'function':
		case 'predicate':
			return true;
		// [x] => ist ein Tupel aus dem einen Kopf, [[1 2]] => ein Tupel im Tupel.
		case 'tuple':
			return resolved.ElementTypes.every(isExactHeadType);
		case 'dictionaryLiteral':
			return Object.values(resolved.Fields).every(field => !field.optional && isExactHeadType(field.type));
		default:
			return false;
	}
}

function getRequirementForType(type: CompileTimeType | undefined): BranchRequirement | undefined {
	if (!type
		|| type.julType === 'any') {
		return { kind: 'catchAll' };
	}
	if (isFunctionType(type)) {
		return undefined;
	}
	return { kind: 'type', type: type };
}

//#region Schritt je branch

/**
 * partial: Ein Glied im Rest kann zum Teil gefangen sein (Text bei Kopf Or(§a§ §b§)). Der Test ist
 * trotzdem für jeden Wert exakt, aber der Rest ist keine Teilung der Glieder, siehe getNotStep.
 */
type BranchStep = { test: BranchTest; remaining: CompileTimeType[]; partial?: boolean; };

/**
 * Teilt die noch möglichen Glieder in die, die der branch sicher fängt, und die, die er sicher
 * nicht fängt. Bleibt ein Glied unentschieden, gibt es keinen exakten billigen Test.
 * Erst der Test nach Laufzeitart bzw. Feld, dann der Vergleich mit einer Grenze, sonst (Kopf ist eine Union
 * aus Einzelwerten) der Vergleich mit den Werten. Die Art zuerst: Bei Or([] PositiveInteger) mit Kopf
 * PositiveInteger reicht x !== undefined, der Vergleich wäre überflüssig.
 */
function getBranchStep(
	remaining: CompileTimeType[],
	required: CompileTimeType,
): BranchStep | undefined {
	if (required.julType === 'not') {
		return getNotStep(remaining, required.SourceType);
	}
	return getKindStep(remaining, required)
		?? getBoundStep(remaining, required)
		?? getSingletonStep(remaining, required);
}

/**
 * Der Kopf ist Not(X) (früher Ausstieg wie [Not(GameCardId)] => …): Der Test für X, verneint, ist für jeden
 * Wert genauso exakt wie der Test für X selbst. Nach dem branch bleibt, was X fängt. Genau bekannt ist das nur,
 * wenn der Schritt für X die Glieder vollständig teilt (Laufzeitart, Einzelwerte). Bei Literal, Grenze und
 * Feld kann ein Glied teilweise gefangen sein (1 aus Integer), dann bleibt der ganze Rest: weniger genau für
 * die folgenden branches, aber nie falsch.
 */
function getNotStep(
	remaining: CompileTimeType[],
	source: CompileTimeType,
): BranchStep | undefined {
	const sourceStep = getBranchStep(remaining, resolveAlias(source));
	if (!sourceStep) {
		return undefined;
	}
	const sourceTest = sourceStep.test;
	const isPartition = !sourceStep.partial
		&& (sourceTest.kind === 'always'
			|| sourceTest.kind === 'never'
			|| sourceTest.kind === 'jsKind'
			|| sourceTest.kind === 'literals');
	return {
		test: negateBranchTest(sourceTest),
		remaining: isPartition
			? remaining.filter(member => !sourceStep.remaining.includes(member))
			: remaining,
	};
}

function negateBranchTest(test: BranchTest): BranchTest {
	switch (test.kind) {
		case 'always':
			return { kind: 'never' };
		case 'never':
			return { kind: 'always' };
		case 'jsKind':
			// k1 || k2 verneint ist !k1 && !k2, genau die negierte Form des Tests
			return { ...test, negated: !test.negated };
		case 'not':
			return test.test;
		default:
			return { kind: 'not', test: test };
	}
}

/**
 * Der Kopf ist ein Grenztyp mit Literal-Grenze (GreaterInteger(1)): Der Vergleich entscheidet jeden Wert
 * exakt, so wie getTypeError in runtime.ts. Eine Grenze, die erst zur Laufzeit feststeht
 * (GreaterInteger(count)), hat keinen Literalwert und bleibt beim vollen Check.
 */
function getBoundStep(
	remaining: CompileTimeType[],
	required: CompileTimeType,
): BranchStep | undefined {
	if (required.julType !== 'bound') {
		return undefined;
	}
	const value = getLiteralValue(resolveAlias(required.Value));
	if (value === undefined) {
		return undefined;
	}
	const boundKinds = getJsKinds(required)!;
	for (const member of remaining) {
		const memberFamily = getNumberFamily(member);
		// Integer und Float teilen die Laufzeitart number: Ein Glied der anderen Familie ließe sich vom Vergleich
		// nicht trennen (2.5 > 1 träfe GreaterInteger(1)). Ebenso ein Zahl-Glied, dessen Familie unbekannt ist.
		if (memberFamily === undefined
			? sharesKind(getJsKinds(member)!, numberKinds)
			: memberFamily !== required.Family) {
			return undefined;
		}
	}
	// Ohne Test der Art wäre der Vergleich falsch: §5§ > 1 ist in JS true.
	const guarded = remaining.some(member => [...getJsKinds(member)!].some(kind => !boundKinds.has(kind)));
	return {
		test: { kind: 'bound', relation: required.Relation, value: value, jsKinds: [...boundKinds] as Array<'bigint' | 'number'>, guarded: guarded },
		// Wie beim Literal: Der Test ist für jeden Wert exakt, der Rest darf zu groß bleiben.
		remaining: remaining.filter(member => !isProvenSubtype(member, required)),
	};
}

/**
 * Der Kopf ist eine Union aus Einzelwerten (Literale, Empty): Der Vergleich mit den Werten ist für jeden Wert
 * exakt. Ein Literal-Glied ist gefangen, wenn sein Wert dazugehört, sonst sicher verfehlt, auch bei gleicher
 * Laufzeitart. Ein Glied, das kein Einzelwert ist (Text, Integer), mit derselben Laufzeitart wie der Kopf ist
 * zum Teil gefangen: Der Vergleich bekommt die Werte seiner Art, das Glied bleibt im Rest (partial).
 */
function getSingletonStep(
	remaining: CompileTimeType[],
	required: CompileTimeType,
): BranchStep | undefined {
	const requiredValues = getSingletonValues(required);
	const requiredKinds = getJsKinds(required);
	if (!requiredValues
		|| !requiredKinds) {
		return undefined;
	}
	const caughtValues: Array<LiteralValue | undefined> = [];
	const missed: CompileTimeType[] = [];
	// Die Laufzeitarten der Glieder, die keine Einzelwerte sind und Werte des Kopfs haben können
	const openKinds = new Set<JsKind>();
	let partial = false;
	for (const member of remaining) {
		const memberValues = getSingletonValues(member);
		if (memberValues?.length === 1) {
			const memberValue = memberValues[0];
			if (requiredValues.includes(memberValue)) {
				if (!caughtValues.includes(memberValue)) {
					caughtValues.push(memberValue);
				}
			}
			else {
				missed.push(member);
			}
			continue;
		}
		const memberKinds = getJsKinds(member);
		if (!memberKinds) {
			return undefined;
		}
		if (!sharesKind(memberKinds, requiredKinds)) {
			missed.push(member);
			continue;
		}
		memberKinds.forEach(kind => openKinds.add(kind));
		// Liegt das Glied ganz im Kopf (Boolean bei Or(true false)), ist es gefangen, sonst bleibt es im Rest.
		if (!isProvenSubtype(member, required)) {
			missed.push(member);
			partial = true;
		}
	}
	// Die Werte der Einzelwert-Glieder in deren Reihenfolge, dann die Werte des Kopfs für die übrigen Glieder
	const values = [
		...caughtValues,
		...requiredValues.filter((value, index) =>
			requiredValues.indexOf(value) === index
			&& !caughtValues.includes(value)
			&& openKinds.has(getLiteralJsKind(value))),
	];
	if (!missed.length) {
		return {
			test: { kind: 'always' },
			remaining: [],
		};
	}
	if (!values.length) {
		return {
			test: { kind: 'never' },
			remaining: missed,
		};
	}
	return {
		test: { kind: 'literals', values: values },
		remaining: missed,
		partial: partial,
	};
}

/** Die Laufzeitart eines Einzelwerts, wie getJsKinds für sein Literal (undefined steht für Empty) */
function getLiteralJsKind(value: LiteralValue | undefined): JsKind {
	switch (typeof value) {
		case 'undefined':
			return 'undefined';
		case 'bigint':
			return value <= maxSafeBigInt && value >= -maxSafeBigInt
				? 'number'
				: 'bigint';
		case 'number':
			return 'number';
		case 'string':
			return 'string';
		case 'boolean':
			return 'boolean';
	}
}

function getKindStep(
	remaining: CompileTimeType[],
	required: CompileTimeType,
): BranchStep | undefined {
	const literal = getLiteralValue(required);
	if (literal !== undefined) {
		// x === literal ist für jeden Wert exakt. Der Rest bleibt bewusst zu groß (Integer statt
		// Integer ohne 1): ein Test, der auf der Obermenge exakt ist, ist es auch auf dem Rest.
		return {
			test: { kind: 'literal', value: literal },
			remaining: remaining.filter(member => !isProvenSubtype(member, required)),
		};
	}
	const requiredKinds = getJsKinds(required);
	if (!requiredKinds) {
		return undefined;
	}
	const caught: CompileTimeType[] = [];
	const missed: CompileTimeType[] = [];
	let undecided = false;
	for (const member of remaining) {
		const memberKinds = getJsKinds(member);
		if (!memberKinds) {
			return undefined;
		}
		if (!sharesKind(memberKinds, requiredKinds)) {
			missed.push(member);
		}
		else if (isProvenSubtype(member, required)) {
			caught.push(member);
		}
		else {
			undecided = true;
			missed.push(member);
		}
	}
	if (!missed.length) {
		return {
			test: { kind: 'always' },
			remaining: [],
		};
	}
	if (!caught.length
		&& !undecided) {
		return {
			test: { kind: 'never' },
			remaining: missed,
		};
	}
	if (!undecided) {
		const kindTest = getKindTest(caught, missed);
		if (kindTest) {
			return {
				test: kindTest,
				remaining: missed,
			};
		}
	}
	const fieldTest = getFieldTest(remaining, required);
	return fieldTest && {
		test: fieldTest,
		remaining: remaining.filter(member => !isProvenSubtype(member, required)),
	};
}

/**
 * Getestet wird die billigere Seite: die gefangenen Arten direkt oder die verfehlten negiert.
 * object hat keinen exakten Einzeltest (auch Array, Date, Error sind Objekte), die Seite mit
 * object scheidet deshalb aus.
 */
function getKindTest(caught: CompileTimeType[], missed: CompileTimeType[]): BranchTest | undefined {
	const caughtKinds = new Set(caught.flatMap(member => [...getJsKinds(member)!]));
	const missedKinds = new Set(missed.flatMap(member => [...getJsKinds(member)!]));
	for (const kind of caughtKinds) {
		if (missedKinds.has(kind)) {
			return undefined;
		}
	}
	const caughtCost = getKindsCost(caughtKinds);
	const missedCost = getKindsCost(missedKinds);
	if (caughtCost === undefined
		&& missedCost === undefined) {
		return undefined;
	}
	// Gleichstand: die gefangene Seite, das liest sich wie der branch selbst.
	if (missedCost === undefined
		|| (caughtCost !== undefined && caughtCost <= missedCost)) {
		return { kind: 'jsKind', kinds: [...caughtKinds], negated: false };
	}
	return { kind: 'jsKind', kinds: [...missedKinds], negated: true };
}

/** undefined: object ist dabei, es gibt keinen exakten Test */
function getKindsCost(kinds: Set<JsKind>): number | undefined {
	let cost = 0;
	for (const kind of kinds) {
		switch (kind) {
			case 'undefined':
				break;
			case 'boolean':
			case 'bigint':
			case 'number':
			case 'string':
			case 'function':
				cost += 1;
				break;
			case 'array':
			case 'date':
			case 'blob':
			case 'error':
			case 'regex':
				cost += 2;
				break;
			case 'object':
				return undefined;
		}
	}
	return cost;
}

/**
 * Ein Feld, das jeder Record des Kopfs (ein Record oder eine Union von Records) mit einem Literal fordert
 * und das jedes Record-Glied als Literal festlegt: ein Wert des Kopfs heißt gefangen, sofern das Glied
 * den Kopf ganz erfüllt, ein anderer Wert heißt verfehlt. Glieder ohne Felder (Empty, Zahlen, Text)
 * liefern beim Zugriff undefined und sind damit sicher verfehlt, siehe isFieldlessFor.
 */
function getFieldTest(remaining: CompileTimeType[], required: CompileTimeType): BranchTest | undefined {
	const requiredRecords = getRecordChoices(required);
	if (!requiredRecords) {
		return undefined;
	}
	const records: CompileTimeDictionaryLiteralType[] = [];
	const others: CompileTimeType[] = [];
	for (const member of remaining) {
		const resolved = resolveAlias(member);
		if (resolved.julType === 'dictionaryLiteral') {
			records.push(resolved);
		}
		else {
			others.push(resolved);
		}
	}
	for (const name of Object.keys(requiredRecords[0]!.FieldTypes)) {
		const requiredValues = requiredRecords.map(record => getFieldLiteralValue(record, name));
		if (requiredValues.some(value => value === undefined)
			|| !others.every(other => isFieldlessFor(other, name))) {
			continue;
		}
		const memberValues = records.map(record => getFieldLiteralValue(record, name));
		const decides = records.every((record, index) => {
			const memberValue = memberValues[index];
			if (memberValue === undefined) {
				return false;
			}
			return !requiredValues.includes(memberValue)
				|| isProvenSubtype(record, required);
		});
		if (!decides) {
			continue;
		}
		// Nur die Werte, die ein Glied haben kann, in der Reihenfolge des Kopfs
		const values = (requiredValues as LiteralValue[]).filter((value, index) =>
			requiredValues.indexOf(value) === index
			&& memberValues.includes(value));
		return values.length
			? { kind: 'field', name: name, values: values }
			: { kind: 'never' };
	}
	return undefined;
}

/** Ein Record oder die Records einer Union von Records, sonst undefined */
function getRecordChoices(type: CompileTimeType): CompileTimeDictionaryLiteralType[] | undefined {
	const resolved = resolveAlias(type);
	if (resolved.julType === 'dictionaryLiteral') {
		return [resolved];
	}
	if (resolved.julType !== 'or') {
		return undefined;
	}
	const records: CompileTimeDictionaryLiteralType[] = [];
	for (const choiceType of resolved.ChoiceTypes) {
		const choiceRecords = getRecordChoices(choiceType);
		if (!choiceRecords) {
			return undefined;
		}
		records.push(...choiceRecords);
	}
	return records;
}

function getFieldLiteralValue(record: CompileTimeDictionaryLiteralType, name: string): LiteralValue | undefined {
	const fieldType = getOwnField(record.FieldTypes, name);
	return fieldType && getLiteralValue(resolveAlias(fieldType));
}

/**
 * Ob x?.[name] für jeden Wert dieses Typs undefined ist. Bei undefined, Boolean und Zahlen hat der
 * Prototyp nur Funktionen, die nie einem Literal gleichen. Bei Text gilt das bis auf length und die
 * Indizes. Andere Objekte (Error mit message, Regex mit source) scheiden aus.
 */
function isFieldlessFor(type: CompileTimeType, name: string): boolean {
	const kinds = getJsKinds(type);
	if (!kinds) {
		return false;
	}
	for (const kind of kinds) {
		switch (kind) {
			case 'undefined':
			case 'boolean':
			case 'number':
			case 'bigint':
				break;
			case 'string':
				if (name === 'length'
					|| /^\d+$/.test(name)) {
					return false;
				}
				break;
			default:
				return false;
		}
	}
	return true;
}

//#endregion Schritt je branch

//#region Typ-Helfer

/**
 * Ob jeder Wert von member sicher auch required erfüllt, als Beweis für einen Test. Mit Any oder
 * Unbekanntem im Glied ist die Teilmengenprüfung des Checkers permissiv ([a: Any] gilt als Teilmenge
 * von [a: Integer]), dann gilt das Glied als nicht bewiesen. Für Tests, die nicht in das Glied
 * hineinschauen (Laufzeitart, Literal), bleibt es trotzdem brauchbar: Or([] List(Any)) mit Kopf
 * [Empty] wird zu x === undefined. Im Kopf schadet Any nicht, ihn erfüllt jeder Wert.
 */
function isProvenSubtype(member: CompileTimeType, required: CompileTimeType): boolean {
	return !findUncheckableType(member, new Set())
		&& isSubtypeOf(member, required) === true;
}

/**
 * Die Glieder eines Or, Aliase aufgelöst, Never entfernt. undefined, wenn ein Glied keine
 * bekannte Laufzeitart hat.
 */
function getMembers(type: CompileTimeType): CompileTimeType[] | undefined {
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'never':
			return [];
		case 'or': {
			const members: CompileTimeType[] = [];
			for (const choiceType of resolved.ChoiceTypes) {
				const choiceMembers = getMembers(choiceType);
				if (!choiceMembers) {
					return undefined;
				}
				members.push(...choiceMembers);
			}
			return members;
		}
		default:
			return getJsKinds(resolved)
				? [resolved]
				: undefined;
	}
}

/**
 * Nur für den Hinweis, wenn getMembers undefined liefert: das Glied ohne bekannte Laufzeitart.
 */
function findUndispatchableType(type: CompileTimeType): CompileTimeType | undefined {
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'never':
			return undefined;
		case 'or':
			for (const choiceType of resolved.ChoiceTypes) {
				const found = findUndispatchableType(choiceType);
				if (found) {
					return found;
				}
			}
			return undefined;
		default:
			return getJsKinds(resolved)
				? undefined
				: resolved;
	}
}

const numberKinds = new Set<JsKind>(['number', 'bigint']);

function sharesKind(first: Set<JsKind>, second: Set<JsKind>): boolean {
	for (const kind of first) {
		if (second.has(kind)) {
			return true;
		}
	}
	return false;
}

/** integer oder float für Zahl-Glieder, sonst undefined */
function getNumberFamily(type: CompileTimeType): 'integer' | 'float' | undefined {
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'integer':
		case 'integerLiteral':
			return 'integer';
		case 'float':
		case 'floatLiteral':
			return 'float';
		case 'bound':
			return resolved.Family;
		case 'lengthOf':
			return 'integer';
		case 'and': {
			// Die Familie der Choices, die eine haben. Widersprechen sie sich, gilt sie als unbekannt.
			const families = new Set(resolved.ChoiceTypes.map(getNumberFamily).filter(family => family !== undefined));
			return families.size === 1
				? [...families][0]
				: undefined;
		}
		default:
			return undefined;
	}
}

/**
 * Der erste Teiltyp, auf den sich die Teilmengenprüfung nicht verlassen kann: Any, oder ein Typ, den
 * die Liste unten nicht kennt (Funktionstypen, Typwerte). undefined: keiner.
 */
function findUncheckableType(type: CompileTimeType, visitedAliases: Set<CompileTimeType>): CompileTimeType | undefined {
	switch (type.julType) {
		case 'any':
			return type;
		case 'alias':
			if (visitedAliases.has(type)) {
				return undefined;
			}
			visitedAliases.add(type);
			return findUncheckableType(resolveAlias(type), visitedAliases);
		case 'never':
		case 'empty':
		case 'boolean':
		case 'booleanLiteral':
		case 'integer':
		case 'integerLiteral':
		case 'float':
		case 'floatLiteral':
		case 'text':
		case 'textLiteral':
		case 'date':
		case 'blob':
		case 'error':
			return undefined;
		// Ein Schlüssel bzw. eine Länge: Die Quelle bestimmt nur, welcher Wert es ist, nicht seine
		// Laufzeitart. Kein Test schaut in sie hinein.
		case 'keyOf':
		case 'lengthOf':
			return undefined;
		case 'list':
		case 'dictionary':
			return findUncheckableType(type.ElementType, visitedAliases);
		case 'tuple':
			return findFirstUncheckableType(type.ElementTypes, visitedAliases);
		case 'dictionaryLiteral':
			return findFirstUncheckableType(Object.values(type.FieldTypes), visitedAliases);
		case 'stream':
			return findUncheckableType(type.ValueType, visitedAliases);
		case 'bound':
			// Die Grenze ist ein Wert, den der Dispatch nie auswertet. Ein unbekannter Wert (Platzhalter) bleibt unbrauchbar.
			return findUncheckableType(type.Value, visitedAliases);
		case 'or':
		case 'and':
			return findFirstUncheckableType(type.ChoiceTypes, visitedAliases);
		// And(A Not(B)) liegt für den Checker genau dann in T, wenn A in Or(T B) liegt: B steht dort
		// auf der Seite des Obertyps, wo Any jeden Wert zulässt und nichts permissiv macht.
		case 'not':
			return undefined;
		default:
			// Unbekanntes zählt wie Any: lieber der volle Check als ein falscher Test.
			return type;
	}
}

function findFirstUncheckableType(types: CompileTimeType[], visitedAliases: Set<CompileTimeType>): CompileTimeType | undefined {
	for (const type of types) {
		const found = findUncheckableType(type, visitedAliases);
		if (found) {
			return found;
		}
	}
	return undefined;
}

/**
 * Die Laufzeitarten, die ein Wert dieses Typs haben kann. undefined = nicht bestimmbar.
 * Ein Integer ist kanonisch number im sicheren Bereich, sonst bigint (docs/integer-darstellung.md).
 */
function getJsKinds(type: CompileTimeType): Set<JsKind> | undefined {
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'never':
			return new Set();
		case 'empty':
			return new Set(['undefined']);
		case 'boolean':
		case 'booleanLiteral':
			return new Set(['boolean']);
		case 'integer':
			return new Set(['number', 'bigint']);
		case 'integerLiteral':
			// Ein Literal hat genau eine kanonische Darstellung
			return new Set([resolved.value <= maxSafeBigInt && resolved.value >= -maxSafeBigInt ? 'number' : 'bigint']);
		case 'float':
		case 'floatLiteral':
			return new Set(['number']);
		case 'bound':
			// Wie integer bzw. float: die Grenze schränkt die Werte ein, nicht die Laufzeitart.
			// Ob ein Wert innerhalb der Grenze liegt, kann nur isSubtypeOf (statisch) entscheiden.
			return resolved.Family === 'integer'
				? new Set(['number', 'bigint'])
				: new Set(['number']);
		// Eine Länge ist eine positive ganze Zahl, wie PositiveInteger.
		case 'lengthOf':
			return new Set(['number', 'bigint']);
		case 'text':
		case 'textLiteral':
		// Ein Schlüssel ist ein Text (isTypeAssignable, case 'keyOf').
		case 'keyOf':
			return new Set(['string']);
		case 'function':
			return new Set(['function']);
		case 'list':
		case 'tuple':
			return new Set(['array']);
		case 'date':
			return new Set(['date']);
		case 'blob':
			return new Set(['blob']);
		case 'error':
			return new Set(['error']);
		case 'regex':
			return new Set(['regex']);
		case 'dictionary':
		case 'dictionaryLiteral':
		case 'stream':
			return new Set(['object']);
		case 'or': {
			const kinds = new Set<JsKind>();
			for (const choiceType of resolved.ChoiceTypes) {
				const choiceKinds = getJsKinds(choiceType);
				if (!choiceKinds) {
					return undefined;
				}
				choiceKinds.forEach(kind => kinds.add(kind));
			}
			return kinds;
		}
		case 'and': {
			// Ein Wert erfüllt jeden Choice, hat also nur die Arten, die alle bekannten Choices zulassen.
			// Ein Choice ohne bekannte Art (Not(…)) schränkt nichts ein, das Ergebnis bleibt eine Obermenge.
			let kinds: Set<JsKind> | undefined;
			for (const choiceType of resolved.ChoiceTypes) {
				const choiceKinds = getJsKinds(choiceType);
				if (!choiceKinds) {
					continue;
				}
				kinds = kinds
					? new Set([...kinds].filter(kind => choiceKinds.has(kind)))
					: choiceKinds;
			}
			return kinds;
		}
		default:
			return undefined;
	}
}

/**
 * Die Einzelwerte eines Typs, der nur aus Literalen und Empty besteht (undefined steht für Empty).
 * undefined, wenn irgendein Glied mehr als ein Wert sein kann.
 */
function getSingletonValues(type: CompileTimeType): Array<LiteralValue | undefined> | undefined {
	const resolved = resolveAlias(type);
	if (resolved.julType === 'empty') {
		return [undefined];
	}
	const literal = getLiteralValue(resolved);
	if (literal !== undefined) {
		return [literal];
	}
	if (resolved.julType !== 'or') {
		return undefined;
	}
	const values: Array<LiteralValue | undefined> = [];
	for (const choiceType of resolved.ChoiceTypes) {
		const choiceValues = getSingletonValues(choiceType);
		if (!choiceValues) {
			return undefined;
		}
		values.push(...choiceValues);
	}
	return values;
}

function getLiteralValue(type: CompileTimeType): LiteralValue | undefined {
	switch (type.julType) {
		case 'booleanLiteral':
		case 'integerLiteral':
		case 'floatLiteral':
		case 'textLiteral':
			return type.value;
		default:
			return undefined;
	}
}


//#endregion Typ-Helfer
