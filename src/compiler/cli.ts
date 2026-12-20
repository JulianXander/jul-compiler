#!/usr/bin/env node
import { dirname, join } from 'path';
import { BuildTarget, compileProject, listTodos, testProject } from './compiler.js';
import { defaultWarnUnknown, JulCompilerConfiguration, parseConfig } from './config.js';
import { executingDirectory, readTextFile } from '../node-util.js';

interface PackageJson {
	version: string;
}

/**
 * Liest und validiert die jul-config.yaml. Die Ordner sind bereits relativ zum Config-Ordner aufgelöst.
 */
function loadConfig(configPathOption: string | undefined): {
	rootFolder: string;
	targets: BuildTarget[];
	config: JulCompilerConfiguration;
} {
	const configFilePath = configPathOption ?? 'jul-config.yaml';
	let configYaml: string;
	try {
		configYaml = readTextFile(configFilePath);
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new Error(`Config file not found: ${configFilePath}.\nProvide the path to a jul-config.yaml with --config, or run in a directory that contains one.`);
		}
		throw error;
	}
	const config = parseConfig(configYaml);
	const rootFolder = dirname(configFilePath);
	return {
		rootFolder: rootFolder,
		targets: config.targets.map(target => ({
			platform: target.platform,
			outputFolderPath: join(rootFolder, target.outputFolder),
			cli: target.cli ?? false,
		})),
		config: config,
	};
}

try {
	const args = process.argv.slice(2);
	// Eine Quelle für Validierung und help, damit ein neues Kommando bzw. eine neue Option nur an
	// einer Stelle einzutragen ist. build steht nicht in knownCommands: Der Build ist der Aufruf ohne
	// Kommando, seine Optionen stehen in buildOptions.
	// help und version sind Kommandos, keine Flags - sie sind eigene Aktionen, keine Abwandlung.
	// repeatable: darf mehrfach stehen, die Werte sammeln sich. Sonst ist eine Wiederholung ein
	// Fehler, weil unklar wäre, welcher Wert gilt. Ohne value ist die Option ein Schalter ohne Wert.
	const knownOptions: Record<string, { value?: string; description: string; repeatable?: true; }> = {
		'--config': {
			value: '<path>',
			description: 'Path to the jul-config.yaml. Default: jul-config.yaml in the current directory.',
		},
		'--file': {
			value: '<path>',
			description: 'Run only the tests in this *.test.jul file. Repeatable.',
			repeatable: true,
		},
		'--name': {
			value: '<name>',
			description: 'Run only the tests with exactly this name. Repeatable.',
			repeatable: true,
		},
		'--report': {
			value: '<path>',
			description: 'Write one JSON line per test result to this file, for tools like the VSCode Test Explorer.',
		},
		'--coverage': {
			description: 'Count how often each function and each branch of the *.jul files (without tests) ran, and report the share that ran at least once.',
		},
		'--hints': {
			description: 'Also print hints (e.g. JUL5156), which otherwise only the editor shows.',
		},
	};
	const buildOptions: string[] = ['--config', '--hints'];
	// satisfies statt Annotation, damit Command die Union der Kommandonamen ist und der switch unten
	// ein neues Kommando ohne case beim Typecheck meldet.
	const knownCommands = {
		check: {
			description: 'Only parse and check, without emitting or bundling output.',
			options: ['--config', '--hints'],
		},
		test: {
			description: 'Check and run all *.test.jul files below the config folder, without writing output.',
			options: ['--config', '--file', '--name', '--report', '--coverage', '--hints'],
		},
		todo: {
			description: 'List all #TODO comments in the *.jul files below the config folder, with clickable positions.',
			options: ['--config'],
		},
		help: {
			description: 'Print this help text.',
			options: [],
		},
		version: {
			description: 'Print the compiler version.',
			options: [],
		},
	} satisfies Record<string, { description: string; options: string[]; }>;
	type Command = keyof typeof knownCommands;
	// Object.hasOwn statt in: in fände auch geerbte Schlüssel wie toString.
	const isCommand = (value: string): value is Command => Object.hasOwn(knownCommands, value);
	const optionValues: Record<string, string[]> = {};
	const positionalArgs: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (!arg.startsWith('--')) {
			positionalArgs.push(arg);
			continue;
		}
		// Werte gehen als --config pfad und als --config=pfad.
		const separatorIndex = arg.indexOf('=');
		const name = separatorIndex === -1 ? arg : arg.slice(0, separatorIndex);
		const option = knownOptions[name];
		// Ein Tippfehler im Flag-Namen (z.B. --confg) soll auffallen statt still ignoriert zu werden.
		if (!option) {
			throw new Error(`Unknown option: ${name}. Known options: ${Object.keys(knownOptions).join(', ')}`);
		}
		let value: string | undefined;
		if (option.value === undefined) {
			if (separatorIndex !== -1) {
				throw new Error(`Option ${name} takes no value.`);
			}
			value = 'true';
		}
		else {
			value = separatorIndex === -1
				? args[++index]
				: arg.slice(separatorIndex + 1);
			if (!value || value.startsWith('--')) {
				throw new Error(`Missing value for option ${name}.`);
			}
		}
		const values = optionValues[name];
		if (!values) {
			optionValues[name] = [value];
		}
		else if (option.repeatable) {
			values.push(value);
		}
		else {
			throw new Error(`Option ${name} given more than once.`);
		}
	}
	// Jedes positionale Argument ist ein Kommando. Ein Tippfehler (z.B. chekc) schlägt deshalb fehl,
	// statt als Pfad gelesen zu werden.
	if (positionalArgs.length > 1) {
		throw new Error(`Too many arguments: ${positionalArgs.join(', ')}. Expected at most one command.`);
	}
	const commandArg = positionalArgs[0];
	if (commandArg !== undefined && !isCommand(commandArg)) {
		throw new Error(`Unknown command: ${commandArg}. Known commands: ${Object.keys(knownCommands).join(', ')}`);
	}
	const command: Command | undefined = commandArg;
	// Eine Option, die das Kommando nicht kennt, würde sonst still ignoriert.
	const allowedOptions: string[] = command === undefined
		? buildOptions
		: knownCommands[command].options;
	const commandText = command === undefined
		? 'Build (without command)'
		: `Command ${command}`;
	const unexpectedOptions = Object.keys(optionValues).filter(name => !allowedOptions.includes(name));
	if (unexpectedOptions.length) {
		throw new Error(allowedOptions.length
			? `${commandText} does not take option ${unexpectedOptions.join(', ')}. Allowed options: ${allowedOptions.join(', ')}`
			: `${commandText} takes no options: ${unexpectedOptions.join(', ')}.`);
	}
	switch (command) {
		case undefined:
		// Nur parsen und checken, kein Emit/Bundle - siehe checkOnly in compiler.ts.
		case 'check': {
			const { rootFolder, targets, config } = loadConfig(optionValues['--config']?.[0]);
			await compileProject(
				join(rootFolder, config.entryFilePath),
				targets,
				command === 'check',
				config.warnUnknown ?? defaultWarnUnknown,
				config.checkAssertions ?? false,
				!!optionValues['--hints'],
			);
			break;
		}
		case 'test': {
			const { rootFolder, targets, config } = loadConfig(optionValues['--config']?.[0]);
			await testProject(rootFolder, targets.map(target => target.outputFolderPath), {
				warnUnknown: config.warnUnknown ?? defaultWarnUnknown,
				files: optionValues['--file'],
				names: optionValues['--name'],
				reportPath: optionValues['--report']?.[0],
				coverage: !!optionValues['--coverage'],
				hints: !!optionValues['--hints'],
			});
			break;
		}
		case 'todo': {
			const { rootFolder, targets } = loadConfig(optionValues['--config']?.[0]);
			listTodos(rootFolder, targets.map(target => target.outputFolderPath));
			break;
		}
		case 'help': {
			const printEntries = (entries: [string, string][]) => {
				const width = Math.max(...entries.map(([name]) => name.length)) + 2;
				for (const [name, description] of entries) {
					console.log(`  ${name.padEnd(width)}${description}`);
				}
			};
			const withOptions = (description: string, options: string[]) => options.length
				? `${description} Options: ${options.join(', ')}`
				: description;
			console.log('\nUsage: jul [command] [options]');
			console.log(`\n${withOptions('Without command, the project is checked once, then emitted and bundled for each target into its output folder.', buildOptions)}`);
			console.log('\nCommands:');
			printEntries(Object.entries(knownCommands).map(([name, knownCommand]) =>
				[name, withOptions(knownCommand.description, knownCommand.options)]));
			console.log('\nOptions:');
			printEntries(Object.entries(knownOptions).map(([name, option]) =>
				[option.value === undefined ? name : `${name} ${option.value}`, option.description]));
			break;
		}
		case 'version': {
			// package.json liegt nicht unter src/ (rootDir in tsconfig.build.json) und lässt sich deshalb
			// nicht per JSON-Import einbinden - stattdessen zur Laufzeit relativ zur ausgeführten Datei
			// gelesen, wie runtime.js in compiler.ts.
			const packageJson: PackageJson = JSON.parse(readTextFile(join(executingDirectory, '..', 'package.json')));
			console.log(packageJson.version);
			break;
		}
		default: {
			const unhandledCommand: never = command;
			throw new Error(`Unhandled command: ${unhandledCommand}`);
		}
	}
}
catch (error) {
	// Nur die Message ausgeben, kein Stack Trace - der ist für Nutzer der CLI nicht hilfreich.
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
