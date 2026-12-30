import type { AgentDocumentation } from "#src/api/documentation.ts";

const DOCUMENT_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/** Ordered registry for currently enabled agent documentation. */
export class AgentDocumentationRegistry {
  readonly #documents = new Map<string, AgentDocumentation>();

  register(documents: readonly AgentDocumentation[]): void {
    const ids = new Set(this.#documents.keys());
    for (const document of documents) {
      validateDocument(document, ids);
      ids.add(document.id);
    }
    for (const document of documents) this.#documents.set(document.id, freezeDocument(document));
  }

  list(): readonly AgentDocumentation[] {
    return [...this.#documents.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  get(id: string): AgentDocumentation | undefined {
    return this.#documents.get(id);
  }
}

function validateDocument(document: AgentDocumentation, existingIds: ReadonlySet<string>): void {
  if (!DOCUMENT_ID.test(document.id)) throw new Error(`Invalid documentation ID: ${document.id}`);
  if (document.description.trim().length === 0)
    throw new Error(`Documentation ${document.id} has no description`);
  if (document.markdown.trim().length === 0)
    throw new Error(`Documentation ${document.id} has no Markdown content`);
  if (existingIds.has(document.id))
    throw new Error(`Documentation ${document.id} is already registered`);
}

function freezeDocument(document: AgentDocumentation): AgentDocumentation {
  const snapshot = { ...document };
  // A deliberate getter keeps metadata catalogs current without re-registering their guide ID.
  const markdown = Object.getOwnPropertyDescriptor(document, "markdown");
  if (markdown?.get !== undefined)
    Object.defineProperty(snapshot, "markdown", {
      get: markdown.get.bind(document),
      enumerable: true,
    });
  return Object.freeze(snapshot);
}
