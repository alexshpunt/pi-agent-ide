# Syntax search with ast_search

`ast_search` runs ast-grep. `pattern` and `rule` are those of ast-grep, and a rule needs `language`.

- A relational rule (`inside`, `has`, `follows`, `precedes`) looks only at the nearest node. Add `stopBy: "end"` to look further, or `stopBy: { kind: ... }` to stop at a boundary.
- Node kinds are tree-sitter names and differ by language: `function_declaration` in TypeScript, `function_definition` in Python. An unknown kind fails with an error.
- Each match has `captures`: the nodes of each metavariable by its name without `$`, as `{ text, id }`.
- An earlier result as `path` limits the search to its text. With `relation: "enclosing"` you get the innermost match around each of its ranges, for example the function around a line:

```js
const hit = await tools.search({ path: "src/app.ts", query: "connection lost" });
const fn = await tools.ast_search({
  path: hit,
  relation: "enclosing",
  language: "typescript",
  rule: { any: [{ kind: "function_declaration" }, { kind: "method_definition" }] },
});
```

Calls to `send` in the own body of `outer`, without nested functions:

```json
{
  "language": "python",
  "rule": {
    "pattern": "send($$$)",
    "inside": {
      "kind": "function_definition",
      "stopBy": { "kind": "function_definition" },
      "has": { "field": "name", "regex": "^outer$" }
    }
  }
}
```
