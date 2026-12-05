# Modifiche e Migliorie rispetto al Bot Originale

Elenco di tutte le modifiche, adattamenti e migliorie introdotte in questa versione Devvit rispetto a [`timendum/BancaDelMeme`](https://github.com/timendum/BancaDelMeme).

---

## 1. Architettura Reddit Devvit & Configurazione
- **Esecuzione nativa serverless su Reddit Devvit + Redis:** eliminata la necessità di server/VPS esterni, SQLite locale e polling continuo (`praw`).
- **Durata standard investimento impostata a 24 ore (`86400` secondi):** allineato il default in `devvit.json`, `config.ts`, `help_info.ts` e `README.md`.
- **Rilevamento automatico del subreddit (`config.ts`):** usa automaticamente il subreddit in cui l'app è installata quando `subredditSlug` non è personalizzato, facilitando i test tra `r/test_bancadelmeme` e `r/BancaDelMeme`.
- **Menu mod nativi nel subreddit (`devvit.json`):** azioni rapide per **Importa DB Legacy (JSON)**, **Riscuoti Tasse IRPEF**, **Esporta Classifica Stagione** e **Reset Nuova Stagione**.

---

## 2. Bridge Telegram & Post Moderati
- **Normalizzazione automatica canale (`telegram.ts`):** accetta sia `@nomecanale` che link `t.me/nomecanale`, con log diagnostici dettagliati senza mai esporre il token.
- **Rimozione istantanea da Telegram (`onPostDelete` + `onModAction` + `!rimuovi`):** quando un post viene eliminato dall'autore o rimosso dai mod (incluso tramite `!rimuovi`), il relativo messaggio su Telegram viene cancellato subito invece di attendere il ciclo di polling (mantenendo comunque il fallback periodico sugli ultimi 8 post).
- **Pulizia commento investimenti su post Mod / In Evidenza (`submitter.ts`, `buyabler.ts`, `index.ts`):** se un moderatore mette un post **in evidenza** (`sticky` / *highlights*) o lo **distingue come mod** (`distinguish`) subito dopo la pubblicazione e non ci sono ancora investimenti, il bot elimina automaticamente il proprio commento degli investimenti e il relativo record.

---

## 3. Comandi Più Tolleranti & Esperienza Utente
- **Spazi e formattazione libera (`comment_worker.ts`):** accetta spazi dopo `!` (`! saldo`, `! investi 100`), importi attaccati al comando (`!investi100`), spazi prima di suffissi e percentuali (`50 %`, `1,5 k`) e marcatori Markdown attorno al comando (`**!saldo**`, `` `!investi 100` ``). Ignora le righe quotate (`> ...`).
- **Numeri all'italiana e internazionali (`parseLocalizedNumber`):** supporta formati come `1.000,50`, `1000.50`, `1,000.50`, separatori delle migliaia (`1.000`, `1.000.000`, `1,000`) e decimali con suffisso (`1,5k` = `1.500`, `33,5%`).
- **Alias naturali:** aggiunti `!investi tutto`, `!investi all`, `!investi max`, `!allin`, `!help`, `!bilancio`, `!balance`, `!sell` (incluso supporto negli argomenti di `!aiuto`).
- **Risposta unica per creazione conto + primo investimento:** se un nuovo utente esegue `!investi ...`, `!investi tutto`, `!saldo`, `!attivi`, `!vendi` o `!bancarotta` senza avere ancora un conto, il bot crea il conto e invia un **unico commento combinato** (`Conto creato e investimento attivo!...`) invece di due commenti separati.
- **Prompt interattivo per `!investi` senza importo:** scrivendo solo `!investi` (o `!invest`), invece di rispondere "comando sconosciuto", il bot chiede quanto si vuole investire; l'utente può rispondere direttamente a quel messaggio con l'importo (es. `100`, `50%`, `1.000,50`, `tutto`) oppure modificare il proprio commento in `!investi 100`.
- **Avviso per comandi fuori posto (commenti root):** se un utente scrive un comando noto direttamente sotto al post invece di rispondere al commento fissato del bot, riceve un avviso gentile con il link diretto al commento fissato (funziona anche se il record `buyable` non è presente in Redis, escludendo comunque post mod/stickied/in evidenza o rimossi).
- **Rilettura dei commenti modificati (`onCommentUpdate`):** se un utente commette un refuso o inserisce un importo non valido e modifica il commento, il bot lo rilegge e **aggiorna la propria risposta precedente** senza creare nuovi commenti duplicati.
- **Notifiche automatiche alla maturazione (`!aggiornami` / `!notifiche`):** gli utenti possono attivare o disattivare (`!aggiornami`, `!aggiornami on`, `!aggiornami off`) una notifica automatica dopo le 24 ore. Alla chiusura dell'investimento, il bot invia un messaggio privato Reddit con l'esito e il nuovo saldo (con fallback a risposta sul commento se i DM dell'utente sono bloccati).

---

## 4. Protezioni Anti-Abuso Integrate
- **Niente "upvote-sniping" su `!investi` vuoto o edit:** quando un investimento parte dopo una risposta al prompt `"Quanto vuoi investire?"` o dopo la modifica di un commento fallito, il bot legge gli **upvote attuali** del post e fa partire il timer delle 24 ore **solo dal momento esatto** in cui viene specificato l'importo valido.
- **Lock su commenti già riusciti:** una volta che un commento ha eseguito un comando valido (es. investimento aperto), qualsiasi modifica successiva viene ignorata; inoltre l'uso riuscito del prompt `"Quanto vuoi investire?"` blocca sia il prompt che il commento originale per impedire doppi investimenti.
- **Limiti anti-spam:**
  - Finestra massima di **15 minuti** dalla creazione del commento (e 15 minuti di validità per il prompt `!investi`).
  - Massimo **2 modifiche** (`3` tentativi totali) per commenti in errore.
  - Lock atomico Redis (compatibile con qualsiasi valore truthy restituito da Devvit Redis su `NX`) per evitare doppie esecuzioni tra invio e modifica immediata.
  - Cooldown di **5 minuti** per utente su ciascun post per gli avvisi sui commenti root (mai su commenti normali senza `!comando`, né su post rimossi o stickied/in evidenza dei mod).
  - Validazione strict degli URL in `!template` (`http`/`https`, nessun carattere di injection Markdown).
