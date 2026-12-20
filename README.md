> **Archiviert.** Weiterentwickelt wird im Monorepo [JulianXander/jul](https://github.com/JulianXander/jul/tree/master/jul-compiler), Ordner `jul-compiler`. Die History dieses Repos ist dort vollständig enthalten.

## Setup
Node installieren: https://nodejs.org  
`npm i npm -g`  
`npm i` (in den Projekten jul-compiler, jul-language-server, vscode-jul-language-service)  
`npm i copyfiles -g`  
`npm i rimraf -g`  
`npm i @vscode/vsce -g`

Damit vsce ausgeführt werden kann:  
Admin PowerShell öffnen  
`Set-ExecutionPolicy -ExecutionPolicy Unrestricted`

## Build
`npm run build`  
Baut nur den Compiler: `out` leeren, `tsc -p tsconfig.build.json`, `core-lib.jul` nach `out` kopieren.

`npm run build-all`  
Baut zusätzlich die beiden abhängigen Projekte, jeweils über ihre eigene tsconfig:
1. jul-compiler: `npm run build`
2. jul-language-server: `npx tsc --project ../jul-language-server/tsconfig.build.json`
3. vscode-jul-language-service: `npx tsc --project ../vscode-jul-language-service/tsconfig.json`

Der Language Server importiert die **kompilierten** Artefakte aus `jul-compiler/out`,
Compiler-Änderungen wirken dort also erst nach einem Build.

`npm run build-all-and-deploy`  
`build-all` + CLI global installieren + vsix bauen und in VSCode installieren. Dabei kopiert
`test-deploy` (in vscode-jul-language-service) auch die `node_modules` ins Extension-Verzeichnis —
nur so findet die installierte Extension den Server.

## Cli installieren
`npm i -g` (bzw. `npm run install-cli`)

## Cli ausführen
Ohne Kommando wird gebaut. Gelesen wird die `jul-config.yaml` im aktuellen Ordner, eine andere
Config gibt `--config pfad` (oder `--config=pfad`) an — nie die Quelldatei:

```bash
cd ../jul-examples/fizz-buzz
jul                                        # nach install-cli
node ../../jul-compiler/out/compiler/cli.js
jul --config ../fibonacci/jul-config.yaml  # andere Config
node out/bundle.js                         # Ergebnis ausführen
```

`check` parst und checkt nur, ohne zu emittieren oder zu bundeln — es entsteht kein `out`-Ordner:

```bash
jul check
```

Hinweise (Schweregrad `hint`, etwa JUL5156 für ein branching mit vollem Laufzeit-Typcheck) zeigt
sonst nur der Editor. `--hints` gibt sie bei Build, `check` und `test` mit aus und zählt sie in der
Abschlusszeile, etwa für Werkzeuge ohne Editor:

```bash
jul check --hints
```

`test` checkt alle `*.test.jul` unterhalb des Config-Ordners samt Importen und führt deren
`test(...)`-Aufrufe aus; Exit-Code 1, sobald einer fehlschlägt. Es wird nichts geschrieben, das
erzeugte JS wird im Speicher gehalten und über Module-Hooks geladen (braucht Node ≥ 22.15).
Hintergrund in [docs/testing.md](docs/testing.md). Mit `--name` laufen nur die Tests genau
dieses Namens; gecheckt werden trotzdem alle Testdateien. Passt kein Test, endet der Lauf mit
Exit-Code 1. `--file` beschränkt den Lauf auf diese Testdateien, beide Optionen sind wiederholbar.
`--report <pfad>` schreibt je Ergebnis eine JSON-Zeile, darüber liest der Test Explorer der
VSCode-Extension die Ergebnisse ([docs/test-explorer.md](docs/test-explorer.md)).

```bash
cd ../jul-examples/fibonacci
jul test
jul test --name "die 12. Zahl ist 144"
jul test --file fibonacci.test.jul --name "die 12. Zahl ist 144" --report report.jsonl
```

`todo` listet alle `#TODO`-Kommentare der `*.jul` unterhalb des Config-Ordners, je Zeile
`pfad:zeile:spalte  text` wie in der Fehlerausgabe, im VS-Code-Terminal also anklickbar.

```bash
jul todo
```

## Test
`node --run test` (oder `npm test`, startet aber ~0,4 s langsamer)  

Einzelne Testdatei bzw. einzelnen Test (`-g` sucht im `it(...)`-Text):

```bash
node --import=tsx ./node_modules/mocha/bin/mocha.js --require ./test-setup.mjs src/checker/checker.test.ts
node --run test -- -g pattern
```

`npm run test-update-snapshot` schreibt die Baselines unter `src/checker/` neu — die Änderung
daran ist anzusehen, nicht blind zu übernehmen.

`npm run typecheck` prüft Quellen und Tests ohne Emit.

Zum Bench (`npm run bench`) siehe [../CLAUDE.md](../CLAUDE.md).

### Test Debuggen
F1 + `extension.js-debug.createDebuggerTerminal`

## Publish
`npm run build`  
`npm version patch` (oder minor/major)  
commit  
`npm publish`
