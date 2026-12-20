import { expect } from 'chai';
import { parseConfig } from './config.js';

const nodeTarget = 'targets:\n  - platform: node\n    outputFolder: out';

describe('Config', () => {
	it('config-minimal', () => {
		expect(parseConfig(`entryFilePath: main.jul\n${nodeTarget}`)).to.deep.equal({
			entryFilePath: 'main.jul',
			targets: [{ platform: 'node', outputFolder: 'out' }],
		});
	});
	it('config-warn-unknown-off', () => {
		expect(parseConfig(`entryFilePath: main.jul\n${nodeTarget}\nwarnUnknown: false`).warnUnknown).to.equal(false);
	});
	it('config-warn-unknown-must-be-boolean', () => {
		expect(() => parseConfig(`entryFilePath: main.jul\n${nodeTarget}\nwarnUnknown: nein`)).to.throw('does not match schema');
	});
	it('config-unknown-field-is-rejected', () => {
		expect(() => parseConfig(`entryFilePath: main.jul\n${nodeTarget}\nwarnSomething: false`)).to.throw('does not match schema');
	});

	describe('Ziele', () => {
		it('config-targets-missing', () => {
			expect(() => parseConfig('entryFilePath: main.jul')).to.throw(`must have required property 'targets'`);
		});
		it('config-targets-empty', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets: []')).to.throw('does not match schema');
		});
		it('config-old-output-folder-is-rejected', () => {
			expect(() => parseConfig(`entryFilePath: main.jul\n${nodeTarget}\noutputFolder: out`)).to.throw('outputFolder');
		});
		it('config-target-unknown-platform', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: deno\n    outputFolder: out')).to.throw('does not match schema');
		});
		it('config-target-output-folder-missing', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: node')).to.throw(`must have required property 'outputFolder'`);
		});
		it('config-target-cli-on-node', () => {
			expect(parseConfig(`entryFilePath: main.jul\n${nodeTarget}\n    cli: true`).targets[0]!.cli).to.equal(true);
		});
		it('config-target-cli-on-browser-is-rejected', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out\n    cli: false')).to.throw('/targets/0/cli is not allowed here');
		});
		it('config-two-targets', () => {
			expect(parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out/main\n  - platform: node\n    outputFolder: out/cli\n    cli: true').targets).to.deep.equal([
				{ platform: 'browser', outputFolder: 'out/main' },
				{ platform: 'node', outputFolder: 'out/cli', cli: true },
			]);
		});
		it('config-same-output-folder-is-rejected', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out\n  - platform: node\n    outputFolder: ./out/')).to.throw('Output folders out and ./out/');
		});
		it('config-same-output-folder-other-case-is-rejected', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out\n  - platform: node\n    outputFolder: Out')).to.throw('Output folders out and Out');
		});
		it('config-nested-output-folder-is-rejected', () => {
			expect(() => parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out/cli\n  - platform: node\n    outputFolder: out')).to.throw('Output folders out/cli and out');
		});
		it('config-output-folders-with-common-prefix', () => {
			expect(parseConfig('entryFilePath: main.jul\ntargets:\n  - platform: browser\n    outputFolder: out\n  - platform: node\n    outputFolder: out2').targets).to.have.length(2);
		});
	});
});
