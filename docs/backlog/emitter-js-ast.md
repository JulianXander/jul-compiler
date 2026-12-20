# JS als Syntaxbaum im Emitter

Reine Ideensammlung, keine Entscheidung getroffen.

## Idee

Der Emitter ([emitter.ts](../../src/compiler/emitter.ts)) setzt heute Strings zusammen:
`expressionToJs` und seine Helfer liefern `string`. Stattdessen könnte er einen JS-Syntaxbaum
aufbauen, den ein eigener Printer am Ende ausgibt. Ohne Abhängigkeit: Baum und Printer decken nur
den Teil von JS ab, den der Emitter tatsächlich erzeugt.

Für den eigenen Bundler („Eigener Bundler statt webpack“ in [entscheidungen.md](../entscheidungen.md)) war das
nicht nötig: Den Bundle-Modus mit eindeutigen Namen kann auch der stringbasierte Emitter.

## Vorteile

- **Source Maps auf Ausdrucksebene ohne Marker.** Jeder Knoten trägt seine Quellposition, der Printer
  schreibt die Zuordnung beim Ausgeben. Die Markerzeichen `\u0001…\u0002` und ihr Escapen in
  String-Literalen entfallen (siehe „Source Maps auf Statement-Ebene über Marker“ in [entscheidungen.md](../entscheidungen.md)).
- **Klammern und Vorrang** setzt der Printer. Heute muss jede Stelle des Emitters selbst daran denken.
- **Optimierungen nach dem Emittieren:** Inlining, toten Code in JUL-Code entfernen, Constant Folding
  auf JS-Ebene, Umbenennen beim Scope Hoisting auf Bindungen statt auf Text.
- **Tests** können Strukturen vergleichen statt Strings.

## Nachteile

- Großer Umbau: alle Rückgabetypen im Emitter (~3000 Zeilen), dazu der Printer (geschätzt 500 bis
  800 Zeilen).
- Emittieren wird etwas langsamer, weil erst Knoten entstehen und dann Text. Vorher und nachher
  messen.
- JS aus `native` (`§js … §`) bleibt ein roher Textknoten, Optimierungen sehen nicht hinein.

## Wann es sich lohnt

Wenn Source Maps auf Ausdrucksebene oder Optimierungen auf JS-Ebene konkret anstehen. Nicht
zusammen mit dem eigenen Bundler umsetzen, das mischt zwei große Umbauten.

## Vorbilder

TypeScript (eigener Baum und Printer, `factory.create…`), Babel (`@babel/types` und
`@babel/generator`), esbuild (eigener JS-Baum, Printer mit Vorrang und Source Maps), Elm und
PureScript (CoreFn → JS-AST → Text).
