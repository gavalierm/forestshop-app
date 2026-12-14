import { z } from "zod";

// issue 611: zrkadlí `ImportProblem` (`apps/api/src/modules/upozornenia/import-problems.ts`).
const responseSchema = z.object({ problems: z.array(z.object({ title: z.string(), details: z.string() })) });
export type ImportProblem = z.infer<typeof responseSchema>["problems"][number];

/** `null` = prihlásenie vypršalo (401). */
export async function fetchImportProblems(): Promise<readonly ImportProblem[] | null> {
  const response = await fetch("/api/import-problems");
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Stav importu sa nepodarilo načítať");
  return responseSchema.parse(await response.json()).problems;
}
