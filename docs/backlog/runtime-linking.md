# Runtime nur teilweise ausliefern

Reine Ideensammlung, keine Entscheidung getroffen.

Heute schneidet der Compiler die Runtime selbst zu (`shakeRuntime`, siehe „Runtime im Compiler
zuschneiden“ in [entscheidungen.md](../entscheidungen.md)). Hier stehen zwei weitere Wege. Das
Aufteilen in Module wird interessant, wenn sich das Zuschneiden als zu fragil erweist und eine grobe,
robuste Lösung reicht, das Paket erst mit JUL-Bibliotheken, die eine gemeinsame Runtime teilen sollen.

## Runtime in Module aufteilen

### Idee

`runtime.ts` wird nach Funktionsgruppen aufgeteilt, etwa `runtime/core.ts` (`_callFunction`,
`_branch`, `_createFunction`, `_isOfType`, Typen), `runtime/stream.ts`, `runtime/json.ts`,
`runtime/list.ts`, `runtime/date.ts`, `runtime/http.ts`. Der Emitter importiert je Datei nur die
Module, aus denen sie Namen benutzt, nur diese kommen ins Bundle.

### Vorteile

- Einfach zu verstehen, keine PURE-Markierungen.
- Allein `stream.ts` wäre ein großer Brocken: rund 700 Zeilen, die ein Programm ohne Streams nie
  braucht.

### Nachteile

- Grob: Wer `map` benutzt, bekommt ganz `list.ts`.
- Querverweise ziehen Module nach sich. `_isOfType` und die Typdarstellung werden überall
  gebraucht und landen im Kernmodul, das immer mitkommt. Wie groß der Kern tatsächlich wird,
  müsste man erst messen.
- Die Zuordnung Name → Modul muss der Emitter kennen, aus einem Index, der beim Build entsteht.
- Kombinierbar mit `shakeRuntime`, das innerhalb der Module weiter zuschneidet. Allein bringt es
  weniger als das heutige Zuschneiden je Deklaration.

### Vorbild

Babel mit `core-js` und `useBuiltIns: 'usage'`: Die Nutzung wird im Code ermittelt, importiert
werden nur die passenden Polyfill-Module. Das ist sehr nah an JUL.

## Runtime nicht einbetten, sondern als Paket referenzieren

### Idee

Statt die Runtime ins Bundle zu setzen, importiert der emittierte Code ein Paket, etwa
`jul-runtime`. Das Projekt hängt davon ab wie ein TypeScript-Projekt mit `importHelpers` an
`tslib`.

### Vorteile

- Mehrere JUL-Bundles bzw. Bibliotheken teilen sich eine Runtime, statt sie jeweils mitzubringen.
  Relevant, sobald es JUL-Bibliotheken gibt, siehe „shared code? libraries?“ im TODO.
- Die Runtime kann unabhängig vom Compiler aktualisiert werden.

### Nachteile

- Verkleinert nichts: Bei `browser` landet das Paket wieder im Bundle und braucht dort weiter das
  Zuschneiden, bei `node` käme es ungeschnitten.
- Versionskopplung: Emitter und Runtime müssen zusammenpassen. Das bräuchte eine Versionsprüfung
  oder eine exakt gepinnte Abhängigkeit. Heute ist das trivial, weil die Runtime aus demselben
  Build stammt.
- Projekte ohne `package.json` (yugioh) bräuchten eine Installation oder einen Rückfall aufs
  Kopieren.

### Vorbilder

TypeScript (`importHelpers` → `tslib`), Babel (`@babel/plugin-transform-runtime` →
`@babel/runtime`), Kotlin/JS mit der Standardbibliothek als eigenem Modul.
