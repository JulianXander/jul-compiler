# Regex als eigener Typ

Entschieden und umgesetzt, Abweichungen bei der Migration stehen am Ende. Anlass: Der Rückgabetyp von
`regex` passte nicht zur Implementierung.

## Ausgangslage

```jul
regex = native(
	(
		text: Text
		pattern: Text
	) -> [
		isMatch: Boolean
		namedCaptures: Or([] Dictionary(Text))
		unnamedCaptures: Or([] List(Text))
	]
	…
)
```

Die Implementierung ruft `text.match(pattern)` auf, ohne Flags. Dabei passen zwei Dinge nicht zum Typ:

- **Fehlerfall:** Bei einem Syntaxfehler im Pattern wirft `match`, der `catch` gibt den `SyntaxError`
  zurück. `Error` steht nicht im Typ, der Checker erzwingt deshalb an der Aufrufstelle keine
  Fehlerbehandlung.
- **Gruppen ohne Beteiligung:** Eine Gruppe, die nicht am Match beteiligt ist, liefert `undefined`, also
  Empty: `(a)|(b)` auf `§b§` ergibt `['b', undefined, 'b']`, `(?<x>a)?b` auf `§b§` ergibt
  `groups = { x: undefined }`. `List(Text)` und `Dictionary(Text)` schließen Empty aus. In yugioh tritt
  das auf (`card-search.jul`, die optionalen Gruppen `operator` und `second`).

`Error` in den Rückgabetyp zu nehmen, erzwingt eine Fehlerbehandlung auch bei jedem Aufruf mit festem
Pattern, obwohl der Fehler dort nie eintritt. Fast alle Aufrufe in yugioh haben ein festes Pattern.
Ein Sonderfall im Checker, der `Error` bei einem Text-Literal als Pattern aus dem Rückgabetyp nimmt,
prüft dieselbe Bedingung an jeder Aufrufstelle neu und hängt am Funktionsnamen. Der Entwurf geht den
Weg „parse, don't validate“: Das Pattern wird einmal erzeugt und geprüft, das Matchen selbst kann nicht
mehr fehlschlagen.

## Entwurf

### Der Typ `Regex`

Ein nominaler eingebauter Typ wie `Error`. Zur Laufzeit ist ein Wert ein JS-`RegExp`, `_isOfType`
prüft `instanceof RegExp`.

Der Typ trägt die Captures des Patterns, auf Typebene erreichbar über `NamedCaptures` und
`UnnamedCaptures` (wie `ElementType` bei `List`):

```jul
datePattern = regex§^(?<year>[0-9]{4})-(?<month>[0-9]{2})(?:-(?<day>[0-9]{2}))?$§
# NamedCaptures   = [year: Text month: Text day: Or([] Text)]
# UnnamedCaptures = [Text Text Text Or([] Text)]
```

- **Pflicht oder optional:** Eine Gruppe ist `Text`, wenn sie sicher am Match beteiligt ist, sonst
  `Or([] Text)`. Unsicher ist sie unter `?`, `*`, `{0,…}`, in einem Zweig von `|` und in einem
  negativen Lookaround, auch indirekt über eine umschließende Gruppe. Im Zweifel `Or([] Text)`, das ist
  nie falsch.
- **Ohne benannte Gruppen** ist `NamedCaptures` Empty: `match.groups` ist dann `undefined`, nicht `{}`.
- **`UnnamedCaptures`** ist ein Tupel: zuerst das ganze Match, dann alle Gruppen in der Reihenfolge
  ihrer öffnenden Klammer. Benannte Gruppen zählen in JS dort mit.
- **Der allgemeine Typ** `Regex` hat `NamedCaptures = Or([] Dictionary(Or([] Text)))` und
  `UnnamedCaptures = List(Or([] Text))`. Jedes konkrete `Regex` ist ein Untertyp davon, die
  Zuweisbarkeit ist kovariant in den beiden Captures-Typen.

Zur Laufzeit prüft der Typ nur `instanceof RegExp`, nicht die Gruppen.

`equal` vergleicht `source` und `flags`, `toJson` liefert `source` als Text.

### Sprachkennung vor dem `§`

Heute steht die Sprachkennung hinter dem öffnenden `§` und nur im mehrzeiligen Literal (`§js`,
`§html`, `§sql`, `§regex`). Eine einzeilige Form ließe sich so nicht einführen: `§regex ^abc§` ist heute
ein Text mit dem Inhalt `regex ^abc`.

Die Kennung wandert deshalb vor das `§`, für alle Sprachen:

```jul
blackwingPattern = regex§^Blackwing - §

datePattern = regex§
	^(?<year>[0-9]{4})-
	(?<month>[0-9]{2})
§

prefixPattern = regex§^Script-Eintrag §(escapeRegex(prefix)) §

greeting = html§<b>§(name)</b>§
```

- Eine Regel für beide Formen: Folgt auf `kennung§` ein Zeilenumbruch, ist das Literal mehrzeilig,
  sonst einzeilig.
- Ein Name direkt vor einem `§` ist heute ein Parsefehler (`JUL1102`). Kein bestehender Text ändert
  seine Bedeutung.
- Escapes (`§§`, `§#`) und Interpolation (`§(x)`) bleiben, wie sie sind.
- Die alte Form `§js` entfällt, es gibt keine zwei Schreibweisen. Ein `§regex` mit Leerzeichen bliebe
  sonst ein Text, der aussieht wie ein Pattern.
- Bekannt sind `html`, `js`, `sql` und `regex`. Eine unbekannte Kennung ist ein Syntaxfehler. Wie
  Sprachen mit eigenen Parsern von außen definiert und eingebunden werden, ist eine spätere Frage. Bis
  dahin steht die Liste an einer Stelle im Parser.
- Nur `regex` hat einen eigenen Typ, die übrigen Kennungen ergeben `Text` und dienen dem
  Highlighting.

### Das `regex§`-Literal

Ein Literal mit der Kennung `regex` hat den Typ `Regex`, jeder andere Text bleibt `Text`. Mehrzeilig
werden die Zeilen wie heute ohne Umbruch und ohne Einrückung verbunden, Kommentarzeilen sind erlaubt.

- Der Checker prüft das Literal mit `new RegExp` (ohne Flags, wie die Runtime). Ein ungültiges Pattern
  ist ein eigener Fehlercode am Literal.
- Der Checker leitet `NamedCaptures` und `UnnamedCaptures` mit einem eigenen kleinen Regex-Parser ab,
  ohne neue Abhängigkeit. Gültigkeit prüft weiter `new RegExp`, der Parser läuft nur auf gültigen
  Patterns und dient der Analyse: Gruppen (auch `(?:…)`, `(?<name>…)`, Lookarounds), Quantoren,
  Alternativen. Zeichenklassen (`[(]`) und Escapes (`\(`) muss er beim Zählen exakt überspringen, sonst
  stimmt der Tupeltyp nicht. Ein Konstrukt, das er nicht kennt, macht die betroffenen Gruppen
  optional, nie die Zählung falsch.
- Der Emitter erzeugt das `RegExp` einmal, nicht bei jedem Aufruf aus Text.

Flags gibt es in der ersten Version nicht, wie heute. Ob und wie ein `regex§`-Literal Flags bekommt
(`i`, `m`, `s`, `u`), ist offen. `u` würde auch die Regeln fürs Escaping ändern.

### Interpolation

In einem `regex§` ist nur ein `Regex` interpolierbar. Es gibt keine versteckte Logik: kein
automatisches Escaping, keine Umwandlung in Text, keine Entscheidung nach dem Typ zur Laufzeit. Ein
interpolierter Wert, der nicht sicher `Regex` ist (Text, `Any`, Integer), ist ein Fehler des Checkers.

- **Ein `Regex`** wird als Teilmuster `(?:source)` eingesetzt und bringt seine Gruppen mit. Das
  `(?:…)` ist eine feste Regel, kein Sonderfall: Ein interpoliertes Pattern ist immer eine Einheit. Ein
  Quantor dahinter gilt für das ganze Teilmuster (`§(word)§+`), und nichts verschmilzt mit dem Gerüst
  (`\1` vor einem eingesetzten `0` würde sonst `\10`, `a{` vor `2}` ein Quantor). Unbenannte Gruppen
  darin verschieben die Indizes in `unnamedCaptures`, der Tupeltyp stimmt trotzdem. Die Doku empfiehlt
  benannte Gruppen.
- **Text** kommt nur ausdrücklich hinein, über `escapeRegex(text) -> Regex`: ein Pattern, das genau
  diesen Text matcht, ohne Gruppen. Escaped werden `\ ^ $ . * + ? ( ) [ ] { } |`. Das macht ein
  eigener Helfer in `runtime.ts`, `RegExp.escape` gibt es in den Browsern erst seit 2025.

```jul
prefixPattern = regex§^Script-Eintrag §(escapeRegex(prefix)) §
```

Interpolation ist nur an einer Stelle erlaubt, an der ein Atom stehen darf. In einer Zeichenklasse
(`[§(x)§]`), in einem Quantor (`{§(n)§}`), direkt nach `\` und in einem Gruppennamen ist sie ein
Fehler. Das stellt der Regex-Parser auf dem Gerüst fest. Danach prüft der Checker das Gerüst mit `(?:)`
an jeder interpolierten Stelle. Die Ersetzung allein genügt nicht, `[(?:)]` ist eine gültige
Zeichenklasse.

Der Typ des Literals:

- Ohne Interpolation oder nur mit `Regex`, deren Gruppen bekannt sind: `Regex` mit exakten Captures.
  Doppelte Gruppennamen über die Teilmuster hinweg prüft der Checker.
- Mit einem interpolierten allgemeinen `Regex` (aus `parseRegex`): `Or(Regex Error)` mit allgemeinen
  Captures, weil doppelte Gruppennamen erst zur Laufzeit auffallen.

### `escapeRegex`

```jul
escapeRegex = native(
	(text: Text) -> Regex
	…
)
```

Der Rückgabetyp hat keine Gruppen (`NamedCaptures` Empty, `UnnamedCaptures` `[Text]`).

### `parseRegex`

Für Patterns, die erst zur Laufzeit feststehen (yugioh: `archetype` in `game-logic.jul`):

```jul
parseRegex = native(
	(text: Text) -> Or(Regex Error)
	…
)
```

Das Ergebnis hat den allgemeinen Typ. Der Name folgt `parseJson`, `parseFloat`.

### `matchRegex`

Ersetzt `regex`. Der Name ist ein Verb (`naming.md`) und behält `regex`, damit klar ist, wie gematcht
wird.

```jul
matchRegex = native(
	(text: Text pattern: Regex) -> Or(
		[]
		[
			namedCaptures: TypeOf(pattern)/NamedCaptures
			unnamedCaptures: TypeOf(pattern)/UnnamedCaptures
		]
	)
	…
)
```

- Empty heißt kein Match. Ein Feld `isMatch` braucht es nicht, und nach der Prüfung auf Empty sind die
  Captures nicht mehr optional.
- Kein `Error` im Rückgabetyp, das Matchen kann nicht fehlschlagen.
- `captures/namedCaptures/year` hat den Typ `Text`, ein Tippfehler im Gruppennamen ist ein Fehler.
- Wo nur ein Boolean gebraucht wird: `name.matchRegex(blackwingPattern).equal().not()`.

## Umsetzung: Literal, Interpolation und Escaping

### Parser

- `kennung§` vor dem Text-Literal erkennen, einzeilig und mehrzeilig. `ParseTextLiteral.language`
  gibt es schon, die Startposition des Literals liegt künftig auf der Kennung.
- Die Sonderbehandlung von `regex` beim Verbinden der Zeilen bleibt, sie gilt nur mehrzeilig.
- Unbekannte Kennung: neuer Syntaxfehler an der Kennung, das Literal wird trotzdem als Text gelesen.
- Die alte Form `§kennung` mit Zeilenumbruch ist danach ein einzeiliger Text ohne schließendes `§`,
  also ein Syntaxfehler (`JUL1111`). Die Migration stellt alle Literale um, bevor der neue Parser
  gebaut wird.

Die interpolierten Ausdrücke sind schon eigene Knoten mit Positionen.

### Analysemodul `checker/regex-analysis.ts`

Rein, ohne Import aus `checker.ts` (wie `type-algebra.ts`), damit Checker, Emitter und Language Server
es nutzen.

Eingabe sind die Teile des Literals: Textstücke und Interpolationsstellen. Jede Stelle trägt die
Gruppen ihres `Regex`, oder keine, wenn sie unbekannt sind (allgemeiner `Regex`, das Literal ist dann
dynamisch). Ob der Wert überhaupt ein `Regex` ist, prüft der Checker vorher.

Ein Durchlauf über das Gerüst merkt sich:

- ob er nach `\` steht, über die ganze Länge von `\k<…>`, `\u{…}` und `\p{…}`,
- ob er in einer Zeichenklasse `[…]`, in einem Quantor `{…}` oder in einem Gruppenkopf (`(?`,
  `(?<name`) ist,
- einen Stapel der offenen Gruppen mit Capture ja/nein, Name und ob der Kontext optional ist.

Optional ist ein Kontext, wenn ein `|` auf derselben Ebene steht, auf die schließende Klammer `?`, `*`
oder `{0,…}` folgt, er in einem negativen Lookaround liegt oder eine umschließende Gruppe optional
ist. Ob ein Quantor folgt, sieht der Scan erst nach der schließenden Klammer und markiert die Gruppe
dann nachträglich.

Ausgabe:

- die Gruppen `{ name?: string, optional: boolean }[]` in der Reihenfolge der öffnenden Klammern. Die
  Gruppen eines interpolierten bekannten `Regex` kommen an seiner Stelle hinein, in optionalem Kontext
  als optional.
- Fehler für eine Interpolationsstelle in einer Zeichenklasse, in einem Quantor, nach `\` oder in
  einem Gruppenkopf,
- doppelte Gruppennamen,
- ob das Literal dynamisch ist.

Die Gültigkeit prüft `new RegExp` auf dem Gerüst mit `(?:)` an jeder Interpolationsstelle. Ein
interpolierter bekannter `Regex` war für sich schon gültig, kombiniert kann ihn nur ein doppelter Name
ungültig machen, und den findet der Scan.

### Typ in `type-algebra.ts`

```ts
interface RegexType {
	julType: 'regex';
	// undefined: allgemeiner Regex, Gruppen unbekannt
	Groups?: readonly { name?: string; optional: boolean }[];
}
```

Der Typ trägt nicht den Text des Patterns. `matchRegex` wird deshalb nicht konstant gefaltet, auch
nicht mit konstanten Argumenten. Die Typsicherheit hängt nur an `Groups`.

`NamedCaptures` und `UnnamedCaptures` leitet die Dereferenzierung aus `Groups` ab. Jeder `Regex` passt
zum allgemeinen, zwei konkrete passen, wenn ihre Captures-Typen passen.

### Checker

Im `case 'text'` von `inferType` bei `language === 'regex'`:

1. Typen der interpolierten Ausdrücke ableiten, wie bisher.
2. Jeder interpolierte Ausdruck muss zu `Regex` passen, sonst ein Typfehler am Ausdruck mit dem Hinweis
   auf `escapeRegex`. Die Stelle trägt die `Groups` aus dem Typ, beim allgemeinen `Regex` keine.
3. Analyse aufrufen, Fehler melden: ungültiges Pattern am Literal mit der Meldung von JS (sie nennt
   keine Position), unerlaubte Interpolationsstelle am interpolierten Ausdruck, doppelter
   Gruppenname am Literal.
4. Typ: `Regex` mit den gefundenen `Groups`, bei einer Stelle ohne bekannte Gruppen `Or(Regex Error)`
   mit allgemeinem `Regex`. Ein ungültiges Pattern ergibt den allgemeinen `Regex` ohne `Error`, damit
   an den Aufrufstellen keine Folgefehler entstehen.

### Emitter

Ohne Interpolation ein JS-Regex-Literal `/^Blackwing - /`, `/` außerhalb einer Zeichenklasse escaped.
Zeilenumbrüche kommen nicht vor, ein mehrzeiliges `regex§` wird ohne Umbruch verbunden. Ein
ungültiges Pattern (schon als Fehler gemeldet) wird `new RegExp("…")`: Als Literal wäre es ein
Syntaxfehler im ganzen Bundle, so scheitert nur diese Stelle zur Laufzeit. Gezogen wird nichts, V8
cacht das kompilierte Literal.

Mit Interpolation ein Runtime-Helfer nach Art eines Tagged Templates:

```js
_createRegex(["^Script-Eintrag ", " "], [escapeRegex(prefix)])   // Gruppen bekannt
_tryCreateRegex(["^", "-x$"], [yearPattern])                     // dynamisch, liefert Error statt zu werfen
```

Ein Literal mit Fehlern darf den Emitter nicht werfen lassen.

### Runtime

```ts
const escapeRegex = (text: string) => new RegExp(text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));

function _regexSource(strings: string[], patterns: RegExp[]): string {
	let source = strings[0]!;
	patterns.forEach((pattern, index) => {
		source += `(?:${pattern.source})${strings[index + 1]}`;
	});
	return source;
}
```

- Mehr Zeichen braucht `escapeRegex` nicht: `-` und `]` sind nur in einer Zeichenklasse besonders, wo
  Interpolation verboten ist, `/` nur im JS-Literal, nicht bei `new RegExp`.
- Die Runtime setzt nur `source` ein, sie unterscheidet keine Typen und wandelt nichts um.
- `_createRegex` ruft `new RegExp(_regexSource(…))` ohne try, `_tryCreateRegex` gibt den Fehler als
  `Error` zurück. Alle Helfer mit `/*#__PURE__*/`.

### Tests

- `regex-analysis.test.ts`: Gruppen zählen mit `[(]`, `\(`, `(?:…)`, Lookarounds, `\k<name>`.
  Optional bei `?`, `*`, `{0,2}`, `|`, verschachtelt, negativer Lookaround. Jeder Fehler bei
  Interpolationsstellen, doppelte Namen, Gruppen interpolierter Patterns.
- `checker.test.ts` mit `expectCheck`: Typen der Literale, `Or(Regex Error)` bei dynamischen Stellen,
  Fehler bei interpoliertem Text und `Any`, Fehlercodes an der richtigen Position.
- `emitter.test.ts`: erzeugtes JS, ein Literal mit Fehlern wirft nicht.
- `runtime.test.ts`: `escapeRegex` (`a.b`, `\`, `)`), Teilmuster mit Quantor, `\1` vor einer Ziffer,
  `Error` bei doppelten Namen in einem dynamischen Pattern.

## Umsetzung: übrige Schritte

- Typart `regex` in `type-algebra.ts`: Zuweisbarkeit, Dereferenzierung von `NamedCaptures` und
  `UnnamedCaptures`, Anzeige im Hover.
- `runtime.ts` und `core-lib.jul`: `Regex`, `parseRegex`, `escapeRegex`, `matchRegex`, `regex` entfällt, danach
  `npm run check-runtime-purity`. `regex` aus der Liste der Abweichungen in `builtin-namen.md`
  streichen.
- Language Server: Vervollständigung der Gruppennamen nach `/namedCaptures/`.
- Extension: Die Grammatik (`syntaxes/jul.tmLanguage.yaml`, danach `npm run convert-grammar`) erkennt
  die Kennung vor dem `§`, einzeilig und mehrzeilig. Highlighting im `regex§`-Literal (steht schon als
  TODO in der core-lib).
- Migration in zwei Schritten, jeweils mit einem Skript in `scripts/`:
  1. `migrate-language-prefix.mjs`, mit dem alten Parser vor dem Bau des neuen: `§kennung` am
     Zeilenende wird zu `kennung§`. Betroffen sind 107× `§js` in `jul-compiler/src` (fast alle in der
     core-lib, dazu JUL-Code in Tests), 120× `§html` und 2× `§regex` in yugioh, 3× `§html`, 2× `§js`,
     2× `§regex` und 1× `§sql` in `jul-examples`, die Beispiele im Handbuch. JUL-Code in `.ts`-Tests
     und `.md` stellt das Skript über die Zeichenfolge um, `.jul` über den Syntaxbaum.
  2. Die Aufrufe von `regex` von Hand umstellen, ohne Skript: Es waren 28, und fast jeder brauchte
     eine eigene Entscheidung (siehe unten).
- Doku: Abschnitt „Eingebettete Sprachen“ im Handbuch (neue Schreibweise, einzeilige Form, Liste der
  Kennungen, dort steht heute nur html und js), Abschnitt zu `Regex`, Fehlercode-Abschnitte für die
  unbekannte Kennung und die Regex-Fehler, Checker-Snapshot.
- Bench vor und nach dem Umbau mit `--save`.

## Abweichungen bei der Migration

- `blackwing.jul`: Die sechs Prüfungen auf `^Blackwing - ` stehen in einer Funktion `getIsBlackwing`.
- `card-search.jul`, `main.jul`: Zugriffe über `getField` und die Hilfsfunktionen `getInputText` und
  `getInputInteger` lesen jetzt die Felder der Captures direkt, nach der Prüfung auf Empty.
  `getInputText` und `getInputInteger` sind entfallen, `parseCapturedInteger` ersetzt sie.
- `game-logic.jul`: `archetype` ist kein Pattern, sondern ein Name (`Blackwing`, `Fortune Lady`). Statt
  `parseRegex` prüft `includesText`, wie schon an den übrigen Stellen mit Archetypen.
- `scenario-driver.jul` und die Asserts in den Tests suchten festen Text: `startsWith` bzw.
  `includesText` statt eines Patterns.
- `Source` im Typ ist entfallen, `matchRegex` wird nicht gefaltet. Die Werte im Beispiel
  `core-lib/regex` sind im Checker-Snapshot deshalb keine Literale mehr, sondern die Capture-Typen.
- Das `RegExp` wird nicht hoisted: Ohne Interpolation erzeugt der Emitter ein JS-Regex-Literal.
