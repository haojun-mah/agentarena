/**
 * Template rendering for node prompts.
 *
 * Node prompts reference run state by name (`{{goal}}`, `{{findings}}`,
 * `{{results}}`). Deliberately a plain `{{name}}` substitution and not a
 * template language: prompts are authored by humans in a textarea, and anything
 * cleverer would need escaping rules and error states the composer cannot show.
 *
 * Unknown variables are left intact rather than blanked, so a typo shows up in
 * the model's input as `{{foindings}}` instead of silently becoming empty
 * context.
 */
export function renderTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name: string) => {
    const value = variables[name];
    return value === undefined ? match : value;
  });
}

/** Variables a prompt may reference, for the composer's insert menu. */
export const TEMPLATE_VARIABLES: ReadonlyArray<{ name: string; description: string }> = [
  { name: "goal", description: "The research question from the input node" },
  { name: "input", description: "Output of the previous node" },
  { name: "queries", description: "Queries produced by the plan node" },
  { name: "results", description: "Search results as a numbered list" },
  { name: "findings", description: "Accumulated findings so far" },
  { name: "round", description: "Current loop round, 1-based" },
];
