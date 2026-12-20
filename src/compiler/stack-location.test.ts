import { expect } from 'chai';
import { Mapping, SourceMapGenerator } from 'source-map';
import { TestLocation } from '../runtime/test-runtime.js';
import { reportAtCaller } from '../test-util.js';
import { getSourceLocationFromStack, getSourceMapEntries, SourceMapEntry } from './stack-location.js';

const bundleUrl = 'blob:http://localhost:3000/1111-aaaa';
const otherUrl = 'blob:http://localhost:3000/2222-bbbb';

/** source generatedLine:generatedColumn → sourceLine:sourceColumn, alles 0-basiert. */
function entry(generated: string, source: string, original: string): SourceMapEntry {
	const [generatedLine, generatedColumn] = generated.split(':').map(Number);
	const [sourceLine, sourceColumn] = original.split(':').map(Number);
	return {
		generatedLine: generatedLine!,
		generatedColumn: generatedColumn!,
		original: { source: source, line: sourceLine!, column: sourceColumn! },
	};
}

/**
 * Ein Bundle im Kleinen: die Runtime ab Zeile 2, math.jul ab Zeile 20, main.test.jul ab Zeile 30.
 */
const entries: SourceMapEntry[] = [
	entry('2:0', 'runtime.ts', '100:0'),
	entry('3:8', 'util.ts', '0:0'),
	entry('20:0', 'math.jul', '0:0'),
	entry('20:15', 'math.jul', '0:11'),
	entry('31:0', 'main.test.jul', '1:0'),
	entry('32:4', 'main.test.jul', '3:1'),
	entry('32:20', 'main.test.jul', '3:9'),
];

const expectLocation = reportAtCaller((stack: string[], location: TestLocation | undefined) => {
	expect(getSourceLocationFromStack(stack.join('\n'), url => url === bundleUrl ? entries : undefined)).to.deep.equal(location);
});

describe('getSourceLocationFromStack', () => {
	it('v8-frame', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at double (${bundleUrl}:21:20)`,
			],
			{ file: 'math.jul', row: 1, column: 12 });
	});

	it('firefox-frame', () => {
		expectLocation(
			[
				`double@${bundleUrl}:21:20`,
			],
			{ file: 'math.jul', row: 1, column: 12 });
	});

	it('frame-without-function-name', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at ${bundleUrl}:33:10`,
			],
			{ file: 'main.test.jul', row: 4, column: 2 });
	});

	it('skips-runtime-frames', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at _callFunction (${bundleUrl}:3:5)`,
				`    at ${bundleUrl}:33:30`,
			],
			{ file: 'main.test.jul', row: 4, column: 10 });
	});

	it('skips-foreign-frames', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at helper (${bundleUrl}:4:12)`,
				`    at ${bundleUrl}:33:30`,
			],
			{ file: 'main.test.jul', row: 4, column: 10 });
	});

	it('skips-unknown-urls', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at ${otherUrl}:21:20`,
				`    at ${bundleUrl}:33:30`,
			],
			{ file: 'main.test.jul', row: 4, column: 10 });
	});

	it('innermost-program-frame-wins', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at double (${bundleUrl}:21:1)`,
				`    at ${bundleUrl}:33:10`,
			],
			{ file: 'math.jul', row: 1, column: 1 });
	});

	it('skips-position-before-first-mapping', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at ${bundleUrl}:1:5`,
				`    at ${bundleUrl}:32:1`,
			],
			{ file: 'main.test.jul', row: 2, column: 1 });
	});

	it('mapping-on-earlier-line', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at ${bundleUrl}:33:2`,
			],
			{ file: 'main.test.jul', row: 2, column: 1 });
	});

	it('no-program-frame', () => {
		expectLocation(
			[
				'Error: kaputt',
				`    at _callFunction (${bundleUrl}:3:5)`,
			],
			undefined);
	});
});

describe('getSourceMapEntries', () => {
	it('0-basiert und nach Position im erzeugten JS', () => {
		const generator = new SourceMapGenerator({ file: 'bundle.js' });
		generator.addMapping({ source: 'b.jul', generated: { line: 3, column: 2 }, original: { line: 1, column: 0 } });
		generator.addMapping({ source: 'a.jul', generated: { line: 1, column: 4 }, original: { line: 5, column: 6 } });
		expect(getSourceMapEntries(JSON.parse(generator.toString()))).to.deep.equal([
			entry('0:4', 'a.jul', '4:6'),
			entry('2:2', 'b.jul', '0:0'),
		]);
	});
	// Das Bundle beginnt seinen eigenen Code so, damit er keine Stelle davor erbt.
	it('Zuordnung ohne Quelle beendet die vorige', () => {
		const generator = new SourceMapGenerator({ file: 'bundle.js' });
		generator.addMapping({ source: 'a.jul', generated: { line: 1, column: 0 }, original: { line: 1, column: 0 } });
		generator.addMapping({ generated: { line: 2, column: 0 } } as Mapping);
		expect(getSourceMapEntries(JSON.parse(generator.toString()))).to.deep.equal([
			entry('0:0', 'a.jul', '0:0'),
			{ generatedLine: 1, generatedColumn: 0, original: undefined },
		]);
	});
});
