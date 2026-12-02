# Branching mit nachgestelltem Fragezeichen

Entwurf, noch nicht entschieden. Stand 02.12.2026.

## Vorschlag

Das `?` wandert hinter die Argumente. Vor dem `?` steht eine Argumentliste, ein einzelner Ausdruck
braucht keine Klammer:

```jul
x ?               # ein Argument, gleich ?(x)
(x) ?             # dasselbe
(a b) ?           # zwei Argumente, gleich ?(a b)
[a b] ?           # ein Argument: ein Tupel, gleich ?([a b])
() ?              # keine Argumente, gleich ?()
(...list) ?       # Spread, gleich ?(...list)
(a = 4 b = 6) ?   # benannte Argumente, gleich ?(a = 4 b = 6)
```

Ebenso das Typ-Branching: `TypeOf(x) :?` statt `:?(TypeOf(x))`.

`?` und `:?` stehen nur am Zeilenende, mit einem Leerzeichen davor. Die Branches stehen ohnehin
eingerückt darunter, ein `?` mitten in der Zeile hätte keine Bedeutung. So erkennt der Parser das
Branching am Zeilenende eindeutig, und `x?` kann nicht mit dem optionalen Feld `b?: X` verwechselt
werden.

Das `?` greift nach links bis zum `=` einer Definition, zum `=>` eines Rumpfs oder zum `:` eines
Typguards, steht davor keins, über die ganze Zeile bzw. das ganze Feld einer mehrzeiligen Klammer. Es
bindet also schwächer als alles andere im Ausdruck:

```jul
a = b.c() ?          # a = (b.c() ?)
(x) => x ?           # Rumpf ist x ?
f(x).g() ?           # (f(x).g()) ?
a: TypeOf(x) :?      # Typguard ist ein Typ-Branching
...x ?               # Spread des Branching-Ergebnisses
```

Das ist genau die `simpleExpression` des Parsers: Ausdrucksanfang (Klammer, Zahl, Text, Name) und die
Kette aus `/`, `(…)` und `.f(…)`. Rechts von `=`, `=>` und `:` liest der Parser einen
`valueExpressionBase`, also `simpleExpression` und danach Rumpf, Rückgabepfeil oder Pfeilzeilen. Das
`?` wird dort ein weiterer möglicher Abschluss. Weil es am Zeilenende stehen muss, kann es nicht mit
dem Namen links von `=` oder `:` verwechselt werden: `a = x ?` ist nie `(a ?) = x`.

Ein Argument, das über mehrere Zeilen geht, schließt mit `) ?`, die Branches stehen eine Ebene tiefer
als der Ausdrucksanfang:

```jul
and(
	ownGrave.elementExists(thisGameCardId)
	ownGrave.elementExists(banishTargetGameCardId)
) ?
	[false] => tempGameState
```

Eine Aufrufkette mit Gliedern in Folgezeilen (`.f(…)` eine Ebene tiefer) darf nicht auf ` ?` enden.
Die Branches stünden sonst auf derselben Ebene wie die Glieder. Der Parser könnte sie unterscheiden
(ein Glied beginnt mit `.`), beim Lesen wäre es unruhig. Die Meldung empfiehlt, die Kette erst in eine
Variable zu legen. In yugioh, core-lib und jul-examples kommt der Fall nicht vor. Lockern lässt sich
die Regel später, verschärfen nicht.

```jul
# Fehler
cards
	.filter((card) => card/isFaceUp)
	.length() ?
	[0] => …

# stattdessen
faceUpCount = cards
	.filter((card) => card/isFaceUp)
	.length()
faceUpCount ?
	[0] => …
```

Die Branches und ihre Köpfe bleiben unverändert, auch die Tupel-Köpfe bei einem Argument (`[5] =>`).
Der Syntaxbaum bleibt gleich (`branching` mit `args` und `branches`), Checker und Emitter sind nicht
betroffen.

**Kein Auto-Spread.** Die alte Infix-Form `x ?` entschied zur Laufzeit an `isRealObject`, ob `x` eine
Argumentkollektion oder ein Einzelwert ist (siehe [Klarheit](../design-principles.md)). Hier
entscheidet allein die Klammer, statisch und an derselben Stelle: rund heißt Argumentliste, alles
andere ist genau ein Argument.

## Beispiele

```jul
# heute
moveJs = ?(value.greaterInteger(2))
	[true] => §process.stdout.moveCursor(0, -2);§
	[false] => []

# neu
moveJs = value.greaterInteger(2) ?
	[true] => §process.stdout.moveCursor(0, -2);§
	[false] => []
```

```jul
# heute
?(endReached)
	[true] => timer1$.complete()
	[false] =>
		?(value.greaterInteger(2))
			[true] => …
			[false] => []

# neu
endReached ?
	[true] => timer1$.complete()
	[false] =>
		value.greaterInteger(2) ?
			[true] => …
			[false] => []
```

```jul
# heute (yugioh, main.jul)
?(deck1 deck2 agent1 agent2)
	(checkedDeck1: Deck checkedDeck2: Deck kind1: AgentKind kind2: AgentKind) => …

# neu
(deck1 deck2 agent1 agent2) ?
	(checkedDeck1: Deck checkedDeck2: Deck kind1: AgentKind kind2: AgentKind) => …
```

```jul
# heute (core-lib, subtract)
(minuend: Rational subtrahend: Rational)
	->
		:?(TypeOf(minuend) TypeOf(subtrahend))
			[Integer Integer] => Subtract(TypeOf(minuend) TypeOf(subtrahend))
			() => Rational

# neu
(minuend: Rational subtrahend: Rational)
	->
		(TypeOf(minuend) TypeOf(subtrahend)) :?
			[Integer Integer] => Subtract(TypeOf(minuend) TypeOf(subtrahend))
			() => Rational
```

## Zählung

Gezählt nach geschriebenen Argumenten in `?(…)` und `:?(…)`, Stand 02.12.2026:

| | Branchings | 1 Argument | mehrere | leer | Spread | Typ-Branchings | davon mehrere |
|---|---|---|---|---|---|---|---|
| yugioh | 2114 | 2113 | 1 | 0 | 0 | 0 | 0 |
| core-lib | 2 | 1 | 0 | 1 | 0 | 9 | 3 |
| jul-examples | 50 | 43 | 5 | 1 | 1 | 0 | 0 |

In echtem Code (yugioh) ist das einzelne Argument der Normalfall. Mehrere Argumente kommen vor allem in
den Typ-Branchings der core-lib und in den Demos von jul-examples vor.

## Abwägung

Dafür:

- Der Normalfall wird kürzer und ohne Klammer geschrieben. Die Länge von `?(x)` ist in den Kosten der
  Klarheit ausdrücklich vermerkt ([design-principles.md](../design-principles.md)).
- Lesen in Datenrichtung: erst der Wert, dann die Fallunterscheidung, wie bei einer Methodenkette.
- Das `?` steht am Zeilenende direkt vor den Branches und leitet sie ein wie `=>` den Rumpf.
- Die Klammerart entscheidet über die Argumente: `(a b) ?` sind zwei, `[a b] ?` ist eines. Das folgt
  aus der Regel, dass die Klammer die Rolle kodiert.
- `endReached ?` liest sich als Frage.

Dagegen:

- `(a b) ?` sieht bis zum `?` aus wie Parameterliste (`(a b) =>`) oder Destructuring (`(a b) =`),
  wertet aber aus, statt Namen anzulegen. Das ist der Einwand, mit dem `(x) ?` als allgemeine Form
  verworfen wurde ([entscheidungen.md](../entscheidungen.md)). Er gilt hier weiter, betrifft aber nur
  die Fälle mit mehreren Argumenten, in yugioh einen von 2114.
- Bei Verschachtelung stehen die Fragezeichen am Ende unterschiedlich langer Zeilen statt in einer
  Spalte. Dass verzweigt wird, sieht man erst am Zeilenende.
- `[a b] ?` sieht aus wie die alte Form mit Auto-Spread, bedeutet aber ein Argument. Die Tupel-Köpfe
  der Branches (`[[1 2]] =>`) zeigen das, sind aber unhandlich.

Verworfene Alternative: Mehrere Werte nur als Tupel (`[a b] ?`), ohne runde Argumentliste vor dem
`?`. Eindeutig, aber die Köpfe würden zu `[[Deck Deck AgentKind AgentKind]]`, und die Typ-Branchings
der core-lib bekämen doppelte Klammern.

## Offene Fragen

- **Fehlermeldungen bei falscher Stellung.** `x?` ohne Leerzeichen und ein `?` mitten in der Zeile
  brauchen eigene Meldungen, die die richtige Schreibweise nennen. Dazu gehören ein `?(x)` in der alten
  Form, das nach der Umstellung noch irgendwo steht, und ` ?` hinter einer mehrzeiligen Aufrufkette.

## Was sich ändert

- **Parser** (`parser.ts`): `valueExpressionBaseParser` prüft `?`/`:?` heute vor der
  `simpleExpression`. Neu wird es wie Rumpf und Rückgabepfeil danach angehängt (ein weiteres Prädikat
  in der Liste nach `findInlineArrow`). Eine runde Klammer davor wird zur Argumentliste, wie heute
  `bracketedParamsToParams` sie zur Parameterliste macht, jeder andere Ausdruck zu einem einzelnen
  Argument. `branchingParser` entsprechend.
- **Rückgabetyp in der Pfeilzeile** (`returnTypeInlineParser`): Ein Branching dort bleibt verboten
  (`returnTypeRequiresBlock`, Tests U5/U6), es gehört als Block unter den Pfeil. Erkannt wird es heute
  am führenden `?`/`:?`. Neu erst die `simpleExpression` lesen und dann auf ` ?`/` :?` am Zeilenende
  prüfen, so wie dieselbe Funktion den Funktionstyp als Rückgabetyp schon erkennt.
- **Fehlermeldungen**, die die Schreibweise nennen, z. B. `Write '_ = ?(…)'` in `parser-utils.ts`.
- **Formatter** (`formatter.ts`, `case 'branching'`).
- **Language Server:** `hover.ts`, `document-symbols.ts`, `symbol-lookup.ts` prüfen, ob sie Positionen
  am `?` festmachen. Snapshot neu erzeugen und ansehen.
- **Grammatik** (`jul.tmLanguage.yaml`): Die Tokens bleiben `?` und `:?`, zu prüfen ist nur, ob ein
  Muster auf `?(` am Ausdrucksanfang angewiesen ist.
- **Code:** core-lib, yugioh, jul-examples, die Tests mit JUL-Quelltext, die Playground-Beispiele und
  das Handbuch in `jul-homepage/docs`. Dafür ein Migrationsskript `scripts/migrate-branching-postfix.mjs`
  nach dem Muster von `migrate-branching.mjs`: mit dem alten Parser die Branching-Knoten sammeln und
  nur die Kopfzeile umschreiben (`?(x)` zu `x ?`, `?(a b)` zu `(a b) ?`).
- **Docs:** [design-principles.md](../design-principles.md) nennt als Folge des Auto-Spread-Falls
  „`?(x)` statt `x ?` — präfix explizit“. Das eigentliche Ergebnis war, dass die Zahl der Argumente
  statisch an der Stelle steht, die Stellung des `?` war dafür nicht nötig.
  [entscheidungen.md](../entscheidungen.md), Eintrag zu `(x) ?`: „Stattdessen“ anpassen.
- **Bench** vor und nach dem Parser-Umbau (yugioh), wie bei jedem Parser-Umbau.
