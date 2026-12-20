# Zyklische Imports verbieten

## Context

JUL erlaubt heute zyklische Imports stillschweigend. `loadFileRecursive` in
[project-loader.ts](../../src/compiler/project-loader.ts) merkt sich die Dateien, die gerade geladen
werden. Trifft ein Import auf eine davon, wird sie nicht erneut betreten, und der Import im Zyklus
liefert `Any`, ohne Fehler und ohne Warnung. Der Test „Zyklus terminiert, beide Dateien werden
gecheckt“ in `project-loader.test.ts` sichert genau das ab.

Gründe für das Verbot:

- **Stilles `Any`.** Ein Zyklus schwächt die Typen an der Importstelle, ohne dass es jemand merkt.
- **Laufzeit.** Das erzeugte JS ist ESM. Liest eine Datei im Zyklus einen importierten Wert auf
  oberster Ebene, bevor das andere Modul ihn initialisiert hat, wirft das einen `ReferenceError`.
- **Bundling.** Ohne Zyklen ist die Modulreihenfolge eine topologische Sortierung, und Scope
  Hoisting im eigenen Bundler braucht keine Sonderfälle (siehe [eigener-bundler.md](eigener-bundler.md)).
- Der Playground lehnt Zyklen schon heute ab (`link-modules.js` wirft), CLI und Editor nicht.

yugioh hat keine zyklischen Imports (41 emittierte Dateien geprüft), eine Migration entfällt.

## Entscheidungen

- **Neuer Fehlercode JUL3180 `importCycle`**, Bereich 3100 (Import und Modulauflösung),
  `semantic`, `error`. Meldung mit dem ganzen Pfad, aus Sicht der meldenden Datei:
  `Import cycle: a.jul -> b.jul -> a.jul`.
- **Gemeldet wird an jedem Import im Zyklus.** Jede Datei des Zyklus bekommt den Fehler an ihrem
  Import, der in den Zyklus führt. So hängt das Ergebnis nicht von der Einstiegsdatei oder der
  Ladereihenfolge ab, CLI und Language Server melden dasselbe.
- **Der Import im Zyklus liefert weiter `Any`.** Der Fehler ist gemeldet, `Any` vermeidet
  Folgefehler.
- **Ein Zyklus hält den Build auf**, wie ein Projektfehler (fehlender Einstieg, gleiche
  Ausgabepfade). Sonst müsste der Bundler einen Zyklus aufbrechen können, nur um JS zu erzeugen,
  dessen Verhalten offen ist. Das gilt für `jul`, `jul test` und den Playground, `jul check` meldet
  ihn wie jeden Fehler.
- **JUL3180 bleibt ein Fehler in der Datei**, kein `ProjectError` (`compiler.ts`), damit der Editor
  ihn an der Importstelle zeigt. Dass er den Build aufhält, ist eine Eigenschaft des Fehlercodes in
  `errorInfos` (etwa `blocksBuild: true`). Der Build fragt diese Eigenschaft ab, statt den Code
  JUL3180 zu kennen.
- **Erkennung auf dem Graphen, nicht auf dem Ladeweg.** Die Menge `loading` erkennt einen Zyklus
  nur, wenn er beim selben Ladevorgang durchlaufen wird. Der Language Server hält Dateien aber im
  Cache: Bekommt `b.jul` einen Import auf das schon geladene `a.jul`, steigt der Loader nicht in
  `a.jul` ab, und der Zyklus bliebe unbemerkt. Geprüft wird deshalb über die `dependencies` aller
  Dateien in `documents`.
- Nur `.jul`-Dateien haben `dependencies`. Importe in `.ts`/`.js` verfolgt der Loader heute nicht,
  und eine TS-Datei kann kein `.jul` importieren. Ein Zyklus über die Grenze hinweg ist damit nicht
  möglich. Zyklen innerhalb fremden Codes (npm) bleiben erlaubt, siehe
  [eigener-bundler.md](eigener-bundler.md).

## Schritte

1. **Roter Test zuerst** (`project-loader.test.ts`, mit `createInMemoryHost`), dann anhalten:
   - Selbstimport (`a.jul` importiert `a.jul`)
   - Zyklus aus zwei Dateien: beide melden JUL3180 an ihrem Import, mit vollständigem
     `errors`-Objekt
   - Zyklus aus drei Dateien
   - Zyklus, der die Einstiegsdatei nicht enthält (`main → a → b → a`): `main` meldet nichts
   - Zyklus, der erst beim Neuladen einer Datei entsteht, deren Ziel schon im Cache liegt
     (`loadFile` mit `code`), und der beim Auflösen wieder verschwindet (`recheckFile`)
   - Der bestehende Test „Zyklus terminiert…“ wird zu einem dieser Fälle umgeschrieben.
2. **Fehlercode** in `compiler-errors.ts` (Enum mit Kommentar, `errorInfos` mit `blocksBuild`).
   `compileProject` und `testProject` halten an, wenn ein Fehler mit `blocksBuild` vorliegt, wie bei
   `projectErrors`. Der Playground (`browser.ts` bzw. der Worker) führt dann nichts aus. Tests für
   Build und Testlauf, soweit ohne IO möglich.
3. **Erkennung** in `loadDependencies`: Für jede geladene Abhängigkeit prüfen, ob die eigene Datei
   von ihr aus über die `dependencies` in `documents` erreichbar ist. Wenn ja, JUL3180 am
   `dependency.source` mit dem gefundenen Pfad. Die Suche merkt sich besuchte Dateien und ist
   damit linear in der Größe des Graphen. Die Menge `loading` bleibt als Schutz gegen endloses
   Laden.
4. **Language Server:** Ein Test in `jul-language-server`, dass das Einfügen und Entfernen eines
   Imports den Fehler in beiden Dateien setzt und wieder entfernt. Erwartet ist, dass das Recheck
   der Importeure das schon leistet. Wenn nicht, wird dort umgebaut, nicht in den Loader verlegt.
5. **Doku:** Abschnitt „JUL3180 — Zyklischer Import“ in
   `jul-homepage/docs/docs/documentation/error-codes.md`, im Stil der Nachbarn (was gilt, ein
   Beispiel, dass er den Build aufhält). Im Handbuch steht bei „Fehler im Code halten den Lauf nicht
   auf“, dass ein zyklischer Import die Ausnahme ist. Eintrag in [entscheidungen.md](../entscheidungen.md) mit den Gründen oben.
6. **Prüfen:** `node --run test`, `npm run typecheck`, Checker-Snapshot ansehen, `jul-examples` neu
   bauen, yugioh `check`. Bench in `jul-compiler` vorher und nachher mit `--save`.
7. `link-modules.js` im Playground: Der Wurf bei einem Zyklus wird zur Zusicherung, weil der Lauf
   vorher anhält. Entfällt ganz, wenn der eigene Bundler den Linker ersetzt.
8. `CLAUDE.md` im Workspace: Die Aufzählung „nur `jul check` und Projektfehler … halten den Build
   auf“ um Fehler mit `blocksBuild` ergänzen.

## Stand

- Schritt 1 erledigt: Tests im Block „zyklischer Import“ in `project-loader.test.ts`.
- Schritt 2 teilweise: `ErrorCode.importCycle` mit `errorInfos`-Eintrag, noch ohne `blocksBuild`.
- Schritt 3 erledigt: `findImportPath` in `project-loader.ts`, Breitensuche, die Pfade in der Meldung
  sind relativ zum Ordner der meldenden Datei. Bench (yugioh) ohne messbare Änderung.
- Offen: `blocksBuild` samt Anhalten von Build, Testlauf und Playground (Schritt 2), Test im
  Language Server (4), Doku (5), `jul-examples` und yugioh prüfen (6), `link-modules.js` (7),
  `CLAUDE.md` (8).
