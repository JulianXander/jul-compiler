# Eigener Bundler statt webpack

Voraussetzung: zyklische Imports sind verboten und halten den Build auf ([entscheidungen.md](../entscheidungen.md), „Zyklische Imports verboten“).

## Context

Der Build bündelt mit webpack (`compileProject` in [compiler.ts](../../src/compiler/compiler.ts)),
dazu `source-map-loader`, damit die Maps der emittierten Dateien ins Bundle kommen, und
`BannerPlugin` für den Shebang. Der Playground hat einen eigenen Linker
(`jul-homepage/docs/src/components/JulPlayground/link-modules.js` mit `es-module-lexer`), der jedem
Modul eine Blob-URL gibt.

Gemessen an yugioh (2026-12-20, 41 Dateien, Bundle 3,8 MB):

| | Zeit |
|---|---|
| ganzer Build | 2,79 s |
| webpack mit Source Maps und `source-map-loader`, erster Lauf im Prozess | 1,26 s |
| dasselbe, zweiter Lauf im selben Prozess | 0,41 s |
| webpack ohne Source Maps, erster Lauf | 0,33 s |

Fast die Hälfte des Builds ist webpack. Der größte Teil davon ist das Laden von webpack selbst, das
die CLI bei jedem Aufruf zahlt, und das Neueinlesen und Zusammensetzen der Maps.

webpack löst dabei vor allem Probleme, die JUL für den eigenen Code nicht hat: Der Modulgraph ist
durch `loadFile` bekannt, die Runtime ist schon zugeschnitten (`shakeRuntime` in
[runtime-shaking.ts](../../src/runtime/runtime-shaking.ts)), und die Zuordnungen für die Source Maps
liegen für `.jul` unkodiert als `SourceMapping` vor.

## Ziel

- Kein webpack, kein `source-map-loader`, kein `es-module-lexer`. Keine neue Abhängigkeit,
  TypeScript und `source-map` sind schon da.
- Ein Bundler für CLI und Playground, ohne Dateisystem (liest über den `ProjectHost`), damit auch im
  Browser lauffähig und ohne IO testbar.
- TS/JS-Dateien können npm-Pakete nutzen. Ob ein Paket ins Bundle kommt oder extern bleibt,
  entscheidet die Plattform des Ziels.
- Eine Config kann für mehrere Ziele bauen.

## Entscheidungen

### Ziele in der Config

Die Config beschreibt einen **Build**: Einstieg und gemeinsame Optionen. Ein **Ziel** beschreibt eine
Plattform samt Ausgabe. Mehrere Builds bleiben mehrere Configs (yugioh hat sechs, je Einstieg eine),
mehrere Ziele eines Builds stehen in einer Liste. `targets` ist **Pflicht** und hat mindestens einen
Eintrag, ein Fall mit einem Ziel ist eine Liste mit einem Eintrag. `outputFolder` und `cli` wandern
von oben in das Ziel.

```yaml
entryFilePath: src/main.jul
targets:
  - platform: browser
    outputFolder: out/main
  - platform: node
    outputFolder: out/cli
    cli: true
```

Was die Plattform steuert:

| | `node` | `browser` |
|---|---|---|
| npm-Pakete | extern, Node lädt sie zur Laufzeit | gebündelt |
| Node-Module (`node:fs`, `fs`) | extern | Fehler |
| Bedingungen in `exports` | `node`, `import`, `default` | `browser`, `import`, `default`, dazu das Feld `browser` |
| `cli` (Shebang, ausführbar) | erlaubt | Fehler in der Config |
| Form des Bundles | ES-Modul, externe Importe am Anfang | IIFE, läuft mit `<script>` und `<script type="module">` |

Für `node` bleiben Pakete extern: Node lädt sie selbst, damit funktionieren auch `await` auf oberster
Ebene, `__dirname`, dynamisches `require`, optionale Abhängigkeiten und native Addons, und der Build
läuft nicht durch `node_modules`. Der Preis: Das Bundle läuft nur, wo die Pakete installiert sind.
Bei `out` im Projekt findet Node sie über die Suche nach oben, bei `npm i -g` installiert npm sie
mit.

`jul` baut immer alle Ziele, eine Option für ein einzelnes Ziel gibt es nicht. Wer ein Ziel allein
bauen will, legt dafür eine eigene Config an (`--config`). Die Ziele tragen deshalb keine Namen.
Geprüft wird einmal, emittiert und gebündelt je Ziel. Ausgabeordner zweier Ziele dürfen weder gleich
sein noch einander enthalten (Fehler in der Config), sonst räumte ein Ziel die Ausgabe des anderen
weg.

`jul test` und `jul todo` lassen beim Suchen alle Ausgabeordner aus. `jul test` läuft weiter unter
Node, unabhängig von den Zielen.

Native Binaries sind ein eigenes Vorhaben. Die Liste lässt dafür Raum (eine Plattform `native` mit
Betriebssystem und Architektur), mit eigener Regel für Pakete: Ein Bundle, das in eine ausführbare
Datei gepackt wird, muss eigenständig sein, ein eigenes natives Backend kann gar keine TS- oder
npm-Module laden.

### Zwei Arten von Modulen

**JUL-Module** (`.jul`, `.json`, `.yaml`) werden per Scope Hoisting zusammengeführt, ohne
Funktion je Modul: Die Runtime steht auf oberster Ebene, danach jedes JUL-Modul in
Importreihenfolge in einem eigenen Block `{ … }`. Die Reihenfolge ist eindeutig, weil JUL-Imports
keine Zyklen haben. Ein Zyklus hält den Build vorher auf (JUL3180), der Bundler darf einen
zyklenfreien Graphen voraussetzen und prüft das nur als Zusicherung.

Der Block macht `const`/`let` des Moduls lokal, deshalb wird nichts umbenannt, und im Debugger
heißen die Namen wie im Quelltext. Nach außen geht je Modul eine Bindung, als `var`, die aus dem
Block hinausreicht: `var $$m3 = { a, b }` mit allen Definitionen, bei einer Datei mit Wert dieser
Wert. Ein Import wird am Anfang des Blocks einmal gebunden (`const a = $$m3.a`), danach ist jeder
Zugriff direkt. Ein Namespace-Import ist ein Objekt mit Datenfeldern, webpack baut dafür eines mit
Gettern. Die Runtime-Namen sieht jeder Block von außen. Das Präfix `$$` erzeugt der Emitter
sonst nie (JUL-Namen beginnen mit einem Buchstaben, Hilfsnamen mit `_`, anonyme Funktionen mit `$`
und einem Buchstaben), so verdeckt kein Name im Block eine Bindung. Verworfen: jeden Namen auf
oberster Ebene je Modul umbenennen, wie webpack. Das bräuchte für jede Referenz die Unterscheidung
zwischen oberster Ebene und lokal, und die Namen trügen im Debugger Präfixe.

**Fremde Module** (alle `.ts`/`.js`-Dateien, lokale und beim Ziel `browser` auch die aus npm) stecken je in einer
Modulfunktion, die ihre Exporte in ein Objekt schreibt. Eine kleine `$$require(id)` ruft sie beim
ersten Zugriff auf und merkt sich das Ergebnis. Geschrieben wird weiter in ESM, die Modulfunktion
ist nur die innere Form im Bundle, wie bei webpack (`__webpack_require__`) und esbuild
(`__commonJS`/`__esm`).

Die Umschreibung von `import`/`export` übernimmt `transpileModule` von TypeScript mit
`module: CommonJS` und `esModuleInterop`. Das ist der Grund für die Form: Weil ESM-Imports live
sind, muss jede Verwendung von `import { x }` zu `a.x` werden, ohne ein lokales `x` mitzunehmen.
Das braucht eine Scope-Analyse, und TypeScript liefert sie fertig. Ein Paket, das schon CommonJS
ist, passt ohne Umschreibung in dasselbe Schema. Zyklen in fremdem Code funktionieren damit wie in
Node.

Grenzen der Modulfunktionen:

- `await` auf oberster Ebene in einem fremden Modul lässt sich nicht abbilden: Fehler.
- `import.meta` ist ein Fehler. Ersetzen ist nicht eindeutig: `import.meta.url` der Quelle
  stimmt nicht mehr, sobald das Bundle woanders liegt (`npm i -g`, Browser), die des Bundles
  meint eine andere Datei.
- Das ganze Bundle ist strict (ES-Modul bei `node`, `'use strict'` in der Funktion bei
  `browser`). Ein CommonJS-Paket, das sich auf sloppy mode verlässt, läuft bei `browser` nicht.
- Aus einem fremden Modul fällt nichts Ungenutztes heraus. Erst wenn ein echtes Paket das Bundle
  sichtbar aufbläht, Scope Hoisting auch für fremden Code mit der Scope-Analyse von TypeScript.

### Auflösen fremder Imports

Ein eigener Resolver bildet das Nötige von Node nach:

- relative Pfade, mit und ohne Endung, `index.*` in Ordnern, `.js` findet wie bei TypeScript auch die `.ts`-Datei
- Paketnamen: `node_modules` von der importierenden Datei nach oben
- `package.json`: `exports` mit Bedingungen je Ziel (`import`, `require`, `default`, dazu `node`
  oder `browser`). Ohne `exports` für `node` nur `main` wie in Node selbst, für `browser`
  `browser`, `module`, `main` wie bei den Bundlern
- `.json`-Importe

Er liest nur über den `ProjectHost`, der dafür `fileExists` hat.
Die Bedingungen hängen an der Plattform, siehe Tabelle oben. Für `node` löst er ein Paket nur auf,
damit ein fehlendes Paket gemeldet wird, ins Bundle kommt es nicht.

- `require(variable)` und `import(x)` mit berechnetem Pfad lassen sich nicht bündeln: beim Ziel
  `browser` ein Fehler, beim Ziel `node` nur in lokalem Code, in einem externen Paket lädt Node
  selbst.
- Der Playground hat kein `node_modules`, ein Paketimport ist dort „nicht gefunden“.

### Der Loader löst fremde Imports auf

Damit der Editor einen nicht auflösbaren Import sofort zeigt und nicht erst der Build, löst der
Loader die Imports von `.ts`/`.js`-Dateien mit demselben Resolver auf, für jede Plattform der
Ziele. Ein Node-Modul in Code, der auch für `browser` gebaut wird, ist damit schon im Editor ein
Fehler. Der Language Server kennt die `jul-config.yaml` einer Datei bereits und reicht die
Plattformen über den `ProjectHost` an den Loader. Ohne `jul-config.yaml` gibt es kein Ziel, dann
wird nichts aufgelöst.

Eine lokale TS/JS-Datei, die fremder Code importiert, kommt in den Graphen wie eine von JUL
importierte: Sie wird geladen, übersetzt, geprüft und emittiert. Unter fremden Modulen sind Zyklen
erlaubt, JUL3180 gilt nur für JUL-Importe. npm-Pakete werden nur aufgelöst, nicht geparst und nicht
geprüft: `node_modules` in den Checker zu laden wäre zu teuer. Typen über TS-Dateigrenzen und aus
npm bleiben `Any` wie heute.

Fremder Code darf keine `.jul`-Datei importieren (JUL3183). JUL ruft fremden Code, nicht
umgekehrt: Ein JUL-Modul steht im Bundle vor all seinen Importeuren, und ein Zyklus über ein
JUL-Modul kann nur über JUL-Importe entstehen. `.json` und `.yaml` bleiben aus fremdem Code
importierbar.

### Testlauf

`jul test` und der Playground führen Tests über ein Bundle aus, wie der Build sein Programm. Dann
läuft im Test derselbe Code wie im Build: fremde Module als CommonJS, dieselbe Auflösung, dieselben
Bindungen zwischen den Modulen. Verworfen: weiter jedes Modul einzeln laden (`registerHooks` in der
CLI, Blob-URLs im Playground). Damit Test und Build dasselbe Modul finden und gleich ausführen,
müsste der Testlauf fremden Code ebenfalls nach CommonJS übersetzen, im Speicher laden und jeden
Import über den Resolver lenken. Das wären zwei Wege zum Ausführen, die auseinanderlaufen können.

Der Testmodus des Bundlers:

- Mehrere Einstiege, die Testdateien in ihrer Reihenfolge.
- Die Test-Runtime steht nach der Runtime im Bundle, zugeschnitten auf die Namen, die die Module
  verwenden. Das Bundle ist immer ein ES-Modul (auch bei `browser`) und exportiert, was der Lauf
  braucht: `_runTests`, `_getLoadFailure`, `_takeCoverageCounters` und je Einstieg seinen Fehler beim
  Laden.
- Ein Fehler beim Laden trifft nur die Testdateien, die das gescheiterte Modul importieren, wie bei
  einzeln geladenen ES-Modulen: Jeder Block steht in `try`, ein Modul, dessen Abhängigkeit
  gescheitert ist, läuft nicht und übernimmt ihren Fehler. Ein gescheitertes fremdes Modul wirft bei
  jedem weiteren `$$require` denselben Fehler.
- Coverage: Die Module, die gezählt werden, emittiert der Bundler mit Zählern. Eines, das kein
  Einstieg erreicht, emittiert er nur für seine Ids, ins Bundle kommt es nicht.
- Ein Fehler beim Laden nimmt den Bruch eines `assume` oder `assert` sofort mit
  (`_catchLoadFailure`): Ausgewertet wird erst, wenn alle Module gelaufen sind, bis dahin hätte ein
  späterer Bruch ihn verdrängt.

Die CLI lädt das Bundle über einen Hook unter einem Pfad im Projektordner, ohne es zu schreiben,
damit Node die externen Pakete wie beim Build über `node_modules` findet. Der Playground lädt es als
Blob-URL. Ohne Testdateien bündelt der Playground das Programm, mit allen Dateien als Einstiegen.

Fehlerstellen: Node wendet die Map des Bundles selbst an. Im Browser rechnet
`getSourceLocationFromStack` die Stelle über die Map des Bundles zurück und nimmt nur Stellen in
`.jul`-Dateien.

Danach braucht niemand mehr die Ausgabe je Datei (ES-Module mit Importen der Runtime). Der Emitter
kennt dann nur noch den Bundle-Modus.

### Source Maps

Die Map des Bundles entsteht in einem Durchgang:

- `.jul`: die `SourceMapping`s, verschoben um die Zeile, an der das Modul im Bundle beginnt.
- `.ts`/lokales `.js`: die Map von `transpileModule`, gelesen mit `source-map` und ebenso verschoben.
- npm-Pakete (nur `browser`): ohne Map. Eine mitgelieferte Map des Pakets auszuwerten, ist eine
  spätere Stufe.
- Runtime: `shakeRuntime` erhält die Zeilen, die Zuordnung ist zeilengleich.

Den Shebang (`cli: true`) schreibt der Bundler als erste Zeile, die Maps beginnen eine Zeile tiefer.

## Schritte

1. **Ziele in der Config**, für sich lauffähig, noch mit webpack (`target: 'web'` bzw. `'node'` je
   Plattform):
   - `jul-config-schema.json`: `targets` Pflicht, Einträge mit `platform`, `outputFolder`, `cli`.
     `outputFolder` und `cli` oben fallen weg.
   - `config.ts`: Validierung (mindestens ein Ziel, `cli` nur bei `node`, verschiedene
     Ausgabeordner, die einander nicht enthalten), Tests.
   - `compileProject` einmal prüfen, je Ziel emittieren und bündeln.
   - `jul test`/`jul todo` lassen alle Ausgabeordner aus.
   - Migration aller Configs: 17 in `jul-examples` (`cli` steht in `jul-examples/cli`), 6 in yugioh
     (`jul-config.yaml` wird `browser`, die übrigen `node`), dazu die Beispiele in `handbook.md` und
     `quick-start.md`.
2. **Resolver** als eigenes Modul (`compiler/module-resolver.ts`), mit Tests auf einem
   `node_modules`-Baum im Speicher: relative Pfade, Endungen, `index`, Suche nach oben, `exports` mit
   Bedingungen je Plattform und Unterpfaden, Feld `browser`, `module`/`main`, Node-Module je
   Plattform, nicht gefunden.
3. **Loader** (umgesetzt): Imports aus `.ts`/`.js` sammeln (TS-Parser), für jede Plattform der Ziele auflösen,
   Fehler setzen. Die Plattformen kommen über den `ProjectHost` (CLI aus der Config, Language Server
   aus der `jul-config.yaml` der Datei, Playground fest `browser`). Neue Fehlercodes im Bereich 3100
   für nicht auflösbare Imports, Node-Module bei `browser` und dynamische Imports in fremdem Code.
   Abschnitte in `error-codes.md`.
4. **Emitter, Bundle-Modus** (umgesetzt): `EmitOptions.bundle`, Block-Inhalt mit `var $$mN`, Importe
   am Anfang des Blocks aus JUL-Modulen über ihre Bindung, aus fremden Modulen über `$$require`. Die bisherige Ausgabe je Datei
   (für `jul test`) bleibt.
5. **Bundler** (umgesetzt, `compiler/bundler.ts`): Module in Importreihenfolge, Modulfunktionen für fremden
   Code, `$$require`, externe Importe je Plattform, Form je Plattform (ES-Modul oder IIFE), Shebang,
   Source Map. Tests ohne IO, mit Ausführung des Bundles in Tests, wo es billig ist.
6. **CLI umstellen** (umgesetzt): `compileProject` ruft je Ziel den Bundler statt webpack.
   `chmod` bleibt. In `out` stehen nur noch `bundle.js` und `bundle.js.map`, keine
   Zwischendateien.
7. **Testmodus und Playground** (umgesetzt): Testmodus im Bundler (siehe „Testlauf“), mehrere Einstiege.
   Der Playground bündelt für `browser`, `link-modules.js` und `es-module-lexer` fallen weg,
   `getSourceLocationFromStack` wertet die Map des Bundles aus statt der `mappings` je Datei.
8. **`jul test`** (umgesetzt): bündelt die Testdateien im Testmodus für `node` und lädt das Bundle über einen
   Hook. Der Ausgabekonflikt (`util.jul` neben `util.ts`) fällt weg.
9. **Ausgabe je Datei entfernen** (umgesetzt): Der Emitter kennt nur noch den Bundle-Modus, `emitToJs` verliert
   die Ausgabe für `.ts`/`.js` und die Importe der Runtime. Die Tests des Emitters prüfen die
   Ausgabe im Bundle-Modus.
10. **Abhängigkeiten entfernen** (umgesetzt): `webpack`, `source-map-loader` (Compiler), `es-module-lexer`
   (Homepage). Die Doku-Stellen, die webpack nennen, anpassen (README, Kommentare in `compiler.ts`,
   [backlog/runtime-linking.md](../backlog/runtime-linking.md), [backlog/source-maps.md](../backlog/source-maps.md)).
   Handbuch: Abschnitt zu `targets` und zur Regel für npm-Pakete je Plattform.
11. **Messen:** Build-Zeit von yugioh vorher und nachher, `npm run bench-runtime` für den erzeugten
    Code (Scope Hoisting statt webpacks Verkettung kann die Laufzeit verschieben), Bundle-Größe.
    yugioh im Browser und die Benches unter Node laufen lassen, `jul-examples` bauen.

## Offen

- Bundler-Eigenheiten, die Pakete erwarten (`process.env.NODE_ENV`, `__dirname`, Importe von CSS
  oder Bildern): erst, wenn ein echtes Paket es braucht.
- Native Binaries: eigenes Vorhaben, siehe „Ziele in der Config“.
- `var $$mN = { … }` nennt alle Definitionen, ein Minifier könnte ungenutzte deshalb nicht
  entfernen. Heute ohne Folgen (kein Minifier). Falls nötig: Der Bundler nennt dem Emitter nur die
  Namen, die ein anderes Modul importiert.
- `await` auf oberster Ebene und `import.meta` (JUL3185, JUL3186) meldet erst der Bundler, der
  Editor zeigt sie nicht. Bei lokalem Code könnte sie auch der Loader melden wie JUL3130.
- Ein externes Modul bei `node` kommt immer über `import`, auch wenn der Code `require`
  schreibt. Bei einem Paket mit getrennten Einstiegen für `import` und `require` lädt das Bundle
  dann den für `import`.
- Nicht im Resolver: das Feld `imports` (`#name`), Selbstimporte eines Pakets über seinen Namen,
  die veralteten Ordnerangaben in `exports`. Erst, wenn ein echtes Paket sie braucht.

## Stand

Schritt 1 umgesetzt: `targets` in der Config, `compileProject` baut je Ziel mit webpack (`target: 'web'` bzw. `'node'`), Configs in `jul-examples` und yugioh migriert, Abschnitt „Build“ im Handbuch.

Schritt 2 umgesetzt: `compiler/module-resolver.ts`, `fileExists` am `ProjectHost`. Gegen Node an den
Paketen in `jul-compiler/node_modules` verglichen (`import` und `require`): 208 von 210 gleich,
die übrigen zwei sind `events`, das beide als Modul von Node auflösen.

Schritt 3 umgesetzt: Der TS-Parser sammelt die Importe (`foreignImports`, Typ-Importe zählen nicht,
ein berechneter Pfad ist JUL3130), der Loader löst sie je Plattform auf (`platforms` am
`ProjectHost`), JUL3181 bis JUL3184 halten den Build auf. Lokale fremde Abhängigkeiten werden
mitgeladen und emittiert, damit baut ein `.ts`, das ein anderes lokales `.ts` importiert, jetzt
auch mit webpack.

Schritt 4 umgesetzt: `EmitOptions.bundle` im Emitter, `BundleFileOptions` in `emitToJs` (Pfade
statt Importpfaden, fremd nach Endung). Alle 37 JUL-Module von yugioh ergeben gültige Blöcke.

Schritt 5 umgesetzt: `bundle` in `compiler/bundler.ts`, aufgerufen noch von niemandem (das ist
Schritt 6). Die Runtime kommt zugeschnitten und ohne `export` (`removeRuntimeExports`) vor die
Module, ihre Map wird über die Map von `runtime.js` bis `runtime.ts` durchgereicht. Fremde Module
übersetzt `transpileModule` nach CommonJS, ein Transformer davor sammelt in derselben Analyse
Importe, `await` auf oberster Ebene und `import.meta`. Externe Module bei `node` bekommen über
`$$interop` ein `__esModule`, damit ein default-Import wie in Node den default-Export liefert. Alle
7 Configs von yugioh bündeln in 160 bis 280 ms (Emit eingeschlossen, webpack allein 1,26 s), Fuzz
über alle Decks und `engine-bench` liefern dieselbe Ausgabe wie mit webpack, Stacktraces zeigen
über die Map auf `.jul` und `.ts`.

Schritt 6 umgesetzt: `compileProject` ist synchron und ruft `bundle`, die Runtime samt Map liest
es einmal für alle Ziele. Fehler des Bundlers haben die Codes des Loaders (JUL3181 bis 3184, JUL3130,
JUL3110), dazu neu JUL3185 und JUL3186, und erscheinen wie die Fehler beim Prüfen. Gleiche
Ausgabepfade zweier Quellen (`util.jul` und `util.ts`) sind nur noch im Testlauf ein Fehler, der
jede Datei unter ihrem Ausgabepfad lädt. Weil die Map der Runtime jetzt bis `runtime.ts` reicht,
überspringt der Debugger der Extension `**/jul-compiler/src/runtime/**` statt `**/out/runtime.js`,
und `measure-search.js` in yugioh erkennt die Runtime an `runtime.ts`. Build von yugioh
(`jul-config.yaml`) 1,51 s statt 2,79 s, alle Beispiele bauen in 0,11 bis 0,17 s.

Schritt 7 umgesetzt: `bundle` nimmt mehrere Einstiege (`entryFilePaths`), ein fremder Einstieg läuft
an seiner Stelle. Im Testmodus (`BundleOptions.test`) steht die Test-Runtime hinter der Runtime, jeder
Block läuft in `try` und übernimmt den Fehler einer gescheiterten Abhängigkeit, das Bundle exportiert
`TestBundleExports`. `$$require` wirft für ein gescheitertes fremdes Modul bei jedem Zugriff denselben
Fehler. Die Runtime kommt fertig ohne `export` und `import` aus dem Build
(`scripts/prepare-bundle-runtime.mjs` schreibt `runtime.bundle.js` und `test-runtime.bundle.js`,
die Map von `runtime.js` gilt weiter). Zugeschnitten wird nur mit `shakeRuntime`, das TypeScript
braucht: die CLI ja, der Playground nicht, er lädt TypeScript weiter nur für `.ts`/`.js` und bündelt
die Runtime ungeschnitten wie bisher. Runtime und Test-Runtime werden in einem Durchgang
zugeschnitten. Der Playground bündelt mit `compile` aus `browser.ts`: mit Testdateien einen
Testlauf über sie, sonst das Programm aus allen übrigen Dateien. `link-modules.js` ist weg,
`getSourceLocationFromStack` liest die Map des Bundles (`getSourceMapEntries`) und nimmt nur Stellen
in `.jul`. `check-browser` führt die beiden Bundles des Compilers aus, den Testlauf über
`vm.SourceTextModule`. Nebenbei behoben: Eine Datei, die mit einem Destructuring endet, galt als
Wertdatei, der Emitter erzeugte dafür ungültiges JS.

Schritt 8 umgesetzt: `testProject` bündelt die Testdateien für `node` (Runtime zugeschnitten wie im
Build) und lädt das Bundle über einen Hook unter `jul-test.bundle.js` im Projektordner. Ergebnisse,
Ladefehler und Coverage kommen aus den Exporten des Bundles, die gezählten Dateien gibt die CLI als
`coveredFilePaths`. `findOutputPathConflicts` ist weg. yugioh: 697 Tests in 4,5 s wie vorher,
Ergebnisse und Coverage (52 %, alle 39 Dateien) gleich, nur die Reihenfolge der Dateien im Report
ist jetzt die der Dateisuche. Nebenbei behoben: Ein Fehler beim Laden verlor seinen Bruch eines
`assume`, wenn danach ein weiterer Einstieg scheiterte (aus Schritt 7). Die Map des Bundles nannte
ihre Quellen relativ zum Arbeitsverzeichnis statt zum Ordner des Bundles, ein Stacktrace aus
`out/bundle.js` zeigte auf `out/src/…` (aus Schritt 6). Code des Bundlers ohne Quelle (etwa das
erneute Werfen in `$$require`) erbte die letzte Zuordnung davor, Node zeigte ihn als letzte Zeile von
`runtime.ts`; er beginnt jetzt mit einer Zuordnung ohne Quelle, die `getSourceMapEntries` als Grenze
liest (aus Schritt 5).

Schritt 9 umgesetzt: Der Emitter erzeugt nur noch den Block eines Moduls im Bundle, `BundleEmitOptions`
ist Pflicht, `ImportedModule` sagt, ob fremder Code einen default-Export hat (statt
`EmitOptions.hasDefaultExport`). `emitToJs` emittiert nur JUL-Module (`.jul`, `.json`, `.yaml`), ohne
Ausgabepfad, Importe der Runtime und Map je Datei, `createSourceMap` und `getOutFilePath` sind weg. Die
Tests des Emitters erwarten den Block (`var $$m0 = …` statt `export`), Tests, die das JS ausführen,
liefern `$$m0` statt Importe und Exporte herauszuschneiden. `bench-runtime` importiert die Runtime
vor den Block des Fixtures. yugioh: `bundle.js` und Map byteweise gleich wie vorher, 697 Tests und
Coverage gleich, `bench-runtime` ohne Unterschied.

Schritt 10 umgesetzt: `source-map-loader` ist weg, `webpack` nur noch devDependency für `check-browser`, das
prüft, ob der webpack der Homepage den Compiler bündeln kann. Das installierte CLI zieht webpack nicht
mehr. `es-module-lexer` ist aus der Homepage entfernt. webpack 5.114.1 bricht `check-browser` (das
externe `import('typescript')` wird zu `()`), deshalb bleibt es auf 5.110.3, siehe TODO.
`backlog/source-maps.md` war ein umgesetzter Plan: Die Entscheidungen stehen jetzt in
`entscheidungen.md`, im Backlog nur die späteren Stufen. Ebenso `backlog/runtime-linking.md`: Den
eigenen Linker (Ansatz C) gibt es als `shakeRuntime` schon, er steht als Entscheidung in
`entscheidungen.md`, im Backlog bleiben Module und Paket. Handbuch: Abschnitt „Build“ sagt, was ins
Bundle kommt und wie `node` und `browser` npm-Pakete behandeln.
