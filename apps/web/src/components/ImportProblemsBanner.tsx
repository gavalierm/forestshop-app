import { useEffect, useState, type JSX } from "react";
import { fetchImportProblems, type ImportProblem } from "../importProblemsApi.js";

const REFRESH_MS = 60_000;

/**
 * Veľký červený pruh nad každou obrazovkou (issue 611): objednávky sa
 * nenačítavajú alebo import niektorú vynechal. Zámerne bez tlačidla na
 * zavretie — zmizne sám, až keď problém pominie. Stav sa obnovuje každú minútu,
 * appka je totiž otvorená celý deň bez prepínania záložiek.
 */
export function ImportProblemsBanner(): JSX.Element | null {
  const [problems, setProblems] = useState<readonly ImportProblem[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      fetchImportProblems()
        .then((next) => {
          if (!cancelled) setProblems(next);
        })
        .catch(() => {
          // Výpadok siete — zobrazený problém zostáva, nikdy nezhasne omylom.
        });
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (problems.length === 0) return null;
  return (
    <section className="import-problems" aria-live="assertive" aria-label="Problém s načítaním zo Shoptetu" data-testid="import-problems">
      {problems.map((problem) => (
        <div key={problem.title}>
          <strong>⚠️ {problem.title}</strong>
          {problem.details !== "" && <p>{problem.details}</p>}
        </div>
      ))}
    </section>
  );
}
