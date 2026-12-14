import { useEffect, useState, type JSX } from "react";
import { fetchImportProblems, type ImportProblem } from "../importProblemsApi.js";

const REFRESH_MS = 60_000;
// Jeden výpadok wifi nie je poplach; tri minúty bez odpovede už áno — importy
// bežia v tom istom serveri, takže keď stojí, stoja aj objednávky.
const FAILURES_BEFORE_ALARM = 3;
const SERVER_DOWN: ImportProblem = {
  title: "Server appky neodpovedá",
  details: "Nové objednávky sa nemusia načítavať, pozrite ich v Shoptete.",
};

/**
 * Veľký červený pruh nad každou obrazovkou (issue 611): objednávky sa
 * nenačítavajú alebo import niektorú vynechal. Zámerne bez tlačidla na
 * zavretie — zmizne sám, až keď problém pominie. Stav sa obnovuje každú minútu,
 * appka je totiž otvorená celý deň bez prepínania záložiek.
 */
export function ImportProblemsBanner({ onSessionExpired }: { readonly onSessionExpired: () => void }): JSX.Element | null {
  const [failures, setFailures] = useState(0);
  const [problems, setProblems] = useState<readonly ImportProblem[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      fetchImportProblems()
        .then((next) => {
          if (cancelled) return;
          if (next === null) {
            onSessionExpired();
            return;
          }
          setFailures(0);
          setProblems(next);
        })
        .catch(() => {
          // Zobrazený problém zostáva, nikdy nezhasne omylom.
          if (!cancelled) setFailures((n) => n + 1);
        });
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [onSessionExpired]);

  const shown = failures >= FAILURES_BEFORE_ALARM ? [SERVER_DOWN, ...problems] : problems;
  if (shown.length === 0) return null;
  return (
    <section className="import-problems" aria-live="assertive" aria-label="Problém s načítaním zo Shoptetu" data-testid="import-problems">
      {shown.map((problem) => (
        <div key={problem.title}>
          <strong>⚠️ {problem.title}</strong>
          {problem.details !== "" && <p>{problem.details}</p>}
        </div>
      ))}
    </section>
  );
}
