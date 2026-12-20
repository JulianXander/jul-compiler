// Fehlercodes des Compilers und ihre Metadaten.
// Die Erklärung zu jedem Code steht in der Dokumentation (documentation/error-codes),
// nicht hier - der sprechende Enum-Name verbindet beide Seiten.

export type CompilerErrorType =
	/**
	 * Der Code ließ sich grammatikalisch nicht lesen, es entsteht kein brauchbarer Baum.
	 */
	| 'syntax'
	/**
	 * Der Baum steht, aber das Konstrukt ist regelwidrig:
	 * an dieser Stelle nicht erlaubt, Namenskollision oder unauflösbarer Import.
	 */
	| 'semantic'
	/**
	 * Typfehler, erzeugt vom Checker.
	 */
	| 'type';

/**
 * Wie schwer der Fehler wiegt. Eigene Werte statt der LSP-Zahlen,
 * damit der Compiler nicht von vscode-languageserver abhängt - er läuft auch als CLI.
 */
export type CompilerErrorSeverity = 'error' | 'warning' | 'hint';

/**
 * sobald die Sprache fertig ist: Nummern werden nie wiederverwendet, auch nicht nach dem Entfernen eines Fehlers -
 * sonst brechen Unterdrückungskommentare und Links in die Dokumentation.
 * aktuell dürfen noch nummern gelöscht oder geändert werden, muss dann allerdings in doku auch angepasst werden.
 *
 * Ein neuer Code braucht drei Einträge, sonst ist er unvollständig:
 * 1. hier im Enum,
 * 2. in errorInfos darunter - der Mapped Type erzwingt das,
 * 3. einen Abschnitt in jul-homepage/docs/docs/documentation/error-codes.md
 *    (`### JUL<nr> — Titel {#jul<nr>}`, darunter `type` · `severity` · `Message` und ein Beispiel).
 * Schritt 3 erzwingt kein Compiler, wird also am leichtesten vergessen - die Doku ist aber
 * das, was der Nutzer zum Code in der Fehlermeldung findet.
 */
export enum ErrorCode {
	//#region 1000 syntax
	// Token/Lexer
	unexpectedCharacter = 1000,
	endOfCode = 1001,
	regexAtEndOfCode = 1002,
	invalidName = 1010,
	invalidIndexSyntax = 1011,
	invalidNumber = 1012,
	invalidLanguageIdentifier = 1013,
	invalidTextSyntax = 1014,
	// Kombinatoren
	expectedOneOf = 1050,
	// Zeilen- und Einrückungslayout
	expectedStartOfLine = 1100,
	expectedEndOfLine = 1101,
	unparsedRestOfRow = 1102,
	spaceIndentation = 1103,
	windowsLineEnding = 1104,
	unexpectedIndentation = 1105,
	misplacedArrow = 1106,
	returnTypeRequiresBlock = 1107,
	blockExpressionNotOnOwnLine = 1108,
	closingBracketNotOnOwnLine = 1109,
	closingBracketMissing = 1110,
	closingTextMarkerMissing = 1111,
	multipleFieldsInRow = 1112,
	inlineFieldsSpanRows = 1113,
	whitespaceAfterOpeningBracket = 1114,
	operatorSpacing = 1115,
	// mehrzeilige Aufrufkette
	multipleChainLinksInRow = 1116,
	chainLinkIndentation = 1117,
	emptyRowInChain = 1118,
	chainLinkWithoutExpression = 1119,
	chainLinkArgumentsMissing = 1120,
	// Branching
	prefixBranching = 1121,
	branchingNotAtEndOfRow = 1122,
	branchingAfterMultilineChain = 1123,
	// Abbruch, nicht geparster Restcode
	unparsedCode = 1150,
	expectedNestedKey = 1151,
	expectedExpression = 1152,
	// JSON-Subparser
	invalidJson = 1200,
	//#endregion 1000 syntax

	//#region 2000 semantic
	// Destructuring
	spreadNotAllowedForDestructuring = 2000,
	typeGuardNotAllowedForDestructuring = 2001,
	assignedValueMissingForDestructuring = 2002,
	emptyDestructuring = 2003,
	invalidDestructuringFieldName = 2004,
	spreadNotSupportedForDestructuring = 2005,
	// Definition/valueExpression
	assignedValueMissingForDefinition = 2100,
	spreadNotAllowedForValueExpression = 2101,
	typeGuardNotAllowedForValueExpression = 2102,
	definitionNotAllowedForValueExpression = 2103,
	invalidBracketedExpression = 2104,
	dataLiteralMustUseSquareBrackets = 2105,
	// Dictionary- und DictionaryType-Felder
	typeGuardNotAllowedForSpreadDictionaryField = 2200,
	definitionNotAllowedForSpreadDictionaryField = 2201,
	assignedValueMissingForDictionaryField = 2202,
	definitionNotAllowedForDictionaryTypeField = 2203,
	typeGuardNotAllowedForSpreadDictionaryTypeField = 2204,
	typeGuardNotAllowedForDictionaryField = 2205,
	optionalNotAllowedOutsideDictionaryType = 2206,
	// Namen, escaped names
	escapedNameIsMultilineText = 2300,
	escapedNameHasInterpolation = 2301,
	invalidEscapableName = 2302,
	// Regex-Literal
	invalidRegex = 2350,
	/**
	 * Ein Teilmuster ist an einer Stelle interpoliert, an der kein Atom stehen darf: in einer
	 * Zeichenklasse, in einem Quantor, nach \ oder in einem Gruppenkopf.
	 */
	invalidRegexInterpolationPosition = 2351,
	duplicateRegexGroupName = 2352,
	// Parameter
	invalidParameterSource = 2400,
	restArgumentNotLast = 2401,
	/**
	 * Ein Wert steht im Quelltext und kommt nirgends an, weil das Ziel ihn nicht aufnimmt.
	 * Keine Typverletzung: Längere Werte sind zulässig, ein Typ nennt Anforderungen.
	 * Gemeldet wird nur, was an derselben Stelle geschrieben steht und gelöscht werden kann -
	 * nicht ein Spread und nicht eine Variable, die zufällig mehr enthält.
	 */
	discardedValue = 2500,
	/**
	 * Benannte Argumente stehen nicht in der Reihenfolge der Parameter. Ein Aufruf mit Namen ist
	 * ein positionaler Aufruf mit Beschriftung: Die Namen werden geprüft, nicht zur Laufzeit
	 * zugeordnet. Auslassen bleibt erlaubt, wo der Parametertyp Empty zulässt.
	 */
	argumentsOutOfOrder = 2501,
	/**
	 * Ein Spread in der Argumentliste ist keine List: Ein Dictionary hat keine Reihenfolge und
	 * lässt sich nicht den Parametern zuordnen. Nur `f(...list)` ist zulässig.
	 */
	spreadArgumentNotList = 2502,
	/**
	 * `assume` für einen Typ, den der Checker schon beweist. Die Behauptung ist überflüssig und
	 * kann gelöscht werden.
	 */
	redundantAssume = 2503,
	/**
	 * assume wie ein Keyword: Ein weitergereichtes assume erreicht den Sonderfall im Emitter nicht,
	 * und `jul test` prüft seine Behauptung nie.
	 */
	assumeNotCalled = 2504,
	/**
	 * assert wie ein Keyword: Nur einen direkten Aufruf kann der Emitter ohne checkAssertions samt
	 * Argumenten entfernen und mit checkAssertions mit Stelle prüfen.
	 */
	assertNotCalled = 2505,
	/**
	 * Die Bedingung eines assert ist schon beim Kompilieren true. Das assert prüft nichts und kann
	 * gelöscht werden.
	 */
	assertConditionAlwaysTrue = 2506,
	/**
	 * Die Bedingung eines assert ist schon beim Kompilieren false. Das assert schlägt bei jeder
	 * Ausführung fehl. Eine Warnung, kein Fehler: Die Faltung wird mit der Zeit genauer, ein Fehler
	 * machte bestehenden Code dann mit einem Compiler-Update unbaubar.
	 */
	assertConditionAlwaysFalse = 2507,
	/**
	 * Eine lokale Bindung wird nur in den Argumenten von assert referenziert. Ohne checkAssertions
	 * fällt das assert weg, die Bindung wird aber weiter berechnet. Die Rechnung gehört in eine
	 * Hilfsfunktion, die in der Bedingung aufgerufen wird.
	 */
	usedOnlyInAssert = 2508,
	/**
	 * `assume` außerhalb einer *.test.jul-Datei mit einem Typ, den der Checker nicht beweist. Ein
	 * normaler Build prüft die Behauptung nicht, nur `jul test` und checkAssertions. Wer sie
	 * stehen lässt, begründet mit `#ignore JUL2509 …`, warum der Typ immer passt.
	 */
	uncheckedAssume = 2509,
	/**
	 * Ein Name passt in der Schreibweise nicht zu seinem Wert: Typen und Funktionen, die einen Typ
	 * liefern, beginnen groß, alles, was sicher kein Typ ist, beginnt klein. Gemeldet wird nur,
	 * wenn der statische Typ das eindeutig sagt - bei Any, gemischten Typen und Prädikaten nicht.
	 */
	namingCase = 2600,
	/**
	 * `test` steht außerhalb einer *.test.jul-Datei. Tests gehören nie in den normalen Build.
	 */
	testOutsideTestFile = 2700,
	/**
	 * Der Name ist die Identität eines Tests (Test Explorer, --name, Zuordnung der Ergebnisse) und
	 * muss deshalb ohne Lauf feststehen.
	 */
	testNameNotLiteral = 2701,
	/**
	 * Ein test in einer Funktion registriert bei jedem Aufruf einen Test gleichen Namens und ist
	 * ohne Lauf nicht auffindbar.
	 */
	testNotTopLevel = 2702,
	duplicateTestName = 2703,
	/**
	 * test wie ein Keyword: Über einen Alias ließen sich die übrigen Test-Regeln umgehen, und der
	 * Emitter setzte keine Stelle ein.
	 */
	testNotCalled = 2704,
	/**
	 * Ein Stream aus einer Quelle, die nicht von selbst endet, wird nirgends beendet und auch nicht
	 * zurückgegeben. Er läuft für immer, siehe docs/stream-lifetimes.md.
	 */
	streamNeverCompleted = 2800,
	//#region 2900 Kommentare
	/**
	 * Ein `#ignore JUL<nr>` unterdrückt nichts. Sonst verdeckte ein veralteter Kommentar still
	 * eine spätere, echte Warnung an derselben Stelle.
	 */
	unusedIgnoreComment = 2900,
	/**
	 * Ein `#ignore` ohne Code, mit unbekanntem Code oder mit dem Code eines Fehlers. Fehler
	 * lassen sich nicht unterdrücken, sonst würde kaputter Code gebaut.
	 */
	invalidIgnoreComment = 2901,
	/**
	 * `#` direkt gefolgt von einem Wort ist eine Anweisung. Ein unbekanntes Wort ist vermutlich ein
	 * Tippfehler, ein gewöhnlicher Kommentar hat ein Leerzeichen nach dem #.
	 */
	unknownDirective = 2902,
	/**
	 * Ein TODO-Kommentar in anderer Schreibweise als `#TODO`, etwa `# TODO` oder `#todo`. Eine
	 * Schreibweise, damit sich alle offenen Punkte finden lassen.
	 */
	todoSpelling = 2903,
	//#endregion 2900 Kommentare

	/**
	 * `?(...)` ohne einen einzigen eingerückten Branch darunter. Kann bei jedem Argument nie einen
	 * Wert liefern - fast immer eine fehlende Einrückung oder unfertiger Code.
	 */
	branchingHasNoBranches = 3000,
	/**
	 * Ein Branching als Anweisung auf oberster Dateiebene. Es gibt dort keine Funktion, die ein
	 * Treffer verlassen könnte. Ein bedingter Seiteneffekt wird `_ = … ?` geschrieben.
	 */
	statementBranchingAtTopLevel = 3002,
	/**
	 * Ein Funktionsliteral als Anweisung, das nicht das Ergebnis ist: Es wird erzeugt und sofort
	 * verworfen. Meist ein Branch-Arm, der versehentlich eine Ebene zu weit links steht.
	 */
	unusedFunctionLiteral = 3003,

	//#region 3100 Import und Modulauflösung
	importArgumentsMissing = 3100,
	invalidImportExtension = 3110,
	fileNotFound = 3120,
	dynamicImportNotAllowed = 3130,
	/**
	 * import(...) wird nur als direkter Wert einer Top-Level-Definition/Destructuring aufgelöst
	 * (getImportedPaths sammelt nur von dort die Abhängigkeit). Überall sonst - verschachtelt,
	 * als bloßer Aufruf ohne Zuweisung, weitergereicht - bleibt die Zieldatei ungeladen und der
	 * Aufruf fällt sonst stillschweigend auf den Typ Any zurück.
	 */
	unsupportedImportPosition = 3140,
	/**
	 * Eine *.test.jul-Datei wird aus einer Datei importiert, die selbst kein Test ist. Sonst
	 * gelangten Tests in den normalen Build.
	 */
	testFileImportedOutsideTests = 3150,
	/**
	 * `null` in einer Typannotation einer importierten TS-Datei. Das Leere ist in JUL `undefined`, ein
	 * JS-`null` erfüllt `Empty` nicht - der Typ würde etwas zusichern, das die Laufzeit nicht einhält.
	 */
	nullNotAllowedInTypeScriptType = 3160,
	/**
	 * Der Wert einer Datei, die mit Typ importiert wird (`import(§./data.json§ Dictionary(Card))`),
	 * erfüllt den Typ nicht oder ist nicht beweisbar. Bei einer Datei über maxTypedFileSize meldet
	 * das erst der Build, der Language Server lädt sie nicht.
	 */
	importTypeMismatch = 3170,
	/**
	 * Eine Datei erreicht sich über ihre Importe selbst. Gemeldet an jedem Import, der in den Zyklus
	 * führt, damit das Ergebnis nicht von der Ladereihenfolge abhängt. Ohne Zyklen ist die
	 * Reihenfolge der Module eindeutig, und kein Modul liest einen Wert, bevor er initialisiert ist.
	 */
	importCycle = 3180,
	/**
	 * Ein Import in einer .ts/.js-Datei lässt sich für eine Plattform der Ziele nicht auflösen
	 * (module-resolver.ts). Hält den Build auf: Ein fehlendes Modul lässt sich nicht bündeln.
	 */
	moduleNotFound = 3181,
	/**
	 * Eine .ts/.js-Datei importiert ein Modul von Node (fs, node:fs), gebaut wird aber auch für
	 * browser. Dort gibt es das Modul nicht.
	 */
	nodeModuleInBrowser = 3182,
	/**
	 * Eine .ts/.js-Datei importiert eine .jul-Datei. JUL ruft fremden Code, nicht umgekehrt: Ein
	 * JUL-Modul steht im Bundle vor allen seinen Importeuren, ein Zyklus über ein JUL-Modul kann so
	 * nur über JUL-Importe entstehen.
	 */
	julImportFromForeignCode = 3183,
	/**
	 * Eine package.json auf dem Weg der Auflösung ist kein gültiges JSON.
	 */
	invalidPackageJson = 3184,
	/**
	 * await auf oberster Ebene einer .ts/.js-Datei oder eines npm-Pakets, die gebündelt wird. Im
	 * Bundle steht fremder Code in einer Modulfunktion, die synchron läuft. Meldet erst der Bundler.
	 */
	topLevelAwaitInBundle = 3185,
	/**
	 * import.meta in einer .ts/.js-Datei oder einem npm-Paket, die gebündelt wird. Die Werte der
	 * Quelldatei (url) stimmen nicht mehr, sobald das Bundle woanders liegt, die des Bundles meinen
	 * eine andere Datei. Meldet erst der Bundler.
	 */
	importMetaInBundle = 3186,
	//#endregion 3100 Import und Modulauflösung

	//#region 3200 Namensauflösung und Scopes
	alreadyDefined = 3200,
	notDefined = 3201,
	usedBeforeDefined = 3202,
	alreadyDefinedInUpperScope = 3203,
	/**
	 * Eine lokale Bindung wird nirgends referenziert. Ausgenommen ist, was außerhalb des Scopes
	 * noch ankommt: Top-Level-Definitionen (exportiert), die letzte Definition eines
	 * Funktionsrumpfs (Rückgabewert) und Parameter.
	 */
	unusedDefinition = 3204,
	/**
	 * `_` wird gelesen. Es bindet nichts, ein verworfener Wert lässt sich nicht wieder holen.
	 */
	discardRead = 3205,
	/**
	 * `_ = …` als letzter Ausdruck eines Rumpfs. Der Wert wäre dort das Ergebnis und würde gerade
	 * nicht verworfen.
	 */
	discardAsResult = 3206,
	//#endregion 3200 Namensauflösung und Scopes
	//#endregion 2000 semantic

	//#region 5000 type: Typprüfung
	definitionTypeMismatch = 5000,
	destructuringFieldTypeMismatch = 5001,
	typeGuardIsNotType = 5002,
	/** Ein Spread in einem Record-Typ ist kein Record (Any, Dictionary(X)): sonst bliebe unklar, welche Felder der Typ hat. */
	dictionaryTypeSpreadNotRecord = 5004,
	/**
	 * Der Checker kann nicht beweisen, dass ein Wert zu seinem Ziel passt, und kann es auch nicht
	 * widerlegen (Definition mit Typ, Argument, Rückgabewert): Es kann zur Laufzeit schiefgehen.
	 * Ein Versuch, über die Config abschaltbar (warnUnknown).
	 */
	typeNotProven = 5010,
	/**
	 * Aufruf eines Werts vom Typ Any: Es steht nicht fest, dass er eine Funktion ist, der Aufruf kann
	 * zur Laufzeit scheitern. Parameterliste und Rückgabetyp sind ebenfalls unbekannt, benannte
	 * Argumente gehen der Reihe nach an die Funktion, ihre Namen entfallen.
	 */
	callOfAny = 5011,
	/**
	 * Der Params-Typ einer Funktion wird gegen die Argumentkollektion geprüft, und die ist List,
	 * Dictionary oder Empty. Gemeldet wird, wenn der Typ bewohnt ist und keiner seiner Werte eine
	 * Kollektion sein kann - dann ist die Funktion nicht aufrufbar. Never ist unbewohnt und fällt
	 * daher nicht darunter, ohne dass es dazu eine Ausnahme braucht.
	 */
	paramsTypeIsNotCollection = 5003,
	argumentTypeMismatch = 5050,
	returnTypeMismatch = 5100,
	/**
	 * Ein geschriebenes `->` (rein), dem der inferierte Rumpf nachweislich widerspricht
	 * (docs/pure-inference-umsetzung.md). Nur der echte Widerspruch wird gemeldet - ein nicht
	 * beweisbar reiner Rumpf ist nicht dasselbe wie ein beweisbar unreiner.
	 */
	purityMismatch = 5101,
	branchIsNotFunction = 5150,
	valueIsNotFunction = 5151,
	unreachableBranch = 5152,
	/**
	 * `:?` steht nicht als Rückgabetyp. Nur dort wird es nie emittiert, anderswo bräuchte es eine
	 * Runtime-Implementierung.
	 */
	typeBranchingOutsideReturnType = 5153,
	/**
	 * Ein Zweig von `:?` bindet im Kopf einen Namen (`(x: Integer) => …`). Die Bindung bleibt für
	 * ihre Bedeutung auf Typebene frei.
	 */
	typeBranchHeadBinding = 5154,
	/**
	 * `Is(...)` steht nicht als Rückgabetyp einer native-Signatur. Nur dort ist die Zusicherung
	 * vertretbar, weil die Implementierung ohnehin ungeprüft ist. Bei einer JUL-Funktion leitet der
	 * Checker sie aus dem Rumpf her.
	 */
	isOutsideNativeSignature = 5155,
	/**
	 * Ein `?` wählt den branch zur Laufzeit per vollem Typcheck (`_branch`), weil die Typen keinen
	 * billigen Test hergeben. Grund aus getBranchDispatchOrFallback (branch-dispatch.ts).
	 */
	branchingFallback = 5156,
	/**
	 * Ein Not(X) in einem And nimmt nichts heraus: X hat keinen Wert mit den übrigen Choices gemeinsam
	 * (And(Float Not(0.5)), 0.5 ist eine Fraction). Meist ein Versehen im Typ.
	 */
	ineffectiveNot = 5157,
	dereferenceFailed = 5160,
	/**
	 * Eine Definition nennt sich selbst, ohne dass ein datentragender Konstruktor dazwischenliegt.
	 * Die Typgleichung hat dann keine eindeutige Lösung (Bad = Or(Integer Bad) wird von jeder
	 * Obermenge von Integer erfüllt), und beim Prüfen eines Werts wird nichts kleiner.
	 */
	circularTypeDefinition = 5170,
	/**
	 * In einem regex§-Literal ist nur ein Regex interpolierbar. Text wird nicht still escaped, er kommt
	 * ausdrücklich über escapeRegex hinein.
	 */
	regexInterpolationNotRegex = 5180,
	/**
	 * Ein assert in *.test.jul hat eine statisch falsche Bedingung: Der Checker hat sie gefaltet, der
	 * Test schlägt in jedem Lauf fehl. Außerhalb von Testdateien ist das JUL2507.
	 */
	testFails = 5200,
	//#endregion 5000 type: Typprüfung
}

interface ErrorInfo {
	type: CompilerErrorType;
	severity: CompilerErrorSeverity;
	/**
	 * Hält den Build auf (jul, jul test, Playground) wie ein Projektfehler. Sonst halten Fehler im
	 * Code den Build nicht auf, und was das JS an der Fehlerstelle tut, ist offen. Für Fehler, nach
	 * denen sich kein JS mit festgelegter Reihenfolge der Module erzeugen lässt.
	 */
	blocksBuild?: true;
}

/**
 * Kategorie und Schweregrad je Fehlercode.
 * Der Mapped Type erzwingt Vollständigkeit: ein neuer Code ohne Eintrag ist ein Compile-Fehler.
 */
export const errorInfos: { [Code in ErrorCode]: ErrorInfo; } = {
	[ErrorCode.unexpectedCharacter]: { type: 'syntax', severity: 'error' },
	[ErrorCode.endOfCode]: { type: 'syntax', severity: 'error' },
	[ErrorCode.regexAtEndOfCode]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidName]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidIndexSyntax]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidNumber]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidLanguageIdentifier]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidTextSyntax]: { type: 'syntax', severity: 'error' },
	[ErrorCode.expectedOneOf]: { type: 'syntax', severity: 'error' },
	[ErrorCode.expectedStartOfLine]: { type: 'syntax', severity: 'error' },
	[ErrorCode.expectedEndOfLine]: { type: 'syntax', severity: 'error' },
	[ErrorCode.unparsedRestOfRow]: { type: 'syntax', severity: 'error' },
	[ErrorCode.spaceIndentation]: { type: 'syntax', severity: 'error' },
	[ErrorCode.windowsLineEnding]: { type: 'syntax', severity: 'error' },
	[ErrorCode.unexpectedIndentation]: { type: 'syntax', severity: 'error' },
	[ErrorCode.misplacedArrow]: { type: 'syntax', severity: 'error' },
	[ErrorCode.returnTypeRequiresBlock]: { type: 'syntax', severity: 'error' },
	[ErrorCode.blockExpressionNotOnOwnLine]: { type: 'syntax', severity: 'error' },
	[ErrorCode.closingBracketNotOnOwnLine]: { type: 'syntax', severity: 'error' },
	[ErrorCode.closingBracketMissing]: { type: 'syntax', severity: 'error' },
	[ErrorCode.closingTextMarkerMissing]: { type: 'syntax', severity: 'error' },
	[ErrorCode.multipleFieldsInRow]: { type: 'syntax', severity: 'error' },
	[ErrorCode.inlineFieldsSpanRows]: { type: 'syntax', severity: 'error' },
	[ErrorCode.whitespaceAfterOpeningBracket]: { type: 'syntax', severity: 'error' },
	[ErrorCode.operatorSpacing]: { type: 'syntax', severity: 'error' },
	[ErrorCode.multipleChainLinksInRow]: { type: 'syntax', severity: 'error' },
	[ErrorCode.chainLinkIndentation]: { type: 'syntax', severity: 'error' },
	[ErrorCode.emptyRowInChain]: { type: 'syntax', severity: 'error' },
	[ErrorCode.chainLinkWithoutExpression]: { type: 'syntax', severity: 'error' },
	[ErrorCode.chainLinkArgumentsMissing]: { type: 'syntax', severity: 'error' },
	[ErrorCode.prefixBranching]: { type: 'syntax', severity: 'error' },
	[ErrorCode.branchingNotAtEndOfRow]: { type: 'syntax', severity: 'error' },
	[ErrorCode.branchingAfterMultilineChain]: { type: 'syntax', severity: 'error' },
	[ErrorCode.unparsedCode]: { type: 'syntax', severity: 'error' },
	[ErrorCode.expectedNestedKey]: { type: 'syntax', severity: 'error' },
	[ErrorCode.expectedExpression]: { type: 'syntax', severity: 'error' },
	[ErrorCode.invalidJson]: { type: 'syntax', severity: 'error' },
	[ErrorCode.spreadNotAllowedForDestructuring]: { type: 'semantic', severity: 'error' },
	[ErrorCode.typeGuardNotAllowedForDestructuring]: { type: 'semantic', severity: 'error' },
	[ErrorCode.assignedValueMissingForDestructuring]: { type: 'semantic', severity: 'error' },
	[ErrorCode.emptyDestructuring]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidDestructuringFieldName]: { type: 'semantic', severity: 'error' },
	[ErrorCode.spreadNotSupportedForDestructuring]: { type: 'semantic', severity: 'error' },
	[ErrorCode.assignedValueMissingForDefinition]: { type: 'semantic', severity: 'error' },
	[ErrorCode.spreadNotAllowedForValueExpression]: { type: 'semantic', severity: 'error' },
	[ErrorCode.typeGuardNotAllowedForValueExpression]: { type: 'semantic', severity: 'error' },
	[ErrorCode.definitionNotAllowedForValueExpression]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidBracketedExpression]: { type: 'semantic', severity: 'error' },
	[ErrorCode.dataLiteralMustUseSquareBrackets]: { type: 'semantic', severity: 'error' },
	[ErrorCode.typeGuardNotAllowedForSpreadDictionaryField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.definitionNotAllowedForSpreadDictionaryField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.assignedValueMissingForDictionaryField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.definitionNotAllowedForDictionaryTypeField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.typeGuardNotAllowedForSpreadDictionaryTypeField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.typeGuardNotAllowedForDictionaryField]: { type: 'semantic', severity: 'error' },
	[ErrorCode.optionalNotAllowedOutsideDictionaryType]: { type: 'semantic', severity: 'error' },
	[ErrorCode.escapedNameIsMultilineText]: { type: 'semantic', severity: 'error' },
	[ErrorCode.escapedNameHasInterpolation]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidEscapableName]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidRegex]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidRegexInterpolationPosition]: { type: 'semantic', severity: 'error' },
	[ErrorCode.duplicateRegexGroupName]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidParameterSource]: { type: 'semantic', severity: 'error' },
	[ErrorCode.restArgumentNotLast]: { type: 'semantic', severity: 'error' },
	[ErrorCode.discardedValue]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.argumentsOutOfOrder]: { type: 'semantic', severity: 'error' },
	[ErrorCode.spreadArgumentNotList]: { type: 'semantic', severity: 'error' },
	[ErrorCode.redundantAssume]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.assumeNotCalled]: { type: 'semantic', severity: 'error' },
	[ErrorCode.assertNotCalled]: { type: 'semantic', severity: 'error' },
	[ErrorCode.assertConditionAlwaysTrue]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.assertConditionAlwaysFalse]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.usedOnlyInAssert]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.uncheckedAssume]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.namingCase]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.testOutsideTestFile]: { type: 'semantic', severity: 'error' },
	[ErrorCode.testNameNotLiteral]: { type: 'semantic', severity: 'error' },
	[ErrorCode.testNotTopLevel]: { type: 'semantic', severity: 'error' },
	[ErrorCode.duplicateTestName]: { type: 'semantic', severity: 'error' },
	[ErrorCode.testNotCalled]: { type: 'semantic', severity: 'error' },
	[ErrorCode.streamNeverCompleted]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.unusedIgnoreComment]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.invalidIgnoreComment]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.unknownDirective]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.todoSpelling]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.branchingHasNoBranches]: { type: 'semantic', severity: 'error' },
	[ErrorCode.statementBranchingAtTopLevel]: { type: 'semantic', severity: 'error' },
	[ErrorCode.unusedFunctionLiteral]: { type: 'semantic', severity: 'warning' },
	[ErrorCode.importArgumentsMissing]: { type: 'semantic', severity: 'error' },
	[ErrorCode.invalidImportExtension]: { type: 'semantic', severity: 'error' },
	[ErrorCode.fileNotFound]: { type: 'semantic', severity: 'error' },
	[ErrorCode.dynamicImportNotAllowed]: { type: 'semantic', severity: 'error' },
	[ErrorCode.unsupportedImportPosition]: { type: 'semantic', severity: 'error' },
	[ErrorCode.testFileImportedOutsideTests]: { type: 'semantic', severity: 'error' },
	[ErrorCode.nullNotAllowedInTypeScriptType]: { type: 'semantic', severity: 'error' },
	[ErrorCode.importTypeMismatch]: { type: 'semantic', severity: 'error' },
	[ErrorCode.importCycle]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.moduleNotFound]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.nodeModuleInBrowser]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.julImportFromForeignCode]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.invalidPackageJson]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.topLevelAwaitInBundle]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.importMetaInBundle]: { type: 'semantic', severity: 'error', blocksBuild: true },
	[ErrorCode.alreadyDefined]: { type: 'semantic', severity: 'error' },
	[ErrorCode.notDefined]: { type: 'semantic', severity: 'error' },
	[ErrorCode.usedBeforeDefined]: { type: 'semantic', severity: 'error' },
	[ErrorCode.alreadyDefinedInUpperScope]: { type: 'semantic', severity: 'error' },
	[ErrorCode.unusedDefinition]: { type: 'semantic', severity: 'hint' },
	[ErrorCode.discardRead]: { type: 'semantic', severity: 'error' },
	[ErrorCode.discardAsResult]: { type: 'semantic', severity: 'error' },
	[ErrorCode.definitionTypeMismatch]: { type: 'type', severity: 'error' },
	[ErrorCode.typeNotProven]: { type: 'type', severity: 'warning' },
	[ErrorCode.callOfAny]: { type: 'type', severity: 'warning' },
	[ErrorCode.destructuringFieldTypeMismatch]: { type: 'type', severity: 'error' },
	[ErrorCode.typeGuardIsNotType]: { type: 'type', severity: 'error' },
	[ErrorCode.dictionaryTypeSpreadNotRecord]: { type: 'type', severity: 'error' },
	[ErrorCode.paramsTypeIsNotCollection]: { type: 'type', severity: 'error' },
	[ErrorCode.argumentTypeMismatch]: { type: 'type', severity: 'error' },
	[ErrorCode.returnTypeMismatch]: { type: 'type', severity: 'error' },
	[ErrorCode.purityMismatch]: { type: 'type', severity: 'error' },
	[ErrorCode.branchIsNotFunction]: { type: 'type', severity: 'error' },
	[ErrorCode.valueIsNotFunction]: { type: 'type', severity: 'error' },
	[ErrorCode.unreachableBranch]: { type: 'type', severity: 'warning' },
	[ErrorCode.typeBranchingOutsideReturnType]: { type: 'type', severity: 'error' },
	[ErrorCode.typeBranchHeadBinding]: { type: 'type', severity: 'error' },
	[ErrorCode.isOutsideNativeSignature]: { type: 'type', severity: 'error' },
	[ErrorCode.branchingFallback]: { type: 'type', severity: 'hint' },
	[ErrorCode.ineffectiveNot]: { type: 'type', severity: 'warning' },
	[ErrorCode.dereferenceFailed]: { type: 'type', severity: 'error' },
	[ErrorCode.circularTypeDefinition]: { type: 'type', severity: 'error' },
	[ErrorCode.regexInterpolationNotRegex]: { type: 'type', severity: 'error' },
	[ErrorCode.testFails]: { type: 'type', severity: 'error' },
};

/**
 * Ein Fehler im kompilierten Quelltext, an dessen Position.
 * Wird von allen Phasen erzeugt (Parser wie Checker) - deshalb sagt der Code, um welche Art es sich
 * handelt, und nicht die Liste, in der der Fehler landet: derselbe Fehler kann in syntax.errors und
 * checked.errors stehen.
 *
 * Nicht gemeint sind Fehler des Compilers selbst (verletzte Invarianten).
 * Die werden geworfen und nicht gesammelt.
 */
export interface CompilerError extends Positioned {
	code: ErrorCode;
	message: string;
	/**
	 * Zusätzlicher Verweis auf eine zweite Stelle im Quelltext, die den Fehler erklärt (z.B. die
	 * Deklaration eines Rückgabetyps) - additiv, ersetzt startRowIndex/... nicht. Von CLI
	 * (formatErrors) als Quellcode-Ausschnitt und vom Language Server als
	 * `Diagnostic.relatedInformation` genutzt.
	 */
	relatedInformation?: {
		message: string;
		/**
		 * Nur nötig, wenn die zweite Stelle in einer anderen Datei liegt als der Hauptfehler
		 * (aktuell bei keinem Fehlercode der Fall) - fehlt es, gilt dieselbe Datei wie der Fehler.
		 */
		filePath?: string;
	} & Positioned;
	/**
	 * Nur bei ErrorCode.spaceIndentation: Anzahl Tabs, die an dieser Stelle statt der
	 * vorgefundenen Leerzeichen erwartet wird. Vom Language Server für den Quick Fix genutzt.
	 */
	expectedIndent?: number;
}

export interface Positioned {
	startRowIndex: number;
	startColumnIndex: number;
	endRowIndex: number;
	endColumnIndex: number;
}